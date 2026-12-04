"""
Tests for Part II R7 Telemetry Stack, Fixture & Live Local Adapters, Correlation Joins,
Pipeline Fault Detection (broken traceparent, split tail sampling, dropped exemplars,
missing stats, 90-second Collector outage without double-counting), and Query Volume Bounds.
"""
from __future__ import annotations

import json
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import List

import httpx
from fastapi.testclient import TestClient

from chabagan.adapters.clock import FixedClock
from chabagan.adapters.http import create_hexagonal_app
from chabagan.adapters.telemetry import (
    FixtureChangeEventAdapter,
    FixtureLogQueryAdapter,
    FixtureMetricsQueryAdapter,
    FixtureTraceQueryAdapter,
    LiveLokiLogAdapter,
    LivePrometheusMetricsAdapter,
    LiveTempoTraceAdapter,
)
from chabagan.bootstrap import build_incident_command
from chabagan.domain.models import ExemplarRecord, LogRecord, MetricSeriesRecord, TraceSpanRecord
from chabagan.domain.ports import LogQuery, MetricsQuery, TraceQuery
from chabagan.domain.telemetry_diagnostics import (
    CollectorOutageTracker,
    QueryBudgetConfig,
    QueryBudgetExceededError,
    QueryBudgetGuard,
    TelemetryDegradationCode,
    correlate_telemetry,
    detect_broken_traceparent,
    detect_dropped_exemplars,
    detect_missing_stats,
    detect_split_tail_sampling,
    evaluate_telemetry_pipeline_health,
)


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "fixtures"
STACK_DIR = ROOT / "stack"


class TestTelemetryStackAndAdapters(unittest.TestCase):
    def test_supplied_stack_configurations_are_complete(self) -> None:
        otel_cfg = (STACK_DIR / "otel-collector.yaml").read_text(encoding="utf-8")
        # OTLP + Prometheus receivers
        self.assertIn("otlp:", otel_cfg)
        self.assertIn("prometheus:", otel_cfg)
        self.assertIn("receivers: [otlp, prometheus]", otel_cfg)
        # Required processors
        self.assertIn("memory_limiter:", otel_cfg)
        self.assertIn("batch:", otel_cfg)
        self.assertIn("resource:", otel_cfg)
        self.assertIn("transform:", otel_cfg)
        self.assertIn('attributes["http.response.status_code"]', otel_cfg)
        self.assertIn('attributes["Service_Name"]', otel_cfg)
        self.assertIn("tail_sampling:", otel_cfg)
        self.assertIn("status_codes: [ERROR]", otel_cfg)
        self.assertIn("enable_open_metrics: true", otel_cfg)

        compose_cfg = (STACK_DIR / "docker-compose.yml").read_text(encoding="utf-8")
        for svc in ("otel-collector:", "prometheus:", "loki:", "tempo:", "grafana:"):
            self.assertIn(svc, compose_cfg)
        self.assertIn("--enable-feature=exemplar-storage", compose_cfg)
        self.assertIn("--web.enable-remote-write-receiver", compose_cfg)

        faults_cfg = (STACK_DIR / "faults" / "docker-compose.faults.yml").read_text(encoding="utf-8")
        self.assertIn("otel-collector-b:", faults_cfg)
        self.assertTrue((STACK_DIR / "faults" / "collector_outage.sh").exists())
        self.assertTrue((STACK_DIR / "prometheus.yml").exists())
        self.assertTrue((STACK_DIR / "loki.yaml").exists())
        self.assertTrue((STACK_DIR / "tempo.yaml").exists())

    def test_fixture_adapters_normalize_semconv_and_detect_scenario_i_and_stats_missing_faults(self) -> None:
        fx_m = FixtureMetricsQueryAdapter(FIXTURES)
        fx_l = FixtureLogQueryAdapter(FIXTURES)
        fx_t = FixtureTraceQueryAdapter(FIXTURES)
        fx_c = FixtureChangeEventAdapter(FIXTURES)

        self.assertIsInstance(fx_m, MetricsQuery)
        self.assertIsInstance(fx_l, LogQuery)
        self.assertIsInstance(fx_t, TraceQuery)

        # Scenario I: semantic-convention normalization + broken traceparent + dropped exemplars
        metrics_i = fx_m.query_metrics("I")
        exemplars_i = fx_m.query_exemplars("I")
        logs_i = fx_l.query_logs("I")
        spans_i = fx_t.query_traces("I")
        ctx_i = fx_c.get_scenario_context("I")

        # Legacy Envoy http.status_code copied to http.response.status_code
        ledger_err_spans = [s for s in spans_i if s.attributes.get("response_flags") == "UO"]
        self.assertGreater(len(ledger_err_spans), 0)
        self.assertEqual(str(ledger_err_spans[0].attributes.get("http.response.status_code")), "503")

        # Legacy log attribute Service_Name normalized to service.name
        norm_logs = [l for l in logs_i if l.attributes.get("Service_Name") == "payments-api"]
        self.assertGreater(len(norm_logs), 0)
        self.assertEqual(norm_logs[0].attributes.get("service.name"), "payments-api")

        # Detect broken traceparent in official Scenario I (trace 1bacb788f6226855f8add2be5ced19b3)
        bt = detect_broken_traceparent(spans_i)
        self.assertIsNotNone(bt)
        assert bt is not None
        self.assertEqual(bt.code, TelemetryDegradationCode.BROKEN_TRACEPARENT)
        self.assertIn("1bacb788f6226855f8add2be5ced19b3", bt.details["broken_traces"])

        # No missing stats in Scenario I (all 4 Envoy stats present)
        self.assertIsNone(detect_missing_stats(metrics_i, context=ctx_i))

        # Scenario variant stats-missing: detects missing pending_overflow, active_overflow, outlier_detection
        metrics_sm = fx_m.query_metrics("variant:stats-missing")
        ctx_sm = fx_c.get_scenario_context("variant:stats-missing")
        ms = detect_missing_stats(metrics_sm, context=ctx_sm)
        self.assertIsNotNone(ms)
        assert ms is not None
        self.assertEqual(ms.code, TelemetryDegradationCode.MISSING_STATS)
        self.assertIn("envoy_cluster_upstream_rq_pending_overflow", ms.details["missing_stats"])
        self.assertEqual(ms.details["proxy_stats_matcher_regexps"], [".*upstream_cx_.*"])

        # Dropped exemplars detection when active error metrics exist and 0 exemplars returned
        de = detect_dropped_exemplars(metrics_i, exemplars_i)
        self.assertIsNotNone(de)
        assert de is not None
        self.assertEqual(de.code, TelemetryDegradationCode.DROPPED_EXEMPLARS)

    def test_split_tail_sampling_detection_on_split_traces(self) -> None:
        fx_t = FixtureTraceQueryAdapter(FIXTURES)
        all_spans = fx_t.query_traces("I")
        # Simulate tools/replay_otlp.py --split sending alternating spans to two Collector replicas
        replica_a_spans = [sp for idx, sp in enumerate(all_spans) if idx % 2 == 0]
        fault = detect_split_tail_sampling(replica_a_spans)
        self.assertIsNotNone(fault)
        assert fault is not None
        self.assertEqual(fault.code, TelemetryDegradationCode.SPLIT_TAIL_SAMPLING)
        self.assertGreater(len(fault.details["partial_traces"]), 0)

    def test_exemplar_trace_id_and_request_id_correlation_joins(self) -> None:
        metrics = [
            MetricSeriesRecord(
                id="M-1",
                name="istio_request_duration_milliseconds_bucket",
                labels={"service": "payments-api", "le": "500"},
                window_start="2026-12-03T02:00:00Z",
                window_end="2026-12-03T02:05:00Z",
                value=120.0,
            )
        ]
        exemplars = [
            ExemplarRecord(
                metric_name="istio_request_duration_milliseconds_bucket",
                labels={"service": "payments-api", "le": "500"},
                value=0.612,
                timestamp_utc="2026-12-03T02:03:00Z",
                trace_id="aaa11111111111111111111111111111",
                span_id="1111222233334444",
                request_id="REQ-00042",
            )
        ]
        spans = [
            TraceSpanRecord(
                id="SPN-1",
                trace_id="aaa11111111111111111111111111111",
                span_id="1111222233334444",
                parent_span_id=None,
                service="payments-api",
                span_kind="SERVER",
                status_code="ERROR",
                attributes={"http.response.status_code": 503, "http.request.header.x-request-id": "REQ-00042"},
                request_id="REQ-00042",
            ),
            # Broken propagation span with NO trace_id join to logs, only request_id!
            TraceSpanRecord(
                id="SPN-2",
                trace_id="",
                span_id="9999888877776666",
                parent_span_id=None,
                service="ledger-service",
                span_kind="SERVER",
                status_code="ERROR",
                attributes={"request_id": "REQ-00099"},
                request_id="REQ-00099",
            ),
        ]
        logs = [
            LogRecord(
                id="LOG-1",
                timestamp="2026-12-03T02:03:00Z",
                service="payments-api",
                level="ERROR",
                message="upstream overflow on REQ-00042",
                trace_id="aaa11111111111111111111111111111",
                request_id="REQ-00042",
            ),
            LogRecord(
                id="LOG-2",
                timestamp="2026-12-03T02:03:05Z",
                service="ledger-service",
                level="ERROR",
                message="pool exhausted request_id=REQ-00099",
                trace_id=None,
                request_id="REQ-00099",
            ),
        ]
        joins = correlate_telemetry(metrics=metrics, exemplars=exemplars, spans=spans, logs=logs)
        by_key = {j.join_key: j for j in joins}

        # Exemplar + trace_id + request_id join
        j_trace = by_key["aaa11111111111111111111111111111"]
        self.assertIn("exemplar", j_trace.join_keys_used)
        self.assertIn("trace_id", j_trace.join_keys_used)
        self.assertIn("request_id", j_trace.join_keys_used)
        self.assertEqual(j_trace.exemplar_count, 1)
        self.assertEqual(j_trace.log_ids, ("LOG-1",))

        # Request-ID-only fallback join when trace_id is absent
        j_req = by_key["REQ-00099"]
        self.assertEqual(j_req.join_keys_used, ("request_id",))
        self.assertEqual(j_req.span_ids, ("9999888877776666",))
        self.assertEqual(j_req.log_ids, ("LOG-2",))

    def test_live_local_adapters_with_mocked_prometheus_loki_tempo(self) -> None:
        collector_state = {"up": True, "exemplars_enabled": True}
        recorded_params: dict = {}

        def handler(request: httpx.Request) -> httpx.Response:
            url = str(request.url)
            if "/13133" in url or request.url.port == 13133:
                return httpx.Response(200 if collector_state["up"] else 503, json={"status": "Server available"})
            if request.url.path == "/api/v1/query":
                return httpx.Response(
                    200,
                    json={
                        "status": "success",
                        "data": {
                            "result": [
                                {
                                    "metric": {"__name__": "istio_requests_total", "response_code": "503", "response_flags": "UO"},
                                    "value": [1796240400, "142"],
                                }
                            ]
                        },
                    },
                )
            if request.url.path == "/api/v1/query_range":
                recorded_params["query_range"] = dict(request.url.params)
                return httpx.Response(
                    200,
                    json={
                        "status": "success",
                        "data": {
                            "result": [
                                {
                                    "metric": {"__name__": "istio_requests_total", "response_code": "503"},
                                    "values": [[1796240400, "10"], [1796240460, "25"]],
                                }
                            ]
                        },
                    },
                )
            if request.url.path == "/api/v1/query_exemplars":
                if not collector_state["exemplars_enabled"]:
                    return httpx.Response(422, json={"status": "error", "error": "exemplar storage not enabled"})
                return httpx.Response(
                    200,
                    json={
                        "status": "success",
                        "data": [
                            {
                                "seriesLabels": {"__name__": "istio_request_duration_milliseconds_bucket", "le": "500"},
                                "exemplars": [
                                    {
                                        "labels": {"trace_id": "t-live-1", "span_id": "s-live-1", "request_id": "REQ-777"},
                                        "value": "0.812",
                                        "timestamp": 1796240400.5,
                                    }
                                ],
                            }
                        ],
                    },
                )
            if request.url.path == "/loki/api/v1/query_range":
                recorded_params["loki"] = dict(request.url.params)
                return httpx.Response(
                    200,
                    json={
                        "status": "success",
                        "data": {
                            "result": [
                                {
                                    "stream": {"Service_Name": "payments-api", "severity_text": "ERROR", "trace_id": "t-live-1"},
                                    "values": [["1796240400000000000", "upstream overflow request_id=REQ-777"]],
                                }
                            ]
                        },
                    },
                )
            if request.url.path == "/api/search":
                recorded_params["tempo_search"] = dict(request.url.params)
                return httpx.Response(200, json={"traces": [{"traceID": "t-live-1", "rootServiceName": "payments-api"}]})
            if request.url.path == "/api/traces/t-live-1":
                return httpx.Response(
                    200,
                    json={
                        "batches": [
                            {
                                "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "payments-api"}}]},
                                "scopeSpans": [
                                    {
                                        "spans": [
                                            {
                                                "traceId": "t-live-1",
                                                "spanId": "s-live-1",
                                                "parentSpanId": "",
                                                "kind": 2,
                                                "status": {"code": 2},
                                                "attributes": [
                                                    {"key": "http.status_code", "value": {"intValue": "503"}},
                                                    {"key": "http.request.header.x-request-id", "value": {"stringValue": "REQ-777"}},
                                                ],
                                            }
                                        ]
                                    }
                                ],
                            }
                        ]
                    },
                )
            return httpx.Response(404)

        client = httpx.Client(transport=httpx.MockTransport(handler))
        t0 = datetime(2026, 12, 3, 2, 0, 0, tzinfo=timezone.utc)
        clock = FixedClock(t0)
        budget = QueryBudgetGuard(QueryBudgetConfig(max_queries_per_window=20, max_log_lines=100, max_traces=10))
        outage = CollectorOutageTracker()

        prom = LivePrometheusMetricsAdapter(
            "http://prometheus:9090",
            collector_health_url="http://otel-collector:13133",
            fallback=FixtureMetricsQueryAdapter(FIXTURES),
            budget_guard=budget,
            outage_tracker=outage,
            clock=clock,
            http_client=client,
        )
        loki = LiveLokiLogAdapter(
            "http://loki:3100",
            fallback=FixtureLogQueryAdapter(FIXTURES),
            budget_guard=budget,
            outage_tracker=outage,
            clock=clock,
            http_client=client,
        )
        tempo = LiveTempoTraceAdapter(
            "http://tempo:3200",
            fallback=FixtureTraceQueryAdapter(FIXTURES),
            budget_guard=budget,
            outage_tracker=outage,
            clock=clock,
            http_client=client,
        )

        # Satisfies hexagonal ports
        self.assertIsInstance(prom, MetricsQuery)
        self.assertIsInstance(loki, LogQuery)
        self.assertIsInstance(tempo, TraceQuery)

        # Healthy live queries + exemplar/trace/request join
        m = prom.query_metrics("I")
        ex = prom.query_exemplars("I")
        l = loki.query_logs("I", trace_id="t-live-1", limit=9999)
        tr = tempo.query_traces("I", limit=9999)

        self.assertEqual(len(m), 1)
        self.assertEqual(len(ex), 1)
        self.assertEqual(ex[0].trace_id, "t-live-1")
        self.assertEqual(l[0].service, "payments-api")
        self.assertEqual(l[0].request_id, "REQ-777")
        # Limits clamped by QueryBudgetGuard!
        self.assertEqual(int(recorded_params["loki"]["limit"]), 100)
        self.assertEqual(int(recorded_params["tempo_search"]["limit"]), 10)
        # Hydrated span normalized legacy http.status_code -> http.response.status_code
        self.assertEqual(str(tr[0].attributes["http.response.status_code"]), "503")
        self.assertEqual(tr[0].request_id, "REQ-777")

        # Range query bounded (>72h clamped to 72h, 1s step clamped to >= 15s / <= 5000 pts)
        prom.query_metrics_range(
            "istio_requests_total",
            start_utc=t0 - timedelta(hours=200),
            end_utc=t0,
            step_seconds=1,
        )
        step_used = int(recorded_params["query_range"]["step"].rstrip("s"))
        self.assertGreaterEqual(step_used, 52)  # 72h / 5000 points = 51.84s -> >= 52s

        # Dropped exemplars fault when Prometheus exemplar storage is disabled (422)
        collector_state["exemplars_enabled"] = False
        ex_dropped = prom.query_exemplars("I")
        self.assertEqual(ex_dropped, [])
        self.assertFalse(prom.exemplar_storage_enabled)
        report = evaluate_telemetry_pipeline_health(
            metrics=m,
            exemplars=ex_dropped,
            spans=tr,
            logs=l,
            exemplar_storage_enabled=prom.exemplar_storage_enabled,
            outage_tracker=outage,
            budget_guard=budget,
            now_utc=clock.now_utc(),
        )
        self.assertTrue(report.degraded)
        self.assertIn("DEGRADED:DROPPED_EXEMPLARS", report.degradation_labels)

    def test_90_second_collector_outage_degraded_mode_and_zero_double_counting(self) -> None:
        t0 = datetime(2026, 12, 3, 2, 0, 0, tzinfo=timezone.utc)
        clock = FixedClock(t0)
        tracker = CollectorOutageTracker(outage_alert_seconds=30.0)

        # Pre-outage initial ingestion (3 unique items)
        m1 = MetricSeriesRecord("M1", "istio_requests_total", {"pod": "p1"}, "2026-12-03T02:00:00Z", "2026-12-03T02:01:00Z", 50.0)
        s1 = TraceSpanRecord("S1", "trace-a", "span-1", None, "payments-api", "SERVER", "ERROR")
        l1 = LogRecord("L1", "2026-12-03T02:00:30Z", "payments-api", "ERROR", "overflow", trace_id="trace-a")
        res_init = tracker.ingest_batch(metrics=[m1], spans=[s1], logs=[l1])
        self.assertEqual(res_init["batch_ingested"], 3)
        self.assertEqual(res_init["batch_duplicates_suppressed"], 0)

        # T+10s: Collector goes DOWN
        clock.advance(seconds=10)
        fault_down = tracker.record_health(is_up=False, now_utc=clock.now_utc(), reason="Connection refused on :13133")
        self.assertIsNotNone(fault_down)
        assert fault_down is not None
        self.assertEqual(fault_down.code, TelemetryDegradationCode.COLLECTOR_OUTAGE)
        self.assertFalse(tracker.collector_up)

        # T+100s: Collector comes back after exact 90-second outage!
        clock.advance(seconds=90)
        fault_rec = tracker.record_health(is_up=True, now_utc=clock.now_utc())
        self.assertTrue(tracker.collector_up)
        self.assertEqual(tracker.last_outage_duration_seconds, 90.0)
        self.assertIsNotNone(fault_rec)

        # Overlapping catch-up batch contains the 3 earlier records + 2 genuinely new outage-window records
        m2 = MetricSeriesRecord("M2", "istio_requests_total", {"pod": "p1"}, "2026-12-03T02:01:00Z", "2026-12-03T02:02:00Z", 95.0)
        s2 = TraceSpanRecord("S2", "trace-b", "span-2", None, "payments-api", "SERVER", "ERROR")
        res_catchup = tracker.ingest_batch(metrics=[m1, m2], spans=[s1, s2], logs=[l1], is_catchup=True)

        # Zero double-counting! Only 2 new records ingested, all 3 overlaps suppressed
        self.assertEqual(res_catchup["batch_ingested"], 2)
        self.assertEqual(res_catchup["batch_duplicates_suppressed"], 3)
        self.assertEqual(tracker.ingested_total, 5)
        self.assertEqual(tracker.duplicates_suppressed, 3)
        self.assertEqual(tracker.caught_up_after_outage, 2)

        report = evaluate_telemetry_pipeline_health(
            metrics=[m1, m2],
            exemplars=[],
            spans=[s1, s2],
            logs=[l1],
            outage_tracker=tracker,
            now_utc=clock.now_utc(),
        )
        self.assertEqual(report.mode, "DEGRADED")
        self.assertIn("DEGRADED:COLLECTOR_OUTAGE", report.degradation_labels)
        self.assertEqual(report.collector_outage_seconds, 90.0)

    def test_query_volume_budget_guard_and_api_observations_diagnostics(self) -> None:
        clock = FixedClock(datetime(2026, 12, 3, 2, 0, 0, tzinfo=timezone.utc))
        tight_guard = QueryBudgetGuard(QueryBudgetConfig(max_queries_per_window=2, window_seconds=60))
        fx_m = FixtureMetricsQueryAdapter(FIXTURES, budget_guard=tight_guard, clock=clock)
        fx_m.query_metrics("A")
        fx_m.query_metrics("A")
        with self.assertRaises(QueryBudgetExceededError):
            fx_m.query_metrics("A")

        # End-to-end via HTTP GET /observations on Scenario I and stats-missing variant
        cmd = build_incident_command(root_dir=ROOT)
        client = TestClient(create_hexagonal_app(command=cmd))

        r_i = client.get("/observations", params={"scenario_id": "I"})
        self.assertEqual(r_i.status_code, 200, r_i.text)
        body_i = r_i.json()
        self.assertIn("correlations", body_i)
        self.assertIn("pipeline_health", body_i)
        self.assertEqual(body_i["pipeline_health"]["mode"], "DEGRADED")
        self.assertIn("DEGRADED:BROKEN_TRACEPARENT", body_i["pipeline_health"]["degradation_labels"])

        r_sm = client.get("/observations", params={"scenario_id": "variant:stats-missing"})
        self.assertEqual(r_sm.status_code, 200, r_sm.text)
        self.assertIn("DEGRADED:MISSING_STATS", r_sm.json()["pipeline_health"]["degradation_labels"])


if __name__ == "__main__":
    unittest.main()

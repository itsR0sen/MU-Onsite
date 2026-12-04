"""
Tests for Part II R9 Correlation Engine & Evidence Graph:
- 7-signal correlation (metrics, logs, traces, request IDs, exemplars, normalized labels, change events)
- Persisted evidence IDs + query/source location enforced on every claim
- Explicit failed-join evidence gaps (exemplar->trace, trace->log, log->trace, request_id, blind spot, no change)
- Orphan CLIENT spans and missing downstream SERVER spans treated as evidence, NOT proof of service failure
- Old/new attribute & label normalization at fixture and persisted adapter boundaries
- Evidence graph showing SUPPORTS, CONTRADICTS, CORRELATES_WITH, and GAP_IN edges + Mermaid export + HTTP API
"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from chabagan.adapters.http import create_hexagonal_app
from chabagan.adapters.importers import FixtureImporter
from chabagan.adapters.observation_store import SqliteObservationStore
from chabagan.adapters.persisted_fixtures import (
    PersistedFixtureChangeEventAdapter,
    PersistedFixtureLogAdapter,
    PersistedFixtureMetricsAdapter,
    PersistedFixtureTraceAdapter,
)
from chabagan.adapters.telemetry import (
    FixtureChangeEventAdapter,
    FixtureLogQueryAdapter,
    FixtureMetricsQueryAdapter,
    FixtureTraceQueryAdapter,
)
from chabagan.bootstrap import build_incident_command
from chabagan.domain.correlation_engine import (
    CorrelatedClaim,
    EdgeRelation,
    EvidenceGapCode,
    EvidenceProvenance,
    build_r9_correlation_report,
)
from chabagan.domain.models import (
    ChangeEventRecord,
    ExemplarRecord,
    LogRecord,
    MetricSeriesRecord,
    TraceSpanRecord,
)


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "fixtures"


class TestR9CorrelationAndEvidenceGraph(unittest.TestCase):
    def test_claim_and_provenance_invariants_reject_ungrounded_claims(self) -> None:
        with self.assertRaises(ValueError):
            EvidenceProvenance(evidence_id="", kind="metric", query_or_source="promql:up")
        with self.assertRaises(ValueError):
            EvidenceProvenance(evidence_id="MET-1", kind="metric", query_or_source="")
        with self.assertRaises(ValueError):
            CorrelatedClaim(
                claim_id="CLM-EMPTY",
                hypothesis_key="empty",
                statement="Ungrounded claim",
                status="SUPPORTED",
                supporting_evidence=(),
                contradicting_evidence=(),
            )

    def test_persisted_store_r9_correlation_on_scenario_a_has_dedup_keys_supporting_and_contradicting_edges(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store = SqliteObservationStore(Path(tmp) / "obs.db")
            FixtureImporter(store).import_compact_part1(FIXTURES / "corrected" / "scenario-A.compact.json", corrected=True)

            pm = PersistedFixtureMetricsAdapter(store)
            pl = PersistedFixtureLogAdapter(store)
            pt = PersistedFixtureTraceAdapter(store)
            pc = PersistedFixtureChangeEventAdapter(store)

            metrics = pm.query_metrics("A", corrected=True)
            logs = pl.query_logs("A", corrected=True)
            spans = pt.query_traces("A", corrected=True)
            changes = pc.list_changes("A", corrected=True)
            req_obs = pm.query_request_observations("A", corrected=True)
            pid_map = pm.get_persisted_id_map("A", corrected=True)

            # Verify boundary label normalization on persisted metrics & logs
            ov_metric = next(m for m in metrics if m.name == "envoy_cluster_upstream_cx_overflow")
            self.assertEqual(ov_metric.labels.get("destination.service"), "ledger-service")
            self.assertEqual(ov_metric.labels.get("source.service"), "payments-api")
            log_a1 = next(l for l in logs if l.id == "LOG-A1")
            self.assertEqual(log_a1.request_id, "a-0001-7f3c")
            self.assertEqual(log_a1.attributes.get("destination.service"), "ledger-service")

            report = build_r9_correlation_report(
                metrics=metrics,
                exemplars=[],
                spans=spans,
                logs=logs,
                changes=changes,
                request_observations=req_obs,
                source_location="sqlite:import_sources/corrected:A",
                persisted_id_map=pid_map,
            )

            # Every claim must reference persisted evidence IDs + dedup keys + query/source location
            self.assertGreaterEqual(len(report.claims), 2)
            for claim in report.claims:
                self.assertGreater(len(claim.evidence_ids), 0)
                for prov in claim.supporting_evidence + claim.contradicting_evidence:
                    self.assertIn("source:sqlite:import_sources/corrected:A#", prov.query_or_source)
                    self.assertIsNotNone(prov.persisted_dedup_key)

            # Caller-side mesh rejection SUPPORTED; downstream service failure CONTRADICTED by LOG-A3 (200 OK)
            by_hyp = {c.hypothesis_key: c for c in report.claims}
            self.assertEqual(by_hyp["caller_side_mesh_rejection"].status, "SUPPORTED")
            self.assertEqual(by_hyp["downstream_service_failure"].status, "CONTRADICTED")
            self.assertIn("LOG-A3", [p.evidence_id for p in by_hyp["downstream_service_failure"].contradicting_evidence])

            # Missing downstream SERVER span (SPN-A3) explicitly handled as evidence, NOT proof of service failure!
            missing_srv = [a for a in report.span_topology_assessments if a.condition == "missing_downstream_server_span"]
            self.assertGreater(len(missing_srv), 0)
            self.assertTrue(all(a.proves_service_failure is False for a in missing_srv))

            # Evidence graph contains BOTH SUPPORTS and CONTRADICTS edges + Mermaid output
            g = report.evidence_graph
            self.assertGreater(len(g.supporting_edges_for(by_hyp["caller_side_mesh_rejection"].claim_id)), 0)
            self.assertGreater(len(g.contradicting_edges_for(by_hyp["downstream_service_failure"].claim_id)), 0)
            self.assertIn("flowchart LR", g.to_mermaid())
            self.assertIn("|SUPPORTS|", g.to_mermaid())
            self.assertIn("|CONTRADICTS|", g.to_mermaid())

    def test_scenario_i_orphan_client_spans_and_http2_contradicting_change_and_scenario_p_blind_spot(self) -> None:
        fx_m = FixtureMetricsQueryAdapter(FIXTURES)
        fx_l = FixtureLogQueryAdapter(FIXTURES)
        fx_t = FixtureTraceQueryAdapter(FIXTURES)
        fx_c = FixtureChangeEventAdapter(FIXTURES)

        # Scenario I: orphan CLIENT span + normalized change target from path (destinationrules/ledger-service.yaml)
        rep_i = build_r9_correlation_report(
            metrics=fx_m.query_metrics("I"),
            exemplars=fx_m.query_exemplars("I"),
            spans=fx_t.query_traces("I"),
            logs=fx_l.query_logs("I"),
            changes=fx_c.list_changes("I"),
            source_location="fixture:fixtures/advanced/scenario-I.json",
        )
        orphan_assessments = [a for a in rep_i.span_topology_assessments if a.condition == "orphan_client_span"]
        self.assertGreater(len(orphan_assessments), 0)
        self.assertTrue(all(a.proves_service_failure is False for a in orphan_assessments))
        self.assertIn(EvidenceGapCode.ORPHAN_CLIENT_SPAN, {g.code for g in rep_i.evidence_gaps})
        self.assertIn(EvidenceGapCode.MISSING_DOWNSTREAM_SERVER_SPAN, {g.code for g in rep_i.evidence_gaps})
        # Change event normalized from path destinationrules/ledger-service.yaml -> correlated with ledger-service!
        corr_ch = [c for c in rep_i.change_correlations if c["status"] == "CORRELATED"]
        self.assertTrue(any(c["normalized_target"] == "ledger-service" and "http1MaxPendingRequests" in c["field"] for c in corr_ch))
        # Destination 503=0 + healthy ledger-service SERVER spans CONTRADICT downstream_service_failure
        by_hyp_i = {c.hypothesis_key: c for c in rep_i.claims}
        self.assertEqual(by_hyp_i["downstream_service_failure"].status, "CONTRADICTED")

        # Variant http2: maxConnections is CONTRADICTED by zero upstream_cx_overflow while http2MaxRequests is CORRELATED
        rep_h2 = build_r9_correlation_report(
            metrics=fx_m.query_metrics("variant:http2"),
            exemplars=[],
            spans=fx_t.query_traces("variant:http2"),
            logs=fx_l.query_logs("variant:http2"),
            changes=fx_c.list_changes("variant:http2"),
            source_location="fixture:fixtures/advanced/variants/http2.json",
        )
        contradicted_ch = [c for c in rep_h2.change_correlations if c["status"] == "CONTRADICTED"]
        self.assertTrue(any("maxConnections" in c["field"] for c in contradicted_ch))
        self.assertTrue(any(c.status == "CONTRADICTED" and c.hypothesis_key.startswith("change_candidate:") for c in rep_h2.claims))

        # Scenario P: Blind spot (active error metrics, 0 spans, 0 logs) -> INCONCLUSIVE + TELEMETRY_BLIND_SPOT gap
        rep_p = build_r9_correlation_report(
            metrics=fx_m.query_metrics("P"),
            exemplars=[],
            spans=fx_t.query_traces("P"),
            logs=fx_l.query_logs("P"),
            changes=fx_c.list_changes("P"),
            source_location="fixture:fixtures/advanced/scenario-P.json",
        )
        self.assertIn(EvidenceGapCode.TELEMETRY_BLIND_SPOT, {g.code for g in rep_p.evidence_gaps})
        by_hyp_p = {c.hypothesis_key: c for c in rep_p.claims}
        self.assertEqual(by_hyp_p["caller_side_mesh_rejection"].status, "INCONCLUSIVE")

    def test_explicit_failed_joins_across_exemplars_traces_logs_and_request_ids(self) -> None:
        metrics = [
            MetricSeriesRecord(
                id="MET-1",
                name="istio_requests_total",
                labels={"reporter": "source", "destination_service": "ledger-service", "response_code": "503", "response_flags": "UO"},
                window_start="2026-12-03T02:00:00Z",
                window_end="2026-12-03T02:05:00Z",
                value=50.0,
            )
        ]
        # Exemplar pointing to a trace_id that is NOT in spans -> FAILED_EXEMPLAR_TO_TRACE_JOIN
        exemplars = [
            ExemplarRecord(
                metric_name="istio_request_duration_milliseconds_bucket",
                labels={"service": "payments-api"},
                value=0.9,
                timestamp_utc="2026-12-03T02:03:00Z",
                trace_id="trace-missing-from-tempo",
                span_id="sp-missing",
                request_id="REQ-9001",
            )
        ]
        # Error trace with NO matching log -> FAILED_TRACE_TO_LOG_JOIN
        spans = [
            TraceSpanRecord(
                id="SPN-1",
                trace_id="trace-no-log",
                span_id="s1",
                parent_span_id=None,
                service="payments-api",
                span_kind="CLIENT",
                status_code="ERROR",
                attributes={"response_flags": "UO", "destination.service": "ledger-service", "http.response.status_code": 503},
                request_id="REQ-SPAN-ONLY",
            )
        ]
        # Error log pointing to a missing trace_id AND a request_id absent from spans -> FAILED_LOG_TO_TRACE_JOIN & FAILED_REQUEST_ID_JOIN
        logs = [
            LogRecord(
                id="LOG-1",
                timestamp="2026-12-03T02:03:05Z",
                service="payments-api",
                level="ERROR",
                message="upstream overflow",
                trace_id="trace-dropped-by-sampler",
                attributes={"response_flags": "UO", "destination.service": "ledger-service"},
                request_id="REQ-LOG-ONLY",
            )
        ]
        # No matching change event -> NO_CORRELATED_CHANGE_EVENT
        rep = build_r9_correlation_report(
            metrics=metrics,
            exemplars=exemplars,
            spans=spans,
            logs=logs,
            changes=[],
            source_location="test:failed-joins",
        )
        gap_codes = {g.code for g in rep.evidence_gaps}
        self.assertIn(EvidenceGapCode.FAILED_EXEMPLAR_TO_TRACE_JOIN, gap_codes)
        self.assertIn(EvidenceGapCode.FAILED_TRACE_TO_LOG_JOIN, gap_codes)
        self.assertIn(EvidenceGapCode.FAILED_LOG_TO_TRACE_JOIN, gap_codes)
        self.assertIn(EvidenceGapCode.FAILED_REQUEST_ID_JOIN, gap_codes)
        self.assertIn(EvidenceGapCode.ORPHAN_CLIENT_SPAN, gap_codes)
        self.assertIn(EvidenceGapCode.MISSING_DOWNSTREAM_SERVER_SPAN, gap_codes)
        self.assertIn(EvidenceGapCode.NO_CORRELATED_CHANGE_EVENT, gap_codes)

    def test_http_endpoint_exposes_evidence_graph_and_r9_correlation(self) -> None:
        cmd = build_incident_command(root_dir=ROOT)
        client = TestClient(create_hexagonal_app(command=cmd))

        r_rep = client.post("/scenarios/replay", json={"scenario_id": "A", "actor": "sre-demo@kolapata.example", "corrected": True})
        self.assertEqual(r_rep.status_code, 200, r_rep.text)
        inc_id = r_rep.json()["id"]

        r_eg = client.get(f"/incidents/{inc_id}/evidence-graph")
        self.assertEqual(r_eg.status_code, 200, r_eg.text)
        body = r_eg.json()
        self.assertEqual(body["incident_id"], inc_id)
        self.assertGreater(body["evidence_graph"]["summary"]["supports_count"], 0)
        self.assertGreater(body["evidence_graph"]["summary"]["contradicts_count"], 0)
        self.assertIn("flowchart LR", body["evidence_graph"]["mermaid"])
        self.assertGreater(len(body["claims"]), 0)
        self.assertGreater(len(body["evidence_gaps"]), 0)

        # Also exposed on /api prefix and /observations
        self.assertEqual(client.get(f"/api/incidents/{inc_id}/evidence-graph").status_code, 200)
        r_obs = client.get("/observations", params={"scenario_id": "I"})
        self.assertEqual(r_obs.status_code, 200)
        self.assertIn("r9_correlation", r_obs.json())


if __name__ == "__main__":
    unittest.main()

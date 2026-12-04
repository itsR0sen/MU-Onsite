"""
Tests for R3 Blast-Radius Analysis, Retry Amplification, Severity Assignment,
and Alert-Storm Grouping:
- Dependency graph edge-journey vs off-edge isolation (ledger-service vs fx-rates-cache)
- Counter-based separation of internal attempt/error rate vs user-visible error rate &
  retry amplification (Scenario D: 11.11% internal vs 4.0% user-visible, 1.08x overall, 3.0x failed)
- Route, pod (Scenario E 1/6 pod isolated -> SEV-3), and merchant (M-1007) scoping
- SEV-1 / SEV-2 / SEV-3 / UNATTRIBUTED strictly from measured impact & burn rate,
  NEVER inflated by raw log count (500 ERROR logs with 0% burn -> SEV-3)
- Alert storm grouping (Scenario O 15 alerts -> ONE incident, deduplicated across waves)
"""
from __future__ import annotations

import json
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from chabagan.adapters.http import create_hexagonal_app
from chabagan.adapters.telemetry import (
    FixtureLogQueryAdapter,
    FixtureMetricsQueryAdapter,
    FixtureTraceQueryAdapter,
)
from chabagan.bootstrap import build_incident_command
from chabagan.domain.blast_radius import analyze_blast_radius, trace_dependency_blast_paths
from chabagan.domain.models import LogRecord, MetricSeriesRecord, Severity


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "fixtures"
CONFIG = json.loads((ROOT / "config" / "platform_config.json").read_text(encoding="utf-8"))


class TestR3BlastRadiusAndAlertStorm(unittest.TestCase):
    def setUp(self) -> None:
        self.fx_m = FixtureMetricsQueryAdapter(FIXTURES)
        self.fx_l = FixtureLogQueryAdapter(FIXTURES)
        self.fx_t = FixtureTraceQueryAdapter(FIXTURES)

    def test_dependency_graph_edge_vs_off_edge_and_unaffected_services(self) -> None:
        # On-edge: ledger-service -> gateway-edge -> payments-api -> ledger-service
        on_edge, callers, journeys, unaffected = trace_dependency_blast_paths(
            "ledger-service",
            CONFIG["dependencies"],
            CONFIG["services"],
            CONFIG["edge_request_path"],
        )
        self.assertTrue(on_edge)
        self.assertIn("payments-api", callers)
        self.assertIn("gateway-edge", callers)
        self.assertIn("gateway-edge -> payments-api -> ledger-service", journeys)
        self.assertIn("kyc-service", unaffected)
        self.assertIn("fx-rates-cache", unaffected)
        self.assertIn("notification-service", unaffected)

        # Off-edge: fx-rates-cache -> settlement-service ONLY (zero customer edge journeys!)
        off_edge, off_callers, off_journeys, _ = trace_dependency_blast_paths(
            "fx-rates-cache",
            CONFIG["dependencies"],
            CONFIG["services"],
            CONFIG["edge_request_path"],
        )
        self.assertFalse(off_edge)
        self.assertEqual(off_callers, ("settlement-service",))
        self.assertEqual(off_journeys, ())

        # Off-edge service with high internal failure rate stays SEV-3
        rep_off = analyze_blast_radius(
            config=CONFIG,
            metrics=[
                MetricSeriesRecord("M1", "http_requests_total", {"service": "fx-rates-cache"}, "", "", 1000.0),
                MetricSeriesRecord("M2", "http_requests_errors_total", {"service": "fx-rates-cache"}, "", "", 500.0),
            ],
            logs=[],
            spans=[],
            root_service="fx-rates-cache",
        )
        self.assertFalse(rep_off.on_edge_request_path)
        self.assertEqual(rep_off.severity, Severity.SEV_3)

    def test_scenario_d_retry_amplification_and_internal_vs_user_visible_separation(self) -> None:
        rep_d = analyze_blast_radius(
            config=CONFIG,
            metrics=self.fx_m.query_metrics("D", corrected=True),
            logs=self.fx_l.query_logs("D", corrected=True),
            spans=self.fx_t.query_traces("D", corrected=True),
            request_observations=self.fx_m.query_request_observations("D", corrected=True),
            root_service="ledger-service",
        )
        amp = rep_d.retry_amplification
        self.assertEqual(amp.computed_from, "counters")
        self.assertEqual(amp.user_visible_requests, 30000.0)
        self.assertEqual(amp.user_visible_errors, 1200.0)
        self.assertAlmostEqual(amp.user_visible_error_rate, 0.04, places=4)
        self.assertEqual(amp.internal_total_attempts, 32400.0)
        self.assertEqual(amp.internal_retry_attempts, 2400.0)
        self.assertEqual(amp.internal_failed_attempts, 3600.0)
        self.assertAlmostEqual(amp.internal_attempt_error_rate, 3600.0 / 32400.0, places=4)
        self.assertAlmostEqual(amp.overall_amplification_factor, 1.08, places=4)
        self.assertAlmostEqual(amp.failed_request_amplification_factor, 3.0, places=4)
        # User-visible error rate (4%) is strictly separated from internal attempt error rate (11.11%)
        self.assertGreater(amp.internal_attempt_error_rate, amp.user_visible_error_rate * 2.5)
        self.assertEqual(rep_d.severity, Severity.SEV_1)

    def test_scenario_e_single_pod_isolation_and_route_merchant_scoping(self) -> None:
        # Scenario E: 1 of 6 pods crashed, 5/6 healthy, burn rate 0.4x -> SEV-3
        rep_e = analyze_blast_radius(
            config=CONFIG,
            metrics=self.fx_m.query_metrics("E", corrected=True),
            logs=self.fx_l.query_logs("E", corrected=True),
            spans=self.fx_t.query_traces("E", corrected=True),
            request_observations=self.fx_m.query_request_observations("E", corrected=True),
            root_service="payments-api",
        )
        self.assertTrue(rep_e.single_pod_isolated)
        self.assertEqual(rep_e.affected_pods, ("payments-api-7d9f8c6b5-x4k2p",))
        self.assertEqual(rep_e.healthy_replicas, 5)
        self.assertEqual(rep_e.desired_replicas, 6)
        self.assertEqual(rep_e.severity, Severity.SEV_3)

        # Scenario J: merchant M-1007 impacted, low-traffic /v1/payments/payout stays guarded out of affected_routes
        rep_j = analyze_blast_radius(
            config=CONFIG,
            metrics=self.fx_m.query_metrics("J"),
            logs=self.fx_l.query_logs("J"),
            spans=self.fx_t.query_traces("J"),
            root_service="ledger-service",
        )
        self.assertEqual(rep_j.affected_merchants, ("M-1007",))
        self.assertNotIn("/v1/payments/payout", rep_j.affected_routes)
        self.assertIn("/v1/payments/payout", rep_j.unaffected_routes)
        self.assertEqual(rep_j.severity, Severity.SEV_2)

        # Route scoping: errors only on /v1/payments/charge leave /v1/payments/status unaffected
        rep_routes = analyze_blast_radius(
            config=CONFIG,
            metrics=[],
            logs=[],
            spans=[],
            request_observations={
                "columns": ["ts", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected", "latency_ms"],
                "rows": (
                    [["2026-12-03T02:01:00+06:00", "/v1/payments/charge", "payments-api", "error", 1, False, False, 50]] * 20
                    + [["2026-12-03T02:01:00+06:00", "/v1/payments/charge", "payments-api", "ok", 1, False, False, 20]] * 80
                    + [["2026-12-03T02:01:00+06:00", "/v1/payments/status", "payments-api", "ok", 1, False, False, 10]] * 100
                ),
            },
            root_service="payments-api",
        )
        self.assertEqual(rep_routes.affected_routes, ("/v1/payments/charge",))
        self.assertEqual(rep_routes.unaffected_routes, ("/v1/payments/status",))

    def test_severity_never_inflated_by_raw_log_count_and_blind_spot_is_unattributed(self) -> None:
        # 500 noisy ERROR log lines with 0% user-visible error rate -> SEV-3, NEVER SEV-1/SEV-2!
        noisy_logs = [
            LogRecord(f"NOISE-{i}", "2026-12-03T02:01:00Z", "payments-api", "ERROR", f"noisy retry warning {i}")
            for i in range(500)
        ]
        rep_noise = analyze_blast_radius(
            config=CONFIG,
            metrics=[
                MetricSeriesRecord("M1", "http_requests_total", {"service": "payments-api"}, "", "", 30000.0),
                MetricSeriesRecord("M2", "http_requests_errors_total", {"service": "payments-api"}, "", "", 0.0),
            ],
            logs=noisy_logs,
            spans=[],
            root_service="payments-api",
        )
        self.assertEqual(rep_noise.raw_log_count_observed, 500)
        self.assertFalse(rep_noise.severity_used_raw_log_count)
        self.assertEqual(rep_noise.burn_rate, 0.0)
        self.assertEqual(rep_noise.severity, Severity.SEV_3)

        # Scenario P blind spot -> UNATTRIBUTED
        rep_p = analyze_blast_radius(
            config=CONFIG,
            metrics=self.fx_m.query_metrics("P"),
            logs=self.fx_l.query_logs("P"),
            spans=self.fx_t.query_traces("P"),
            root_service="ledger-service",
            attribution_abstained=True,
            telemetry_blind_spot=True,
        )
        self.assertEqual(rep_p.severity, Severity.UNATTRIBUTED)

    def test_scenario_o_alert_storm_grouped_into_one_incident_via_api(self) -> None:
        cmd = build_incident_command(root_dir=ROOT)
        client = TestClient(create_hexagonal_app(command=cmd))

        # Replay Scenario O (15 firing HighErrorRate alert logs across services sharing upstream ledger-service)
        r1 = client.post("/scenarios/replay", json={"scenario_id": "O", "actor": "sre-demo@kolapata.example"})
        self.assertEqual(r1.status_code, 200, r1.text)
        inc1 = r1.json()
        storm = inc1["r3_blast_radius"]["alert_storm"]
        self.assertTrue(storm["is_alert_storm"])
        self.assertEqual(storm["alert_count"], 15)
        self.assertTrue(storm["grouped_into_single_incident"])
        self.assertEqual(storm["deduplicated_incidents_prevented"], 14)
        self.assertGreaterEqual(len(storm["grouped_alert_services"]), 8)

        # Second alert-storm wave with the same shared upstream cause groups into the SAME single incident!
        r2 = client.post("/scenarios/replay", json={"scenario_id": "O", "actor": "sre-demo@kolapata.example"})
        self.assertEqual(r2.status_code, 200, r2.text)
        inc2 = r2.json()
        self.assertEqual(inc2["id"], inc1["id"])
        self.assertIn("alert_storm_grouped", [e["event_type"] for e in inc2["history"]])
        self.assertEqual(len(client.get("/incidents").json()["incidents"]), 1)

        # GET /incidents/{id}/blast-radius works at root and /api
        r_br = client.get(f"/incidents/{inc1['id']}/blast-radius")
        self.assertEqual(r_br.status_code, 200, r_br.text)
        self.assertEqual(r_br.json()["severity"], "SEV-1")
        self.assertFalse(r_br.json()["severity_used_raw_log_count"])
        self.assertEqual(client.get(f"/api/incidents/{inc1['id']}/blast-radius").status_code, 200)


if __name__ == "__main__":
    unittest.main()

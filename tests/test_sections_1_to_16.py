"""Comprehensive Judge Acceptance Test Suite covering Sections 1-16 (R1-R6, AI S7, Identity S8, Lifecycle S9, API/RBAC S11-12, 14A-14C)."""
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from backend.app import create_app


class TestSections7To16(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmp.name) / "test_s16.db"
        self.app = create_app(db_path=self.db_path)
        self.client = TestClient(self.app)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_section7_ai_analysis_no_invented_probability_and_operator_correction(self) -> None:
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "A"}).json()
        ai = inc["ai_analysis"]
        self.assertEqual(ai["processing_status"], "COMPLETED")
        self.assertEqual(inc["processing_state"], "AI_COMPLETED")
        self.assertEqual(inc["decision_state"], "AWAITING_APPROVAL")
        self.assertEqual(ai["log_semantic_mapping"]["inferred_mode"], "upstream_connection_pool_overflow")
        self.assertEqual(ai["diff_intent_reasoning"]["intent_assessment"], "ambiguous_possible_deliberate_mitigation")
        self.assertTrue(ai["trace_owner_correlation"]["missing_callee_server_span"])
        self.assertNotIn("confidence_pct", ai)
        self.assertGreaterEqual(len(ai["unresolved_information"]), 1)

        # Operator corrects AI suggestion before confirming -> recorded as attribution_corrected!
        corr = self.client.post(
            f"/api/incidents/{inc['id']}/attribution",
            json={
                "object_kind": "DestinationRule",
                "object_name": "ledger-service",
                "field": "trafficPolicy.connectionPool.http.http1MaxPendingRequests",
                "previous_value": "1024",
                "current_value": "10",
                "change_event": "a41f9c2",
                "actor": "sre-demo@kolapata.example",
            },
        )
        self.assertEqual(corr.status_code, 200)
        body = corr.json()
        self.assertEqual(body["decision_state"], "CORRECTED_AND_CONFIRMED")
        self.assertEqual(body["processing_state"], "AI_COMPLETED")  # processing state stays separate!
        ev_types = [e["event_type"] for e in body["history"]]
        self.assertIn("attribution_corrected", ev_types)

    def test_section7_controlled_ai_outage_preserves_observations_and_routes_manual_review(self) -> None:
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "A", "ai_mode": "unavailable"}).json()
        self.assertEqual(inc["processing_state"], "AI_UNAVAILABLE")
        self.assertEqual(inc["status"], "NEEDS_REVIEW")
        self.assertEqual(inc["ai_analysis"]["processing_status"], "UNAVAILABLE")
        # Original telemetry observations preserved intact!
        self.assertEqual(inc["r1"]["raw_total_requests"], 30000)
        self.assertEqual(len(inc["metric_series"]), 8)
        ev_types = [e["event_type"] for e in inc["history"]]
        self.assertIn("ai_processing_failed", ev_types)

    def test_section13_rephrasing_fault_description_changes_analysis(self) -> None:
        r1 = self.client.post(
            "/api/ai/analyze-text",
            json={
                "fault_description": "upstream request timeout after 5000ms deadline exceeded 504 UT",
                "commit_message": "chore: tighten timeout",
            },
        ).json()
        r2 = self.client.post(
            "/api/ai/analyze-text",
            json={
                "fault_description": "gateway local_rate_limited HTTP 429 token bucket shed",
                "commit_message": "EMERGENCY-501: shed bot traffic",
            },
        ).json()
        self.assertEqual(r1["log_semantic_mapping"]["inferred_mode"], "deadline_exceeded")
        self.assertEqual(r2["log_semantic_mapping"]["inferred_mode"], "mesh_local_rate_limit_shedding")
        self.assertEqual(r1["diff_intent_reasoning"]["intent_assessment"], "likely_unintended_regression")
        self.assertEqual(r2["diff_intent_reasoning"]["intent_assessment"], "deliberate_declared_emergency")

    def test_section8_recurrence_linking_after_closure_and_unknown_id_404(self) -> None:
        # Unknown service / incident -> 404 (never coerced)
        self.assertEqual(self.client.get("/api/incidents/INC-999").status_code, 404)
        self.assertEqual(self.client.patch("/api/slo/unknown-svc", json={"objective": 0.99}).status_code, 404)

        # Complete Scenario A to RESOLVED
        inc1 = self.client.post("/api/scenarios/replay", json={"scenario_id": "A"}).json()
        i1 = inc1["id"]
        act = inc1["r4"]["actions"][0]
        self.client.post(f"/api/incidents/{i1}/approvals", json={"decision": "approve", "actor": "sre-demo@kolapata.example"})
        self.client.post(f"/api/incidents/{i1}/actions", json={"plan_id": inc1["r4"]["plan_id"], "action_id": act["action_id"], "action": act["ladder_level"], "actor": "sre-demo@kolapata.example", "idempotency_key": act["idempotency_key"]})
        self.client.post(f"/api/incidents/{i1}/verification", json={"actor": "sre-demo@kolapata.example"})
        self.client.post(f"/api/incidents/{i1}/closure", json={"actor": "sre-demo@kolapata.example"})

        # Same failure recurs after closure -> NEW incident linked via recurrence_of, old history preserved!
        inc2 = self.client.post("/api/scenarios/replay", json={"scenario_id": "A"}).json()
        self.assertNotEqual(inc2["id"], i1)
        self.assertEqual(inc2["recurrence_of"], i1)
        old = self.client.get(f"/api/incidents/{i1}").json()
        self.assertEqual(old["status"], "RESOLVED")

    def test_section11_and_12_remaining_endpoints_and_rbac_403(self) -> None:
        # GET /api/observations & GET /api/revisions
        obs = self.client.get("/api/observations?scenario_id=A&limit=5")
        self.assertEqual(obs.status_code, 200)
        self.assertEqual(len(obs.json()["sample_request_observations"]), 5)

        revs = self.client.get("/api/revisions?repository=infra/mesh")
        self.assertEqual(revs.status_code, 200)
        self.assertGreaterEqual(revs.json()["count"], 3)

        # PATCH /api/incidents/{id} + POST /api/incidents/{id}/plans
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "A"}).json()
        p_bad = self.client.patch(f"/api/incidents/{inc['id']}", json={"severity": "SEV-2", "reason": ""})
        self.assertEqual(p_bad.status_code, 422)
        p_ok = self.client.patch(f"/api/incidents/{inc['id']}", json={"severity": "SEV-2", "reason": "Manual triage override", "actor": "sre-demo@kolapata.example"})
        self.assertEqual(p_ok.status_code, 200)
        self.assertEqual(p_ok.json()["severity"], "SEV-2")

        plan_res = self.client.post(f"/api/incidents/{inc['id']}/plans", json={"actor": "sre-demo@kolapata.example"})
        self.assertEqual(plan_res.status_code, 200)

        # RBAC 403: service-owner cannot execute remediation actions!
        self.client.post(f"/api/incidents/{inc['id']}/approvals", json={"decision": "approve", "actor": "sre-demo@kolapata.example"})
        act = inc["r4"]["actions"][0]
        forbidden = self.client.post(
            f"/api/incidents/{inc['id']}/actions",
            json={
                "plan_id": inc["r4"]["plan_id"],
                "action_id": act["action_id"],
                "action": act["ladder_level"],
                "actor": "service-owner@kolapata.example",
                "idempotency_key": "rbac-test-key",
            },
        )
        self.assertEqual(forbidden.status_code, 403)
        self.assertEqual(forbidden.json()["error"], "PERMISSION_DENIED")

    def test_section14_worker_queue_alerts_failover_and_fail_closed(self) -> None:
        # 14A: Pause worker -> API stays readable, alert fires, action queues, resume drains idempotently!
        self.client.post("/api/ops/worker", json={"running": False})
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "A"}).json()
        self.client.post(f"/api/incidents/{inc['id']}/approvals", json={"decision": "approve", "actor": "sre-demo@kolapata.example"})

        act = inc["r4"]["actions"][0]
        q_res = self.client.post(
            f"/api/incidents/{inc['id']}/actions",
            json={
                "plan_id": inc["r4"]["plan_id"],
                "action_id": act["action_id"],
                "action": act["ladder_level"],
                "actor": "sre-demo@kolapata.example",
                "idempotency_key": act["idempotency_key"],
            },
        )
        self.assertEqual(q_res.status_code, 200)
        self.assertTrue(q_res.json()["queued"])

        # 14B: Check alerts -> SLO_PAGE_BURN_ALERT and WORKER_STALL_OR_QUEUE_AGE_ALERT both FIRING
        obs = self.client.get("/api/observability").json()
        alert_map = {a["id"]: a["status"] for a in obs["alerts"]}
        self.assertEqual(alert_map["SLO_PAGE_BURN_ALERT"], "FIRING")
        self.assertEqual(alert_map["WORKER_STALL_OR_QUEUE_AGE_ALERT"], "FIRING")

        # Resume worker -> drains queued job, moves incident to VERIFYING, clears worker alert
        resumed = self.client.post("/api/ops/worker", json={"running": True}).json()
        self.assertEqual(len(resumed["drained_jobs"]), 1)
        after = self.client.get(f"/api/incidents/{inc['id']}").json()
        self.assertEqual(after["status"], "VERIFYING")

        # 14C: Dual telemetry failover -> backup path used automatically; both down -> 503 DEGRADED_READ_ONLY
        self.client.post("/api/ops/telemetry", json={"primary_up": False, "backup_up": True})
        inc_b = self.client.post("/api/scenarios/replay", json={"scenario_id": "B"}).json()
        self.assertIn("backup:metric_series", inc_b["telemetry_path_used"])

        self.client.post("/api/ops/telemetry", json={"primary_up": False, "backup_up": False})
        degraded = self.client.post("/api/scenarios/replay", json={"scenario_id": "B"})
        self.assertEqual(degraded.status_code, 503)
        self.assertEqual(degraded.json()["error"], "TELEMETRY_UNAVAILABLE_READ_ONLY")
        # Existing incidents still readable in read-only degraded mode!
        self.assertEqual(self.client.get("/api/incidents").status_code, 200)
        self.client.post("/api/ops/telemetry", json={"primary_up": True, "backup_up": True})

        # 14C: Fail-closed when state store unreachable -> 503 FAIL_CLOSED
        self.client.post("/api/ops/fail-closed", json={"state_store_reachable": False})
        fc = self.client.post(
            f"/api/incidents/{inc['id']}/actions",
            json={
                "plan_id": inc["r4"]["plan_id"],
                "action_id": act["action_id"],
                "action": act["ladder_level"],
                "actor": "sre-demo@kolapata.example",
                "idempotency_key": "fail-closed-key",
            },
        )
        self.assertEqual(fc.status_code, 503)
        self.assertEqual(fc.json()["error"], "FAIL_CLOSED_STATE_STORE_UNREACHABLE")


if __name__ == "__main__":
    unittest.main()

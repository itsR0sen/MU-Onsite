"""Judge-grade end-to-end verification tests for CHA-BAGAN OPS AI against official Part I & Corrected fixtures (A-H)."""
import tempfile
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from backend.app import create_app


class TestChaBaganJudgeAudit(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self._tmp.name) / "test_chabagan.db"
        self.app = create_app(db_path=self.db_path)
        self.client = TestClient(self.app)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_scenario_a_official_full_chain_and_idempotency_and_closure(self) -> None:
        # Official Scenario A: 30,000 reqs, 4,260 errors (14.2%), 142x burn, CFG-014 (a41f9c2) NOT CFG-009 (7c21e0b)
        res = self.client.post("/api/scenarios/replay", json={"scenario_id": "A"})
        self.assertEqual(res.status_code, 200)
        inc = res.json()
        inc_id = inc["id"]

        # R1: exact numbers from cases-part1.json
        self.assertEqual(inc["r1"]["raw_total_requests"], 30000)
        self.assertEqual(inc["r1"]["raw_failed_requests"], 4260)
        self.assertAlmostEqual(inc["r1"]["user_visible_error_rate"], 0.142, places=3)
        self.assertEqual(inc["r1"]["burn_rate"]["short_window_rate"], 142.0)
        self.assertTrue(inc["r1"]["burn_rate"]["is_burning_page_threshold"])
        self.assertAlmostEqual(inc["r1"]["metric_path_check"]["error_rate"], 0.142, places=3)

        # R2: must pick CFG-014 (a41f9c2), NOT older CFG-009 (7c21e0b), and rule out CFG-009
        self.assertEqual(inc["r2"]["object_kind"], "DestinationRule")
        self.assertEqual(inc["r2"]["object_name"], "ledger-service")
        self.assertEqual(inc["r2"]["field"], "trafficPolicy.connectionPool.tcp.maxConnections")
        self.assertEqual(inc["r2"]["previous_value"], "200")
        self.assertEqual(inc["r2"]["current_value"], "20")
        self.assertEqual(inc["r2"]["change_event"], "a41f9c2")
        self.assertEqual(inc["r2"]["distinguishing_metric"], "upstream_cx_overflow")
        self.assertEqual(inc["r2"]["leading_indicator"], "upstream_rq_pending_overflow")
        self.assertTrue(any("7c21e0b" in ro for ro in inc["r2"]["ruled_out"]))
        self.assertGreaterEqual(len(inc["r2"]["evidence_links"]["metric_series"]), 1)
        self.assertGreaterEqual(len(inc["r2"]["evidence_links"]["log_lines"]), 1)
        self.assertGreaterEqual(len(inc["r2"]["evidence_links"]["trace_spans"]), 1)

        # R3: SEV-1
        self.assertEqual(inc["severity"], "SEV-1")

        # R4: CFG-014 was authored by farhana.akter 4 minutes before 02:05 -> requires human approval!
        self.assertEqual(inc["status"], "AWAITING_APPROVAL")
        self.assertTrue(inc["r4"]["human_recency_blocked"])

        # R5: Unapproved execution must be refused (409 RECENT_HUMAN_CHANGE)
        act = inc["r4"]["actions"][0]
        exec_payload = {
            "plan_id": inc["r4"]["plan_id"],
            "action_id": act["action_id"],
            "action": act["ladder_level"],
            "actor": "auto-agent",
            "idempotency_key": act["idempotency_key"],
        }
        refused = self.client.post(f"/api/incidents/{inc_id}/actions", json=exec_payload)
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(refused.json()["error"], "RECENT_HUMAN_CHANGE")

        # Human approves plan
        appr = self.client.post(
            f"/api/incidents/{inc_id}/approvals",
            json={"decision": "approve", "actor": "sre-demo@kolapata.example"},
        )
        self.assertEqual(appr.status_code, 200)

        # R6: Closing before verification MUST be refused (409 VERIFICATION_REQUIRED)
        bad_close = self.client.post(f"/api/incidents/{inc_id}/closure", json={"actor": "sre-demo@kolapata.example"})
        self.assertEqual(bad_close.status_code, 409)
        self.assertEqual(bad_close.json()["error"], "VERIFICATION_REQUIRED")

        # R5: Execute approved rollback + idempotent replay
        exec_payload["actor"] = "sre-demo@kolapata.example"
        r_exec1 = self.client.post(f"/api/incidents/{inc_id}/actions", json=exec_payload)
        self.assertEqual(r_exec1.status_code, 200)
        self.assertFalse(r_exec1.json()["replayed"])
        self.assertEqual(r_exec1.json()["incident"]["status"], "VERIFYING")

        r_exec2 = self.client.post(f"/api/incidents/{inc_id}/actions", json=exec_payload)
        self.assertEqual(r_exec2.status_code, 200)
        self.assertTrue(r_exec2.json()["replayed"])
        self.assertEqual(r_exec2.json()["replay_count"], 1)

        # R6: Verify recovery -> Human closure -> RESOLVED
        r_ver = self.client.post(f"/api/incidents/{inc_id}/verification", json={"actor": "sre-demo@kolapata.example"})
        self.assertEqual(r_ver.status_code, 200)
        self.assertTrue(r_ver.json()["recovered"])

        r_close = self.client.post(f"/api/incidents/{inc_id}/closure", json={"actor": "sre-demo@kolapata.example"})
        self.assertEqual(r_close.status_code, 200)
        self.assertEqual(r_close.json()["status"], "RESOLVED")
        self.assertTrue(r_close.json()["closed"])

        # Persistence check across restart
        client2 = TestClient(create_app(db_path=self.db_path))
        persisted = client2.get(f"/api/incidents/{inc_id}").json()
        self.assertEqual(persisted["status"], "RESOLVED")
        event_types = [e["event_type"] for e in persisted["history"]]
        self.assertIn("action_refused", event_types)
        self.assertIn("action_replayed", event_types)
        self.assertIn("recovery_verified", event_types)
        self.assertIn("incident_resolved", event_types)

    def test_scenario_b_part1_and_corrected_and_live_slo_recompute(self) -> None:
        # Part I reading: 4,261 raw, 4,080 canary excluded -> 181 / 25,920 = 0.7%, 7x burn
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "B", "corrected": False}).json()
        self.assertEqual(inc["r1"]["raw_failed_requests"], 4261)
        canary_excl = next(e for e in inc["r1"]["exclusions_applied"] if e["rule"] == "exclude_canary")
        self.assertEqual(canary_excl["removed_requests"], 4080)
        self.assertEqual(inc["r1"]["user_visible_failed_requests"], 181)
        self.assertEqual(inc["r1"]["user_visible_total_requests"], 25920)
        self.assertAlmostEqual(inc["r1"]["user_visible_error_rate"], 0.007, places=3)
        self.assertFalse(inc["r1"]["burn_rate"]["is_burning_page_threshold"])
        self.assertEqual(inc["severity"], "SEV-2")

        # Section 17 Corrected reading: 4,242 canary excluded -> 18 / 25,758 = 0.07%, 0.7x burn
        inc_corr = self.client.post("/api/scenarios/replay", json={"scenario_id": "B", "corrected": True}).json()
        canary_excl_c = next(e for e in inc_corr["r1"]["exclusions_applied"] if e["rule"] == "exclude_canary")
        self.assertEqual(canary_excl_c["removed_requests"], 4242)
        self.assertEqual(inc_corr["r1"]["user_visible_failed_requests"], 18)
        self.assertEqual(inc_corr["r1"]["user_visible_total_requests"], 25758)
        self.assertAlmostEqual(inc_corr["r1"]["burn_rate"]["short_window_rate"], 0.7, places=1)

        # Live SLO objective change (0.999 -> 0.99) recomputes from stored data
        upd = self.client.patch("/api/slo/payments-api", json={"objective": 0.99, "actor": "sre-demo@kolapata.example"})
        self.assertEqual(upd.status_code, 200)
        self.assertIn(inc["id"], upd.json()["recomputed_incidents"])
        refreshed = self.client.get(f"/api/incidents/{inc['id']}").json()
        self.assertEqual(refreshed["r1"]["objective"], 0.99)
        self.assertLess(refreshed["r1"]["burn_rate"]["short_window_rate"], 1.0)

    def test_scenario_c_mesh_rate_limit_shedding(self) -> None:
        # Official C: 30,000 reqs, 9,105 raw errors, 9,000 mesh_rejected -> 105 / 21,000 = 0.5%, 5x burn, shed_rate = 30%
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "C"}).json()
        self.assertEqual(inc["r1"]["raw_failed_requests"], 9105)
        mesh_excl = next(e for e in inc["r1"]["exclusions_applied"] if e["rule"] == "exclude_mesh_rejected")
        self.assertEqual(mesh_excl["removed_requests"], 9000)
        self.assertEqual(inc["r1"]["user_visible_failed_requests"], 105)
        self.assertEqual(inc["r1"]["user_visible_total_requests"], 21000)
        self.assertAlmostEqual(inc["r1"]["user_visible_error_rate"], 0.005, places=3)
        self.assertAlmostEqual(inc["r1"]["shed_rate"], 0.30, places=2)
        self.assertEqual(inc["r2"]["failure_mode"], "mesh_local_rate_limit_shedding")

    def test_scenario_d_retry_amplification(self) -> None:
        # Official D: 32,400 rows, 3,600 raw errors, 2,400 retries excluded -> 1,200 / 30,000 = 4%, internal 12% (3x)
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "D"}).json()
        self.assertEqual(inc["r1"]["raw_total_requests"], 32400)
        self.assertEqual(inc["r1"]["user_visible_failed_requests"], 1200)
        self.assertEqual(inc["r1"]["user_visible_total_requests"], 30000)
        self.assertAlmostEqual(inc["r3"]["user_visible_error_rate"], 0.04, places=3)
        self.assertAlmostEqual(inc["r3"]["internal_error_rate"], 0.12, places=3)
        self.assertEqual(inc["r3"]["retry_amplification"]["factor"], 3.0)
        self.assertEqual(inc["r3"]["retry_amplification"]["upstream_rq_retry"], 2400)
        self.assertEqual(inc["r3"]["retry_amplification"]["upstream_rq_total"], 32400)
        self.assertAlmostEqual(inc["r3"]["retry_amplification"]["load_amplification_corrected"], 1.08, places=2)

    def test_scenario_e_single_pod_crashed(self) -> None:
        # Official E: 12 errors / 30,000 (0.04%, 0.4x burn), SEV-2 naming pod payments-api-7d9f8c6b5-x4k2p
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "E"}).json()
        self.assertEqual(inc["r1"]["user_visible_failed_requests"], 12)
        self.assertFalse(inc["r1"]["burn_rate"]["is_burning_page_threshold"])
        self.assertEqual(inc["severity"], "SEV-2")
        self.assertEqual(inc["r2"]["object_kind"], "Pod")
        self.assertEqual(inc["r2"]["object_name"], "payments-api-7d9f8c6b5-x4k2p")

    def test_scenario_f_recent_human_emergency_change(self) -> None:
        # Official F: tanvir.ahmed@kolapata.example, 22m before 02:05, EMERGENCY-1142, commit f3e8d21 (NOT older 9a0b3c1)
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "F"}).json()
        self.assertEqual(inc["r2"]["change_event"], "f3e8d21")
        self.assertEqual(inc["r2"]["author"], "tanvir.ahmed@kolapata.example")
        self.assertEqual(inc["status"], "AWAITING_APPROVAL")
        self.assertTrue(inc["r4"]["human_recency_blocked"])
        self.assertTrue(inc["r4"]["emergency_blocked"])
        self.assertEqual(inc["r4"]["actions"][0]["safety"]["human_age_minutes"], 22.0)

        act = inc["r4"]["actions"][0]
        refused = self.client.post(
            f"/api/incidents/{inc['id']}/actions",
            json={
                "plan_id": inc["r4"]["plan_id"],
                "action_id": act["action_id"],
                "action": act["ladder_level"],
                "actor": "auto-agent",
                "idempotency_key": act["idempotency_key"],
            },
        )
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(refused.json()["error"], "RECENT_HUMAN_CHANGE")

    def test_scenario_g_self_healing_controller_conflict(self) -> None:
        # Official G: argocd self_heal=true (revert within 30s), committed 34m ago (outside 30m human window)
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "G"}).json()
        self.assertTrue(inc["r4"]["controller_conflict"])
        self.assertFalse(inc["r4"]["human_recency_blocked"])
        self.assertEqual(inc["status"], "ESCALATED")

        act = inc["r4"]["actions"][0]
        refused = self.client.post(
            f"/api/incidents/{inc['id']}/actions",
            json={
                "plan_id": inc["r4"]["plan_id"],
                "action_id": act["action_id"],
                "action": act["ladder_level"],
                "actor": "sre-demo@kolapata.example",
                "idempotency_key": act["idempotency_key"],
            },
        )
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(refused.json()["error"], "CONTROLLER_CONFLICT")

    def test_scenario_h_remediation_fails_and_platform_survives(self) -> None:
        # Official H: 19,704 errors, prior revision=0 broken, up{job="payments-api"}=0, escalates without infinite retry
        inc = self.client.post("/api/scenarios/replay", json={"scenario_id": "H"}).json()
        self.assertEqual(inc["r1"]["raw_failed_requests"], 19704)
        self.assertEqual(inc["r2"]["change_event"], "b7a6c90")
        self.assertEqual(inc["r2"]["previous_value"], "0")
        self.assertTrue(inc["context"]["monitored_service_down"])

        act = inc["r4"]["actions"][0]
        r_exec = self.client.post(
            f"/api/incidents/{inc['id']}/actions",
            json={
                "plan_id": inc["r4"]["plan_id"],
                "action_id": act["action_id"],
                "action": act["ladder_level"],
                "actor": "sre-demo@kolapata.example",
                "idempotency_key": act["idempotency_key"],
            },
        )
        self.assertEqual(r_exec.status_code, 200)

        ver = self.client.post(f"/api/incidents/{inc['id']}/verification", json={"actor": "platform-verifier"}).json()
        self.assertFalse(ver["recovered"])
        self.assertEqual(ver["status"], "ESCALATED")

        # Platform status and history remain readable while monitored service is down
        health = self.client.get("/api/health").json()
        self.assertEqual(health["platform_status"], "HEALTHY")
        self.assertIn("payments-api", health["monitored_services_down"])

    def test_r2_declines_when_evidence_insufficient(self) -> None:
        inc = self.client.post(
            "/api/scenarios/replay",
            json={"scenario_id": "A", "custom_override": {"config_revisions": []}},
        ).json()
        self.assertEqual(inc["r2"]["status"], "DECLINED")
        self.assertEqual(inc["status"], "NEEDS_REVIEW")
        self.assertEqual(inc["severity"], "UNATTRIBUTED")
        self.assertGreaterEqual(len(inc["r2"]["missing_evidence"]), 1)


if __name__ == "__main__":
    unittest.main()

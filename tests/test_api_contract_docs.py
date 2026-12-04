"""
API Contract Tests (docs/API.md & Sections 11-12):
- All 14 endpoints accessible at root paths and /api prefix
- Strict validation order: field presence & type (422) BEFORE ID resolution (404)
- Idempotency check (200 replay) BEFORE state preconditions (409)
- Distinct actionable 409 errors: APPROVAL_REQUIRED, RECENT_HUMAN_CHANGE,
  CONTROLLER_CONFLICT, INVALID_STATE_TRANSITION, VERIFICATION_REQUIRED
- RBAC 403 PERMISSION_DENIED
- Unknown IDs preserved verbatim and routed to NEEDS_REVIEW (never substituted)
"""
from __future__ import annotations

import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from chabagan.adapters.http import create_hexagonal_app
from chabagan.bootstrap import build_incident_command


ROOT = Path(__file__).resolve().parents[1]


class TestApiContractDocs(unittest.TestCase):
    def setUp(self) -> None:
        cmd = build_incident_command(root_dir=ROOT)
        self.app = create_hexagonal_app(command=cmd)
        self.client = TestClient(self.app)

    def tearDown(self) -> None:
        pass

    def _replay(self, scenario_id: str, corrected: bool = True) -> dict:
        r = self.client.post(
            "/scenarios/replay",
            json={"scenario_id": scenario_id, "actor": "sre-demo@kolapata.example", "corrected": corrected},
        )
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_all_read_endpoints_root_and_api_prefix(self) -> None:
        # 1. GET /services (root & /api)
        r_svc = self.client.get("/services")
        self.assertEqual(r_svc.status_code, 200)
        self.assertIn("services", r_svc.json())
        self.assertEqual(self.client.get("/api/services").status_code, 200)

        # 2. GET /slo
        r_slo = self.client.get("/slo")
        self.assertEqual(r_slo.status_code, 200)
        self.assertIn("slo_defaults", r_slo.json())

        # 3. GET /observations
        r_obs = self.client.get("/observations", params={"scenario_id": "A", "corrected": True, "limit": 5})
        self.assertEqual(r_obs.status_code, 200)
        self.assertEqual(r_obs.json()["scenario_id"], "A")
        self.assertGreater(r_obs.json()["request_observations_total"], 0)
        self.assertLessEqual(len(r_obs.json()["sample_request_rows"]), 5)

        # 13. GET /revisions
        r_rev = self.client.get("/revisions", params={"scenario_id": "A"})
        self.assertEqual(r_rev.status_code, 200)
        self.assertGreater(r_rev.json()["count"], 0)

        # 4 & 5 & 14. Incidents + History
        inc = self._replay("A")
        inc_id = inc["id"]

        r_list = self.client.get("/incidents")
        self.assertEqual(r_list.status_code, 200)
        self.assertEqual(len(r_list.json()["incidents"]), 1)

        r_one = self.client.get(f"/incidents/{inc_id}")
        self.assertEqual(r_one.status_code, 200)
        self.assertEqual(r_one.json()["id"], inc_id)

        r_hist = self.client.get(f"/history/{inc_id}")
        self.assertEqual(r_hist.status_code, 200)
        self.assertEqual(r_hist.json()["entity_id"], inc_id)
        self.assertGreaterEqual(len(r_hist.json()["events"]), 1)

        # PATCH /slo/{service} recomputes stored incidents without re-ingestion
        r_patch_slo = self.client.patch(
            "/slo/payments-api",
            json={"objective": 0.99, "actor": "sre-demo@kolapata.example"},
        )
        self.assertEqual(r_patch_slo.status_code, 200, r_patch_slo.text)
        self.assertIn(inc_id, r_patch_slo.json()["recomputed_incidents"])
        updated = self.client.get(f"/incidents/{inc_id}").json()
        self.assertAlmostEqual(updated["r1"]["objective"], 0.99)

    def test_field_type_validation_runs_before_id_resolution(self) -> None:
        # Wrong type for idempotency_key on a NON-EXISTENT incident -> MUST be 422 INVALID_INPUT, NOT 404!
        r1 = self.client.post(
            "/incidents/DOES-NOT-EXIST-999/actions",
            json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": 12345},
        )
        self.assertEqual(r1.status_code, 422, r1.text)
        body1 = r1.json()
        self.assertEqual(body1["error"], "INVALID_INPUT")
        self.assertIn("message", body1)
        self.assertIn("detail", body1)

        # Empty string for idempotency_key on a NON-EXISTENT incident -> MUST be 422 INVALID_INPUT, NOT 404!
        r2 = self.client.post(
            "/incidents/DOES-NOT-EXIST-999/actions",
            json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "   "},
        )
        self.assertEqual(r2.status_code, 422, r2.text)
        self.assertEqual(r2.json()["error"], "INVALID_INPUT")

        # Invalid objective out-of-range on NON-EXISTENT service -> 422 INVALID_INPUT, NOT 404!
        r3 = self.client.patch(
            "/slo/nonexistent-service",
            json={"objective": 1.5, "actor": "sre-demo@kolapata.example"},
        )
        self.assertEqual(r3.status_code, 422, r3.text)
        self.assertEqual(r3.json()["error"], "INVALID_INPUT")

        # Wrong type for recovered on NON-EXISTENT incident -> 422 INVALID_INPUT, NOT 404!
        r4 = self.client.post(
            "/incidents/DOES-NOT-EXIST-999/verification",
            json={"actor": "sre-demo@kolapata.example", "recovered": "yes"},
        )
        self.assertEqual(r4.status_code, 422, r4.text)
        self.assertEqual(r4.json()["error"], "INVALID_INPUT")

        # Invalid decision value on NON-EXISTENT incident -> 422 INVALID_INPUT, NOT 404!
        r5 = self.client.post(
            "/incidents/DOES-NOT-EXIST-999/approvals",
            json={"decision": "rubber-stamp", "actor": "sre-demo@kolapata.example"},
        )
        self.assertEqual(r5.status_code, 422, r5.text)
        self.assertEqual(r5.json()["error"], "INVALID_INPUT")

    def test_idempotency_checked_before_state_preconditions_and_full_lifecycle(self) -> None:
        inc = self._replay("A")
        inc_id = inc["id"]
        plan_id = inc["plan"]["plan_id"]

        # Approve
        r_app = self.client.post(
            f"/incidents/{inc_id}/approvals",
            json={"decision": "approve", "actor": "sre-demo@kolapata.example", "note": "Approved rollback"},
        )
        self.assertEqual(r_app.status_code, 200, r_app.text)

        # Execute with idempotency key
        r_exec = self.client.post(
            f"/incidents/{inc_id}/actions",
            json={
                "plan_id": plan_id,
                "action_id": "ACT-1",
                "actor": "sre-demo@kolapata.example",
                "idempotency_key": "idem-key-lifecycle-1",
            },
        )
        self.assertEqual(r_exec.status_code, 200, r_exec.text)
        self.assertFalse(r_exec.json()["replayed"])
        self.assertEqual(r_exec.json()["incident"]["status"], "VERIFYING")

        # Closure BEFORE verification -> 409 VERIFICATION_REQUIRED
        r_premature_close = self.client.post(
            f"/incidents/{inc_id}/closure",
            json={"actor": "sre-demo@kolapata.example"},
        )
        self.assertEqual(r_premature_close.status_code, 409, r_premature_close.text)
        self.assertEqual(r_premature_close.json()["error"], "VERIFICATION_REQUIRED")

        # Verify recovery
        r_ver = self.client.post(
            f"/incidents/{inc_id}/verification",
            json={"actor": "sre-demo@kolapata.example", "recovered": True, "reason": "Burn rate back to 0.0x"},
        )
        self.assertEqual(r_ver.status_code, 200, r_ver.text)
        self.assertTrue(r_ver.json()["verified"])

        # Close to RESOLVED
        r_close = self.client.post(
            f"/incidents/{inc_id}/closure",
            json={"actor": "sre-demo@kolapata.example", "note": "Confirmed stable"},
        )
        self.assertEqual(r_close.status_code, 200, r_close.text)
        self.assertEqual(r_close.json()["status"], "RESOLVED")

        # Replay SAME idempotency_key on RESOLVED incident -> MUST return 200 replayed=True (BEFORE state check!)
        r_replay = self.client.post(
            f"/incidents/{inc_id}/actions",
            json={
                "plan_id": plan_id,
                "action_id": "ACT-1",
                "actor": "sre-demo@kolapata.example",
                "idempotency_key": "idem-key-lifecycle-1",
            },
        )
        self.assertEqual(r_replay.status_code, 200, r_replay.text)
        self.assertTrue(r_replay.json()["replayed"])
        event_types = [e["event_type"] for e in r_replay.json()["incident"]["history"]]
        self.assertIn("action_replayed", event_types)

        # Send a NEW idempotency_key on the RESOLVED incident -> MUST fail with 409 INVALID_STATE_TRANSITION
        r_new_on_resolved = self.client.post(
            f"/incidents/{inc_id}/actions",
            json={
                "plan_id": plan_id,
                "action_id": "ACT-1",
                "actor": "sre-demo@kolapata.example",
                "idempotency_key": "idem-key-lifecycle-NEW",
            },
        )
        self.assertEqual(r_new_on_resolved.status_code, 409, r_new_on_resolved.text)
        self.assertEqual(r_new_on_resolved.json()["error"], "INVALID_STATE_TRANSITION")

    def test_distinct_actionable_409_and_403_errors(self) -> None:
        # 1. Missing approval -> 409 APPROVAL_REQUIRED (Scenario B has ci-bot@kolapata.example, non-human)
        inc_b = self._replay("B")
        r_b = self.client.post(
            f"/incidents/{inc_b['id']}/actions",
            json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "b-no-app"},
        )
        self.assertEqual(r_b.status_code, 409, r_b.text)
        self.assertEqual(r_b.json()["error"], "APPROVAL_REQUIRED")
        self.assertIn("Approver roles", r_b.json()["detail"])

        # 2. Recent human ownership -> 409 RECENT_HUMAN_CHANGE (Scenario F: tanvir.ahmed, 22m, EMERGENCY-1142)
        inc_f = self._replay("F")
        r_f = self.client.post(
            f"/incidents/{inc_f['id']}/actions",
            json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "f-recent-human"},
        )
        self.assertEqual(r_f.status_code, 409, r_f.text)
        self.assertEqual(r_f.json()["error"], "RECENT_HUMAN_CHANGE")
        self.assertIn("tanvir.ahmed", r_f.json()["message"])

        # 3. Self-healing controller conflict -> 409 CONTROLLER_CONFLICT (Scenario G: argocd self_heal=true)
        inc_g = self._replay("G")
        r_g = self.client.post(
            f"/incidents/{inc_g['id']}/actions",
            json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "g-self-heal"},
        )
        self.assertEqual(r_g.status_code, 409, r_g.text)
        self.assertEqual(r_g.json()["error"], "CONTROLLER_CONFLICT")

        # 4. Invalid lifecycle transition -> 409 INVALID_STATE_TRANSITION (verify while AWAITING_APPROVAL)
        r_ver_bad = self.client.post(
            f"/incidents/{inc_b['id']}/verification",
            json={"actor": "sre-demo@kolapata.example", "recovered": True},
        )
        self.assertEqual(r_ver_bad.status_code, 409, r_ver_bad.text)
        self.assertEqual(r_ver_bad.json()["error"], "INVALID_STATE_TRANSITION")

        # 5. RBAC -> 403 PERMISSION_DENIED (service-owner cannot execute)
        r_perm = self.client.post(
            f"/incidents/{inc_b['id']}/actions",
            json={"action_id": "ACT-1", "actor": "service-owner@kolapata.example", "idempotency_key": "b-rbac"},
        )
        self.assertEqual(r_perm.status_code, 403, r_perm.text)
        self.assertEqual(r_perm.json()["error"], "PERMISSION_DENIED")
        self.assertIn("execute", r_perm.json()["detail"])

    def test_unknown_ids_remain_unknown_and_enter_review_never_substituted(self) -> None:
        # Direct 404s for unknown resources
        self.assertEqual(self.client.get("/incidents/INC-999").status_code, 404)
        self.assertEqual(self.client.get("/incidents/INC-999").json()["error"], "INCIDENT_NOT_FOUND")

        r_bad_svc = self.client.patch("/slo/ghost-unknown-service", json={"objective": 0.99})
        self.assertEqual(r_bad_svc.status_code, 404)
        self.assertEqual(r_bad_svc.json()["error"], "UNKNOWN_SERVICE")

        r_bad_hist = self.client.get("/history/NO-SUCH-ENTITY")
        self.assertEqual(r_bad_hist.status_code, 404)
        self.assertEqual(r_bad_hist.json()["error"], "ENTITY_NOT_FOUND")

        # Unknown plan_id / action_id -> 404
        inc = self._replay("A")
        inc_id = inc["id"]
        r_bad_plan = self.client.post(
            f"/incidents/{inc_id}/actions",
            json={"plan_id": "PLAN-UNKNOWN", "action_id": "ACT-1", "idempotency_key": "k-bad-plan"},
        )
        self.assertEqual(r_bad_plan.status_code, 404)
        self.assertEqual(r_bad_plan.json()["error"], "PLAN_NOT_FOUND")

        r_bad_act = self.client.post(
            f"/incidents/{inc_id}/actions",
            json={"action_id": "ACT-999", "idempotency_key": "k-bad-act"},
        )
        self.assertEqual(r_bad_act.status_code, 404)
        self.assertEqual(r_bad_act.json()["error"], "ACTION_NOT_FOUND")

        # Unknown attribution object_name -> preserved verbatim, NEVER substituted, enters NEEDS_REVIEW
        r_attr = self.client.post(
            f"/incidents/{inc_id}/attribution",
            json={
                "actor": "sre-demo@kolapata.example",
                "object_kind": "DestinationRule",
                "object_name": "ghost-unknown-svc",
                "field": "trafficPolicy.connectionPool.tcp.maxConnections",
                "previous_value": "100",
                "current_value": "2",
                "change_event": "CFG-999",
            },
        )
        self.assertEqual(r_attr.status_code, 200, r_attr.text)
        body = r_attr.json()
        self.assertEqual(body["status"], "NEEDS_REVIEW")
        self.assertEqual(body["r2"]["object_name"], "ghost-unknown-svc")
        self.assertIn("ghost-unknown-svc", body["unknown_identifiers"])
        self.assertIn("unknown_identifier_flagged", [e["event_type"] for e in body["history"]])

        # Unknown plan target -> preserved verbatim and enters NEEDS_REVIEW
        r_plan_unk = self.client.post(
            f"/incidents/{inc_id}/plans",
            json={"actor": "sre-demo@kolapata.example", "ladder_level": "roll_back", "target": "DestinationRule/phantom-mesh-obj"},
        )
        self.assertEqual(r_plan_unk.status_code, 200, r_plan_unk.text)
        self.assertEqual(r_plan_unk.json()["status"], "NEEDS_REVIEW")
        self.assertIn("phantom-mesh-obj", r_plan_unk.json()["unknown_identifiers"])

        # Unknown action target -> 404 UNKNOWN_TARGET and moves incident to NEEDS_REVIEW
        r_act_unk = self.client.post(
            f"/incidents/{inc_id}/actions",
            json={
                "action_id": "ACT-1",
                "target": "DestinationRule/never-substitute-me",
                "actor": "sre-demo@kolapata.example",
                "idempotency_key": "k-unk-target",
            },
        )
        self.assertEqual(r_act_unk.status_code, 404, r_act_unk.text)
        self.assertEqual(r_act_unk.json()["error"], "UNKNOWN_TARGET")
        refreshed = self.client.get(f"/incidents/{inc_id}").json()
        self.assertEqual(refreshed["status"], "NEEDS_REVIEW")
        self.assertIn("never-substitute-me", refreshed["unknown_identifiers"])

    def test_patch_incident_plans_and_failed_verification_loop(self) -> None:
        inc = self._replay("A")
        inc_id = inc["id"]

        # PATCH severity
        r_patch = self.client.patch(
            f"/incidents/{inc_id}",
            json={"severity": "SEV-2", "reason": "Scoped to single route", "actor": "sre-demo@kolapata.example"},
        )
        self.assertEqual(r_patch.status_code, 200, r_patch.text)
        self.assertEqual(r_patch.json()["severity"], "SEV-2")

        # Create plan with valid ladder level
        r_plan = self.client.post(
            f"/incidents/{inc_id}/plans",
            json={"actor": "sre-demo@kolapata.example", "ladder_level": "roll_back"},
        )
        self.assertEqual(r_plan.status_code, 200, r_plan.text)
        self.assertIn("plan_proposed", [e["event_type"] for e in r_plan.json()["history"]])

        # Approve -> Execute -> Verification FAILED -> returns to PLANNING with verification_failed
        self.assertEqual(
            self.client.post(
                f"/incidents/{inc_id}/approvals",
                json={"decision": "approve", "actor": "sre-demo@kolapata.example"},
            ).status_code,
            200,
        )
        self.assertEqual(
            self.client.post(
                f"/incidents/{inc_id}/actions",
                json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "k-ver-fail"},
            ).status_code,
            200,
        )
        r_vf = self.client.post(
            f"/incidents/{inc_id}/verification",
            json={"actor": "sre-demo@kolapata.example", "recovered": False, "reason": "Burn rate remained elevated"},
        )
        self.assertEqual(r_vf.status_code, 200, r_vf.text)
        self.assertEqual(r_vf.json()["status"], "PLANNING")
        self.assertFalse(r_vf.json()["verified"])
        self.assertIn("verification_failed", [e["event_type"] for e in r_vf.json()["history"]])


if __name__ == "__main__":
    unittest.main()

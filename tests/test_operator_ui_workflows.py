"""
End-to-end tests for the Interactive Operator UI backend workflows, seeded demo roles RBAC,
persisted Before -> After correction diffs, controls (autonomy + kill switch), human takeover,
exact-action approval, and frontend TypeScript/API route integrity.
"""
from __future__ import annotations

import pathlib
import re
import unittest

from fastapi.testclient import TestClient

from chabagan.adapters.http import create_hexagonal_app
from chabagan.bootstrap import build_incident_command

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
FRONTEND_SRC = REPO_ROOT / "frontend" / "src"


class TestOperatorUIWorkflows(unittest.TestCase):
    def setUp(self) -> None:
        self.cmd = build_incident_command()
        self.app = create_hexagonal_app(self.cmd)
        self.client = TestClient(self.app)

    def test_all_four_seeded_demo_roles_and_rbac_permissions(self) -> None:
        svc_res = self.client.get("/api/services")
        self.assertEqual(svc_res.status_code, 200)
        roles = svc_res.json()["demo_roles"]
        role_ids = {r["id"] for r in roles}
        self.assertEqual(role_ids, {"sre-oncall", "platform-eng", "service-owner", "eng-manager"})

        # Replay Scenario A as SRE
        inc = self.client.post(
            "/api/scenarios/replay",
            json={"scenario_id": "A", "corrected": True, "actor": "sre-demo@kolapata.example"},
        ).json()
        inc_id = inc["id"]

        # Service owner CAN attribute & approve, but gets 403 on edit_slo, execute, close
        r_attr = self.client.post(
            f"/api/incidents/{inc_id}/attribution",
            json={
                "actor": "service-owner@kolapata.example",
                "mode": "confirm",
                "object_kind": "DestinationRule",
                "object_name": "ledger-service",
                "field": "trafficPolicy.connectionPool.http.http1MaxPendingRequests",
                "previous_value": "1024",
                "current_value": "10",
                "change_event": "a41f9c2",
            },
        )
        self.assertEqual(r_attr.status_code, 200)

        r_slo_denied = self.client.patch(
            "/api/slo/payments-api",
            json={"objective": 0.995, "actor": "service-owner@kolapata.example"},
        )
        self.assertEqual(r_slo_denied.status_code, 403)
        self.assertEqual(r_slo_denied.json()["error"], "PERMISSION_DENIED")

        r_exec_denied = self.client.post(
            f"/api/incidents/{inc_id}/actions",
            json={
                "action_id": "ACT-1",
                "actor": "service-owner@kolapata.example",
                "idempotency_key": "so-exec-1",
            },
        )
        self.assertEqual(r_exec_denied.status_code, 403)

        # Engineering manager gets 403 on attribute & execute, but CAN approve and lower autonomy
        r_mgr_attr = self.client.post(
            f"/api/incidents/{inc_id}/attribution",
            json={
                "actor": "manager-demo@kolapata.example",
                "decline": True,
            },
        )
        self.assertEqual(r_mgr_attr.status_code, 403)

        r_mgr_approve = self.client.post(
            f"/api/incidents/{inc_id}/approvals",
            json={
                "decision": "approve",
                "actor": "manager-demo@kolapata.example",
                "plan_id": inc["plan"]["plan_id"],
                "action_id": "ACT-1",
            },
        )
        self.assertEqual(r_mgr_approve.status_code, 200)

        # Manager CAN lower autonomy (defensive) but gets 403 trying to raise autonomy
        r_mgr_lower = self.client.post(
            "/api/controls",
            json={"autonomy_level": "L1", "actor": "manager-demo@kolapata.example", "reason": "Defensive hold"},
        )
        self.assertEqual(r_mgr_lower.status_code, 200)
        self.assertEqual(r_mgr_lower.json()["autonomy_level"], "L1")

        r_mgr_raise = self.client.post(
            "/api/controls",
            json={"autonomy_level": "L3", "actor": "manager-demo@kolapata.example", "reason": "Try raise"},
        )
        self.assertEqual(r_mgr_raise.status_code, 403)

        # Bot/model actor strictly forbidden from changing controls or taking over
        r_bot_ctrl = self.client.post(
            "/api/controls",
            json={"autonomy_level": "L3", "actor": "auto-agent", "reason": "Self-escalate"},
        )
        self.assertEqual(r_bot_ctrl.status_code, 403)
        self.assertEqual(r_bot_ctrl.json()["error"], "HUMAN_REQUIRED")

        r_bot_takeover = self.client.post(
            f"/api/incidents/{inc_id}/takeover",
            json={"actor": "bot@kolapata.example"},
        )
        self.assertEqual(r_bot_takeover.status_code, 403)

    def test_incident_payload_contains_all_required_operator_ui_views(self) -> None:
        inc = self.client.post(
            "/api/scenarios/replay",
            json={"scenario_id": "A", "corrected": True, "actor": "sre-demo@kolapata.example"},
        ).json()
        inc_id = inc["id"]

        # 1. SLO & exclusions + BOTH burn windows
        self.assertIn("slo_summary", inc)
        burn = inc["slo_summary"]["burn_rate"]
        self.assertEqual(len(burn["tiers"]), 4)
        self.assertAlmostEqual(burn["short_window_rate"], 142.0, places=1)
        self.assertAlmostEqual(burn["clean_prior_55m_1h_rate"], 11.83, places=1)
        self.assertEqual(len(inc["slo_summary"]["exclusions_applied"]), 3)

        # 2. Data gaps & pipeline health
        self.assertIn("data_gaps", inc)
        self.assertIn("pipeline_health", inc)

        # 3. Blast radius
        r3 = inc["r3_blast_radius"]
        self.assertIn("affected_edge_journeys", r3)
        self.assertIn("retry_amplification", r3)
        self.assertFalse(r3["severity_used_raw_log_count"])

        # 4. Evidence links & queries
        r9 = inc["r9_correlation"]
        self.assertGreater(len(r9["claims"]), 0)
        first_ev = r9["claims"][0]["supporting_evidence"][0]
        self.assertIn("evidence_id", first_ev)
        self.assertIn("query_or_source", first_ev)
        self.assertIn("mermaid", r9["evidence_graph"])

        # 5. Ranked attribution with ruled-out alternatives
        r10 = inc["r10_attribution"]
        self.assertGreater(len(r10["ranked_candidates"]), 0)
        self.assertGreater(len(r10["ruled_out_candidates"]), 0)

        # 6. Recovery ladder & 8-guard safety reasons
        lad = self.client.get("/api/recovery-ladder").json()
        self.assertEqual(len(lad["ladder"]), 7)
        self.assertEqual(len(lad["guard_order"]), 8)

        safety = self.client.get(
            f"/api/incidents/{inc_id}/safety-check?execution_mode=out_of_band&ladder_level=roll_back"
        ).json()
        self.assertGreaterEqual(len(safety["safety_chain"]["trace"]), 1)

        # 7. AI trajectory & Audit timeline
        traj = self.client.post(
            f"/api/incidents/{inc_id}/agent/run",
            json={"actor": "sre-demo@kolapata.example", "dry_run": True},
        ).json()
        self.assertGreater(traj["total_steps"], 0)
        self.assertTrue(traj["autonomy_unchanged"])

        refreshed = self.client.get(f"/api/incidents/{inc_id}").json()
        self.assertGreater(len(refreshed["history"]), 0)
        self.assertIn("+06:00", refreshed["history"][0]["timestamp_bst"])

        # 8. Scenario P exposes data gaps & abstention missing evidence
        inc_p = self.client.post(
            "/api/scenarios/replay",
            json={"scenario_id": "P", "corrected": True, "actor": "sre-demo@kolapata.example"},
        ).json()
        self.assertTrue(inc_p["r10_attribution"]["abstained"])
        self.assertGreater(len(inc_p["data_gaps"]), 0)

    def test_human_corrections_persisted_with_before_after_diffs_and_controls(self) -> None:
        inc = self.client.post(
            "/api/scenarios/replay",
            json={"scenario_id": "A", "corrected": True, "actor": "platform-demo@kolapata.example"},
        ).json()
        inc_id = inc["id"]

        # 1. Correct attribution & verify Before -> After persisted diff
        r_corr = self.client.post(
            f"/api/incidents/{inc_id}/attribution",
            json={
                "actor": "platform-demo@kolapata.example",
                "mode": "correct",
                "reason": "Pinpoint http1MaxPendingRequests field specifically",
                "object_kind": "DestinationRule",
                "object_name": "ledger-service",
                "field": "trafficPolicy.connectionPool.http.http1MaxPendingRequests",
                "previous_value": "1024",
                "current_value": "10",
                "change_event": "a41f9c2",
                "ruled_out": ["CFG-009"],
            },
        )
        self.assertEqual(r_corr.status_code, 200)
        inc_after_attr = r_corr.json()
        self.assertEqual(inc_after_attr["human_decision_state"], "ATTRIBUTION_CORRECTED")
        attr_corrs = [c for c in inc_after_attr["corrections"] if c["entity"] == "attribution"]
        self.assertEqual(len(attr_corrs), 1)
        self.assertGreater(len(attr_corrs[0]["changed_fields"]), 0)

        # 2. Reject plan, then edit plan with custom to_value -> verify both diffs persisted
        r_rej = self.client.patch(
            f"/api/incidents/{inc_id}/plans",
            json={"actor": "platform-demo@kolapata.example", "reject": True, "note": "Need narrower field scope"},
        )
        self.assertEqual(r_rej.status_code, 200)
        self.assertEqual(r_rej.json()["plan"]["status"], "REJECTED")
        self.assertEqual(r_rej.json()["status"], "NEEDS_REVIEW")

        r_edit = self.client.patch(
            f"/api/incidents/{inc_id}/plans",
            json={
                "actor": "platform-demo@kolapata.example",
                "ladder_level": "roll_back",
                "target": "DestinationRule/ledger-service",
                "field": "trafficPolicy.connectionPool.http.http1MaxPendingRequests",
                "to_value": "512",
                "note": "Restore to 512 pending requests safely",
                "reject": False,
            },
        )
        self.assertEqual(r_edit.status_code, 200)
        edited = r_edit.json()
        plan_id = edited["plan"]["plan_id"]
        self.assertEqual(edited["plan"]["actions"][0]["to_value"], "512")
        plan_corrs = [c for c in edited["corrections"] if c["entity"] == "plan"]
        self.assertEqual(len(plan_corrs), 2)

        # 3. Human Take Over
        r_take = self.client.post(
            f"/api/incidents/{inc_id}/takeover",
            json={"actor": "sre-demo@kolapata.example", "note": "SRE taking command"},
        )
        self.assertEqual(r_take.status_code, 200)
        self.assertEqual(r_take.json()["owner"], "sre-demo@kolapata.example")
        self.assertEqual(r_take.json()["taken_over_by"], "sre-demo@kolapata.example")
        self.assertTrue(any(e["event_type"] == "ownership_resumed" for e in r_take.json()["history"]))

        # 4. Approve Exact Action (wrong plan_id -> 404, exact plan_id+action_id -> 200)
        r_bad_app = self.client.post(
            f"/api/incidents/{inc_id}/approvals",
            json={
                "decision": "approve",
                "actor": "sre-demo@kolapata.example",
                "plan_id": "PLAN-WRONG",
                "action_id": "ACT-1",
            },
        )
        self.assertEqual(r_bad_app.status_code, 404)

        r_app = self.client.post(
            f"/api/incidents/{inc_id}/approvals",
            json={
                "decision": "approve",
                "actor": "sre-demo@kolapata.example",
                "plan_id": plan_id,
                "action_id": "ACT-1",
                "note": "Approved exact revert to 512",
            },
        )
        self.assertEqual(r_app.status_code, 200)
        self.assertEqual(r_app.json()["approved_action"]["plan_id"], plan_id)
        self.assertEqual(r_app.json()["approved_action"]["to_value"], "512")

        # 5. Engage Kill Switch -> blocks execution via autonomy_level guard!
        r_ks = self.client.post(
            "/api/controls",
            json={"kill_switch": True, "actor": "sre-demo@kolapata.example", "reason": "Freeze automation"},
        )
        self.assertEqual(r_ks.status_code, 200)
        self.assertTrue(r_ks.json()["kill_switch"])
        self.assertEqual(r_ks.json()["effective_autonomy_level"], "L0")
        self.assertEqual(len(r_ks.json()["control_history"]), 1)

        r_blocked = self.client.post(
            f"/api/incidents/{inc_id}/actions",
            json={
                "plan_id": plan_id,
                "action_id": "ACT-1",
                "actor": "sre-demo@kolapata.example",
                "idempotency_key": "ui-exec-blocked-1",
            },
        )
        self.assertEqual(r_blocked.status_code, 409)
        self.assertIn("autonomy_level", r_blocked.json()["message"])

        # 6. Disengage Kill Switch -> Execute -> Verify -> Human Close
        r_ks_off = self.client.post(
            "/api/controls",
            json={"kill_switch": False, "actor": "sre-demo@kolapata.example", "reason": "Resume approved action"},
        )
        self.assertEqual(r_ks_off.status_code, 200)

        r_exec = self.client.post(
            f"/api/incidents/{inc_id}/actions",
            json={
                "plan_id": plan_id,
                "action_id": "ACT-1",
                "actor": "sre-demo@kolapata.example",
                "idempotency_key": "ui-exec-ok-1",
            },
        )
        self.assertEqual(r_exec.status_code, 200)
        self.assertFalse(r_exec.json()["replayed"])

        r_ver = self.client.post(
            f"/api/incidents/{inc_id}/verification",
            json={
                "actor": "sre-demo@kolapata.example",
                "cause_removed": True,
                "symptom_resolved": True,
                "hold_period_seconds": 300,
                "observed_hold_seconds": 300,
            },
        )
        self.assertEqual(r_ver.status_code, 200)
        self.assertTrue(r_ver.json()["verified"])

        r_close = self.client.post(
            f"/api/incidents/{inc_id}/closure",
            json={"actor": "manager-demo@kolapata.example", "note": "Manager signed off closure"},
        )
        self.assertEqual(r_close.status_code, 200)
        closed = r_close.json()
        self.assertTrue(closed["closed"])
        self.assertEqual(closed["closure_record"]["closed_by"], "manager-demo@kolapata.example")
        self.assertGreaterEqual(len(closed["corrections"]), 5)

    def test_slo_live_recompute_updates_both_burn_windows_and_records_diff(self) -> None:
        inc = self.client.post(
            "/api/scenarios/replay",
            json={"scenario_id": "B", "corrected": True, "actor": "sre-demo@kolapata.example"},
        ).json()
        inc_id = inc["id"]
        old_burn = inc["r1"]["burn_rate"]

        # Disable canary exclusion and relax objective to 0.99
        res = self.client.patch(
            "/api/slo/payments-api",
            json={
                "objective": 0.99,
                "exclusions": {"exclude_canary": False},
                "actor": "sre-demo@kolapata.example",
            },
        )
        self.assertEqual(res.status_code, 200)
        self.assertIn(inc_id, res.json()["recomputed_incidents"])

        updated = self.client.get(f"/api/incidents/{inc_id}").json()
        self.assertNotEqual(updated["r1"]["burn_rate"], old_burn)
        self.assertEqual(updated["slo_summary"]["objective"], 0.99)
        slo_corrs = [c for c in updated["corrections"] if c["entity"] == "slo"]
        self.assertEqual(len(slo_corrs), 1)
        self.assertGreater(len(slo_corrs[0]["changed_fields"]), 0)

    def test_frontend_operator_ui_files_imports_and_api_routes_valid(self) -> None:
        expected_files = [
            FRONTEND_SRC / "main.tsx",
            FRONTEND_SRC / "App.tsx",
            FRONTEND_SRC / "api.ts",
            FRONTEND_SRC / "types.ts",
            FRONTEND_SRC / "styles.css",
            FRONTEND_SRC / "vite-env.d.ts",
            FRONTEND_SRC / "components" / "RoleAndControlBar.tsx",
            FRONTEND_SRC / "components" / "SloAndBurnPanel.tsx",
            FRONTEND_SRC / "components" / "BlastRadiusAndEvidencePanel.tsx",
            FRONTEND_SRC / "components" / "AttributionAndPlanPanel.tsx",
            FRONTEND_SRC / "components" / "ExecutionVerificationAndTimelinePanel.tsx",
        ]
        for path in expected_files:
            self.assertTrue(path.exists(), f"Missing frontend file: {path}")
            content = path.read_text(encoding="utf-8")
            self.assertGreater(len(content.strip()), 0)

            # Check every relative import resolves to a real file
            for m in re.finditer(r'from\s+"(\.[^"]+)"|import\s+"(\.[^"]+)"', content):
                rel = m.group(1) or m.group(2)
                base = (path.parent / rel).resolve()
                candidates = [base, base.with_suffix(".ts"), base.with_suffix(".tsx"), base.with_suffix(".css")]
                self.assertTrue(
                    any(c.exists() for c in candidates),
                    f"Broken relative import '{rel}' in {path}",
                )

        # Verify every /api/... path in frontend/src/api.ts matches a real FastAPI route
        api_src = (FRONTEND_SRC / "api.ts").read_text(encoding="utf-8")
        registered_routes = {getattr(r, "path", "") for r in self.app.routes}
        # Normalize path templates like /api/incidents/${id}/approvals -> regex check
        api_calls = re.findall(r'["`](/api/[^"`?]+)', api_src)
        self.assertGreaterEqual(len(api_calls), 18)
        for raw_path in api_calls:
            stripped = raw_path.replace("${qs}", "")
            norm = re.sub(r"\$\{[^}]+\}", "{param}", stripped)
            matched = any(
                re.sub(r"\{[^}]+\}", "{param}", reg) == norm
                for reg in registered_routes
            )
            self.assertTrue(matched, f"Frontend API path '{raw_path}' does not match any FastAPI route!")


if __name__ == "__main__":
    unittest.main()

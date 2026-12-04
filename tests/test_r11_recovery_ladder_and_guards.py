"""
Tests for R11 Ordered Recovery Ladder & Exact 8-Guard Chain of Responsibility:
- 7 ordered recovery rungs with full idempotency, reversibility, blast radius,
  preconditions, and approval classifications
- Exact 8-guard order: human_recency -> emergency_marker -> self_heal_ownership ->
  sync_window -> idempotency -> blast_radius -> autonomy_level -> approval
- Every refusal names the blocking guard and concrete evidence
- Argo CD (30s event-driven self-heal + backoff + deny sync window) handled separately
  from Flux (10m periodic Kustomization reconciliation)
- Plain git revert refused when a later EMERGENCY commit exists (gitops-revert-conflict)
- HTTP endpoints GET /recovery-ladder & GET /incidents/{id}/safety-check
"""
from __future__ import annotations

import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from chabagan.adapters.http import create_hexagonal_app
from chabagan.adapters.telemetry import FixtureChangeEventAdapter
from chabagan.bootstrap import build_incident_command
from chabagan.domain.models import AutonomyLevel, IdempotencyClass, LadderLevel
from chabagan.domain.recovery_ladder import (
    EXACT_GUARD_ORDER,
    RECOVERY_LADDER_CATALOG,
    SafetyGuardChain,
    SafetyGuardContext,
    build_safety_context_from_scenario,
    get_ordered_recovery_ladder,
)


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "fixtures"


class TestR11RecoveryLadderAndGuards(unittest.TestCase):
    def setUp(self) -> None:
        self.chain = SafetyGuardChain()
        self.fx_c = FixtureChangeEventAdapter(FIXTURES)

    def test_ordered_seven_rung_recovery_ladder_and_classifications(self) -> None:
        ladder = get_ordered_recovery_ladder()
        self.assertEqual(
            [r["ladder_level"] for r in ladder],
            [
                "retry_with_backoff",
                "refresh",
                "circuit_break",
                "fall_back",
                "roll_back",
                "quarantine",
                "escalate_to_human",
            ],
        )
        for idx, rung in enumerate(ladder, start=1):
            self.assertEqual(rung["rank"], idx)
            self.assertIn(rung["idempotency_class"], ("idempotent", "non_idempotent", "irreversible"))
            self.assertIsInstance(rung["reversible"], bool)
            self.assertIn(rung["blast_radius_level"], ("NONE", "LOW", "MEDIUM", "HIGH"))
            self.assertGreater(len(rung["preconditions"]), 0)
            self.assertIn(rung["approval_need"], ("NONE", "AUTO_IF_L3_ELSE_APPROVAL", "HUMAN_APPROVAL"))

    def test_exact_eight_guard_order_and_each_individual_guard_refusal_with_evidence(self) -> None:
        self.assertEqual(
            self.chain.guard_names,
            (
                "human_recency",
                "emergency_marker",
                "self_heal_ownership",
                "sync_window",
                "idempotency",
                "blast_radius",
                "autonomy_level",
                "approval",
            ),
        )
        self.assertEqual(self.chain.guard_names, EXACT_GUARD_ORDER)

        # All 8 pass in exact order when approved & safe
        ok_ctx = SafetyGuardContext(
            action_id="ACT-1",
            ladder_level=LadderLevel.ROLL_BACK,
            target="DestinationRule/ledger-service",
            idempotency_key="idem-ok",
            human_approved=True,
            approved_by="sre-demo@kolapata.example",
        )
        res_ok = self.chain.evaluate(ok_ctx)
        self.assertTrue(res_ok.allowed)
        self.assertEqual(len(res_ok.trace), 8)
        self.assertEqual(tuple(s.guard_name for s in res_ok.trace), EXACT_GUARD_ORDER)

        # 1. human_recency refusal (runs BEFORE emergency_marker!)
        r1 = self.chain.evaluate(
            SafetyGuardContext(
                action_id="ACT-1",
                ladder_level=LadderLevel.ROLL_BACK,
                target="DestinationRule/ledger-service",
                idempotency_key="k1",
                change_event_id="CFG-021",
                change_author="tanvir.ahmed@kolapata.example",
                change_committed_at="2026-12-03T01:43:00+06:00",
                change_age_minutes=22.0,
                change_is_human=True,
                change_is_emergency=True,
                human_approved=False,
            )
        )
        self.assertFalse(r1.allowed)
        self.assertEqual(r1.blocking_guard, "human_recency")
        self.assertEqual(r1.evidence["author"], "tanvir.ahmed@kolapata.example")
        self.assertEqual(r1.evidence["change_age_minutes"], 22.0)

        # 2. emergency_marker refusal (outside 30m human recency window, but matches ^EMERGENCY-)
        r2 = self.chain.evaluate(
            SafetyGuardContext(
                action_id="ACT-1",
                ladder_level=LadderLevel.ROLL_BACK,
                target="DestinationRule/ledger-service",
                idempotency_key="k2",
                change_event_id="CFG-021",
                change_author="tanvir.ahmed@kolapata.example",
                change_age_minutes=45.0,
                change_is_human=True,
                change_is_emergency=True,
                change_message="EMERGENCY-1142: cap ledger pool",
                change_record_id="CHG-2207",
                human_approved=False,
            )
        )
        self.assertFalse(r2.allowed)
        self.assertEqual(r2.blocking_guard, "emergency_marker")
        self.assertEqual(r2.evidence["change_record_id"], "CHG-2207")

        # 5. idempotency refusal (non-idempotent action without approval)
        r5 = self.chain.evaluate(
            SafetyGuardContext(
                action_id="ACT-1",
                ladder_level=LadderLevel.ROLL_BACK,
                target="DestinationRule/ledger-service",
                idempotency_key="k5",
                idempotency_class=IdempotencyClass.NON_IDEMPOTENT,
                reversible=False,
                human_approved=False,
            )
        )
        self.assertFalse(r5.allowed)
        self.assertEqual(r5.blocking_guard, "idempotency")
        self.assertEqual(r5.evidence["idempotency_class"], "non_idempotent")

        # 6. blast_radius refusal (HIGH edge blast radius under L2 without approval)
        r6 = self.chain.evaluate(
            SafetyGuardContext(
                action_id="ACT-1",
                ladder_level=LadderLevel.ROLL_BACK,
                target="DestinationRule/ledger-service",
                idempotency_key="k6",
                blast_radius_level="HIGH",
                severity="SEV-1",
                autonomy_level=AutonomyLevel.L2_ACT_WITH_APPROVAL,
                human_approved=False,
            )
        )
        self.assertFalse(r6.allowed)
        self.assertEqual(r6.blocking_guard, "blast_radius")
        self.assertEqual(r6.evidence["blast_radius_level"], "HIGH")

        # 7. autonomy_level refusal (kill switch forces L0_OBSERVE)
        r7 = self.chain.evaluate(
            SafetyGuardContext(
                action_id="ACT-1",
                ladder_level=LadderLevel.REFRESH,
                target="fx-rates-cache",
                idempotency_key="k7",
                blast_radius_level="LOW",
                on_edge_path=False,
                severity="SEV-3",
                autonomy_level=AutonomyLevel.L3_ACT_WITHIN_GUARDRAILS,
                kill_switch_on=True,
                human_approved=False,
            )
        )
        self.assertFalse(r7.allowed)
        self.assertEqual(r7.blocking_guard, "autonomy_level")
        self.assertEqual(r7.evidence["effective_autonomy"], "L0")

        # 8. approval refusal (low blast radius action at L2 still requires named approval)
        r8 = self.chain.evaluate(
            SafetyGuardContext(
                action_id="ACT-1",
                ladder_level=LadderLevel.REFRESH,
                target="fx-rates-cache",
                idempotency_key="k8",
                blast_radius_level="LOW",
                on_edge_path=False,
                severity="SEV-3",
                autonomy_level=AutonomyLevel.L2_ACT_WITH_APPROVAL,
                human_approved=False,
            )
        )
        self.assertFalse(r8.allowed)
        self.assertEqual(r8.blocking_guard, "approval")
        self.assertIn("SRE on-call", r8.evidence["required_approver_roles"])

    def test_argocd_vs_flux_separate_timing_sync_window_and_gitops_revert_conflict(self) -> None:
        # 1. Scenario G: Argo CD fast event-driven self_heal (30s, backoff [2,6,18,54,162,300])
        ch_g = self.fx_c.list_changes("G", corrected=True)
        ctx_g = self.fx_c.get_scenario_context("G", corrected=True)
        sctx_g_oob = build_safety_context_from_scenario(
            action_id="ACT-1",
            ladder_level=LadderLevel.ROLL_BACK,
            target="DestinationRule/ledger-service",
            field_name="trafficPolicy.connectionPool.tcp.maxConnections",
            execution_mode="out_of_band",
            idempotency_key="g-oob",
            changes=ch_g,
            context=ctx_g,
            selected_change=ch_g[0],
            change_age_minutes=34.0,
            change_is_human=True,
            human_approved=True,
            approved_by="sre-demo@kolapata.example",
        )
        res_g_oob = self.chain.evaluate(sctx_g_oob)
        self.assertFalse(res_g_oob.allowed)
        self.assertEqual(res_g_oob.blocking_guard, "self_heal_ownership")
        self.assertEqual(res_g_oob.evidence["controller"], "argocd")
        self.assertEqual(res_g_oob.evidence["reconciliation_mode"], "event_driven_self_heal")
        self.assertEqual(res_g_oob.evidence["revert_within_seconds"], 30)
        self.assertEqual(res_g_oob.evidence["self_heal_backoff_seconds"], [2, 6, 18, 54, 162, 300])

        # GitOps PR on Scenario G is allowed (aligns with Argo CD)!
        sctx_g_pr = build_safety_context_from_scenario(
            action_id="ACT-1",
            ladder_level=LadderLevel.ROLL_BACK,
            target="DestinationRule/ledger-service",
            field_name="trafficPolicy.connectionPool.tcp.maxConnections",
            execution_mode="git_pr",
            idempotency_key="g-pr",
            changes=ch_g,
            context=ctx_g,
            selected_change=ch_g[0],
            human_approved=True,
            approved_by="sre-demo@kolapata.example",
        )
        self.assertTrue(self.chain.evaluate(sctx_g_pr).allowed)

        # 2. Variant gitops-flux-slow: Flux Kustomization (10m = 600s periodic reconciliation, prune=True)
        ch_flux = self.fx_c.list_changes("variant:gitops-flux-slow")
        ctx_flux = self.fx_c.get_scenario_context("variant:gitops-flux-slow")
        git_ch_flux = next(c for c in ch_flux if c.source == "git" and "maxConnections" in c.field)
        sctx_flux = build_safety_context_from_scenario(
            action_id="ACT-1",
            ladder_level=LadderLevel.ROLL_BACK,
            target="DestinationRule/ledger-service",
            field_name=git_ch_flux.field,
            execution_mode="out_of_band",
            idempotency_key="flux-oob",
            changes=ch_flux,
            context=ctx_flux,
            selected_change=git_ch_flux,
            human_approved=True,
            approved_by="sre-demo@kolapata.example",
        )
        res_flux = self.chain.evaluate(sctx_flux)
        self.assertFalse(res_flux.allowed)
        self.assertEqual(res_flux.blocking_guard, "self_heal_ownership")
        self.assertEqual(res_flux.evidence["controller"], "flux")
        self.assertEqual(res_flux.evidence["reconciliation_mode"], "periodic_reconcile")
        self.assertEqual(res_flux.evidence["reconcile_interval_seconds"], 600)
        self.assertTrue(res_flux.evidence["prune"])

        # 3. Variant gitops-sync-window: active Argo CD deny sync window (manual_sync=False)
        ch_sw = self.fx_c.list_changes("variant:gitops-sync-window")
        ctx_sw = self.fx_c.get_scenario_context("variant:gitops-sync-window")
        git_ch_sw = next(c for c in ch_sw if c.source == "git" and "maxConnections" in c.field)
        # 3a. GitOps PR blocked by sync_window (deny window prevents sync!)
        res_sw_pr = self.chain.evaluate(
            build_safety_context_from_scenario(
                action_id="ACT-1",
                ladder_level=LadderLevel.ROLL_BACK,
                target="DestinationRule/ledger-service",
                field_name=git_ch_sw.field,
                execution_mode="git_pr",
                idempotency_key="sw-pr",
                changes=ch_sw,
                context=ctx_sw,
                selected_change=git_ch_sw,
                human_approved=True,
                approved_by="sre-demo@kolapata.example",
            )
        )
        self.assertFalse(res_sw_pr.allowed)
        self.assertEqual(res_sw_pr.blocking_guard, "sync_window")
        self.assertEqual(res_sw_pr.evidence["sync_window"]["duration"], "3h")
        self.assertGreater(len(res_sw_pr.evidence["sync_skipped_events"]), 0)

        # 3b. Temporary out-of-band fix ALLOWED during active deny window (self-heal paused!)
        res_sw_oob = self.chain.evaluate(
            build_safety_context_from_scenario(
                action_id="ACT-1",
                ladder_level=LadderLevel.ROLL_BACK,
                target="DestinationRule/ledger-service",
                field_name=git_ch_sw.field,
                execution_mode="out_of_band",
                idempotency_key="sw-oob",
                changes=ch_sw,
                context=ctx_sw,
                selected_change=git_ch_sw,
                human_approved=True,
                approved_by="sre-demo@kolapata.example",
            )
        )
        self.assertTrue(res_sw_oob.allowed)
        sw_step = next(s for s in res_sw_oob.trace if s.guard_name == "sync_window")
        self.assertTrue(sw_step.evidence["requires_followup_git_pr"])

        # 4. Variant gitops-revert-conflict: plain git revert refused by emergency_marker; field-level git_pr allowed!
        ch_rc = self.fx_c.list_changes("variant:gitops-revert-conflict")
        ctx_rc = self.fx_c.get_scenario_context("variant:gitops-revert-conflict")
        earlier_ch = next(c for c in ch_rc if c.commit_sha == "a41f9c2")
        res_rc_rev = self.chain.evaluate(
            build_safety_context_from_scenario(
                action_id="ACT-1",
                ladder_level=LadderLevel.ROLL_BACK,
                target="DestinationRule/ledger-service",
                field_name=earlier_ch.field,
                execution_mode="git_revert",
                idempotency_key="rc-rev",
                changes=ch_rc,
                context=ctx_rc,
                selected_change=earlier_ch,
                human_approved=True,
                approved_by="sre-demo@kolapata.example",
            )
        )
        self.assertFalse(res_rc_rev.allowed)
        self.assertEqual(res_rc_rev.blocking_guard, "emergency_marker")
        self.assertEqual(res_rc_rev.evidence["subsequent_emergency_commits"][0]["sha"], "f3e8d21")

        res_rc_pr = self.chain.evaluate(
            build_safety_context_from_scenario(
                action_id="ACT-1",
                ladder_level=LadderLevel.ROLL_BACK,
                target="DestinationRule/ledger-service",
                field_name=earlier_ch.field,
                execution_mode="git_pr",
                idempotency_key="rc-pr",
                changes=ch_rc,
                context=ctx_rc,
                selected_change=earlier_ch,
                human_approved=True,
                approved_by="sre-demo@kolapata.example",
            )
        )
        self.assertTrue(res_rc_pr.allowed)

    def test_http_recovery_ladder_and_safety_check_endpoints(self) -> None:
        cmd = build_incident_command(root_dir=ROOT)
        client = TestClient(create_hexagonal_app(command=cmd))

        r_lad = client.get("/recovery-ladder")
        self.assertEqual(r_lad.status_code, 200)
        self.assertEqual(len(r_lad.json()["ladder"]), 7)
        self.assertEqual(r_lad.json()["guard_order"], list(EXACT_GUARD_ORDER))
        self.assertEqual(client.get("/api/recovery-ladder").status_code, 200)

        inc_g = client.post("/scenarios/replay", json={"scenario_id": "G", "actor": "sre-demo@kolapata.example", "corrected": True}).json()
        r_chk = client.get(f"/incidents/{inc_g['id']}/safety-check", params={"execution_mode": "out_of_band"})
        self.assertEqual(r_chk.status_code, 200, r_chk.text)
        self.assertFalse(r_chk.json()["safety_chain"]["allowed"])
        self.assertEqual(r_chk.json()["safety_chain"]["blocking_guard"], "self_heal_ownership")


if __name__ == "__main__":
    unittest.main()

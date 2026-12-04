"""
Tests for R11 GitOps Remediation Saga:
- 6 ordered steps through Git (safety checks, field-level revert PR, human approval,
  CI result, sync confirmation, verification) — zero out-of-band cluster writes
- Reverse-order compensating actions on failure at Step 4 (CI), Step 5 (Sync), and Step 6 (Verification)
- Rejects out-of-band SimulatedClusterRemediationAdapter if injected
- Detects revert conflicts with later EMERGENCY commits (variants/gitops-revert-conflict)
- Detects active deny sync windows (variants/gitops-sync-window)
- Detects Flux-style delayed regression & 10m hold window (variants/gitops-flux-slow)
- Stops and escalates on uncertainty; stores every step, precondition, compensation, actor, outcome
- HTTP endpoints POST/GET /incidents/{id}/saga + idempotency replay
"""
from __future__ import annotations

import unittest
from datetime import datetime, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from chabagan.adapters.clock import FixedClock
from chabagan.adapters.http import create_hexagonal_app
from chabagan.adapters.remediation import GitPullRequestRemediationAdapter, SimulatedClusterRemediationAdapter
from chabagan.adapters.telemetry import FixtureChangeEventAdapter
from chabagan.bootstrap import build_incident_command
from chabagan.domain.gitops_saga import (
    ORDERED_SAGA_STEPS,
    GitOpsRemediationSaga,
    GitOpsSagaInput,
    SagaStatus,
    SagaStepName,
)


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "fixtures"


class TestR11GitOpsSaga(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FixedClock(datetime(2026, 12, 3, 2, 5, 0, tzinfo=timezone.utc))
        self.fx_c = FixtureChangeEventAdapter(FIXTURES)

    def _base_input(self, **overrides) -> GitOpsSagaInput:
        ch = self.fx_c.list_changes("G", corrected=True)
        ctx = self.fx_c.get_scenario_context("G", corrected=True)
        defaults = dict(
            saga_id="SAGA-TEST-1",
            incident_id="INC-001",
            target="DestinationRule/ledger-service",
            field_name="trafficPolicy.connectionPool.tcp.maxConnections",
            from_value="20",
            to_value="200",
            idempotency_key="saga-key-1",
            actor="sre-demo@kolapata.example",
            changes=tuple(ch),
            scenario_context=ctx,
            selected_change=ch[0],
            change_age_minutes=34.0,
            change_is_human=True,
            human_approved=True,
            approved_by="sre-demo@kolapata.example",
        )
        defaults.update(overrides)
        return GitOpsSagaInput(**defaults)

    def test_happy_path_six_steps_through_git_and_refuses_out_of_band_adapter(self) -> None:
        pr_adapter = GitPullRequestRemediationAdapter()
        saga = GitOpsRemediationSaga(remediation=pr_adapter, clock=self.clock)
        rec = saga.execute(self._base_input())

        self.assertEqual(rec.status, SagaStatus.COMPLETED)
        self.assertFalse(rec.out_of_band_cluster_change_applied)
        self.assertFalse(rec.escalated)
        self.assertEqual(tuple(s.step_name for s in rec.steps), ORDERED_SAGA_STEPS)
        self.assertTrue(all(s.outcome == "SUCCEEDED" and s.preconditions_met and len(s.preconditions) > 0 for s in rec.steps))
        self.assertEqual(len(rec.compensations), 0)
        self.assertEqual(len(pr_adapter.pull_requests), 1)

        # Attempting to run with an out-of-band cluster adapter MUST fail cleanly without mutating cluster
        oob_adapter = SimulatedClusterRemediationAdapter()
        oob_saga = GitOpsRemediationSaga(remediation=oob_adapter, clock=self.clock)
        rec_oob = oob_saga.execute(self._base_input(idempotency_key="saga-oob-refuse"))
        self.assertEqual(rec_oob.status, SagaStatus.COMPENSATED_AND_ESCALATED)
        self.assertFalse(rec_oob.out_of_band_cluster_change_applied)
        self.assertTrue(rec_oob.escalated)
        self.assertEqual(rec_oob.steps[-1].step_name, SagaStepName.FIELD_LEVEL_REVERT_PR)
        self.assertEqual(rec_oob.steps[-1].outcome, "FAILED")

    def test_reverse_order_compensations_on_ci_sync_and_verification_failures(self) -> None:
        # 1. Step 4 (CI_RESULT) fails -> compensates strictly in reverse order: 3 -> 2 -> 1
        rec_ci = GitOpsRemediationSaga(remediation=GitPullRequestRemediationAdapter(), clock=self.clock).execute(
            self._base_input(ci_passed=False, ci_checks={"yaml_lint": "pass", "istio_validate": "fail"})
        )
        self.assertEqual(rec_ci.status, SagaStatus.COMPENSATED_AND_ESCALATED)
        self.assertTrue(rec_ci.escalated)
        self.assertEqual(
            [c.compensating_for_step for c in rec_ci.compensations],
            [SagaStepName.HUMAN_APPROVAL, SagaStepName.FIELD_LEVEL_REVERT_PR, SagaStepName.SAFETY_CHECKS],
        )
        self.assertEqual([c.compensation_order for c in rec_ci.compensations], [1, 2, 3])
        self.assertEqual(rec_ci.compensations[1].action_name, "close_revert_pr")

        # 2. Step 5 (SYNC_CONFIRMATION) fails -> compensates 4 -> 3 -> 2 -> 1
        rec_sync = GitOpsRemediationSaga(remediation=GitPullRequestRemediationAdapter(), clock=self.clock).execute(
            self._base_input(sync_status="OutOfSync", synced_revision="old-sha-a41f9c2")
        )
        self.assertEqual(rec_sync.status, SagaStatus.COMPENSATED_AND_ESCALATED)
        self.assertEqual(
            [c.compensating_for_step for c in rec_sync.compensations],
            [
                SagaStepName.CI_RESULT,
                SagaStepName.HUMAN_APPROVAL,
                SagaStepName.FIELD_LEVEL_REVERT_PR,
                SagaStepName.SAFETY_CHECKS,
            ],
        )

        # 3. Step 6 (VERIFICATION) fails -> compensates 5 -> 4 -> 3 -> 2 -> 1 (opens compensating Git restore PR!)
        pr_adapter = GitPullRequestRemediationAdapter()
        rec_ver = GitOpsRemediationSaga(remediation=pr_adapter, clock=self.clock).execute(
            self._base_input(cause_removed=True, symptom_resolved=False)
        )
        self.assertEqual(rec_ver.status, SagaStatus.COMPENSATED_AND_ESCALATED)
        self.assertEqual(
            [c.compensating_for_step for c in rec_ver.compensations],
            [
                SagaStepName.SYNC_CONFIRMATION,
                SagaStepName.CI_RESULT,
                SagaStepName.HUMAN_APPROVAL,
                SagaStepName.FIELD_LEVEL_REVERT_PR,
                SagaStepName.SAFETY_CHECKS,
            ],
        )
        self.assertEqual(rec_ver.compensations[0].action_name, "open_compensating_restore_pr")
        self.assertEqual(len(pr_adapter.pull_requests), 2)  # original PR + compensating restore PR

    def test_revert_conflict_active_sync_window_flux_delayed_regression_and_uncertainty(self) -> None:
        # 1. Variant gitops-revert-conflict: whole-commit revert blocked; field-level patch PR succeeds preserving EMERGENCY-1142!
        ch_rc = self.fx_c.list_changes("variant:gitops-revert-conflict")
        ctx_rc = self.fx_c.get_scenario_context("variant:gitops-revert-conflict")
        earlier = next(c for c in ch_rc if c.commit_sha == "a41f9c2")
        saga = GitOpsRemediationSaga(remediation=GitPullRequestRemediationAdapter(), clock=self.clock)

        rec_whole = saga.execute(
            GitOpsSagaInput(
                saga_id="SAGA-RC-WHOLE",
                incident_id="INC-RC",
                target="DestinationRule/ledger-service",
                field_name=earlier.field,
                from_value="20",
                to_value="200",
                idempotency_key="rc-whole",
                actor="sre-demo@kolapata.example",
                changes=tuple(ch_rc),
                scenario_context=ctx_rc,
                selected_change=earlier,
                whole_commit_revert=True,
                human_approved=True,
                approved_by="sre-demo@kolapata.example",
            )
        )
        self.assertEqual(rec_whole.status, SagaStatus.BLOCKED_ESCALATED)
        self.assertTrue(rec_whole.revert_conflict_detected)
        self.assertEqual(rec_whole.preserved_emergency_commits[0]["sha"], "f3e8d21")

        rec_field = saga.execute(
            GitOpsSagaInput(
                saga_id="SAGA-RC-FIELD",
                incident_id="INC-RC",
                target="DestinationRule/ledger-service",
                field_name=earlier.field,
                from_value="20",
                to_value="200",
                idempotency_key="rc-field",
                actor="sre-demo@kolapata.example",
                changes=tuple(ch_rc),
                scenario_context=ctx_rc,
                selected_change=earlier,
                whole_commit_revert=False,
                human_approved=True,
                approved_by="sre-demo@kolapata.example",
            )
        )
        self.assertEqual(rec_field.status, SagaStatus.COMPLETED)
        self.assertTrue(rec_field.field_level_patch_only)
        self.assertTrue(rec_field.revert_conflict_detected)
        self.assertEqual(rec_field.preserved_emergency_commits[0]["sha"], "f3e8d21")

        # 2. Variant gitops-sync-window: detects active 3h deny sync window & escalates without out-of-band change!
        ch_sw = self.fx_c.list_changes("variant:gitops-sync-window")
        ctx_sw = self.fx_c.get_scenario_context("variant:gitops-sync-window")
        git_sw = next(c for c in ch_sw if c.source == "git" and "maxConnections" in c.field)
        rec_sw = saga.execute(
            GitOpsSagaInput(
                saga_id="SAGA-SW",
                incident_id="INC-SW",
                target="DestinationRule/ledger-service",
                field_name=git_sw.field,
                from_value="20",
                to_value="200",
                idempotency_key="sw-1",
                actor="sre-demo@kolapata.example",
                changes=tuple(ch_sw),
                scenario_context=ctx_sw,
                selected_change=git_sw,
                human_approved=True,
                approved_by="sre-demo@kolapata.example",
            )
        )
        self.assertEqual(rec_sw.status, SagaStatus.BLOCKED_ESCALATED)
        self.assertTrue(rec_sw.active_sync_window_detected)
        self.assertFalse(rec_sw.out_of_band_cluster_change_applied)

        # 3. Variant gitops-flux-slow: 10m (600s) Flux reconciliation interval -> premature verification escalates uncertain,
        #    delayed regression compensates & escalates, full 610s clean hold completes!
        ch_fl = self.fx_c.list_changes("variant:gitops-flux-slow")
        ctx_fl = self.fx_c.get_scenario_context("variant:gitops-flux-slow")
        git_fl = next(c for c in ch_fl if c.source == "git" and "maxConnections" in c.field)

        rec_fl_short = saga.execute(
            GitOpsSagaInput(
                saga_id="SAGA-FL-SHORT",
                incident_id="INC-FL",
                target="DestinationRule/ledger-service",
                field_name=git_fl.field,
                from_value="20",
                to_value="200",
                idempotency_key="fl-short",
                actor="sre-demo@kolapata.example",
                changes=tuple(ch_fl),
                scenario_context=ctx_fl,
                selected_change=git_fl,
                human_approved=True,
                approved_by="sre-demo@kolapata.example",
                observation_elapsed_seconds=120,  # < 600s Flux interval!
            )
        )
        self.assertEqual(rec_fl_short.status, SagaStatus.ESCALATED_UNCERTAIN)
        self.assertTrue(rec_fl_short.flux_delayed_regression_risk)
        self.assertEqual(rec_fl_short.required_verification_hold_seconds, 600)

        rec_fl_reg = saga.execute(
            GitOpsSagaInput(
                saga_id="SAGA-FL-REG",
                incident_id="INC-FL",
                target="DestinationRule/ledger-service",
                field_name=git_fl.field,
                from_value="20",
                to_value="200",
                idempotency_key="fl-reg",
                actor="sre-demo@kolapata.example",
                changes=tuple(ch_fl),
                scenario_context=ctx_fl,
                selected_change=git_fl,
                human_approved=True,
                approved_by="sre-demo@kolapata.example",
                observation_elapsed_seconds=610,
                post_sync_regression_detected=True,
            )
        )
        self.assertEqual(rec_fl_reg.status, SagaStatus.COMPENSATED_AND_ESCALATED)
        self.assertEqual(len(rec_fl_reg.compensations), 5)

        rec_fl_ok = saga.execute(
            GitOpsSagaInput(
                saga_id="SAGA-FL-OK",
                incident_id="INC-FL",
                target="DestinationRule/ledger-service",
                field_name=git_fl.field,
                from_value="20",
                to_value="200",
                idempotency_key="fl-ok",
                actor="sre-demo@kolapata.example",
                changes=tuple(ch_fl),
                scenario_context=ctx_fl,
                selected_change=git_fl,
                human_approved=True,
                approved_by="sre-demo@kolapata.example",
                observation_elapsed_seconds=620,
            )
        )
        self.assertEqual(rec_fl_ok.status, SagaStatus.COMPLETED)

        # 4. Stop and escalate on uncertainty at Step 1
        rec_unc = saga.execute(self._base_input(uncertain=True, uncertainty_reason="Competing attribution hypotheses"))
        self.assertEqual(rec_unc.status, SagaStatus.ESCALATED_UNCERTAIN)
        self.assertTrue(rec_unc.escalated)
        self.assertEqual(len(rec_unc.steps), 1)
        self.assertIsNone(rec_unc.pr_result)

    def test_http_saga_endpoints_and_idempotent_replay(self) -> None:
        cmd = build_incident_command(root_dir=ROOT)
        client = TestClient(create_hexagonal_app(command=cmd))

        inc = client.post("/scenarios/replay", json={"scenario_id": "A", "actor": "sre-demo@kolapata.example", "corrected": True}).json()
        inc_id = inc["id"]
        self.assertEqual(
            client.post(f"/incidents/{inc_id}/approvals", json={"decision": "approve", "actor": "sre-demo@kolapata.example"}).status_code,
            200,
        )

        # Run Saga with CI failure -> compensates 3 -> 2 -> 1 and escalates incident
        r1 = client.post(
            f"/incidents/{inc_id}/saga",
            json={"actor": "sre-demo@kolapata.example", "idempotency_key": "http-saga-ci-fail", "ci_passed": False},
        )
        self.assertEqual(r1.status_code, 200, r1.text)
        body1 = r1.json()
        self.assertFalse(body1["replayed"])
        self.assertEqual(body1["saga"]["status"], "COMPENSATED_AND_ESCALATED")
        self.assertEqual(len(body1["saga"]["compensations"]), 3)
        self.assertEqual(body1["incident"]["status"], "ESCALATED")
        ev_types = [e["event_type"] for e in body1["incident"]["history"]]
        self.assertIn("saga_step_recorded", ev_types)
        self.assertIn("saga_compensated", ev_types)

        # Idempotent replay returns exact same saga result
        r_rep = client.post(
            f"/incidents/{inc_id}/saga",
            json={"actor": "sre-demo@kolapata.example", "idempotency_key": "http-saga-ci-fail", "ci_passed": False},
        )
        self.assertEqual(r_rep.status_code, 200)
        self.assertTrue(r_rep.json()["replayed"])

        # GET /incidents/{id}/saga works at root and /api
        r_get = client.get(f"/incidents/{inc_id}/saga")
        self.assertEqual(r_get.status_code, 200)
        self.assertEqual(len(r_get.json()["sagas"]), 1)
        self.assertEqual(client.get(f"/api/incidents/{inc_id}/saga").status_code, 200)


if __name__ == "__main__":
    unittest.main()

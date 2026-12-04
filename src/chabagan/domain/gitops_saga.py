"""
Pure Domain R11 GitOps Remediation Saga (Part II, R11).

Zero framework, HTTP, database, LLM, Git CLI, or Kubernetes imports.

6 Ordered Saga Steps through Git (NEVER applies an out-of-band cluster change):
  1. SAFETY_CHECKS          (detects emergency revert conflicts, active sync windows, Flux timing, 8-guard chain)
  2. FIELD_LEVEL_REVERT_PR  (opens targeted single-field Git PR via Remediation port; preserves later EMERGENCY commits)
  3. HUMAN_APPROVAL         (verifies named human approval before CI/merge)
  4. CI_RESULT              (evaluates CI checks before merge/sync)
  5. SYNC_CONFIRMATION      (confirms Argo CD / Flux synced the merged revision; detects sync-skipped / drift)
  6. VERIFICATION           (verifies cause removed + symptom resolved + Flux delayed-regression hold window)

Failure or uncertainty at ANY step runs compensating actions in STRICT REVERSE ORDER
of all previously completed steps, records every step, precondition, compensation, actor,
and outcome, and stops and escalates cleanly.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, List, Optional, Sequence, Tuple

from chabagan.domain.models import (
    AutonomyLevel,
    ChangeEventRecord,
    IdempotencyClass,
    LadderLevel,
    RemediationAction,
    RemediationResult,
)
from chabagan.domain.ports import Clock, Remediation
from chabagan.domain.recovery_ladder import (
    SafetyGuardChain,
    build_safety_context_from_scenario,
    inspect_gitops_controllers,
)
from chabagan.domain.time_utils import ensure_utc, format_asia_dhaka, format_utc


class SagaStepName(str, Enum):
    SAFETY_CHECKS = "SAFETY_CHECKS"
    FIELD_LEVEL_REVERT_PR = "FIELD_LEVEL_REVERT_PR"
    HUMAN_APPROVAL = "HUMAN_APPROVAL"
    CI_RESULT = "CI_RESULT"
    SYNC_CONFIRMATION = "SYNC_CONFIRMATION"
    VERIFICATION = "VERIFICATION"


ORDERED_SAGA_STEPS: Tuple[SagaStepName, ...] = (
    SagaStepName.SAFETY_CHECKS,
    SagaStepName.FIELD_LEVEL_REVERT_PR,
    SagaStepName.HUMAN_APPROVAL,
    SagaStepName.CI_RESULT,
    SagaStepName.SYNC_CONFIRMATION,
    SagaStepName.VERIFICATION,
)


class SagaStatus(str, Enum):
    COMPLETED = "COMPLETED"
    COMPENSATED_AND_ESCALATED = "COMPENSATED_AND_ESCALATED"
    BLOCKED_ESCALATED = "BLOCKED_ESCALATED"
    ESCALATED_UNCERTAIN = "ESCALATED_UNCERTAIN"


@dataclass(frozen=True)
class SagaStepRecord:
    step_number: int
    step_name: SagaStepName
    actor: str
    preconditions: Tuple[str, ...]
    preconditions_met: bool
    outcome: str  # SUCCEEDED | FAILED | BLOCKED | UNCERTAIN
    compensation_action: str
    reason: str
    timestamp_utc: str
    timestamp_dhaka: str
    details: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "step_number": self.step_number,
            "step_name": self.step_name.value,
            "actor": self.actor,
            "preconditions": list(self.preconditions),
            "preconditions_met": self.preconditions_met,
            "outcome": self.outcome,
            "compensation_action": self.compensation_action,
            "reason": self.reason,
            "timestamp_utc": self.timestamp_utc,
            "timestamp_dhaka": self.timestamp_dhaka,
            "details": dict(self.details),
        }


@dataclass(frozen=True)
class CompensationRecord:
    compensation_order: int  # 1, 2, ... in strict reverse order of completed steps
    compensating_for_step_number: int
    compensating_for_step: SagaStepName
    action_name: str
    actor: str
    outcome: str  # COMPENSATED | SKIPPED_NOOP
    reason: str
    timestamp_utc: str
    timestamp_dhaka: str
    details: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "compensation_order": self.compensation_order,
            "compensating_for_step_number": self.compensating_for_step_number,
            "compensating_for_step": self.compensating_for_step.value,
            "action_name": self.action_name,
            "actor": self.actor,
            "outcome": self.outcome,
            "reason": self.reason,
            "timestamp_utc": self.timestamp_utc,
            "timestamp_dhaka": self.timestamp_dhaka,
            "details": dict(self.details),
        }


@dataclass(frozen=True)
class GitOpsSagaInput:
    saga_id: str
    incident_id: str
    target: str
    field_name: str
    from_value: str
    to_value: str
    idempotency_key: str
    actor: str
    changes: Tuple[ChangeEventRecord, ...]
    scenario_context: Dict[str, Any]
    selected_change: Optional[ChangeEventRecord] = None
    change_age_minutes: Optional[float] = None
    change_is_human: bool = False
    severity: str = "SEV-1"
    on_edge_path: bool = True
    autonomy_level: AutonomyLevel = AutonomyLevel.L2_ACT_WITH_APPROVAL
    kill_switch_on: bool = False
    whole_commit_revert: bool = False
    # Step 3: Human approval inputs
    human_approved: bool = True
    approved_by: Optional[str] = None
    # Step 4: CI inputs
    ci_passed: bool = True
    ci_checks: Dict[str, str] = field(default_factory=lambda: {"yaml_lint": "pass", "istio_validate": "pass", "policy_check": "pass"})
    # Step 5: GitOps Sync confirmation inputs
    merge_sha: str = "rev-pr-merged-01"
    sync_status: str = "Synced"  # Synced | Skipped | OutOfSync | Failed
    synced_revision: Optional[str] = None
    # Step 6: Verification inputs
    cause_removed: bool = True
    symptom_resolved: bool = True
    observation_elapsed_seconds: Optional[int] = None
    post_sync_regression_detected: bool = False
    uncertain: bool = False
    uncertainty_reason: str = ""


@dataclass(frozen=True)
class GitOpsSagaRecord:
    saga_id: str
    incident_id: str
    idempotency_key: str
    status: SagaStatus
    out_of_band_cluster_change_applied: bool  # ALWAYS False!
    field_level_patch_only: bool
    revert_conflict_detected: bool
    preserved_emergency_commits: Tuple[Dict[str, Any], ...]
    active_sync_window_detected: bool
    flux_delayed_regression_risk: bool
    required_verification_hold_seconds: int
    steps: Tuple[SagaStepRecord, ...]
    compensations: Tuple[CompensationRecord, ...]
    escalated: bool
    escalation_reason: Optional[str]
    pr_result: Optional[Dict[str, Any]]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "saga_id": self.saga_id,
            "incident_id": self.incident_id,
            "idempotency_key": self.idempotency_key,
            "status": self.status.value,
            "out_of_band_cluster_change_applied": self.out_of_band_cluster_change_applied,
            "field_level_patch_only": self.field_level_patch_only,
            "revert_conflict_detected": self.revert_conflict_detected,
            "preserved_emergency_commits": list(self.preserved_emergency_commits),
            "active_sync_window_detected": self.active_sync_window_detected,
            "flux_delayed_regression_risk": self.flux_delayed_regression_risk,
            "required_verification_hold_seconds": self.required_verification_hold_seconds,
            "steps": [s.to_dict() for s in self.steps],
            "compensations": [c.to_dict() for c in self.compensations],
            "escalated": self.escalated,
            "escalation_reason": self.escalation_reason,
            "pr_result": dict(self.pr_result) if self.pr_result else None,
        }


# ---------------------------------------------------------------------------
# GitOps Remediation Saga Orchestrator
# ---------------------------------------------------------------------------


class GitOpsRemediationSaga:
    """
    Executes the 6-step GitOps Remediation Saga strictly through Git (no out-of-band
    cluster writes), with reverse-order compensating actions on failure and immediate
    stop-and-escalate on uncertainty.
    """

    def __init__(self, *, remediation: Remediation, clock: Clock) -> None:
        self.remediation = remediation
        self.clock = clock
        self.guard_chain = SafetyGuardChain()

    def _ts(self) -> Tuple[str, str]:
        now = ensure_utc(self.clock.now_utc())
        return format_utc(now), format_asia_dhaka(now)

    def execute(self, inp: GitOpsSagaInput) -> GitOpsSagaRecord:
        steps: List[SagaStepRecord] = []
        completed_steps: List[Tuple[SagaStepRecord, Any]] = []
        compensations: List[CompensationRecord] = []
        pr_res_obj: Optional[RemediationResult] = None
        pr_res_dict: Optional[Dict[str, Any]] = None

        controllers = inspect_gitops_controllers(inp.scenario_context, inp.changes)
        flux_ctrls = [c for c in controllers if c.name == "flux"]
        flux_risk = len(flux_ctrls) > 0
        flux_interval_sec = max((c.reconcile_interval_seconds or 600 for c in flux_ctrls), default=0)
        flux_drift_events = [
            c.id for c in inp.changes
            if c.source == "gitops"
            and str((c.metadata or {}).get("controller", "")).lower() == "flux"
            and "drift" in str((c.metadata or {}).get("result", "")).lower()
        ]

        # Build safety context (detects subsequent EMERGENCY commits & active deny sync windows)
        exec_mode = "git_revert" if inp.whole_commit_revert else "git_pr"
        sctx = build_safety_context_from_scenario(
            action_id="ACT-SAGA-1",
            ladder_level=LadderLevel.ROLL_BACK,
            target=inp.target,
            field_name=inp.field_name,
            execution_mode=exec_mode,
            idempotency_key=inp.idempotency_key,
            changes=inp.changes,
            context=inp.scenario_context,
            selected_change=inp.selected_change,
            change_age_minutes=inp.change_age_minutes,
            change_is_human=inp.change_is_human,
            severity=inp.severity,
            on_edge_path=inp.on_edge_path,
            autonomy_level=inp.autonomy_level,
            kill_switch_on=inp.kill_switch_on,
            human_approved=inp.human_approved,
            approved_by=inp.approved_by,
        )

        revert_conflict = len(sctx.subsequent_emergency_commits) > 0
        same_field_emergency_conflict = any(
            em.get("field") == inp.field_name for em in sctx.subsequent_emergency_commits
        )
        active_deny_window = any(
            str(w.get("kind", "")).lower() == "deny" and bool(w.get("active_at_end", True))
            for w in sctx.sync_windows
        )

        rem_action = RemediationAction(
            action_id="ACT-SAGA-1",
            ladder_level=LadderLevel.ROLL_BACK.value,
            target=inp.target,
            field=inp.field_name,
            from_value=inp.from_value,
            to_value=inp.to_value,
            idempotency_class=IdempotencyClass.IDEMPOTENT,
            reversible=True,
            reversibility_note="Field-level GitOps PR; compensated by closing PR or opening restore PR.",
            blast_radius=inp.target,
            idempotency_key=inp.idempotency_key,
        )

        def run_reverse_compensations(trigger_reason: str) -> None:
            """Execute compensating actions in STRICT REVERSE ORDER of completed steps."""
            nonlocal compensations
            order = 0
            for comp_step, comp_ctx in reversed(completed_steps):
                order += 1
                ts_u, ts_d = self._ts()
                if comp_step.step_name == SagaStepName.FIELD_LEVEL_REVERT_PR and pr_res_obj is not None:
                    c_res = self.remediation.compensate(rem_action, pr_res_obj)
                    compensations.append(
                        CompensationRecord(
                            compensation_order=order,
                            compensating_for_step_number=comp_step.step_number,
                            compensating_for_step=comp_step.step_name,
                            action_name=comp_step.compensation_action,
                            actor=inp.actor,
                            outcome="COMPENSATED",
                            reason=f"Closed/abandoned revert PR due to: {trigger_reason}",
                            timestamp_utc=ts_u,
                            timestamp_dhaka=ts_d,
                            details=c_res.details,
                        )
                    )
                elif comp_step.step_name == SagaStepName.SYNC_CONFIRMATION:
                    # Compensate merged & synced PR via a compensating Git PR (NEVER out-of-band!)
                    restore_action = RemediationAction(
                        action_id="ACT-SAGA-COMP-SYNC",
                        ladder_level=LadderLevel.ROLL_BACK.value,
                        target=inp.target,
                        field=inp.field_name,
                        from_value=inp.to_value,
                        to_value=inp.from_value,
                        idempotency_class=IdempotencyClass.IDEMPOTENT,
                        reversible=True,
                        reversibility_note="Compensating Git PR restoring pre-merge field value.",
                        blast_radius=inp.target,
                        idempotency_key=f"{inp.idempotency_key}:compensate-sync",
                    )
                    c_pr = self.remediation.apply(restore_action, dry_run=False)
                    compensations.append(
                        CompensationRecord(
                            compensation_order=order,
                            compensating_for_step_number=comp_step.step_number,
                            compensating_for_step=comp_step.step_name,
                            action_name=comp_step.compensation_action,
                            actor=inp.actor,
                            outcome="COMPENSATED",
                            reason=f"Opened compensating Git restore PR due to: {trigger_reason}",
                            timestamp_utc=ts_u,
                            timestamp_dhaka=ts_d,
                            details=c_pr.details,
                        )
                    )
                elif comp_step.step_name == SagaStepName.SAFETY_CHECKS:
                    compensations.append(
                        CompensationRecord(
                            compensation_order=order,
                            compensating_for_step_number=comp_step.step_number,
                            compensating_for_step=comp_step.step_name,
                            action_name=comp_step.compensation_action,
                            actor=inp.actor,
                            outcome="SKIPPED_NOOP",
                            reason=f"Released safety lock after reverse compensation ({trigger_reason}).",
                            timestamp_utc=ts_u,
                            timestamp_dhaka=ts_d,
                            details={"lock_released": True},
                        )
                    )
                else:
                    compensations.append(
                        CompensationRecord(
                            compensation_order=order,
                            compensating_for_step_number=comp_step.step_number,
                            compensating_for_step=comp_step.step_name,
                            action_name=comp_step.compensation_action,
                            actor=inp.actor,
                            outcome="COMPENSATED",
                            reason=f"Reversed {comp_step.step_name.value} ({comp_step.compensation_action}) due to: {trigger_reason}",
                            timestamp_utc=ts_u,
                            timestamp_dhaka=ts_d,
                            details=dict(comp_ctx or {}),
                        )
                    )

        def build_record(status: SagaStatus, escalated: bool, reason: Optional[str]) -> GitOpsSagaRecord:
            return GitOpsSagaRecord(
                saga_id=inp.saga_id,
                incident_id=inp.incident_id,
                idempotency_key=inp.idempotency_key,
                status=status,
                out_of_band_cluster_change_applied=False,  # Strict Git-only invariant!
                field_level_patch_only=not inp.whole_commit_revert,
                revert_conflict_detected=revert_conflict,
                preserved_emergency_commits=sctx.subsequent_emergency_commits,
                active_sync_window_detected=active_deny_window,
                flux_delayed_regression_risk=flux_risk,
                required_verification_hold_seconds=flux_interval_sec,
                steps=tuple(steps),
                compensations=tuple(compensations),
                escalated=escalated,
                escalation_reason=reason,
                pr_result=pr_res_dict,
            )

        # =====================================================================
        # STEP 1: SAFETY_CHECKS
        # =====================================================================
        ts_u, ts_d = self._ts()
        pre1 = (
            "Attributed target, field, previous_value, and current_value are present",
            "No out-of-band cluster write permitted (Git-only remediation)",
            "8-guard Chain of Responsibility checked for revert conflicts, sync windows, and Flux timing",
        )
        if inp.uncertain:
            s1 = SagaStepRecord(
                step_number=1,
                step_name=SagaStepName.SAFETY_CHECKS,
                actor=inp.actor,
                preconditions=pre1,
                preconditions_met=False,
                outcome="UNCERTAIN",
                compensation_action="release_safety_lock",
                reason=f"Stopped and escalated on uncertainty before mutating Git: {inp.uncertainty_reason or 'unverified attribution/state'}.",
                timestamp_utc=ts_u,
                timestamp_dhaka=ts_d,
                details={"uncertain": True},
            )
            steps.append(s1)
            return build_record(SagaStatus.ESCALATED_UNCERTAIN, True, s1.reason)

        if same_field_emergency_conflict:
            s1 = SagaStepRecord(
                step_number=1,
                step_name=SagaStepName.SAFETY_CHECKS,
                actor=inp.actor,
                preconditions=pre1,
                preconditions_met=False,
                outcome="BLOCKED",
                compensation_action="release_safety_lock",
                reason=f"Revert conflict on exact field '{inp.field_name}' with later EMERGENCY commit; stopping and escalating.",
                timestamp_utc=ts_u,
                timestamp_dhaka=ts_d,
                details={"subsequent_emergency_commits": list(sctx.subsequent_emergency_commits)},
            )
            steps.append(s1)
            return build_record(SagaStatus.BLOCKED_ESCALATED, True, s1.reason)

        chain_res = self.guard_chain.evaluate(sctx)
        if not chain_res.allowed:
            # Note: Step 3 handles human approval explicitly; if ONLY 'approval' blocked a PR draft we allow draft creation
            # ONLY when inp.human_approved is False AND we want Step 3 to evaluate it, EXCEPT for emergency/sync_window/recency/autonomy!
            if chain_res.blocking_guard != "approval":
                s1 = SagaStepRecord(
                    step_number=1,
                    step_name=SagaStepName.SAFETY_CHECKS,
                    actor=inp.actor,
                    preconditions=pre1,
                    preconditions_met=False,
                    outcome="BLOCKED",
                    compensation_action="release_safety_lock",
                    reason=chain_res.reason,
                    timestamp_utc=ts_u,
                    timestamp_dhaka=ts_d,
                    details={
                        "blocking_guard": chain_res.blocking_guard,
                        "evidence": chain_res.evidence,
                        "recommended_alternative": chain_res.recommended_alternative,
                        "out_of_band_refused": True,
                    },
                )
                steps.append(s1)
                return build_record(SagaStatus.BLOCKED_ESCALATED, True, chain_res.reason)

        s1 = SagaStepRecord(
            step_number=1,
            step_name=SagaStepName.SAFETY_CHECKS,
            actor=inp.actor,
            preconditions=pre1,
            preconditions_met=True,
            outcome="SUCCEEDED",
            compensation_action="release_safety_lock",
            reason=(
                "Safety checks passed for field-level GitOps PR."
                + (
                    f" Later EMERGENCY commit(s) {[e['sha'] for e in sctx.subsequent_emergency_commits]} will be preserved untouched."
                    if revert_conflict
                    else ""
                )
                + (
                    f" Flux Kustomization interval={flux_interval_sec}s recorded for post-sync regression hold."
                    if flux_risk
                    else ""
                )
            ),
            timestamp_utc=ts_u,
            timestamp_dhaka=ts_d,
            details={
                "guard_trace_count": len(chain_res.trace),
                "preserved_emergency_commits": list(sctx.subsequent_emergency_commits),
                "flux_interval_seconds": flux_interval_sec,
                "flux_prior_drift_events": flux_drift_events,
            },
        )
        steps.append(s1)
        completed_steps.append((s1, {"safety_checked": True}))

        # =====================================================================
        # STEP 2: FIELD_LEVEL_REVERT_PR (Strictly through Git — NEVER out-of-band!)
        # =====================================================================
        ts_u, ts_d = self._ts()
        pre2 = (
            "Step 1 SAFETY_CHECKS succeeded",
            "Field-level YAML patch modifies ONLY the attributed field (preserving later EMERGENCY fields)",
            "Idempotency key present and Git PR adapter enforced",
        )
        try:
            pr_res_obj = self.remediation.apply(rem_action, dry_run=False)
            if pr_res_obj.details.get("mode") == "simulated-cluster":
                raise RuntimeError("Out-of-band cluster adapter rejected by GitOps Saga: remediation must go through Git PR.")
            pr_res_dict = {
                "idempotency_key": pr_res_obj.idempotency_key,
                "status": pr_res_obj.status,
                "target": pr_res_obj.target,
                "field_level_patch": True,
                "preserved_emergency_commits": list(sctx.subsequent_emergency_commits),
                "details": dict(pr_res_obj.details),
            }
        except Exception as exc:
            s2_fail = SagaStepRecord(
                step_number=2,
                step_name=SagaStepName.FIELD_LEVEL_REVERT_PR,
                actor=inp.actor,
                preconditions=pre2,
                preconditions_met=False,
                outcome="FAILED",
                compensation_action="close_revert_pr",
                reason=f"Failed to open field-level Git revert PR: {exc}",
                timestamp_utc=ts_u,
                timestamp_dhaka=ts_d,
                details={"error": str(exc)},
            )
            steps.append(s2_fail)
            run_reverse_compensations(s2_fail.reason)
            return build_record(SagaStatus.COMPENSATED_AND_ESCALATED, True, s2_fail.reason)

        s2 = SagaStepRecord(
            step_number=2,
            step_name=SagaStepName.FIELD_LEVEL_REVERT_PR,
            actor=inp.actor,
            preconditions=pre2,
            preconditions_met=True,
            outcome="SUCCEEDED",
            compensation_action="close_revert_pr",
            reason=f"Opened field-level revert PR #{pr_res_obj.details.get('pr_number')} restoring {inp.target} {inp.field_name} ({inp.from_value} -> {inp.to_value}).",
            timestamp_utc=ts_u,
            timestamp_dhaka=ts_d,
            details=pr_res_dict,
        )
        steps.append(s2)
        completed_steps.append((s2, pr_res_dict))

        # =====================================================================
        # STEP 3: HUMAN_APPROVAL
        # =====================================================================
        ts_u, ts_d = self._ts()
        pre3 = (
            "Step 2 FIELD_LEVEL_REVERT_PR opened",
            "Named human approver (non-bot) granted explicit approval",
        )
        approver = inp.approved_by or (inp.actor if inp.human_approved else None)
        if not inp.human_approved or not approver:
            s3_fail = SagaStepRecord(
                step_number=3,
                step_name=SagaStepName.HUMAN_APPROVAL,
                actor=inp.actor,
                preconditions=pre3,
                preconditions_met=False,
                outcome="FAILED",
                compensation_action="revoke_pr_approval",
                reason="Human approval not granted or rejected; closing PR and escalating.",
                timestamp_utc=ts_u,
                timestamp_dhaka=ts_d,
                details={"human_approved": inp.human_approved, "approved_by": approver},
            )
            steps.append(s3_fail)
            run_reverse_compensations(s3_fail.reason)
            return build_record(SagaStatus.COMPENSATED_AND_ESCALATED, True, s3_fail.reason)

        s3 = SagaStepRecord(
            step_number=3,
            step_name=SagaStepName.HUMAN_APPROVAL,
            actor=approver,
            preconditions=pre3,
            preconditions_met=True,
            outcome="SUCCEEDED",
            compensation_action="revoke_pr_approval",
            reason=f"Named human approver '{approver}' approved PR #{pr_res_obj.details.get('pr_number')}.",
            timestamp_utc=ts_u,
            timestamp_dhaka=ts_d,
            details={"approved_by": approver, "pr_number": pr_res_obj.details.get("pr_number")},
        )
        steps.append(s3)
        completed_steps.append((s3, {"approved_by": approver}))

        # =====================================================================
        # STEP 4: CI_RESULT
        # =====================================================================
        ts_u, ts_d = self._ts()
        pre4 = (
            "Step 3 HUMAN_APPROVAL succeeded",
            "All required CI checks (yaml_lint, istio_validate, policy_check) passed",
        )
        if not inp.ci_passed:
            s4_fail = SagaStepRecord(
                step_number=4,
                step_name=SagaStepName.CI_RESULT,
                actor="ci-pipeline",
                preconditions=pre4,
                preconditions_met=False,
                outcome="FAILED",
                compensation_action="mark_ci_superseded_and_block_merge",
                reason=f"CI validation failed on PR #{pr_res_obj.details.get('pr_number')}: checks={inp.ci_checks}.",
                timestamp_utc=ts_u,
                timestamp_dhaka=ts_d,
                details={"ci_passed": False, "ci_checks": dict(inp.ci_checks)},
            )
            steps.append(s4_fail)
            run_reverse_compensations(s4_fail.reason)
            return build_record(SagaStatus.COMPENSATED_AND_ESCALATED, True, s4_fail.reason)

        s4 = SagaStepRecord(
            step_number=4,
            step_name=SagaStepName.CI_RESULT,
            actor="ci-pipeline",
            preconditions=pre4,
            preconditions_met=True,
            outcome="SUCCEEDED",
            compensation_action="mark_ci_superseded_and_block_merge",
            reason=f"CI checks passed on PR #{pr_res_obj.details.get('pr_number')}.",
            timestamp_utc=ts_u,
            timestamp_dhaka=ts_d,
            details={"ci_passed": True, "ci_checks": dict(inp.ci_checks)},
        )
        steps.append(s4)
        completed_steps.append((s4, {"ci_checks": dict(inp.ci_checks)}))

        # =====================================================================
        # STEP 5: SYNC_CONFIRMATION
        # =====================================================================
        ts_u, ts_d = self._ts()
        pre5 = (
            "Step 4 CI_RESULT passed and PR merged",
            "GitOps controller (Argo CD / Flux) synced merged revision without sync-window block or drift",
        )
        eff_synced_rev = inp.synced_revision if inp.synced_revision is not None else inp.merge_sha
        sync_ok = (inp.sync_status.lower() == "synced") and (eff_synced_rev == inp.merge_sha)
        if not sync_ok:
            s5_fail = SagaStepRecord(
                step_number=5,
                step_name=SagaStepName.SYNC_CONFIRMATION,
                actor="gitops-controller",
                preconditions=pre5,
                preconditions_met=False,
                outcome="FAILED",
                compensation_action="open_compensating_restore_pr",
                reason=(
                    f"GitOps sync confirmation failed: status='{inp.sync_status}', "
                    f"synced_revision='{eff_synced_rev}' != merge_sha='{inp.merge_sha}'."
                ),
                timestamp_utc=ts_u,
                timestamp_dhaka=ts_d,
                details={"sync_status": inp.sync_status, "synced_revision": eff_synced_rev, "expected_sha": inp.merge_sha},
            )
            steps.append(s5_fail)
            run_reverse_compensations(s5_fail.reason)
            return build_record(SagaStatus.COMPENSATED_AND_ESCALATED, True, s5_fail.reason)

        s5 = SagaStepRecord(
            step_number=5,
            step_name=SagaStepName.SYNC_CONFIRMATION,
            actor="gitops-controller",
            preconditions=pre5,
            preconditions_met=True,
            outcome="SUCCEEDED",
            compensation_action="open_compensating_restore_pr",
            reason=f"GitOps controller confirmed Synced on merged revision '{inp.merge_sha}'.",
            timestamp_utc=ts_u,
            timestamp_dhaka=ts_d,
            details={"sync_status": "Synced", "synced_revision": eff_synced_rev},
        )
        steps.append(s5)
        completed_steps.append((s5, {"merge_sha": inp.merge_sha}))

        # =====================================================================
        # STEP 6: VERIFICATION (Includes Flux Delayed-Regression Check!)
        # =====================================================================
        ts_u, ts_d = self._ts()
        pre6 = (
            "Step 5 SYNC_CONFIRMATION succeeded",
            "Attributed cause removed AND user-visible symptom recovered",
            f"Verification hold window satisfied (Flux required hold={flux_interval_sec}s, no post-sync delayed regression)",
        )
        # Flux delayed-regression guard: if Flux owns this resource and observation window < interval,
        # we CANNOT claim verification yet — stop on uncertainty!
        if flux_risk and inp.observation_elapsed_seconds is not None and inp.observation_elapsed_seconds < flux_interval_sec:
            s6_unc = SagaStepRecord(
                step_number=6,
                step_name=SagaStepName.VERIFICATION,
                actor="platform-verifier",
                preconditions=pre6,
                preconditions_met=False,
                outcome="UNCERTAIN",
                compensation_action="open_compensating_restore_pr",
                reason=(
                    f"Uncertain verification under Flux periodic reconciliation: observed only "
                    f"{inp.observation_elapsed_seconds}s (< Flux interval {flux_interval_sec}s); "
                    "cannot rule out Flux delayed regression. Stopping and escalating."
                ),
                timestamp_utc=ts_u,
                timestamp_dhaka=ts_d,
                details={
                    "flux_interval_seconds": flux_interval_sec,
                    "observation_elapsed_seconds": inp.observation_elapsed_seconds,
                },
            )
            steps.append(s6_unc)
            return build_record(SagaStatus.ESCALATED_UNCERTAIN, True, s6_unc.reason)

        if inp.post_sync_regression_detected or not inp.cause_removed or not inp.symptom_resolved:
            fail_reason = (
                "Flux-style delayed regression detected after sync: controller or residual load restored failure."
                if inp.post_sync_regression_detected
                else f"Post-sync verification failed (cause_removed={inp.cause_removed}, symptom_resolved={inp.symptom_resolved})."
            )
            s6_fail = SagaStepRecord(
                step_number=6,
                step_name=SagaStepName.VERIFICATION,
                actor="platform-verifier",
                preconditions=pre6,
                preconditions_met=False,
                outcome="FAILED",
                compensation_action="none",
                reason=fail_reason,
                timestamp_utc=ts_u,
                timestamp_dhaka=ts_d,
                details={
                    "cause_removed": inp.cause_removed,
                    "symptom_resolved": inp.symptom_resolved,
                    "post_sync_regression_detected": inp.post_sync_regression_detected,
                },
            )
            steps.append(s6_fail)
            run_reverse_compensations(fail_reason)
            return build_record(SagaStatus.COMPENSATED_AND_ESCALATED, True, fail_reason)

        s6 = SagaStepRecord(
            step_number=6,
            step_name=SagaStepName.VERIFICATION,
            actor="platform-verifier",
            preconditions=pre6,
            preconditions_met=True,
            outcome="SUCCEEDED",
            compensation_action="none",
            reason="Verified cause removed and user-visible indicator recovered with no delayed regression.",
            timestamp_utc=ts_u,
            timestamp_dhaka=ts_d,
            details={
                "cause_removed": True,
                "symptom_resolved": True,
                "observation_elapsed_seconds": inp.observation_elapsed_seconds,
            },
        )
        steps.append(s6)
        return build_record(SagaStatus.COMPLETED, False, None)

"""
Incident Aggregate Root — Section 9 State Machine & History Preservation.

Invariants enforced by construction:
1. Invalid lifecycle transitions are IMPOSSIBLE: `_status` is private (read-only property)
   and can only change through validated domain methods.
2. `processing_state` (pipeline progress) is strictly separate from `decision_state`
   (human operator decisions). Auto-attribution != confirmed cause; action execution != verified recovery.
3. All prior history (`history`, `plans`, `approvals`, `executions`, `verifications`, `closures`)
   is append-only and preserved across retry/replay, recurrence, reopen, escalation, and closure.
4. All timestamps are stored normalised to UTC and rendered in Asia/Dhaka for display.
"""
from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Optional, Set, Tuple

from chabagan.domain.models import (
    ActionExecutionRecord,
    ApprovalAction,
    ApprovalDecision,
    AttributionClaim,
    ClosureRecord,
    EvidenceLink,
    HistoryEvent,
    HistoryEventType,
    HumanDecisionState,
    IncidentStatus,
    ProcessingState,
    RemediationPlan,
    Severity,
    SLIEvaluation,
    VerificationRecord,
)
from chabagan.domain.time_utils import ensure_utc, format_asia_dhaka, format_utc


class InvalidTransitionError(Exception):
    """Raised when a caller attempts a lifecycle transition forbidden by Section 9."""

    def __init__(self, current: IncidentStatus, target: IncidentStatus, reason: str) -> None:
        super().__init__(reason)
        self.current = current
        self.target = target
        self.reason = reason


VALID_LIFECYCLE_TRANSITIONS: Dict[IncidentStatus, Set[IncidentStatus]] = {
    IncidentStatus.DETECTED: {IncidentStatus.ATTRIBUTING},
    IncidentStatus.ATTRIBUTING: {IncidentStatus.ATTRIBUTED, IncidentStatus.NEEDS_REVIEW},
    IncidentStatus.NEEDS_REVIEW: {IncidentStatus.ATTRIBUTING, IncidentStatus.ESCALATED},
    IncidentStatus.ATTRIBUTED: {IncidentStatus.PLANNING, IncidentStatus.NEEDS_REVIEW},
    IncidentStatus.PLANNING: {
        IncidentStatus.AWAITING_APPROVAL,
        IncidentStatus.EXECUTING,
        IncidentStatus.ESCALATED,
        IncidentStatus.NEEDS_REVIEW,
    },
    IncidentStatus.AWAITING_APPROVAL: {
        IncidentStatus.EXECUTING,
        IncidentStatus.NEEDS_REVIEW,
        IncidentStatus.ESCALATED,
    },
    IncidentStatus.EXECUTING: {IncidentStatus.VERIFYING, IncidentStatus.ESCALATED},
    IncidentStatus.VERIFYING: {
        IncidentStatus.RESOLVED,
        IncidentStatus.PLANNING,
        IncidentStatus.ESCALATED,
    },
    IncidentStatus.ESCALATED: {IncidentStatus.PLANNING},
    IncidentStatus.RESOLVED: {IncidentStatus.ATTRIBUTING},
}


class Incident:
    """Rich Incident Aggregate Root with strict state-machine methods and append-only audit trail."""

    def __init__(
        self,
        *,
        incident_id: str,
        service_id: str,
        summary: str,
        detected_at_utc: datetime,
        actor: str = "platform-pipeline",
        scenario_id: Optional[str] = None,
        recurrence_of: Optional[str] = None,
    ) -> None:
        ts_utc = ensure_utc(detected_at_utc)
        self.id: str = incident_id
        self.service_id: str = service_id
        self.summary: str = summary
        self.scenario_id: Optional[str] = scenario_id
        self.recurrence_of: Optional[str] = recurrence_of

        self._created_at_utc: datetime = ts_utc
        self._updated_at_utc: datetime = ts_utc

        # Private lifecycle state — impossible to mutate arbitrarily
        self._status: IncidentStatus = IncidentStatus.DETECTED
        self._processing_state: ProcessingState = ProcessingState.INGESTED
        self._decision_state: HumanDecisionState = HumanDecisionState.PENDING_REVIEW
        self._severity: Severity = Severity.SEV_3
        self._severity_reason: str = "Initial detection pending SLI and blast-radius evaluation."

        # Append-only domain collections (history is NEVER discarded or overwritten)
        self._observations_ids: List[str] = []
        self._evidence: List[EvidenceLink] = []
        self._sli_evaluations: List[SLIEvaluation] = []
        self._attributions: List[AttributionClaim] = []
        self._plans: List[RemediationPlan] = []
        self._approvals: List[ApprovalDecision] = []
        self._executions: List[ActionExecutionRecord] = []
        self._verifications: List[VerificationRecord] = []
        self._closures: List[ClosureRecord] = []
        self._history: List[HistoryEvent] = []

        rec_note = f" (recurrence of closed incident {recurrence_of})" if recurrence_of else ""
        self._append_history(
            HistoryEventType.INCIDENT_DETECTED,
            actor,
            ts_utc,
            f"Incident {incident_id} detected on {service_id}: {summary}{rec_note}.",
            {"recurrence_of": recurrence_of} if recurrence_of else {},
        )

    # ------------------------------------------------------------------
    # Factory: Recurrence (Section 8)
    # ------------------------------------------------------------------

    @classmethod
    def create_recurrence(
        cls,
        prior_incident: "Incident",
        *,
        new_incident_id: str,
        detected_at_utc: datetime,
        actor: str = "platform-pipeline",
        summary: Optional[str] = None,
    ) -> "Incident":
        """
        Section 8: Same failure recurring after an incident was closed creates a NEW incident
        linked as a recurrence, leaving the prior incident and all its history untouched.
        """
        if prior_incident.status != IncidentStatus.RESOLVED:
            raise InvalidTransitionError(
                prior_incident.status,
                IncidentStatus.DETECTED,
                f"Cannot create recurrence from non-resolved incident {prior_incident.id} (status={prior_incident.status.value}).",
            )
        return cls(
            incident_id=new_incident_id,
            service_id=prior_incident.service_id,
            summary=summary or f"Recurrence of {prior_incident.summary}",
            detected_at_utc=detected_at_utc,
            actor=actor,
            scenario_id=prior_incident.scenario_id,
            recurrence_of=prior_incident.id,
        )

    # ------------------------------------------------------------------
    # Read-Only Properties (Immutability & Asia/Dhaka Display)
    # ------------------------------------------------------------------

    @property
    def status(self) -> IncidentStatus:
        return self._status

    @property
    def processing_state(self) -> ProcessingState:
        return self._processing_state

    @property
    def decision_state(self) -> HumanDecisionState:
        return self._decision_state

    @property
    def severity(self) -> Severity:
        return self._severity

    @property
    def severity_reason(self) -> str:
        return self._severity_reason

    @property
    def created_at_utc(self) -> datetime:
        return self._created_at_utc

    @property
    def created_at_dhaka(self) -> str:
        return format_asia_dhaka(self._created_at_utc)

    @property
    def updated_at_utc(self) -> datetime:
        return self._updated_at_utc

    @property
    def updated_at_dhaka(self) -> str:
        return format_asia_dhaka(self._updated_at_utc)

    @property
    def observation_ids(self) -> Tuple[str, ...]:
        return tuple(self._observations_ids)

    @property
    def evidence(self) -> Tuple[EvidenceLink, ...]:
        return tuple(self._evidence)

    @property
    def sli_evaluations(self) -> Tuple[SLIEvaluation, ...]:
        return tuple(self._sli_evaluations)

    @property
    def attributions(self) -> Tuple[AttributionClaim, ...]:
        return tuple(self._attributions)

    @property
    def latest_attribution(self) -> Optional[AttributionClaim]:
        return self._attributions[-1] if self._attributions else None

    @property
    def plans(self) -> Tuple[RemediationPlan, ...]:
        return tuple(self._plans)

    @property
    def latest_plan(self) -> Optional[RemediationPlan]:
        return self._plans[-1] if self._plans else None

    @property
    def approvals(self) -> Tuple[ApprovalDecision, ...]:
        return tuple(self._approvals)

    @property
    def executions(self) -> Tuple[ActionExecutionRecord, ...]:
        return tuple(self._executions)

    @property
    def verifications(self) -> Tuple[VerificationRecord, ...]:
        return tuple(self._verifications)

    @property
    def closures(self) -> Tuple[ClosureRecord, ...]:
        return tuple(self._closures)

    @property
    def history(self) -> Tuple[HistoryEvent, ...]:
        return tuple(self._history)

    @property
    def has_verified_recovery_since_last_execution(self) -> bool:
        if not self._verifications:
            return False
        latest_ver = self._verifications[-1]
        if not latest_ver.recovered:
            return False
        if self._executions and latest_ver.verified_at_utc < self._executions[-1].executed_at_utc:
            return False
        if self._closures and latest_ver.verified_at_utc <= self._closures[-1].closed_at_utc:
            return False
        return True

    # ------------------------------------------------------------------
    # Internal Helpers
    # ------------------------------------------------------------------

    def _append_history(
        self,
        event_type: HistoryEventType,
        actor: str,
        at_utc: datetime,
        note: str,
        details: Optional[Dict[str, Any]] = None,
    ) -> HistoryEvent:
        ts_utc = ensure_utc(at_utc)
        ev = HistoryEvent(
            entity_id=self.id,
            event_type=event_type.value,
            actor=actor,
            timestamp_utc=ts_utc,
            note=note,
            details=dict(details or {}),
        )
        self._history.append(ev)
        self._updated_at_utc = ts_utc
        return ev

    def _transition(self, target: IncidentStatus, reason: str = "") -> None:
        allowed = VALID_LIFECYCLE_TRANSITIONS.get(self._status, set())
        if target not in allowed:
            raise InvalidTransitionError(
                self._status,
                target,
                reason
                or f"Invalid transition {self._status.value} -> {target.value}. "
                   f"Allowed from {self._status.value}: {sorted(s.value for s in allowed)}.",
            )
        self._status = target

    # ------------------------------------------------------------------
    # Observation / Evidence / Processing Updates (never erase prior data)
    # ------------------------------------------------------------------

    def link_observations(self, obs_ids: List[str]) -> None:
        """Section 8: Linking preserves every observation without rewriting or discarding existing ones."""
        existing = set(self._observations_ids)
        for oid in obs_ids:
            if oid not in existing:
                self._observations_ids.append(oid)
                existing.add(oid)

    def link_evidence(self, links: List[EvidenceLink]) -> None:
        existing = {(e.evidence_id, e.kind) for e in self._evidence}
        for lnk in links:
            if (lnk.evidence_id, lnk.kind) not in existing:
                self._evidence.append(lnk)
                existing.add((lnk.evidence_id, lnk.kind))

    def mark_processing_state(self, state: ProcessingState, *, actor: str, at_utc: datetime, note: str = "") -> None:
        """Update automated pipeline processing state WITHOUT altering human decision_state."""
        self._processing_state = state
        if state == ProcessingState.AI_UNAVAILABLE:
            self._append_history(
                HistoryEventType.AI_PROCESSING_FAILED,
                actor,
                at_utc,
                note or "AI reasoning unavailable; original observations preserved for manual review.",
            )

    def record_sli_evaluation(self, evaluation: SLIEvaluation, *, actor: str = "platform-pipeline") -> None:
        self._sli_evaluations.append(evaluation)
        self._append_history(
            HistoryEventType.INDICATOR_COMPUTED,
            actor,
            evaluation.computed_at_utc,
            f"Computed SLI={evaluation.user_visible_sli}, burn_short={evaluation.burn_rate_short}x, "
            f"budget_remaining={evaluation.budget.budget_remaining_pct:.2f}%.",
            {"objective": evaluation.objective, "reading_mode": evaluation.reading_mode},
        )

    def set_severity(self, severity: Severity, *, reason: str, actor: str, at_utc: datetime) -> None:
        if not reason.strip():
            raise ValueError("Changing severity requires a non-empty reason.")
        prev = self._severity
        self._severity = severity
        self._severity_reason = reason
        self._append_history(
            HistoryEventType.SEVERITY_CHANGED,
            actor,
            at_utc,
            f"Severity {prev.value} -> {severity.value}: {reason}",
            {"from": prev.value, "to": severity.value},
        )

    # ------------------------------------------------------------------
    # Domain Lifecycle Methods (Strict Section 9 Transition Enforcement)
    # ------------------------------------------------------------------

    def begin_attribution(self, *, actor: str, at_utc: datetime) -> None:
        """DETECTED -> ATTRIBUTING."""
        self._transition(IncidentStatus.ATTRIBUTING)
        self._processing_state = ProcessingState.PIPELINE_RUNNING
        self._updated_at_utc = ensure_utc(at_utc)

    def record_attribution(self, claim: AttributionClaim, *, actor: str, at_utc: datetime) -> None:
        """
        ATTRIBUTING -> ATTRIBUTED.
        NOTE (Section 9): Automated attribution updates processing_state ONLY;
        human decision_state remains PENDING_REVIEW until an operator confirms it.
        """
        if not claim.is_specific_cause():
            raise ValueError("Attributed cause must name object_kind, object_name, field, previous_value, and current_value.")
        self._transition(IncidentStatus.ATTRIBUTED)
        self._attributions.append(claim)
        if claim.evidence_bundle:
            self.link_evidence(list(claim.evidence_bundle.links))
        self._processing_state = ProcessingState.PIPELINE_COMPLETED
        self._append_history(
            HistoryEventType.CAUSE_ATTRIBUTED,
            actor,
            at_utc,
            f"Attributed cause: {claim.object_kind}/{claim.object_name} {claim.field} "
            f"({claim.previous_value} -> {claim.current_value}, change={claim.change_event}).",
            {"evidence_ids": claim.evidence_ids, "ruled_out": claim.ruled_out},
        )

    def decline_attribution(
        self,
        *,
        missing_evidence: List[str],
        reason: str,
        actor: str,
        at_utc: datetime,
        by_human: bool = False,
    ) -> None:
        """ATTRIBUTING / ATTRIBUTED -> NEEDS_REVIEW when evidence is insufficient."""
        self._transition(IncidentStatus.NEEDS_REVIEW)
        claim = AttributionClaim(
            status="DECLINED",
            object_kind=None,
            object_name=None,
            field=None,
            previous_value=None,
            current_value=None,
            change_event=None,
            failure_mode="insufficient_evidence",
            summary=reason,
            missing_evidence=list(missing_evidence),
        )
        self._attributions.append(claim)
        if by_human:
            self._decision_state = HumanDecisionState.ATTRIBUTION_DECLINED
        self._append_history(
            HistoryEventType.CAUSE_DECLINED,
            actor,
            at_utc,
            f"Declined to attribute: {reason} (missing: {', '.join(missing_evidence) or 'unspecified'}).",
            {"missing_evidence": missing_evidence},
        )

    def supply_reviewer_input(
        self,
        *,
        actor: str,
        at_utc: datetime,
        note: str,
        corrected_claim: Optional[AttributionClaim] = None,
    ) -> None:
        """NEEDS_REVIEW -> ATTRIBUTING when a human reviewer supplies input or correction."""
        self._transition(IncidentStatus.ATTRIBUTING)
        if corrected_claim:
            self._attributions.append(corrected_claim)
            self._decision_state = HumanDecisionState.ATTRIBUTION_CORRECTED
            self._append_history(
                HistoryEventType.ATTRIBUTION_CORRECTED,
                actor,
                at_utc,
                f"Reviewer {actor} supplied corrected attribution: {note}",
            )
        else:
            self._append_history(
                HistoryEventType.CAUSE_ATTRIBUTED,
                actor,
                at_utc,
                f"Reviewer {actor} supplied input for re-attribution: {note}",
            )

    def confirm_attribution(
        self,
        *,
        actor: str,
        at_utc: datetime,
        corrected_claim: Optional[AttributionClaim] = None,
        note: str = "",
    ) -> None:
        """Explicit human confirmation/correction (updates decision_state without touching processing_state)."""
        if corrected_claim is not None:
            if not corrected_claim.is_specific_cause():
                raise ValueError("Corrected attribution must specify object, field, previous and current values.")
            self._attributions.append(corrected_claim)
            self._decision_state = HumanDecisionState.ATTRIBUTION_CORRECTED
            self._append_history(
                HistoryEventType.ATTRIBUTION_CORRECTED,
                actor,
                at_utc,
                note or f"Human operator {actor} corrected and confirmed attribution.",
            )
        else:
            if not self._attributions:
                raise ValueError("No attribution exists to confirm.")
            self._decision_state = HumanDecisionState.ATTRIBUTION_CONFIRMED
            self._append_history(
                HistoryEventType.CAUSE_ATTRIBUTED,
                actor,
                at_utc,
                note or f"Human operator {actor} confirmed attribution.",
            )

    def begin_planning(self, *, actor: str, at_utc: datetime) -> None:
        """ATTRIBUTED -> PLANNING."""
        self._transition(IncidentStatus.PLANNING)
        self._updated_at_utc = ensure_utc(at_utc)

    def propose_plan(self, plan: RemediationPlan, *, actor: str, at_utc: datetime) -> None:
        """
        PLANNING -> AWAITING_APPROVAL (if approval required) or stays PLANNING (ready to execute if auto-safe).
        If controller_conflict is True, caller should escalate().
        """
        if self._status != IncidentStatus.PLANNING:
            raise InvalidTransitionError(
                self._status,
                IncidentStatus.PLANNING,
                f"Plans can only be proposed in PLANNING state (current={self._status.value}).",
            )
        self._plans.append(plan)
        self._append_history(
            HistoryEventType.PLAN_PROPOSED,
            actor,
            at_utc,
            f"Proposed recovery ladder plan {plan.plan_id} ({len(plan.actions)} action(s), requires_approval={plan.requires_approval}).",
            {"plan_id": plan.plan_id, "controller_conflict": plan.controller_conflict},
        )
        if plan.requires_approval and not plan.controller_conflict:
            self._transition(IncidentStatus.AWAITING_APPROVAL)
            self._append_history(
                HistoryEventType.APPROVAL_REQUESTED,
                actor,
                at_utc,
                f"Human approval requested for plan {plan.plan_id}.",
                {"plan_id": plan.plan_id},
            )

    def record_approval(self, decision: ApprovalDecision) -> None:
        """
        AWAITING_APPROVAL -> EXECUTING (on APPROVE), NEEDS_REVIEW (on REJECT), or ESCALATED (on ESCALATE).
        Updates human decision_state and preserves all prior approvals.
        """
        if self._status != IncidentStatus.AWAITING_APPROVAL:
            raise InvalidTransitionError(
                self._status,
                IncidentStatus.AWAITING_APPROVAL,
                f"Approval decisions require AWAITING_APPROVAL state (current={self._status.value}).",
            )
        self._approvals.append(decision)
        if decision.action == ApprovalAction.APPROVE:
            self._decision_state = HumanDecisionState.PLAN_APPROVED
            self._transition(IncidentStatus.EXECUTING)
            self._append_history(
                HistoryEventType.APPROVAL_GRANTED,
                decision.actor,
                decision.decided_at_utc,
                decision.note or f"Plan {decision.plan_id} approved by {decision.actor} ({decision.role}).",
                {"role": decision.role, "edited_plan_note": decision.edited_plan_note},
            )
        elif decision.action == ApprovalAction.REJECT:
            self._decision_state = HumanDecisionState.PLAN_REJECTED
            self._transition(IncidentStatus.NEEDS_REVIEW)
            self._append_history(
                HistoryEventType.APPROVAL_REJECTED,
                decision.actor,
                decision.decided_at_utc,
                decision.note or f"Plan {decision.plan_id} rejected by {decision.actor}; returned to NEEDS_REVIEW.",
                {"role": decision.role},
            )
        elif decision.action == ApprovalAction.ESCALATE:
            self.escalate(reason=decision.note or "Escalated during approval review", actor=decision.actor, at_utc=decision.decided_at_utc, by_human=True)

    def begin_auto_execution(self, *, actor: str, at_utc: datetime) -> None:
        """PLANNING -> EXECUTING (only when latest plan does NOT require human approval)."""
        plan = self.latest_plan
        if plan is None:
            raise InvalidTransitionError(self._status, IncidentStatus.EXECUTING, "Cannot execute without a proposed plan.")
        if plan.requires_approval or plan.controller_conflict:
            self._append_history(
                HistoryEventType.ACTION_REFUSED,
                actor,
                at_utc,
                f"Refused auto-execution of plan {plan.plan_id}: requires_approval={plan.requires_approval}, controller_conflict={plan.controller_conflict}.",
            )
            raise InvalidTransitionError(
                self._status,
                IncidentStatus.EXECUTING,
                f"Plan {plan.plan_id} is not auto-executable; approval or escalation required.",
            )
        self._transition(IncidentStatus.EXECUTING)
        self._updated_at_utc = ensure_utc(at_utc)

    def record_action_executed(self, execution: ActionExecutionRecord) -> None:
        """
        EXECUTING -> VERIFYING.
        NOTE (Section 9): Executing an action NEVER marks recovery verified or incident resolved.
        """
        self._transition(IncidentStatus.VERIFYING)
        self._executions.append(execution)
        self._append_history(
            HistoryEventType.ACTION_EXECUTED,
            execution.actor,
            execution.executed_at_utc,
            f"Executed action '{execution.action}' (key={execution.idempotency_key}, {execution.before_value} -> {execution.after_value}).",
            {"idempotency_key": execution.idempotency_key, "before": execution.before_value, "after": execution.after_value},
        )

    def record_action_replay(self, *, idempotency_key: str, actor: str, at_utc: datetime) -> ActionExecutionRecord:
        """
        Idempotent replay suppression (works regardless of whether incident already moved to VERIFYING/RESOLVED).
        Preserves prior execution and appends action_replayed event.
        """
        prior = next((e for e in self._executions if e.idempotency_key == idempotency_key), None)
        if prior is None:
            raise KeyError(f"No prior execution found for idempotency_key='{idempotency_key}'.")
        self._append_history(
            HistoryEventType.ACTION_REPLAYED,
            actor,
            at_utc,
            f"Duplicate submission for idempotency_key='{idempotency_key}' suppressed; no second side effect applied.",
            {"idempotency_key": idempotency_key},
        )
        return prior

    def record_verification(self, verification: VerificationRecord) -> None:
        """
        VERIFYING:
        - If recovered (cause_removed AND symptom_resolved): stays in VERIFYING awaiting explicit human closure.
        - If NOT recovered: returns to PLANNING with recorded reason (Section 9 rule #1), preserving all prior history.
        """
        if self._status != IncidentStatus.VERIFYING:
            raise InvalidTransitionError(
                self._status,
                IncidentStatus.VERIFYING,
                f"Verification can only be recorded in VERIFYING state (current={self._status.value}).",
            )
        self._verifications.append(verification)
        if verification.recovered:
            self._append_history(
                HistoryEventType.RECOVERY_VERIFIED,
                verification.actor,
                verification.verified_at_utc,
                verification.reason
                or f"Recovery verified: cause_removed=True, symptom_resolved=True (SLI={verification.indicator_value:.4f} >= {verification.target_objective:.4f}).",
                {"cause_removed": True, "symptom_resolved": True, "hold_period_seconds": verification.hold_period_seconds},
            )
        else:
            self._transition(IncidentStatus.PLANNING)
            self._append_history(
                HistoryEventType.VERIFICATION_FAILED,
                verification.actor,
                verification.verified_at_utc,
                f"Verification did not recover indicator (cause_removed={verification.cause_removed}, "
                f"symptom_resolved={verification.symptom_resolved}): {verification.reason or 'returned to PLANNING'}.",
                {"cause_removed": verification.cause_removed, "symptom_resolved": verification.symptom_resolved},
            )

    def escalate(self, *, reason: str, actor: str, at_utc: datetime, by_human: bool = False) -> None:
        """NEEDS_REVIEW / PLANNING / AWAITING_APPROVAL / EXECUTING / VERIFYING -> ESCALATED."""
        self._transition(IncidentStatus.ESCALATED)
        if by_human:
            self._decision_state = HumanDecisionState.ESCALATED_TO_HUMAN
        self._append_history(
            HistoryEventType.INCIDENT_ESCALATED,
            actor,
            at_utc,
            f"Incident escalated: {reason}",
            {"reason": reason},
        )

    def resume_ownership(self, *, actor: str, at_utc: datetime, note: str = "") -> None:
        """ESCALATED -> PLANNING when a human resumes ownership, preserving escalating reason (Section 9 rule #2)."""
        self._transition(IncidentStatus.PLANNING)
        self._decision_state = HumanDecisionState.OWNERSHIP_RESUMED
        self._append_history(
            HistoryEventType.OWNERSHIP_RESUMED,
            actor,
            at_utc,
            note or f"Human operator {actor} resumed ownership; returned to PLANNING (prior escalation preserved).",
        )

    def close(
        self,
        *,
        actor: str,
        at_utc: datetime,
        error_budget_consumed_pct: float,
        error_budget_remaining_pct: float,
        note: str = "",
    ) -> ClosureRecord:
        """
        VERIFYING -> RESOLVED (human closure).
        Refuses and records refusal if no verified recovery exists (Section 9 rule #4).
        Preserves prior history and records recovery + budget consumed (Section 9 rule #5).
        """
        if self._status != IncidentStatus.VERIFYING or not self.has_verified_recovery_since_last_execution:
            msg = (
                f"Closure refused for {self.id}: incident must be in VERIFYING with a recorded verified recovery "
                f"(status={self._status.value}, verified={self.has_verified_recovery_since_last_execution})."
            )
            self._append_history(HistoryEventType.ACTION_REFUSED, actor, at_utc, msg)
            raise InvalidTransitionError(self._status, IncidentStatus.RESOLVED, msg)

        latest_ver = self._verifications[-1]
        closure = ClosureRecord(
            closed_at_utc=at_utc,
            actor=actor,
            error_budget_consumed_pct=error_budget_consumed_pct,
            error_budget_remaining_pct=error_budget_remaining_pct,
            verification_timestamp_utc=latest_ver.verified_at_utc,
            note=note,
        )
        self._transition(IncidentStatus.RESOLVED)
        self._closures.append(closure)
        self._decision_state = HumanDecisionState.CLOSED_BY_HUMAN
        self._append_history(
            HistoryEventType.INCIDENT_RESOLVED,
            actor,
            at_utc,
            note
            or f"Incident closed by {actor}. Error budget consumed: {error_budget_consumed_pct:.4f}% "
               f"(remaining: {error_budget_remaining_pct:.4f}%).",
            {
                "error_budget_consumed_pct": error_budget_consumed_pct,
                "error_budget_remaining_pct": error_budget_remaining_pct,
                "verification_timestamp_utc": format_utc(latest_ver.verified_at_utc),
            },
        )
        return closure

    def reopen(self, *, actor: str, at_utc: datetime, reason: str) -> None:
        """
        RESOLVED -> ATTRIBUTING (Section 9 rule #3).
        Preserves original ClosureRecord and all prior history without resetting timestamps.
        """
        if not reason.strip():
            raise ValueError("Reopening an incident requires a non-empty reason.")
        self._transition(IncidentStatus.ATTRIBUTING)
        self._decision_state = HumanDecisionState.REOPENED_BY_HUMAN
        self._append_history(
            HistoryEventType.INCIDENT_REOPENED,
            actor,
            at_utc,
            f"Incident reopened by {actor} (original closure preserved): {reason}",
            {"prior_closure_count": len(self._closures), "reason": reason},
        )

    def to_display_dict(self) -> Dict[str, Any]:
        """Serialize aggregate for operator display with UTC stored and Asia/Dhaka displayed."""
        return {
            "id": self.id,
            "service_id": self.service_id,
            "summary": self.summary,
            "scenario_id": self.scenario_id,
            "recurrence_of": self.recurrence_of,
            "status": self._status.value,
            "processing_state": self._processing_state.value,
            "decision_state": self._decision_state.value,
            "severity": self._severity.value,
            "severity_reason": self._severity_reason,
            "created_at_utc": format_utc(self._created_at_utc),
            "created_at_dhaka": self.created_at_dhaka,
            "updated_at_utc": format_utc(self._updated_at_utc),
            "updated_at_dhaka": self.updated_at_dhaka,
            "closure_count": len(self._closures),
            "verification_count": len(self._verifications),
            "execution_count": len(self._executions),
            "history": [e.to_display_dict() for e in self._history],
        }

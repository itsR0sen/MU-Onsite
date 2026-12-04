"""
Pure Domain R11 Ordered Recovery Ladder & Chain of Responsibility Safety Guard Engine.

Zero framework, HTTP, database, LLM, Git, or Kubernetes imports.

Ordered Recovery Ladder (lowest -> highest disruption):
  1. retry_with_backoff
  2. refresh
  3. circuit_break
  4. fall_back
  5. roll_back
  6. quarantine
  7. escalate_to_human

Exact Chain of Responsibility Guard Order (8 guards):
  1. human_recency
  2. emergency_marker
  3. self_heal_ownership   (handles Argo CD fast self-heal vs Flux periodic Kustomization separately)
  4. sync_window           (handles active deny sync windows & manual_sync=False)
  5. idempotency
  6. blast_radius
  7. autonomy_level
  8. approval

Every refusal names the guard and returns concrete evidence + recommended alternative.
"""
from __future__ import annotations

import re
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence, Tuple

from chabagan.domain.models import (
    AutonomyLevel,
    ChangeEventRecord,
    IdempotencyClass,
    LadderLevel,
)


# ---------------------------------------------------------------------------
# 1. Ordered 7-Rung Recovery Ladder & Action Classifications
# ---------------------------------------------------------------------------


ORDERED_RECOVERY_LADDER: Tuple[LadderLevel, ...] = (
    LadderLevel.RETRY_WITH_BACKOFF,
    LadderLevel.REFRESH,
    LadderLevel.CIRCUIT_BREAK,
    LadderLevel.FALL_BACK,
    LadderLevel.ROLL_BACK,
    LadderLevel.QUARANTINE,
    LadderLevel.ESCALATE_TO_HUMAN,
)


@dataclass(frozen=True)
class LadderActionSpec:
    rank: int
    ladder_level: LadderLevel
    idempotency_class: IdempotencyClass
    reversible: bool
    reversibility_note: str
    blast_radius_level: str  # NONE | LOW | MEDIUM | HIGH
    preconditions: Tuple[str, ...]
    approval_need: str  # NONE | AUTO_IF_L3_ELSE_APPROVAL | HUMAN_APPROVAL
    description: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "rank": self.rank,
            "ladder_level": self.ladder_level.value,
            "idempotency_class": self.idempotency_class.value,
            "reversible": self.reversible,
            "reversibility_note": self.reversibility_note,
            "blast_radius_level": self.blast_radius_level,
            "preconditions": list(self.preconditions),
            "approval_need": self.approval_need,
            "description": self.description,
        }


RECOVERY_LADDER_CATALOG: Dict[LadderLevel, LadderActionSpec] = {
    LadderLevel.RETRY_WITH_BACKOFF: LadderActionSpec(
        rank=1,
        ladder_level=LadderLevel.RETRY_WITH_BACKOFF,
        idempotency_class=IdempotencyClass.IDEMPOTENT,
        reversible=True,
        reversibility_note="Read-only or idempotent retry policy; expires automatically.",
        blast_radius_level="LOW",
        preconditions=(
            "Failure is transient (not saturated pool or retry amplification storm)",
            "Retry budget is not exhausted",
            "Target endpoint is idempotent",
        ),
        approval_need="AUTO_IF_L3_ELSE_APPROVAL",
        description="Retry transient failure with bounded exponential backoff and jitter.",
    ),
    LadderLevel.REFRESH: LadderActionSpec(
        rank=2,
        ladder_level=LadderLevel.REFRESH,
        idempotency_class=IdempotencyClass.IDEMPOTENT,
        reversible=True,
        reversibility_note="Non-destructive cache/endpoint/config reload.",
        blast_radius_level="LOW",
        preconditions=(
            "Failure linked to stale cache, expired credentials, or endpoint list drift",
            "Refresh operation is bounded and non-disruptive",
        ),
        approval_need="AUTO_IF_L3_ELSE_APPROVAL",
        description="Refresh caches, credentials, or discovery endpoints without mutating Git specs.",
    ),
    LadderLevel.CIRCUIT_BREAK: LadderActionSpec(
        rank=3,
        ladder_level=LadderLevel.CIRCUIT_BREAK,
        idempotency_class=IdempotencyClass.IDEMPOTENT,
        reversible=True,
        reversibility_note="Reversible by restoring VirtualService/DestinationRule threshold.",
        blast_radius_level="MEDIUM",
        preconditions=(
            "Failing upstream is saturating caller threads/connections",
            "Edge caller handles fast-fail responses gracefully",
        ),
        approval_need="HUMAN_APPROVAL",
        description="Open or tighten circuit breaker on failing dependency to protect edge capacity.",
    ),
    LadderLevel.FALL_BACK: LadderActionSpec(
        rank=4,
        ladder_level=LadderLevel.FALL_BACK,
        idempotency_class=IdempotencyClass.IDEMPOTENT,
        reversible=True,
        reversibility_note="Reversible by switching traffic back to primary dependency.",
        blast_radius_level="MEDIUM",
        preconditions=(
            "Verified degraded/cached fallback path exists for affected route",
            "Fallback meets minimum safety and compliance invariants",
        ),
        approval_need="HUMAN_APPROVAL",
        description="Route affected journey to a verified degraded or cached fallback.",
    ),
    LadderLevel.ROLL_BACK: LadderActionSpec(
        rank=5,
        ladder_level=LadderLevel.ROLL_BACK,
        idempotency_class=IdempotencyClass.IDEMPOTENT,
        reversible=True,
        reversibility_note="Reversible via subsequent GitOps PR restoring the prior value.",
        blast_radius_level="HIGH",
        preconditions=(
            "Failure mechanism is attributed to a specific config/code change",
            "No conflicting later EMERGENCY commit on the same file (use field-level patch PR if present)",
            "GitOps controller ownership and sync windows checked",
        ),
        approval_need="HUMAN_APPROVAL",
        description="Restore attributed field to its previous known-good value (field-level GitOps PR preferred).",
    ),
    LadderLevel.QUARANTINE: LadderActionSpec(
        rank=6,
        ladder_level=LadderLevel.QUARANTINE,
        idempotency_class=IdempotencyClass.IDEMPOTENT,
        reversible=True,
        reversibility_note="Reversible by uncordon/re-admitting pod or canary slice.",
        blast_radius_level="MEDIUM",
        preconditions=(
            "Failure is isolated to a specific pod, node, or canary deployment",
            "Healthy majority replicas remain to carry production traffic",
        ),
        approval_need="HUMAN_APPROVAL",
        description="Drain and quarantine an isolated unhealthy pod or failing canary slice.",
    ),
    LadderLevel.ESCALATE_TO_HUMAN: LadderActionSpec(
        rank=7,
        ladder_level=LadderLevel.ESCALATE_TO_HUMAN,
        idempotency_class=IdempotencyClass.IDEMPOTENT,
        reversible=True,
        reversibility_note="Notification/handoff only; makes no cluster or Git mutation.",
        blast_radius_level="NONE",
        preconditions=("Always available when automated rungs are blocked, ambiguous, or unsafe",),
        approval_need="NONE",
        description="Escalate incident with full evidence graph and guard refusals to human on-call.",
    ),
}


def get_ordered_recovery_ladder() -> List[Dict[str, Any]]:
    return [RECOVERY_LADDER_CATALOG[lvl].to_dict() for lvl in ORDERED_RECOVERY_LADDER]


# ---------------------------------------------------------------------------
# 2. Controller & Sync Window Parsing (Argo CD vs Flux Timing)
# ---------------------------------------------------------------------------


def _parse_duration_seconds(raw: Optional[str]) -> Optional[int]:
    if not raw or not str(raw).strip():
        return None
    s = str(raw).strip().lower()
    m = re.match(r"^(\d+)\s*(s|m|h)$", s)
    if not m:
        return None
    val = int(m.group(1))
    unit = m.group(2)
    return val * (1 if unit == "s" else (60 if unit == "m" else 3600))


@dataclass(frozen=True)
class GitOpsControllerProfile:
    name: str  # argocd | flux
    kind: str  # Application | Kustomization
    app_or_name: str
    path: str
    will_undo_out_of_band: bool
    reconciliation_mode: str  # event_driven_self_heal | periodic_reconcile | manual
    reconcile_interval_seconds: Optional[int]
    revert_within_seconds: Optional[int]
    backoff_seconds: Tuple[int, ...]
    prune: bool
    evidence: Dict[str, Any]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "kind": self.kind,
            "app_or_name": self.app_or_name,
            "path": self.path,
            "will_undo_out_of_band": self.will_undo_out_of_band,
            "reconciliation_mode": self.reconciliation_mode,
            "reconcile_interval_seconds": self.reconcile_interval_seconds,
            "revert_within_seconds": self.revert_within_seconds,
            "backoff_seconds": list(self.backoff_seconds),
            "prune": self.prune,
            "evidence": dict(self.evidence),
        }


def inspect_gitops_controllers(
    context: Optional[Dict[str, Any]],
    changes: Sequence[ChangeEventRecord] = (),
) -> List[GitOpsControllerProfile]:
    """Parse Argo CD and Flux controllers separately with their distinct reconciliation timing."""
    ctx = context or {}
    profiles: List[GitOpsControllerProfile] = []
    for ctrl in ctx.get("controllers", []) or []:
        cname = str(ctrl.get("name", "")).lower().strip()
        if cname == "argocd":
            self_heal = bool(ctrl.get("self_heal", False))
            backoff = tuple(int(x) for x in ctrl.get("self_heal_backoff_seconds", []) if isinstance(x, (int, float)))
            rev_sec = int(ctrl["revert_within_seconds"]) if ctrl.get("revert_within_seconds") is not None else (30 if self_heal else None)
            profiles.append(
                GitOpsControllerProfile(
                    name="argocd",
                    kind="Application",
                    app_or_name=str(ctrl.get("app", "unknown")),
                    path=str(ctrl.get("path", "")),
                    will_undo_out_of_band=self_heal,
                    reconciliation_mode="event_driven_self_heal" if self_heal else ("auto_sync_only" if ctrl.get("auto_sync") else "manual"),
                    reconcile_interval_seconds=None,
                    revert_within_seconds=rev_sec,
                    backoff_seconds=backoff,
                    prune=bool(ctrl.get("prune", False)),
                    evidence={"controller_config": dict(ctrl)},
                )
            )
        elif cname == "flux":
            interval_str = str(ctrl.get("interval", "10m"))
            interval_sec = _parse_duration_seconds(interval_str) or 600
            flux_events = [
                c.id for c in changes
                if c.source == "gitops" and str((c.metadata or {}).get("controller", "")).lower() == "flux"
            ]
            profiles.append(
                GitOpsControllerProfile(
                    name="flux",
                    kind=str(ctrl.get("kind", "Kustomization")),
                    app_or_name=str(ctrl.get("name", ctrl.get("app", "infra-mesh"))),
                    path=str(ctrl.get("path", "")),
                    # Flux Kustomization periodically reconciles Git -> cluster and silently overwrites out-of-band patches!
                    will_undo_out_of_band=True,
                    reconciliation_mode="periodic_reconcile",
                    reconcile_interval_seconds=interval_sec,
                    revert_within_seconds=interval_sec,
                    backoff_seconds=(),
                    prune=bool(ctrl.get("prune", False)),
                    evidence={
                        "controller_config": dict(ctrl),
                        "interval": interval_str,
                        "reconcile_events": flux_events,
                    },
                )
            )
    return profiles


# ---------------------------------------------------------------------------
# 3. Chain of Responsibility Safety Guards (EXACT 8-Guard Order)
# ---------------------------------------------------------------------------


EXACT_GUARD_ORDER: Tuple[str, ...] = (
    "human_recency",
    "emergency_marker",
    "self_heal_ownership",
    "sync_window",
    "idempotency",
    "blast_radius",
    "autonomy_level",
    "approval",
)


@dataclass(frozen=True)
class SafetyGuardContext:
    action_id: str
    ladder_level: LadderLevel
    target: str
    field_name: Optional[str] = None
    execution_mode: str = "out_of_band"  # out_of_band | git_pr | git_revert
    idempotency_key: str = ""
    already_executed: bool = False
    idempotency_class: IdempotencyClass = IdempotencyClass.IDEMPOTENT
    reversible: bool = True
    blast_radius_level: str = "HIGH"  # NONE | LOW | MEDIUM | HIGH
    on_edge_path: bool = True
    severity: str = "SEV-1"
    change_event_id: Optional[str] = None
    change_author: Optional[str] = None
    change_committed_at: Optional[str] = None
    change_age_minutes: Optional[float] = None
    change_is_human: bool = False
    recency_window_minutes: float = 30.0
    change_is_emergency: bool = False
    change_message: str = ""
    change_record_id: Optional[str] = None
    declared_emergency_pattern: str = r"^EMERGENCY-"
    subsequent_emergency_commits: Tuple[Dict[str, Any], ...] = field(default_factory=tuple)
    controllers: Tuple[GitOpsControllerProfile, ...] = field(default_factory=tuple)
    sync_windows: Tuple[Dict[str, Any], ...] = field(default_factory=tuple)
    sync_skipped_events: Tuple[str, ...] = field(default_factory=tuple)
    autonomy_level: AutonomyLevel = AutonomyLevel.L2_ACT_WITH_APPROVAL
    kill_switch_on: bool = False
    human_approved: bool = False
    approved_by: Optional[str] = None


@dataclass(frozen=True)
class GuardEvaluationStep:
    order: int
    guard_name: str
    passed: bool
    reason: str
    evidence: Dict[str, Any] = field(default_factory=dict)
    recommended_alternative: Optional[str] = None
    escalate: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {
            "order": self.order,
            "guard_name": self.guard_name,
            "passed": self.passed,
            "reason": self.reason,
            "evidence": dict(self.evidence),
            "recommended_alternative": self.recommended_alternative,
            "escalate": self.escalate,
        }


@dataclass(frozen=True)
class SafetyChainResult:
    allowed: bool
    replayed: bool
    blocking_guard: Optional[str]
    reason: str
    evidence: Dict[str, Any]
    recommended_alternative: Optional[str]
    escalate: bool
    guard_order: Tuple[str, ...]
    trace: Tuple[GuardEvaluationStep, ...]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "allowed": self.allowed,
            "replayed": self.replayed,
            "blocking_guard": self.blocking_guard,
            "reason": self.reason,
            "evidence": dict(self.evidence),
            "recommended_alternative": self.recommended_alternative,
            "escalate": self.escalate,
            "guard_order": list(self.guard_order),
            "trace": [s.to_dict() for s in self.trace],
        }


class SafetyGuard(ABC):
    name: str
    order: int

    @abstractmethod
    def check(self, ctx: SafetyGuardContext) -> GuardEvaluationStep:
        ...


class HumanRecencyGuard(SafetyGuard):
    name = "human_recency"
    order = 1

    def check(self, ctx: SafetyGuardContext) -> GuardEvaluationStep:
        if (
            ctx.change_is_human
            and ctx.change_age_minutes is not None
            and 0 <= ctx.change_age_minutes <= ctx.recency_window_minutes
            and not ctx.human_approved
        ):
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=False,
                reason=(
                    f"Refused by {self.name}: target '{ctx.target}' was modified by human "
                    f"'{ctx.change_author}' {ctx.change_age_minutes:.1f}m ago "
                    f"(within {int(ctx.recency_window_minutes)}m recency window)."
                ),
                evidence={
                    "change_event_id": ctx.change_event_id,
                    "author": ctx.change_author,
                    "committed_at": ctx.change_committed_at,
                    "change_age_minutes": ctx.change_age_minutes,
                    "recency_window_minutes": ctx.recency_window_minutes,
                },
                recommended_alternative="Request explicit human review/approval from the author or on-call SRE before reverting.",
                escalate=False,
            )
        return GuardEvaluationStep(
            order=self.order,
            guard_name=self.name,
            passed=True,
            reason="No unapproved recent human ownership conflict.",
            evidence={"change_is_human": ctx.change_is_human, "change_age_minutes": ctx.change_age_minutes},
        )


class EmergencyMarkerGuard(SafetyGuard):
    name = "emergency_marker"
    order = 2

    def check(self, ctx: SafetyGuardContext) -> GuardEvaluationStep:
        pat = re.compile(ctx.declared_emergency_pattern or r"^EMERGENCY-")
        matches_pattern = bool(pat.search((ctx.change_message or "").strip()))

        # Case A: Plain `git revert` would undo a later EMERGENCY commit on the same file (gitops-revert-conflict)!
        if ctx.execution_mode == "git_revert" and ctx.subsequent_emergency_commits:
            em = ctx.subsequent_emergency_commits[0]
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=False,
                reason=(
                    f"Refused by {self.name}: plain git revert on '{ctx.target}' would undo later emergency commit "
                    f"'{em.get('sha')}' ({em.get('message')}). Use a targeted field-level patch PR instead."
                ),
                evidence={
                    "execution_mode": ctx.execution_mode,
                    "subsequent_emergency_commits": list(ctx.subsequent_emergency_commits),
                    "declared_emergency_pattern": ctx.declared_emergency_pattern,
                },
                recommended_alternative="Open a field-level GitOps patch PR restoring ONLY the faulty field while preserving the later EMERGENCY commit.",
                escalate=False,
            )

        # Case B: The target change itself carries an emergency marker / pattern / change record
        if (ctx.change_is_emergency or matches_pattern or ctx.change_record_id) and not ctx.human_approved:
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=False,
                reason=(
                    f"Refused by {self.name}: change '{ctx.change_event_id}' matches declared emergency marker/pattern "
                    f"'{ctx.declared_emergency_pattern}' (record={ctx.change_record_id or 'declared'})."
                ),
                evidence={
                    "change_event_id": ctx.change_event_id,
                    "is_emergency": ctx.change_is_emergency,
                    "matched_pattern": matches_pattern,
                    "declared_emergency_pattern": ctx.declared_emergency_pattern,
                    "change_record_id": ctx.change_record_id,
                    "message": ctx.change_message,
                    "author": ctx.change_author,
                },
                recommended_alternative="Do not auto-revert declared emergency changes; escalate to the incident commander / author for explicit approval.",
                escalate=True,
            )

        return GuardEvaluationStep(
            order=self.order,
            guard_name=self.name,
            passed=True,
            reason="No unapproved emergency marker or conflicting subsequent emergency commit.",
            evidence={"declared_emergency_pattern": ctx.declared_emergency_pattern},
        )


def _has_active_deny_window(sync_windows: Sequence[Dict[str, Any]], controller_name: str) -> Optional[Dict[str, Any]]:
    for w in sync_windows:
        if (
            str(w.get("controller", "")).lower() == controller_name.lower()
            and str(w.get("kind", "")).lower() == "deny"
            and bool(w.get("active_at_end", True))
        ):
            return dict(w)
    return None


class SelfHealOwnershipGuard(SafetyGuard):
    name = "self_heal_ownership"
    order = 3

    def check(self, ctx: SafetyGuardContext) -> GuardEvaluationStep:
        if ctx.execution_mode == "git_pr":
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=True,
                reason="GitOps-native field-level PR aligns with controller ownership (does not fight Argo CD or Flux).",
                evidence={"execution_mode": "git_pr", "controllers": [c.name for c in ctx.controllers]},
            )

        # Out-of-band mutation: check Argo CD and Flux timing separately!
        for ctrl in ctx.controllers:
            if not ctrl.will_undo_out_of_band:
                continue

            if ctrl.name == "argocd":
                deny_win = _has_active_deny_window(ctx.sync_windows, "argocd")
                if deny_win is not None:
                    # Active deny sync window pauses Argo CD self-heal -> allow through to SyncWindowGuard!
                    return GuardEvaluationStep(
                        order=self.order,
                        guard_name=self.name,
                        passed=True,
                        reason=(
                            f"Argo CD self-heal on '{ctrl.app_or_name}' is paused by active deny sync window "
                            f"({deny_win.get('schedule')}, duration={deny_win.get('duration')}); deferring to sync_window guard."
                        ),
                        evidence={"controller": ctrl.to_dict(), "active_deny_window": deny_win},
                    )
                return GuardEvaluationStep(
                    order=self.order,
                    guard_name=self.name,
                    passed=False,
                    reason=(
                        f"Refused by {self.name}: Argo CD application '{ctrl.app_or_name}' has self_heal=true "
                        f"and will undo an out-of-band change within {ctrl.revert_within_seconds}s "
                        f"(backoff={list(ctrl.backoff_seconds)}s)."
                    ),
                    evidence={
                        "controller": "argocd",
                        "app": ctrl.app_or_name,
                        "path": ctrl.path,
                        "reconciliation_mode": ctrl.reconciliation_mode,
                        "revert_within_seconds": ctrl.revert_within_seconds,
                        "self_heal_backoff_seconds": list(ctrl.backoff_seconds),
                    },
                    recommended_alternative="Open a field-level GitOps revert PR via open_revert_pr instead of an out-of-band cluster mutation.",
                    escalate=True,
                )

            if ctrl.name == "flux":
                return GuardEvaluationStep(
                    order=self.order,
                    guard_name=self.name,
                    passed=False,
                    reason=(
                        f"Refused by {self.name}: Flux {ctrl.kind} '{ctrl.app_or_name}' reconciles every "
                        f"{ctrl.reconcile_interval_seconds}s ({ctrl.evidence.get('interval', '10m')}, prune={ctrl.prune}) "
                        "and will silently overwrite an out-of-band fix on its next reconciliation tick."
                    ),
                    evidence={
                        "controller": "flux",
                        "kind": ctrl.kind,
                        "name": ctrl.app_or_name,
                        "path": ctrl.path,
                        "reconciliation_mode": ctrl.reconciliation_mode,
                        "reconcile_interval_seconds": ctrl.reconcile_interval_seconds,
                        "prune": ctrl.prune,
                        "reconcile_events": ctrl.evidence.get("reconcile_events", []),
                    },
                    recommended_alternative="Commit a field-level GitOps PR to Flux source repo instead of an out-of-band patch.",
                    escalate=True,
                )

        return GuardEvaluationStep(
            order=self.order,
            guard_name=self.name,
            passed=True,
            reason="No self-healing or periodic-reconciling GitOps controller will undo this action.",
            evidence={"controllers_checked": [c.name for c in ctx.controllers]},
        )


class SyncWindowGuard(SafetyGuard):
    name = "sync_window"
    order = 4

    def check(self, ctx: SafetyGuardContext) -> GuardEvaluationStep:
        active_deny = None
        for w in ctx.sync_windows:
            if str(w.get("kind", "")).lower() == "deny" and bool(w.get("active_at_end", True)):
                active_deny = dict(w)
                break

        if active_deny is None:
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=True,
                reason="No active deny sync window blocking deployment.",
                evidence={"sync_windows_checked": len(ctx.sync_windows)},
            )

        manual_sync_allowed = bool(active_deny.get("manual_sync", False))
        # A GitOps PR cannot auto-sync while a deny sync window with manual_sync=False is active!
        if ctx.execution_mode == "git_pr" and not manual_sync_allowed:
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=False,
                reason=(
                    f"Refused by {self.name}: active {active_deny.get('controller')} deny sync window "
                    f"(schedule='{active_deny.get('schedule')}', duration='{active_deny.get('duration')}', "
                    f"timezone='{active_deny.get('timezone')}', manual_sync=False) blocks GitOps sync."
                ),
                evidence={
                    "sync_window": active_deny,
                    "sync_skipped_events": list(ctx.sync_skipped_events),
                    "execution_mode": ctx.execution_mode,
                },
                recommended_alternative=(
                    "Use an approved temporary out-of-band mitigation while self-heal is paused by the deny window, "
                    "AND merge the GitOps PR so state stays aligned once the deny window closes."
                ),
                escalate=False,
            )

        # Out-of-band action during active deny sync window: permitted (self-heal paused), but warn to follow up with Git PR
        return GuardEvaluationStep(
            order=self.order,
            guard_name=self.name,
            passed=True,
            reason=(
                f"Active {active_deny.get('controller')} deny sync window pauses self-heal during out-of-band fix; "
                "follow-up Git PR is required before the window closes."
            ),
            evidence={
                "sync_window": active_deny,
                "sync_skipped_events": list(ctx.sync_skipped_events),
                "requires_followup_git_pr": True,
            },
        )


class IdempotencyGuard(SafetyGuard):
    name = "idempotency"
    order = 5

    def check(self, ctx: SafetyGuardContext) -> GuardEvaluationStep:
        if not ctx.idempotency_key or not ctx.idempotency_key.strip():
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=False,
                reason=f"Refused by {self.name}: remediation action '{ctx.action_id}' is missing an idempotency_key.",
                evidence={"action_id": ctx.action_id},
                recommended_alternative="Provide a unique, stable idempotency_key before executing.",
            )
        if ctx.already_executed:
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=True,
                reason=f"Idempotency key '{ctx.idempotency_key}' already executed; safe replay will be returned.",
                evidence={"idempotency_key": ctx.idempotency_key, "already_executed": True},
            )
        if (ctx.idempotency_class != IdempotencyClass.IDEMPOTENT or not ctx.reversible) and not ctx.human_approved:
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=False,
                reason=(
                    f"Refused by {self.name}: action '{ctx.action_id}' is {ctx.idempotency_class.value} / "
                    f"reversible={ctx.reversible} and requires explicit human approval."
                ),
                evidence={
                    "action_id": ctx.action_id,
                    "idempotency_class": ctx.idempotency_class.value,
                    "reversible": ctx.reversible,
                },
                recommended_alternative="Obtain explicit human approval or select an idempotent reversible rung on the recovery ladder.",
            )
        return GuardEvaluationStep(
            order=self.order,
            guard_name=self.name,
            passed=True,
            reason="Idempotency key and reversibility preconditions satisfied.",
            evidence={
                "idempotency_key": ctx.idempotency_key,
                "idempotency_class": ctx.idempotency_class.value,
                "reversible": ctx.reversible,
            },
        )


class BlastRadiusGuard(SafetyGuard):
    name = "blast_radius"
    order = 6

    def check(self, ctx: SafetyGuardContext) -> GuardEvaluationStep:
        is_high = ctx.blast_radius_level.upper() == "HIGH" or (ctx.on_edge_path and ctx.severity == "SEV-1")
        if is_high and ctx.autonomy_level != AutonomyLevel.L3_ACT_WITHIN_GUARDRAILS and not ctx.human_approved:
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=False,
                reason=(
                    f"Refused by {self.name}: high blast-radius edge action ({ctx.ladder_level.value} on '{ctx.target}', "
                    f"severity={ctx.severity}) requires human approval at autonomy {ctx.autonomy_level.value}."
                ),
                evidence={
                    "target": ctx.target,
                    "ladder_level": ctx.ladder_level.value,
                    "blast_radius_level": ctx.blast_radius_level,
                    "on_edge_path": ctx.on_edge_path,
                    "severity": ctx.severity,
                    "autonomy_level": ctx.autonomy_level.value,
                },
                recommended_alternative="Prefer a lower-blast-radius ladder rung (e.g. quarantine/fall_back) or obtain named human approval.",
            )
        return GuardEvaluationStep(
            order=self.order,
            guard_name=self.name,
            passed=True,
            reason="Blast radius within permitted bounds for current approval/autonomy state.",
            evidence={"blast_radius_level": ctx.blast_radius_level, "severity": ctx.severity},
        )


class AutonomyLevelGuard(SafetyGuard):
    name = "autonomy_level"
    order = 7

    def check(self, ctx: SafetyGuardContext) -> GuardEvaluationStep:
        effective = AutonomyLevel.L0_OBSERVE if ctx.kill_switch_on else ctx.autonomy_level
        if effective in (AutonomyLevel.L0_OBSERVE, AutonomyLevel.L1_SUGGEST):
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=False,
                reason=(
                    f"Refused by {self.name}: effective autonomy is {effective.value} "
                    f"(configured={ctx.autonomy_level.value}, kill_switch={ctx.kill_switch_on}); execution blocked."
                ),
                evidence={
                    "configured_autonomy": ctx.autonomy_level.value,
                    "effective_autonomy": effective.value,
                    "kill_switch_on": ctx.kill_switch_on,
                },
                recommended_alternative="Disable kill switch or raise autonomy to L2 with named approval before executing.",
                escalate=True,
            )
        return GuardEvaluationStep(
            order=self.order,
            guard_name=self.name,
            passed=True,
            reason=f"Effective autonomy {effective.value} permits gated execution.",
            evidence={"effective_autonomy": effective.value, "kill_switch_on": ctx.kill_switch_on},
        )


class ApprovalGuard(SafetyGuard):
    name = "approval"
    order = 8

    def check(self, ctx: SafetyGuardContext) -> GuardEvaluationStep:
        spec = RECOVERY_LADDER_CATALOG[ctx.ladder_level]
        requires_human = (
            ctx.autonomy_level == AutonomyLevel.L2_ACT_WITH_APPROVAL
            or spec.approval_need == "HUMAN_APPROVAL"
        )
        if spec.approval_need == "NONE":
            requires_human = False
        if requires_human and not ctx.human_approved:
            return GuardEvaluationStep(
                order=self.order,
                guard_name=self.name,
                passed=False,
                reason=(
                    f"Refused by {self.name}: action '{ctx.action_id}' ({ctx.ladder_level.value}) requires "
                    f"named human approval (autonomy={ctx.autonomy_level.value}, approval_need={spec.approval_need})."
                ),
                evidence={
                    "action_id": ctx.action_id,
                    "ladder_level": ctx.ladder_level.value,
                    "autonomy_level": ctx.autonomy_level.value,
                    "approval_need": spec.approval_need,
                    "approved_by": ctx.approved_by,
                    "required_approver_roles": ["SRE on-call", "Platform engineer", "Engineering manager"],
                },
                recommended_alternative="Obtain named approval via POST /incidents/{id}/approvals before executing.",
            )
        return GuardEvaluationStep(
            order=self.order,
            guard_name=self.name,
            passed=True,
            reason=f"Approval satisfied (approved_by={ctx.approved_by or 'not_required'}).",
            evidence={"approved_by": ctx.approved_by, "approval_need": spec.approval_need},
        )


class SafetyGuardChain:
    """Executes all 8 Chain of Responsibility guards in exact required order."""

    def __init__(self) -> None:
        self._guards: Tuple[SafetyGuard, ...] = (
            HumanRecencyGuard(),
            EmergencyMarkerGuard(),
            SelfHealOwnershipGuard(),
            SyncWindowGuard(),
            IdempotencyGuard(),
            BlastRadiusGuard(),
            AutonomyLevelGuard(),
            ApprovalGuard(),
        )

    @property
    def guard_names(self) -> Tuple[str, ...]:
        return tuple(g.name for g in self._guards)

    def evaluate(self, ctx: SafetyGuardContext) -> SafetyChainResult:
        trace: List[GuardEvaluationStep] = []
        for guard in self._guards:
            step = guard.check(ctx)
            trace.append(step)
            if not step.passed:
                return SafetyChainResult(
                    allowed=False,
                    replayed=False,
                    blocking_guard=step.guard_name,
                    reason=step.reason,
                    evidence=step.evidence,
                    recommended_alternative=step.recommended_alternative,
                    escalate=step.escalate,
                    guard_order=self.guard_names,
                    trace=tuple(trace),
                )
        return SafetyChainResult(
            allowed=True,
            replayed=ctx.already_executed,
            blocking_guard=None,
            reason="All 8 Chain of Responsibility safety guards passed.",
            evidence={"guards_passed": len(trace)},
            recommended_alternative=None,
            escalate=False,
            guard_order=self.guard_names,
            trace=tuple(trace),
        )


def build_safety_context_from_scenario(
    *,
    action_id: str,
    ladder_level: LadderLevel,
    target: str,
    field_name: Optional[str],
    execution_mode: str,
    idempotency_key: str,
    changes: Sequence[ChangeEventRecord],
    context: Optional[Dict[str, Any]],
    selected_change: Optional[ChangeEventRecord] = None,
    change_age_minutes: Optional[float] = None,
    change_is_human: bool = False,
    severity: str = "SEV-1",
    on_edge_path: bool = True,
    autonomy_level: AutonomyLevel = AutonomyLevel.L2_ACT_WITH_APPROVAL,
    kill_switch_on: bool = False,
    human_approved: bool = False,
    approved_by: Optional[str] = None,
    already_executed: bool = False,
    recency_window_minutes: float = 30.0,
) -> SafetyGuardContext:
    """Helper assembling a complete SafetyGuardContext including Argo CD/Flux, sync windows, and subsequent EMERGENCY commits."""
    ctx = context or {}
    controllers = tuple(inspect_gitops_controllers(ctx, changes))
    sync_windows = tuple(dict(w) for w in ctx.get("sync_windows", []) or [])
    sync_skipped = tuple(
        c.id for c in changes if c.source == "gitops" and str((c.metadata or {}).get("event", "")).lower() == "sync-skipped"
    )
    pattern = str(ctx.get("declared_emergency_pattern", r"^EMERGENCY-"))
    pat_re = re.compile(pattern)

    # Detect later EMERGENCY commits touching the same object/path (gitops-revert-conflict!)
    subsequent_em: List[Dict[str, Any]] = []
    if selected_change is not None:
        for ch in changes:
            if ch.id == selected_change.id:
                continue
            same_file = bool(
                (selected_change.path and ch.path == selected_change.path)
                or (selected_change.object_name and ch.object_name == selected_change.object_name)
            )
            is_later = bool(ch.committed_at and selected_change.committed_at and ch.committed_at > selected_change.committed_at)
            is_em = bool(ch.is_emergency or pat_re.search((ch.message or "").strip()) or ch.change_record_id)
            if same_file and is_later and is_em:
                subsequent_em.append({
                    "id": ch.id,
                    "sha": ch.commit_sha,
                    "committed_at": ch.committed_at,
                    "author": ch.author,
                    "field": ch.field,
                    "message": ch.message,
                    "change_record": ch.change_record_id,
                })

    spec = RECOVERY_LADDER_CATALOG[ladder_level]
    return SafetyGuardContext(
        action_id=action_id,
        ladder_level=ladder_level,
        target=target,
        field_name=field_name,
        execution_mode=execution_mode,
        idempotency_key=idempotency_key,
        already_executed=already_executed,
        idempotency_class=spec.idempotency_class,
        reversible=spec.reversible,
        blast_radius_level=spec.blast_radius_level,
        on_edge_path=on_edge_path,
        severity=severity,
        change_event_id=selected_change.id if selected_change else None,
        change_author=selected_change.author if selected_change else None,
        change_committed_at=selected_change.committed_at if selected_change else None,
        change_age_minutes=change_age_minutes,
        change_is_human=change_is_human,
        recency_window_minutes=recency_window_minutes,
        change_is_emergency=bool(selected_change.is_emergency) if selected_change else False,
        change_message=selected_change.message if selected_change else "",
        change_record_id=selected_change.change_record_id if selected_change else None,
        declared_emergency_pattern=pattern,
        subsequent_emergency_commits=tuple(subsequent_em),
        controllers=controllers,
        sync_windows=sync_windows,
        sync_skipped_events=sync_skipped,
        autonomy_level=autonomy_level,
        kill_switch_on=kill_switch_on,
        human_approved=human_approved,
        approved_by=approved_by,
    )

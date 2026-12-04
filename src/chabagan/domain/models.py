"""
Framework-independent domain models for CHA-BAGAN OPS AI (pure Python stdlib).

Covers all 12 core domain concepts:
  1. Services      (ServiceDefinition, ServiceDirectory)
  2. SLOs          (ExclusionRule, BurnRateTier, SLOConfig, ErrorBudgetSnapshot, SLIEvaluation)
  3. Observations  (RequestObservation, MetricSeriesRecord, LogRecord, TraceSpanRecord)
  4. Evidence      (EvidenceKind, EvidenceLink, EvidenceBundle)
  5. Changes       (ChangeSource, ChangeEventRecord)
  6. Incidents     (see chabagan.domain.incident.Incident aggregate root)
  7. Attributions  (AttributionStatus, AttributionClaim)
  8. Plans         (LadderLevel, IdempotencyClass, SafetyClassification, RemediationAction, RemediationPlan)
  9. Approvals     (ApprovalAction, ApprovalDecision)
 10. Actions       (ActionExecutionRecord, RemediationResult)
 11. Verification  (VerificationRecord, ClosureRecord)
 12. History       (HistoryEventType, HistoryEvent / DomainEvent)

All timestamps are stored normalised to UTC and rendered in Asia/Dhaka for display.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Any, Dict, List, Optional, Tuple

from chabagan.domain.time_utils import ensure_utc, format_asia_dhaka, format_utc


# ---------------------------------------------------------------------------
# Core Enums (Lifecycle, Processing vs. Decision State, Severity, Safety)
# ---------------------------------------------------------------------------


class IncidentStatus(str, Enum):
    """Section 9 lifecycle states."""

    DETECTED = "DETECTED"
    ATTRIBUTING = "ATTRIBUTING"
    ATTRIBUTED = "ATTRIBUTED"
    NEEDS_REVIEW = "NEEDS_REVIEW"
    PLANNING = "PLANNING"
    AWAITING_APPROVAL = "AWAITING_APPROVAL"
    EXECUTING = "EXECUTING"
    VERIFYING = "VERIFYING"
    RESOLVED = "RESOLVED"
    ESCALATED = "ESCALATED"


class ProcessingState(str, Enum):
    """What the platform's automated pipeline has done (strictly separate from human decision state)."""

    INGESTED = "INGESTED"
    PIPELINE_RUNNING = "PIPELINE_RUNNING"
    PIPELINE_COMPLETED = "PIPELINE_COMPLETED"
    AI_UNAVAILABLE = "AI_UNAVAILABLE"
    DEGRADED_READ_ONLY = "DEGRADED_READ_ONLY"


class HumanDecisionState(str, Enum):
    """What a human operator has explicitly decided (strictly separate from pipeline processing)."""

    PENDING_REVIEW = "PENDING_REVIEW"
    ATTRIBUTION_CONFIRMED = "ATTRIBUTION_CONFIRMED"
    ATTRIBUTION_CORRECTED = "ATTRIBUTION_CORRECTED"
    ATTRIBUTION_DECLINED = "ATTRIBUTION_DECLINED"
    PLAN_APPROVED = "PLAN_APPROVED"
    PLAN_REJECTED = "PLAN_REJECTED"
    ESCALATED_TO_HUMAN = "ESCALATED_TO_HUMAN"
    OWNERSHIP_RESUMED = "OWNERSHIP_RESUMED"
    CLOSED_BY_HUMAN = "CLOSED_BY_HUMAN"
    REOPENED_BY_HUMAN = "REOPENED_BY_HUMAN"


class Severity(str, Enum):
    SEV_1 = "SEV-1"
    SEV_2 = "SEV-2"
    SEV_3 = "SEV-3"
    UNATTRIBUTED = "UNATTRIBUTED"


class AutonomyLevel(str, Enum):
    L0_OBSERVE = "L0"
    L1_SUGGEST = "L1"
    L2_ACT_WITH_APPROVAL = "L2"
    L3_ACT_WITHIN_GUARDRAILS = "L3"


class IdempotencyClass(str, Enum):
    IDEMPOTENT = "idempotent"
    NON_IDEMPOTENT = "non_idempotent"
    IRREVERSIBLE = "irreversible"


class LadderLevel(str, Enum):
    RETRY_WITH_BACKOFF = "retry_with_backoff"
    REFRESH = "refresh"
    CIRCUIT_BREAK = "circuit_break"
    FALL_BACK = "fall_back"
    ROLL_BACK = "roll_back"
    QUARANTINE = "quarantine"
    ESCALATE_TO_HUMAN = "escalate_to_human"


LADDER_RANK: Dict[LadderLevel, int] = {
    LadderLevel.RETRY_WITH_BACKOFF: 1,
    LadderLevel.REFRESH: 2,
    LadderLevel.CIRCUIT_BREAK: 3,
    LadderLevel.FALL_BACK: 4,
    LadderLevel.ROLL_BACK: 5,
    LadderLevel.QUARANTINE: 6,
    LadderLevel.ESCALATE_TO_HUMAN: 7,
}


class GuardrailLayer(str, Enum):
    INPUT = "input"
    TOOL = "tool"
    OUTPUT = "output"
    POLICY = "policy"
    BUDGET = "budget"


class EvidenceKind(str, Enum):
    METRIC = "metric"
    LOG = "log"
    TRACE = "trace"
    CHANGE = "change"


class ChangeSource(str, Enum):
    GIT = "git"
    GITOPS = "gitops"
    K8S_AUDIT = "k8s_audit"
    FEATURE_FLAG = "feature_flag"


class AttributionStatus(str, Enum):
    ATTRIBUTED = "ATTRIBUTED"
    ATTRIBUTED_POD_ISOLATED = "ATTRIBUTED_POD_ISOLATED"
    DECLINED = "DECLINED"
    CONFIRMED_BY_OPERATOR = "CONFIRMED_BY_OPERATOR"


class ApprovalAction(str, Enum):
    APPROVE = "approve"
    REJECT = "reject"
    ESCALATE = "escalate"


class HistoryEventType(str, Enum):
    """Section 9 minimum 13 event types + human-review/guardrail extensions."""

    INCIDENT_DETECTED = "incident_detected"
    INDICATOR_COMPUTED = "indicator_computed"
    CAUSE_ATTRIBUTED = "cause_attributed"
    CAUSE_DECLINED = "cause_declined"
    ATTRIBUTION_CORRECTED = "attribution_corrected"
    SEVERITY_CHANGED = "severity_changed"
    PLAN_PROPOSED = "plan_proposed"
    APPROVAL_REQUESTED = "approval_requested"
    APPROVAL_GRANTED = "approval_granted"
    APPROVAL_REJECTED = "approval_rejected"
    ACTION_EXECUTED = "action_executed"
    ACTION_REPLAYED = "action_replayed"
    ACTION_REFUSED = "action_refused"
    RECOVERY_VERIFIED = "recovery_verified"
    VERIFICATION_FAILED = "verification_failed"
    INCIDENT_RESOLVED = "incident_resolved"
    INCIDENT_ESCALATED = "incident_escalated"
    OWNERSHIP_RESUMED = "ownership_resumed"
    INCIDENT_REOPENED = "incident_reopened"
    PROMPT_INJECTION_FLAGGED = "prompt_injection_flagged"
    AI_PROCESSING_FAILED = "ai_processing_failed"


# ---------------------------------------------------------------------------
# 1. Services
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ServiceDefinition:
    id: str
    name: str
    owner_team: str
    on_edge_path: bool
    dependencies: Tuple[str, ...] = ()
    notes: str = ""


class ServiceDirectory:
    """Authoritative service catalog; unknown identifiers are never silently coerced (Section 8)."""

    def __init__(self, services: List[ServiceDefinition]) -> None:
        self._services: Dict[str, ServiceDefinition] = {s.id: s for s in services}

    def get(self, service_id: str) -> Optional[ServiceDefinition]:
        return self._services.get(service_id)

    def require(self, service_id: str) -> ServiceDefinition:
        svc = self._services.get(service_id)
        if svc is None:
            raise KeyError(f"Unknown service identifier '{service_id}' (never coerced).")
        return svc

    def is_on_edge_path(self, service_id: str) -> bool:
        svc = self.require(service_id)
        return svc.on_edge_path

    def all_services(self) -> Tuple[ServiceDefinition, ...]:
        return tuple(self._services.values())


# ---------------------------------------------------------------------------
# 2. SLOs
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ExclusionRule:
    rule_id: str
    label: str
    enabled: bool = True


@dataclass(frozen=True)
class BurnRateTier:
    tier: int
    long_window: str
    short_window: str
    threshold: float
    budget_exhaustion: str
    action: str = "page"


@dataclass(frozen=True)
class SLOConfig:
    service_id: str
    objective: float
    window_days: int
    exclusions: Tuple[ExclusionRule, ...]
    ladder: Tuple[BurnRateTier, ...]
    budgeting_method: str = "occurrences"  # occurrences | timeslices

    def __post_init__(self) -> None:
        if not (0.5 <= self.objective < 1.0):
            raise ValueError(f"SLO objective must be in [0.5, 1.0), got {self.objective}")
        if self.window_days < 1:
            raise ValueError(f"SLO window_days must be >= 1, got {self.window_days}")

    @property
    def permitted_error_rate(self) -> float:
        return round(1.0 - self.objective, 9)


@dataclass(frozen=True)
class ErrorBudgetSnapshot:
    window_days: int
    permitted_error_rate: float
    budget_total_failures: int
    budget_consumed_failures: int
    budget_consumed_pct: float
    budget_remaining_pct: float


@dataclass(frozen=True)
class SLIEvaluation:
    service_id: str
    on_edge_path: bool
    objective: float
    user_visible_sli: Optional[float]
    user_visible_error_rate: Optional[float]
    raw_error_rate: float
    burn_rate_long: float
    burn_rate_short: float
    firing_tier: Optional[int]
    budget: ErrorBudgetSnapshot
    computed_at_utc: datetime
    exclusions_removed: Dict[str, int] = field(default_factory=dict)
    shed_rate: float = 0.0
    canary_failure_rate: float = 0.0
    reading_mode: str = "corrected"

    def __post_init__(self) -> None:
        object.__setattr__(self, "computed_at_utc", ensure_utc(self.computed_at_utc))

    @property
    def computed_at_dhaka(self) -> str:
        return format_asia_dhaka(self.computed_at_utc)


# ---------------------------------------------------------------------------
# 3. Observations
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RequestObservation:
    id: str
    timestamp_utc: datetime
    route: str
    service: str
    outcome: str
    attempt_number: int
    is_canary: bool
    mesh_rejected: bool
    latency_ms: float

    def __post_init__(self) -> None:
        object.__setattr__(self, "timestamp_utc", ensure_utc(self.timestamp_utc))

    @property
    def timestamp_dhaka(self) -> str:
        return format_asia_dhaka(self.timestamp_utc)

    def identity_key(self) -> Tuple[str, str, str, int]:
        """Section 8 identity: same entity + route + timestamp + attempt = same observation."""
        return (self.service, self.route, format_utc(self.timestamp_utc), self.attempt_number)


@dataclass(frozen=True)
class MetricSeriesRecord:
    id: str
    name: str
    labels: Dict[str, str]
    window_start: str
    window_end: str
    value: float
    series_type: str = "counter"
    points: List[Optional[float]] = field(default_factory=list)

    def identity_key(self) -> Tuple[str, Tuple[Tuple[str, str], ...], str, str]:
        """Different entities (e.g. fx-rates-service vs fx-rates-cache) stay distinct even with identical values."""
        return (self.name, tuple(sorted(self.labels.items())), self.window_start, self.window_end)


@dataclass(frozen=True)
class ExemplarRecord:
    metric_name: str
    labels: Dict[str, str]
    value: float
    timestamp_utc: str
    trace_id: Optional[str] = None
    span_id: Optional[str] = None
    request_id: Optional[str] = None


@dataclass(frozen=True)
class LogRecord:
    id: str
    timestamp: str
    service: str
    level: str
    message: str
    trace_id: Optional[str] = None
    attributes: Dict[str, Any] = field(default_factory=dict)
    request_id: Optional[str] = None


@dataclass(frozen=True)
class TraceSpanRecord:
    id: str
    trace_id: str
    span_id: str
    parent_span_id: Optional[str]
    service: str
    span_kind: str
    status_code: str
    attributes: Dict[str, Any] = field(default_factory=dict)
    request_id: Optional[str] = None


# ---------------------------------------------------------------------------
# 4. Evidence
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class EvidenceLink:
    evidence_id: str
    kind: EvidenceKind
    summary: str = ""
    query_ref: Optional[str] = None


@dataclass(frozen=True)
class EvidenceBundle:
    links: Tuple[EvidenceLink, ...] = ()

    def ids(self) -> Tuple[str, ...]:
        return tuple(l.evidence_id for l in self.links)

    def has_minimum_r2_evidence(self) -> bool:
        kinds = {l.kind for l in self.links}
        return {EvidenceKind.METRIC, EvidenceKind.LOG, EvidenceKind.TRACE}.issubset(kinds)


# ---------------------------------------------------------------------------
# 5. Changes
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ChangeEventRecord:
    id: str
    source: str  # git | gitops | k8s_audit | feature_flag
    committed_at: str
    object_kind: str
    object_name: str
    field: str
    previous_value: str
    current_value: str
    author: str
    message: str
    commit_sha: Optional[str] = None
    repository: Optional[str] = None
    path: Optional[str] = None
    is_emergency: bool = False
    merged_by: Optional[str] = None
    change_record_id: Optional[str] = None
    merge_time: Optional[str] = None
    sync_time: Optional[str] = None
    metadata: Dict[str, Any] = field(default_factory=dict)


# ---------------------------------------------------------------------------
# 7. Attributions
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class AttributionClaim:
    status: str  # ATTRIBUTED | ATTRIBUTED_POD_ISOLATED | DECLINED | CONFIRMED_BY_OPERATOR
    object_kind: Optional[str]
    object_name: Optional[str]
    field: Optional[str]
    previous_value: Optional[str]
    current_value: Optional[str]
    change_event: Optional[str]
    failure_mode: str
    summary: str
    ruled_out: List[str] = field(default_factory=list)
    evidence_ids: List[str] = field(default_factory=list)
    evidence_bundle: Optional[EvidenceBundle] = None
    missing_evidence: List[str] = field(default_factory=list)

    def is_specific_cause(self) -> bool:
        return bool(
            self.object_kind
            and self.object_name
            and self.field
            and self.previous_value is not None
            and self.current_value is not None
        )


# ---------------------------------------------------------------------------
# 8. Plans & Safety
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SafetyGateDecision:
    allowed: bool
    guard_name: str
    reason: str
    requires_approval: bool = False
    escalate: bool = False


@dataclass(frozen=True)
class SafetyClassification:
    idempotency_class: IdempotencyClass
    reversible: bool
    reversibility_note: str
    blast_radius: str
    requires_approval: bool = True
    hold_reasons: Tuple[str, ...] = ()


@dataclass(frozen=True)
class RemediationAction:
    action_id: str
    ladder_level: str
    target: str
    field: Optional[str]
    from_value: Optional[str]
    to_value: Optional[str]
    idempotency_class: IdempotencyClass
    reversible: bool
    reversibility_note: str
    blast_radius: str
    idempotency_key: str
    safety: Optional[SafetyClassification] = None


@dataclass(frozen=True)
class RemediationPlan:
    plan_id: str
    incident_id: str
    actions: Tuple[RemediationAction, ...]
    requires_approval: bool
    controller_conflict: bool
    created_at_utc: datetime

    def __post_init__(self) -> None:
        object.__setattr__(self, "created_at_utc", ensure_utc(self.created_at_utc))
        if not self.actions:
            raise ValueError("RemediationPlan must include at least one action.")

    @property
    def created_at_dhaka(self) -> str:
        return format_asia_dhaka(self.created_at_utc)


# ---------------------------------------------------------------------------
# 9. Approvals
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ApprovalDecision:
    plan_id: str
    action: ApprovalAction
    actor: str
    role: str
    decided_at_utc: datetime
    note: str = ""
    edited_plan_note: Optional[str] = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "decided_at_utc", ensure_utc(self.decided_at_utc))

    @property
    def decided_at_dhaka(self) -> str:
        return format_asia_dhaka(self.decided_at_utc)


# ---------------------------------------------------------------------------
# 10. Actions / Execution Results
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RemediationResult:
    idempotency_key: str
    status: str  # APPLIED | REPLAYED | PR_OPENED | COMPENSATED | FAILED | REFUSED
    dry_run: bool
    target: str
    details: Dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ActionExecutionRecord:
    idempotency_key: str
    incident_id: str
    plan_id: str
    action_id: str
    action: str
    actor: str
    executed_at_utc: datetime
    status: str
    dry_run: bool = False
    before_value: Optional[str] = None
    after_value: Optional[str] = None
    evidence_ids: Tuple[str, ...] = ()
    replay_count: int = 0

    def __post_init__(self) -> None:
        object.__setattr__(self, "executed_at_utc", ensure_utc(self.executed_at_utc))

    @property
    def executed_at_dhaka(self) -> str:
        return format_asia_dhaka(self.executed_at_utc)


# ---------------------------------------------------------------------------
# 11. Verification & Closure
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class VerificationRecord:
    verified_at_utc: datetime
    actor: str
    cause_removed: bool
    symptom_resolved: bool
    indicator_value: float
    target_objective: float
    hold_period_seconds: int = 0
    reason: str = ""

    def __post_init__(self) -> None:
        object.__setattr__(self, "verified_at_utc", ensure_utc(self.verified_at_utc))

    @property
    def recovered(self) -> bool:
        return self.cause_removed and self.symptom_resolved

    @property
    def verified_at_dhaka(self) -> str:
        return format_asia_dhaka(self.verified_at_utc)


@dataclass(frozen=True)
class ClosureRecord:
    closed_at_utc: datetime
    actor: str
    error_budget_consumed_pct: float
    error_budget_remaining_pct: float
    verification_timestamp_utc: datetime
    note: str = ""

    def __post_init__(self) -> None:
        object.__setattr__(self, "closed_at_utc", ensure_utc(self.closed_at_utc))
        object.__setattr__(self, "verification_timestamp_utc", ensure_utc(self.verification_timestamp_utc))

    @property
    def closed_at_dhaka(self) -> str:
        return format_asia_dhaka(self.closed_at_utc)


# ---------------------------------------------------------------------------
# 12. History Events & Reasoning Output
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class HistoryEvent:
    """Immutable audit/history event stored in UTC and rendered in Asia/Dhaka."""

    entity_id: str
    event_type: str
    actor: str
    timestamp_utc: datetime
    note: str
    details: Dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        object.__setattr__(self, "timestamp_utc", ensure_utc(self.timestamp_utc))

    @property
    def timestamp_dhaka(self) -> str:
        return format_asia_dhaka(self.timestamp_utc)

    def to_display_dict(self) -> Dict[str, Any]:
        return {
            "entity_id": self.entity_id,
            "event_type": self.event_type,
            "actor": self.actor,
            "timestamp_utc": format_utc(self.timestamp_utc),
            "timestamp_dhaka": self.timestamp_dhaka,
            "note": self.note,
            "details": dict(self.details),
        }


# Backwards-compatible alias used by ports/adapters
DomainEvent = HistoryEvent


@dataclass(frozen=True)
class ReasoningOutput:
    adapter_name: str
    raw_text: str
    parsed: Optional[Dict[str, Any]]
    narrative: str
    unresolved_items: List[str] = field(default_factory=list)
    cited_evidence_ids: List[str] = field(default_factory=list)
    available: bool = True
    processing_failure: Optional[Dict[str, Any]] = None
    confidence_is_calibrated_probability: bool = False
    route_to_needs_review: bool = False
    tasks_completed: Tuple[str, ...] = field(default_factory=tuple)

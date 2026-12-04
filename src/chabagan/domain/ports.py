"""
Hexagonal Architecture Ports (Section 19).

Required Driven Ports (9):
  MetricsQuery, LogQuery, TraceQuery, ChangeEvent, Remediation,
  Reasoning, Notification, AuditStore, Clock

Required Driving Port (1):
  IncidentCommand
"""
from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Optional, Protocol, Union, runtime_checkable

from chabagan.domain.models import (
    ChangeEventRecord,
    DomainEvent,
    ExemplarRecord,
    LogRecord,
    MetricSeriesRecord,
    ReasoningOutput,
    RemediationAction,
    RemediationResult,
    TraceSpanRecord,
)


# ---------------------------------------------------------------------------
# Driven Ports (implemented by outbound adapters)
# ---------------------------------------------------------------------------


@runtime_checkable
class MetricsQuery(Protocol):
    """Query metric series / counters / exemplars (fixture adapter or live Prometheus/PromQL adapter)."""

    def query_metrics(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        promql: Optional[str] = None,
    ) -> List[MetricSeriesRecord]: ...

    def query_exemplars(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        promql: Optional[str] = None,
    ) -> List[ExemplarRecord]: ...

    def query_request_observations(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
    ) -> Dict[str, Any]: ...


@runtime_checkable
class LogQuery(Protocol):
    """Query structured/unstructured log lines (fixture adapter or live Loki/LogQL adapter)."""

    def query_logs(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        logql: Optional[str] = None,
    ) -> List[LogRecord]: ...


@runtime_checkable
class TraceQuery(Protocol):
    """Query distributed trace spans (fixture adapter or live Tempo/TraceQL adapter)."""

    def query_traces(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        traceql: Optional[str] = None,
    ) -> List[TraceSpanRecord]: ...

    def get_trace(
        self,
        trace_id: str,
        *,
        scenario_id: str = "I",
        corrected: bool = False,
    ) -> List[TraceSpanRecord]: ...


@runtime_checkable
class ChangeEvent(Protocol):
    """Ingest change events from Git, GitOps, Kubernetes audit, and feature flags."""

    def list_changes(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        sources: Optional[List[str]] = None,
    ) -> List[ChangeEventRecord]: ...

    def get_scenario_context(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
    ) -> Dict[str, Any]: ...


@runtime_checkable
class Remediation(Protocol):
    """Apply or compensate a remediation action (SimulatedClusterAdapter or GitPullRequestAdapter)."""

    def apply(
        self,
        action: RemediationAction,
        *,
        dry_run: bool = False,
    ) -> RemediationResult: ...

    def compensate(
        self,
        action: RemediationAction,
        prior_result: RemediationResult,
    ) -> RemediationResult: ...


from chabagan.domain.reasoning_contract import ReasoningRequest


@runtime_checkable
class Reasoning(Protocol):
    """Typed AI/Rules/Fault reasoning port (DeterministicRules, Local/Free-tier LLM, Scenario R Fault)."""

    def reason(
        self,
        context_bundle: Union[ReasoningRequest, Dict[str, Any]],
    ) -> ReasoningOutput: ...


@runtime_checkable
class Notification(Protocol):
    """Outbound alerting/escalation notification sink (via Transactional Outbox)."""

    def notify(
        self,
        channel: str,
        subject: str,
        payload: Dict[str, Any],
    ) -> Dict[str, Any]: ...


@runtime_checkable
class AuditStore(Protocol):
    """Event-sourced audit store, incident projection store, outbox, and shared idempotency ledger."""

    def append_event(self, event: DomainEvent) -> int: ...

    def list_events(self, entity_id: str) -> List[DomainEvent]: ...

    def save_incident_projection(self, incident: Dict[str, Any]) -> None: ...

    def get_incident_projection(self, incident_id: str) -> Optional[Dict[str, Any]]: ...

    def list_incident_projections(
        self,
        *,
        severity: Optional[str] = None,
        status: Optional[str] = None,
        service: Optional[str] = None,
    ) -> List[Dict[str, Any]]: ...

    def get_idempotent_result(self, idempotency_key: str) -> Optional[Dict[str, Any]]: ...

    def record_idempotent_result(
        self,
        idempotency_key: str,
        incident_id: str,
        action_id: str,
        actor: str,
        result: Dict[str, Any],
    ) -> Dict[str, Any]: ...

    def enqueue_outbox(
        self,
        aggregate_id: str,
        topic: str,
        payload: Dict[str, Any],
    ) -> int: ...

    def list_outbox(
        self,
        *,
        aggregate_id: Optional[str] = None,
        status: Optional[str] = None,
    ) -> List[Dict[str, Any]]: ...

    def mark_outbox_dispatched(self, outbox_id: int) -> None: ...

    def ping(self) -> bool: ...

    def commit_action_transaction(
        self,
        *,
        incident: Dict[str, Any],
        idempotency_key: str,
        action_id: str,
        actor: str,
        action_result: Dict[str, Any],
        event: DomainEvent,
        outbox_topic: str,
        outbox_payload: Dict[str, Any],
    ) -> Dict[str, Any]: ...


@runtime_checkable
class Clock(Protocol):
    """Deterministic time source (UTC storage, BST UTC+6 display)."""

    def now_utc(self) -> datetime: ...


# ---------------------------------------------------------------------------
# Driving Port (implemented by the application core, called by HTTP/CLI/Worker)
# ---------------------------------------------------------------------------


@runtime_checkable
class IncidentCommand(Protocol):
    """Primary driving port exposing all 14 docs/API.md incident command actions."""

    def list_services(self) -> Dict[str, Any]: ...

    def get_slo_config(self) -> Dict[str, Any]: ...

    def update_slo_config(
        self,
        service: str,
        *,
        objective: Optional[float] = None,
        window_days: Optional[int] = None,
        exclusions: Optional[Dict[str, bool]] = None,
        actor: str = "sre-demo@kolapata.example",
    ) -> Dict[str, Any]: ...

    def get_observations(
        self,
        *,
        scenario_id: Optional[str] = None,
        incident_id: Optional[str] = None,
        corrected: bool = True,
        limit: int = 20,
    ) -> Dict[str, Any]: ...

    def list_revisions(
        self,
        *,
        repository: Optional[str] = None,
        path: Optional[str] = None,
        scenario_id: Optional[str] = None,
        corrected: bool = True,
    ) -> Dict[str, Any]: ...

    def get_history(self, entity_id: str) -> Dict[str, Any]: ...

    def list_scenarios(self, *, corrected: bool = False) -> List[Dict[str, Any]]: ...

    def replay_scenario(
        self,
        scenario_id: str,
        *,
        actor: str,
        corrected: bool = False,
    ) -> Dict[str, Any]: ...

    def list_incidents(
        self,
        *,
        severity: Optional[str] = None,
        status: Optional[str] = None,
        service: Optional[str] = None,
    ) -> List[Dict[str, Any]]: ...

    def get_incident(self, incident_id: str) -> Dict[str, Any]: ...

    def get_evidence_graph(self, incident_id: str) -> Dict[str, Any]: ...

    def get_r10_attribution(self, incident_id: str) -> Dict[str, Any]: ...

    def get_blast_radius(self, incident_id: str) -> Dict[str, Any]: ...

    def run_agent_loop(
        self,
        incident_id: str,
        *,
        actor: str = "sre-demo@kolapata.example",
        dry_run: bool = True,
    ) -> Dict[str, Any]: ...

    def get_trajectory(self, incident_id: str) -> Dict[str, Any]: ...

    def get_recovery_ladder(self) -> Dict[str, Any]: ...

    def get_safety_check(
        self,
        incident_id: str,
        *,
        execution_mode: str = "out_of_band",
        ladder_level: str = "roll_back",
    ) -> Dict[str, Any]: ...

    def execute_gitops_saga(
        self,
        incident_id: str,
        *,
        actor: str,
        idempotency_key: str,
        ci_passed: bool = True,
        sync_status: str = "Synced",
        synced_revision: Optional[str] = None,
        cause_removed: bool = True,
        symptom_resolved: bool = True,
        observation_elapsed_seconds: Optional[int] = None,
        post_sync_regression_detected: bool = False,
        whole_commit_revert: bool = False,
        uncertain: bool = False,
        uncertainty_reason: str = "",
    ) -> Dict[str, Any]: ...

    def get_saga(self, incident_id: str) -> Dict[str, Any]: ...

    def patch_incident(
        self,
        incident_id: str,
        *,
        severity: Optional[str] = None,
        reason: Optional[str] = None,
        move_to_review: bool = False,
        actor: str = "sre-demo@kolapata.example",
    ) -> Dict[str, Any]: ...

    def submit_attribution(
        self,
        incident_id: str,
        *,
        actor: str,
        decline: bool = False,
        reason: Optional[str] = None,
        object_kind: Optional[str] = None,
        object_name: Optional[str] = None,
        field: Optional[str] = None,
        previous_value: Optional[str] = None,
        current_value: Optional[str] = None,
        change_event: Optional[str] = None,
        ruled_out: Optional[List[str]] = None,
        mode: Optional[str] = None,
    ) -> Dict[str, Any]: ...

    def create_plan(
        self,
        incident_id: str,
        *,
        actor: str,
        ladder_level: Optional[str] = None,
        target: Optional[str] = None,
        field: Optional[str] = None,
        to_value: Optional[str] = None,
        note: str = "",
        reject: bool = False,
    ) -> Dict[str, Any]: ...

    def approve_or_reject(
        self,
        incident_id: str,
        *,
        decision: str,
        actor: str,
        note: str = "",
        plan_id: Optional[str] = None,
        action_id: Optional[str] = None,
    ) -> Dict[str, Any]: ...

    def takeover_incident(
        self,
        incident_id: str,
        *,
        actor: str,
        note: str = "",
    ) -> Dict[str, Any]: ...

    def get_controls(self) -> Dict[str, Any]: ...

    def update_controls(
        self,
        *,
        autonomy_level: Optional[str] = None,
        kill_switch: Optional[bool] = None,
        actor: str = "sre-demo@kolapata.example",
        reason: str = "",
    ) -> Dict[str, Any]: ...

    def execute_remediation(
        self,
        incident_id: str,
        *,
        plan_id: Optional[str] = None,
        action_id: str,
        action: Optional[str] = None,
        target: Optional[str] = None,
        actor: str,
        idempotency_key: str,
        dry_run: bool = False,
    ) -> Dict[str, Any]: ...

    def verify_recovery(
        self,
        incident_id: str,
        *,
        actor: str,
        recovered: bool = True,
        reason: str = "",
        cause_removed: Optional[bool] = None,
        symptom_resolved: Optional[bool] = None,
        hold_period_seconds: int = 300,
        observed_hold_seconds: int = 300,
        use_r8_evaluator: bool = False,
    ) -> Dict[str, Any]: ...

    def apply_held_load_shedding(
        self,
        incident_id: str,
        *,
        actor: str,
        idempotency_key: str,
        shed_pct: int = 30,
        hold_seconds: int = 120,
    ) -> Dict[str, Any]: ...

    def list_outbox(
        self,
        *,
        aggregate_id: Optional[str] = None,
        status: Optional[str] = None,
    ) -> Dict[str, Any]: ...

    def dispatch_outbox(self, *, limit: int = 20) -> Dict[str, Any]: ...

    def close_incident(self, incident_id: str, *, actor: str, note: str = "") -> Dict[str, Any]: ...

    def get_health(self) -> Dict[str, Any]: ...

    def get_liveness(self) -> Dict[str, Any]: ...

    def get_readiness(self) -> Dict[str, Any]: ...

    def get_observability(self) -> Dict[str, Any]: ...

    def get_metrics_prometheus(self) -> str: ...

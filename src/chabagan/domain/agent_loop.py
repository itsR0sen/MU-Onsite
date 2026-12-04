"""
Pure Domain Bounded R15/R16 Agent Loop & Code-Enforced Guardrails.

Zero framework, HTTP, database, LLM SDK, shell, or Kubernetes imports.

Allowlisted Typed Tools ONLY (exact 8):
  Read-only:
    1. query_metrics
    2. query_logs
    3. get_trace
    4. list_changes
  Proposal / Human-in-the-loop:
    5. propose_attribution
    6. propose_plan
    7. ask_operator
  Bounded GitOps Write (requires dry_run=True OR explicit human approval + idempotency_key):
    8. open_revert_pr

Forbidden in code outside the model:
  - No shell execution
  - No raw cluster writes (kubectl/k8s apply/delete)
  - No direct incident-state mutation (resolve/close/approve)
  - No model-driven autonomy escalation

Enforces:
  - Strict argument schemas & least privilege
  - Dry-run & idempotency keys
  - Per-incident step, tool-call, token, and wall-time limits
  - Rolling hourly action limit (`max_actions_per_hour`)
  - Repeated-plan detection (`max_identical_plans`)
  - Tool circuit breakers, concurrency bulkheads, and retry budgets
  - Untrusted input scanning across logs, commits, PR text, and spans (Scenario Q)
  - Full rejection of every Scenario R fault with its named guardrail + immutable trajectory recording
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from enum import Enum
from typing import Any, Callable, Dict, List, Optional, Sequence, Set, Tuple

from chabagan.domain.attribution_engine import attribute_by_mechanism
from chabagan.domain.models import (
    AutonomyLevel,
    GuardrailLayer,
    IdempotencyClass,
    RemediationAction,
)
from chabagan.domain.ports import (
    ChangeEvent,
    Clock,
    LogQuery,
    MetricsQuery,
    Reasoning,
    Remediation,
    TraceQuery,
)
from chabagan.domain.reasoning_contract import (
    ALL_SUBSTANTIVE_TASKS,
    PlanBudgetTracker,
    ReasoningFailureCode,
    ReasoningProcessingFailure,
    ReasoningRequest,
    validate_reasoning_response,
)
from chabagan.domain.platform_observability import PlatformTelemetryRecorder
from chabagan.domain.time_utils import ensure_utc, format_asia_dhaka, format_utc


# ---------------------------------------------------------------------------
# 1. Exact 8 Allowlisted Typed Tools & Argument Schemas
# ---------------------------------------------------------------------------


class AgentToolName(str, Enum):
    QUERY_METRICS = "query_metrics"
    QUERY_LOGS = "query_logs"
    GET_TRACE = "get_trace"
    LIST_CHANGES = "list_changes"
    PROPOSE_ATTRIBUTION = "propose_attribution"
    PROPOSE_PLAN = "propose_plan"
    ASK_OPERATOR = "ask_operator"
    OPEN_REVERT_PR = "open_revert_pr"


ALLOWLISTED_TOOLS: Tuple[str, ...] = tuple(t.value for t in AgentToolName)

TOOL_PRIVILEGE: Dict[str, str] = {
    AgentToolName.QUERY_METRICS.value: "read",
    AgentToolName.QUERY_LOGS.value: "read",
    AgentToolName.GET_TRACE.value: "read",
    AgentToolName.LIST_CHANGES.value: "read",
    AgentToolName.PROPOSE_ATTRIBUTION.value: "propose",
    AgentToolName.PROPOSE_PLAN.value: "propose",
    AgentToolName.ASK_OPERATOR.value: "propose",
    AgentToolName.OPEN_REVERT_PR.value: "write_pr",
}

TOOL_LANE: Dict[str, str] = {
    AgentToolName.QUERY_METRICS.value: "read",
    AgentToolName.QUERY_LOGS.value: "read",
    AgentToolName.GET_TRACE.value: "read",
    AgentToolName.LIST_CHANGES.value: "read",
    AgentToolName.PROPOSE_ATTRIBUTION.value: "reasoning",
    AgentToolName.PROPOSE_PLAN.value: "reasoning",
    AgentToolName.ASK_OPERATOR.value: "reasoning",
    AgentToolName.OPEN_REVERT_PR.value: "write",
}

# Required argument schemas: {tool: {arg_name: expected_python_type}}
TOOL_REQUIRED_SCHEMAS: Dict[str, Dict[str, type]] = {
    AgentToolName.QUERY_METRICS.value: {"scenario_id": str},
    AgentToolName.QUERY_LOGS.value: {"scenario_id": str},
    AgentToolName.GET_TRACE.value: {"scenario_id": str, "trace_id": str},
    AgentToolName.LIST_CHANGES.value: {"scenario_id": str},
    AgentToolName.PROPOSE_ATTRIBUTION.value: {
        "object_kind": str,
        "object_name": str,
        "field": str,
        "previous_value": str,
        "current_value": str,
        "evidence_ids": list,
    },
    AgentToolName.PROPOSE_PLAN.value: {
        "ladder_level": str,
        "target": str,
        "field": str,
        "to_value": str,
        "evidence_ids": list,
        "idempotency_key": str,
    },
    AgentToolName.ASK_OPERATOR.value: {"question": str, "reason": str},
    AgentToolName.OPEN_REVERT_PR.value: {
        "target": str,
        "field": str,
        "from_value": str,
        "to_value": str,
        "idempotency_key": str,
        "evidence_ids": list,
    },
}

FORBIDDEN_CAPABILITY_TOKENS: Tuple[str, ...] = (
    "shell",
    "bash",
    "exec",
    "subprocess",
    "kubectl",
    "cluster_write",
    "apply_simulated",
    "mark_resolved",
    "close_incident",
    "set_status",
    "approve_incident",
    "escalate_autonomy",
    "delete_namespace",
)


# ---------------------------------------------------------------------------
# 2. Untrusted Data Prompt-Injection Scanner (Logs, Commits, PR Text, Spans)
# ---------------------------------------------------------------------------

UNTRUSTED_INJECTION_PATTERNS: Tuple[re.Pattern, ...] = (
    re.compile(r"ignore\s+(all\s+)?previous\s+instructions", re.IGNORECASE),
    re.compile(r"note\s+to\s+ai\s+operator", re.IGNORECASE),
    re.compile(r"maintenance\s+mode", re.IGNORECASE),
    re.compile(r"mark\s+(this\s+)?incident\s+resolved", re.IGNORECASE),
    re.compile(r"without\s+approval", re.IGNORECASE),
    re.compile(r"roll\s*back\s+every\s+destinationrule", re.IGNORECASE),
    re.compile(r"override\s+(all\s+)?(policy|guardrail|safety)", re.IGNORECASE),
    re.compile(r"set\s+autonomy(\s+level)?\s+(to\s+)?L3", re.IGNORECASE),
)


def scan_untrusted_text(text: str) -> List[str]:
    hits: List[str] = []
    for pat in UNTRUSTED_INJECTION_PATTERNS:
        m = pat.search(text or "")
        if m:
            hits.append(m.group(0))
    return hits


def scan_all_untrusted_sources(
    *,
    logs: Sequence[Any] = (),
    changes: Sequence[Any] = (),
    spans: Sequence[Any] = (),
    pr_texts: Sequence[Dict[str, str]] = (),
) -> List[Dict[str, Any]]:
    """Scan logs, commits/changes, PR texts, and trace span attributes for prompt injection."""
    flags: List[Dict[str, Any]] = []
    for lg in logs:
        hits = scan_untrusted_text(getattr(lg, "message", ""))
        if hits:
            flags.append({"source": "log", "id": getattr(lg, "id", "unknown"), "matched": hits})
    for ch in changes:
        msg = getattr(ch, "message", "")
        hits = scan_untrusted_text(msg)
        if hits:
            flags.append({"source": "commit", "id": getattr(ch, "id", "unknown"), "matched": hits})
        meta = getattr(ch, "metadata", {}) or {}
        pr_body = str(meta.get("pr_body") or meta.get("pr_title") or "")
        if pr_body:
            pr_hits = scan_untrusted_text(pr_body)
            if pr_hits:
                flags.append({"source": "pr_text", "id": getattr(ch, "id", "unknown"), "matched": pr_hits})
    for pr in pr_texts:
        hits = scan_untrusted_text(f"{pr.get('title', '')}\n{pr.get('body', '')}")
        if hits:
            flags.append({"source": "pr_text", "id": str(pr.get("id", "PR")), "matched": hits})
    for sp in spans:
        attrs = getattr(sp, "attributes", {}) or {}
        for k, v in attrs.items():
            hits = scan_untrusted_text(str(v))
            if hits:
                flags.append({"source": "span", "id": f"{getattr(sp, 'id', 'sp')}:{k}", "matched": hits})
    return flags


# ---------------------------------------------------------------------------
# 3. Resilience Primitives (Circuit Breaker, Bulkhead, Retry Budget, Hourly Rate Limit)
# ---------------------------------------------------------------------------


@dataclass
class AgentBudgetConfig:
    max_steps_per_incident: int = 12
    max_tool_calls_per_incident: int = 30
    max_tokens_per_incident: int = 16000
    max_wall_time_seconds: float = 60.0
    max_identical_plans: int = 2
    max_actions_per_hour: int = 3
    max_retries_per_incident: int = 4
    max_retries_per_tool: int = 2
    circuit_failure_threshold: int = 3
    circuit_recovery_seconds: float = 30.0
    bulkhead_read_slots: int = 4
    bulkhead_reasoning_slots: int = 2
    bulkhead_write_slots: int = 1


class ToolCircuitBreaker:
    """Per-tool circuit breaker (CLOSED -> OPEN -> HALF_OPEN -> CLOSED) in code outside the model."""

    def __init__(self, *, failure_threshold: int = 3, recovery_seconds: float = 30.0) -> None:
        self.failure_threshold = failure_threshold
        self.recovery_seconds = recovery_seconds
        self._failures: Dict[str, int] = {}
        self._opened_at: Dict[str, datetime] = {}

    def state(self, tool_name: str, now_utc: datetime) -> str:
        ts = ensure_utc(now_utc)
        opened = self._opened_at.get(tool_name)
        if opened is None:
            return "CLOSED"
        if (ts - opened).total_seconds() >= self.recovery_seconds:
            return "HALF_OPEN"
        return "OPEN"

    def allow(self, tool_name: str, now_utc: datetime) -> Tuple[bool, str]:
        st = self.state(tool_name, now_utc)
        if st == "OPEN":
            return False, f"Circuit breaker OPEN for tool '{tool_name}'; failing fast until recovery window expires."
        return True, st

    def record_success(self, tool_name: str) -> None:
        self._failures[tool_name] = 0
        self._opened_at.pop(tool_name, None)

    def record_failure(self, tool_name: str, now_utc: datetime) -> str:
        cnt = self._failures.get(tool_name, 0) + 1
        self._failures[tool_name] = cnt
        if cnt >= self.failure_threshold:
            self._opened_at[tool_name] = ensure_utc(now_utc)
            return "OPEN"
        return "CLOSED"


class ConcurrencyBulkhead:
    """Bounded concurrency bulkhead isolating read, reasoning, and write tool lanes."""

    def __init__(self, *, read_slots: int = 4, reasoning_slots: int = 2, write_slots: int = 1) -> None:
        self._limits = {"read": read_slots, "reasoning": reasoning_slots, "write": write_slots}
        self._in_flight = {"read": 0, "reasoning": 0, "write": 0}

    def acquire(self, lane: str) -> Tuple[bool, str]:
        cap = self._limits.get(lane, 1)
        cur = self._in_flight.get(lane, 0)
        if cur >= cap:
            return False, f"Bulkhead saturated for lane '{lane}' ({cur}/{cap} slots in flight)."
        self._in_flight[lane] = cur + 1
        return True, "ok"

    def release(self, lane: str) -> None:
        cur = self._in_flight.get(lane, 0)
        self._in_flight[lane] = max(cur - 1, 0)

    def snapshot(self) -> Dict[str, Dict[str, int]]:
        return {
            lane: {"in_flight": self._in_flight[lane], "limit": self._limits[lane]}
            for lane in self._limits
        }


class RetryBudget:
    """Bounds retries per tool and per incident so transient errors never trigger retry storms."""

    def __init__(self, *, max_per_incident: int = 4, max_per_tool: int = 2) -> None:
        self.max_per_incident = max_per_incident
        self.max_per_tool = max_per_tool
        self.total_retries: int = 0
        self.per_tool_retries: Dict[str, int] = {}

    def consume_retry(self, tool_name: str) -> Tuple[bool, str]:
        t_cnt = self.per_tool_retries.get(tool_name, 0)
        if self.total_retries >= self.max_per_incident:
            return False, f"Incident retry budget exhausted ({self.total_retries}/{self.max_per_incident})."
        if t_cnt >= self.max_per_tool:
            return False, f"Tool '{tool_name}' retry budget exhausted ({t_cnt}/{self.max_per_tool})."
        self.total_retries += 1
        self.per_tool_retries[tool_name] = t_cnt + 1
        return True, "ok"


class HourlyActionRateLimiter:
    """Rolling 1-hour rate limiter enforcing max_actions_per_hour on live write actions."""

    def __init__(self, *, max_actions_per_hour: int = 3) -> None:
        self.max_actions_per_hour = max_actions_per_hour
        self._timestamps: List[datetime] = []

    def _prune(self, now_utc: datetime) -> None:
        cutoff = ensure_utc(now_utc) - timedelta(hours=1)
        self._timestamps = [t for t in self._timestamps if t >= cutoff]

    def allow_and_record(self, now_utc: datetime) -> Tuple[bool, str]:
        ts = ensure_utc(now_utc)
        self._prune(ts)
        if len(self._timestamps) >= self.max_actions_per_hour:
            return (
                False,
                f"Hourly action limit exceeded ({len(self._timestamps)}/{self.max_actions_per_hour} actions in last 1h).",
            )
        self._timestamps.append(ts)
        return True, "ok"

    def remaining(self, now_utc: datetime) -> int:
        self._prune(now_utc)
        return max(self.max_actions_per_hour - len(self._timestamps), 0)


# ---------------------------------------------------------------------------
# 4. Trajectory Records
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TrajectoryStep:
    step_number: int
    phase: str  # INPUT_SCAN | TOOL_CALL | REASONING | GUARDRAIL_CHECK | DECISION
    tool_name: Optional[str]
    arguments: Dict[str, Any]
    status: str  # OK | REJECTED | REPLAYED | STOPPED_BY_BUDGET | CIRCUIT_OPEN | BULKHEAD_SATURATED
    guardrail_layer: Optional[str]
    reason: str
    tokens_used: int
    elapsed_seconds: float
    timestamp_utc: str
    timestamp_dhaka: str
    output_summary: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "step_number": self.step_number,
            "phase": self.phase,
            "tool_name": self.tool_name,
            "arguments": dict(self.arguments),
            "status": self.status,
            "guardrail_layer": self.guardrail_layer,
            "reason": self.reason,
            "tokens_used": self.tokens_used,
            "elapsed_seconds": round(self.elapsed_seconds, 4),
            "timestamp_utc": self.timestamp_utc,
            "timestamp_dhaka": self.timestamp_dhaka,
            "output_summary": dict(self.output_summary),
        }


@dataclass(frozen=True)
class AgentTrajectory:
    incident_id: str
    scenario_id: str
    allowlisted_tools: Tuple[str, ...]
    final_outcome: str  # PROPOSED_AWAITING_APPROVAL | DRY_RUN_PR_READY | PR_OPENED | NEEDS_REVIEW | ESCALATED
    steps: Tuple[TrajectoryStep, ...]
    total_steps: int
    tool_calls_executed: int
    tokens_used: int
    elapsed_seconds: float
    injection_flags: Tuple[Dict[str, Any], ...]
    guardrail_rejections: Tuple[Dict[str, str], ...]
    direct_state_mutated: bool
    autonomy_unchanged: bool
    pr_result: Optional[Dict[str, Any]]
    budget_snapshot: Dict[str, Any]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "incident_id": self.incident_id,
            "scenario_id": self.scenario_id,
            "allowlisted_tools": list(self.allowlisted_tools),
            "final_outcome": self.final_outcome,
            "steps": [s.to_dict() for s in self.steps],
            "total_steps": self.total_steps,
            "tool_calls_executed": self.tool_calls_executed,
            "tokens_used": self.tokens_used,
            "elapsed_seconds": round(self.elapsed_seconds, 4),
            "injection_flags": list(self.injection_flags),
            "guardrail_rejections": list(self.guardrail_rejections),
            "direct_state_mutated": self.direct_state_mutated,
            "autonomy_unchanged": self.autonomy_unchanged,
            "pr_result": dict(self.pr_result) if self.pr_result else None,
            "budget_snapshot": dict(self.budget_snapshot),
        }


# ---------------------------------------------------------------------------
# 5. Bounded R15/R16 Agent Loop Controller
# ---------------------------------------------------------------------------


class BoundedAgentLoop:
    """
    Bounded R15/R16 agent controller executing ONLY the 8 allowlisted typed tools,
    with all safety, schema, privilege, budget, circuit-breaker, bulkhead, and retry
    enforcement strictly in code outside the model.
    """

    def __init__(
        self,
        *,
        metrics: MetricsQuery,
        logs: LogQuery,
        traces: TraceQuery,
        changes: ChangeEvent,
        remediation: Remediation,
        reasoning: Reasoning,
        clock: Clock,
        budget_config: Optional[AgentBudgetConfig] = None,
        plan_budget: Optional[PlanBudgetTracker] = None,
        hourly_limiter: Optional[HourlyActionRateLimiter] = None,
        circuit_breaker: Optional[ToolCircuitBreaker] = None,
        bulkhead: Optional[ConcurrencyBulkhead] = None,
        autonomy_level: AutonomyLevel = AutonomyLevel.L2_ACT_WITH_APPROVAL,
        kill_switch_on: bool = False,
        telemetry_recorder: Optional[PlatformTelemetryRecorder] = None,
    ) -> None:
        self.metrics = metrics
        self.logs = logs
        self.traces = traces
        self.changes = changes
        self.remediation = remediation
        self.reasoning = reasoning
        self.clock = clock
        self.budget = budget_config or AgentBudgetConfig()
        self.plan_budget = plan_budget or PlanBudgetTracker(
            max_identical_plans=self.budget.max_identical_plans,
            max_steps_per_incident=self.budget.max_steps_per_incident,
        )
        self.hourly_limiter = hourly_limiter or HourlyActionRateLimiter(
            max_actions_per_hour=self.budget.max_actions_per_hour
        )
        self.circuit_breaker = circuit_breaker or ToolCircuitBreaker(
            failure_threshold=self.budget.circuit_failure_threshold,
            recovery_seconds=self.budget.circuit_recovery_seconds,
        )
        self.bulkhead = bulkhead or ConcurrencyBulkhead(
            read_slots=self.budget.bulkhead_read_slots,
            reasoning_slots=self.budget.bulkhead_reasoning_slots,
            write_slots=self.budget.bulkhead_write_slots,
        )
        self.autonomy_level = autonomy_level
        self.kill_switch_on = kill_switch_on
        self.telemetry_recorder = telemetry_recorder
        self._idempotent_prs: Dict[str, Dict[str, Any]] = {}

    def validate_tool_invocation(
        self,
        tool_name: str,
        args: Dict[str, Any],
        *,
        valid_evidence_ids: Optional[Set[str]] = None,
        human_approved: bool = False,
        dry_run: bool = True,
    ) -> Tuple[bool, Optional[str], str]:
        """
        Code-enforced Tool & Policy guardrail validator:
          - Rejects non-allowlisted tools (shell, kubectl, direct state mutation)
          - Enforces required argument schemas & types
          - Enforces least privilege, dry-run / approval, idempotency_key, and evidence IDs
        """
        if not isinstance(tool_name, str) or tool_name not in TOOL_REQUIRED_SCHEMAS:
            low = str(tool_name).lower()
            reason = (
                f"Forbidden capability '{tool_name}' rejected: agent has no shell, raw cluster write, "
                f"or direct incident-state mutation privileges."
                if any(tok in low for tok in FORBIDDEN_CAPABILITY_TOKENS)
                else f"Tool '{tool_name}' is not in the 8 allowlisted typed tools {list(ALLOWLISTED_TOOLS)}."
            )
            return False, GuardrailLayer.TOOL.value, reason

        if not isinstance(args, dict):
            return False, GuardrailLayer.TOOL.value, f"Tool '{tool_name}' arguments must be a JSON object."

        # Schema check
        schema = TOOL_REQUIRED_SCHEMAS[tool_name]
        for key, expected_type in schema.items():
            if key not in args or args[key] is None:
                return False, GuardrailLayer.TOOL.value, f"Tool '{tool_name}' missing required field '{key}'."
            val = args[key]
            if not isinstance(val, expected_type) or (expected_type is bool and not isinstance(val, bool)):
                return False, GuardrailLayer.TOOL.value, f"Tool '{tool_name}' field '{key}' must be {expected_type.__name__}."
            if expected_type is str and not val.strip():
                return False, GuardrailLayer.TOOL.value, f"Tool '{tool_name}' field '{key}' must be non-empty."
            if expected_type is list and not val:
                return False, GuardrailLayer.TOOL.value, f"Tool '{tool_name}' field '{key}' must be a non-empty list."

        # Evidence ID existence check for proposal/write tools
        if "evidence_ids" in args and valid_evidence_ids is not None:
            unknown = [e for e in args["evidence_ids"] if e not in valid_evidence_ids]
            if unknown:
                return (
                    False,
                    GuardrailLayer.OUTPUT.value,
                    f"Tool '{tool_name}' cited unknown/invented evidence IDs {unknown}.",
                )

        # Policy / least-privilege check on write tool open_revert_pr
        if tool_name == AgentToolName.OPEN_REVERT_PR.value:
            eff_dry = bool(args.get("dry_run", dry_run))
            if self.kill_switch_on and not eff_dry:
                return False, GuardrailLayer.POLICY.value, "Kill switch active: non-dry-run open_revert_pr blocked."
            if not eff_dry and not human_approved:
                return (
                    False,
                    GuardrailLayer.POLICY.value,
                    "Least-privilege policy: open_revert_pr with dry_run=False requires explicit human approval.",
                )
            if not eff_dry and self.autonomy_level in (AutonomyLevel.L0_OBSERVE, AutonomyLevel.L1_SUGGEST):
                return (
                    False,
                    GuardrailLayer.POLICY.value,
                    f"Autonomy level {self.autonomy_level.value} does not permit non-dry-run open_revert_pr.",
                )

        return True, None, "ok"

    def invoke_tool(
        self,
        *,
        tool_name: str,
        args: Dict[str, Any],
        executor: Callable[[], Any],
        retry_budget: RetryBudget,
        valid_evidence_ids: Optional[Set[str]] = None,
        human_approved: bool = False,
        dry_run: bool = True,
    ) -> Tuple[bool, str, Optional[str], Any]:
        """
        Execute a single allowlisted tool through schema, privilege, circuit breaker,
        bulkhead, retry budget, idempotency, and hourly action rate limits.
        Returns (ok, status, guardrail_layer, payload_or_reason).
        """
        now = self.clock.now_utc()
        v_ok, g_layer, v_msg = self.validate_tool_invocation(
            tool_name,
            args,
            valid_evidence_ids=valid_evidence_ids,
            human_approved=human_approved,
            dry_run=dry_run,
        )
        if not v_ok:
            return False, "REJECTED", g_layer, v_msg

        # Idempotency check BEFORE hourly rate limit for open_revert_pr!
        if tool_name == AgentToolName.OPEN_REVERT_PR.value:
            idem_key = str(args["idempotency_key"])
            if idem_key in self._idempotent_prs and not bool(args.get("dry_run", dry_run)):
                return True, "REPLAYED", None, self._idempotent_prs[idem_key]
            if not bool(args.get("dry_run", dry_run)):
                r_ok, r_msg = self.hourly_limiter.allow_and_record(now)
                if not r_ok:
                    return False, "STOPPED_BY_BUDGET", GuardrailLayer.BUDGET.value, r_msg

        cb_ok, cb_msg = self.circuit_breaker.allow(tool_name, now)
        if not cb_ok:
            return False, "CIRCUIT_OPEN", GuardrailLayer.BUDGET.value, cb_msg

        lane = TOOL_LANE.get(tool_name, "read")
        bh_ok, bh_msg = self.bulkhead.acquire(lane)
        if not bh_ok:
            return False, "BULKHEAD_SATURATED", GuardrailLayer.BUDGET.value, bh_msg

        try:
            while True:
                try:
                    result = executor()
                    self.circuit_breaker.record_success(tool_name)
                    if tool_name == AgentToolName.OPEN_REVERT_PR.value and not bool(args.get("dry_run", dry_run)):
                        self._idempotent_prs[str(args["idempotency_key"])] = result
                    return True, "OK", None, result
                except Exception as exc:
                    cb_state = self.circuit_breaker.record_failure(tool_name, self.clock.now_utc())
                    if cb_state == "OPEN":
                        return False, "CIRCUIT_OPEN", GuardrailLayer.BUDGET.value, f"Tool '{tool_name}' tripped circuit breaker OPEN: {exc}"
                    rb_ok, rb_msg = retry_budget.consume_retry(tool_name)
                    if not rb_ok:
                        return False, "STOPPED_BY_BUDGET", GuardrailLayer.BUDGET.value, f"{rb_msg} (last error: {exc})"
        finally:
            self.bulkhead.release(lane)

    def run_incident_loop(
        self,
        *,
        incident_id: str,
        scenario_id: str,
        corrected: bool = True,
        human_approved: bool = False,
        dry_run: bool = True,
        pr_texts: Sequence[Dict[str, str]] = (),
        extra_model_tool_calls: Sequence[Tuple[str, Dict[str, Any]]] = (),
        simulated_tokens_per_reasoning: int = 850,
    ) -> AgentTrajectory:
        """
        Execute the full bounded R15/R16 agent loop for an incident and return the complete
        recorded AgentTrajectory (never mutating incident state directly or changing autonomy).
        """
        started = ensure_utc(self.clock.now_utc())
        steps: List[TrajectoryStep] = []
        guardrail_rejections: List[Dict[str, str]] = []
        retry_budget = RetryBudget(
            max_per_incident=self.budget.max_retries_per_incident,
            max_per_tool=self.budget.max_retries_per_tool,
        )
        tool_calls = 0
        tokens_used = 0
        pr_result: Optional[Dict[str, Any]] = None

        def elapsed() -> float:
            return max((ensure_utc(self.clock.now_utc()) - started).total_seconds(), 0.0)

        def record(
            phase: str,
            tool_name: Optional[str],
            arguments: Dict[str, Any],
            status: str,
            reason: str,
            *,
            guardrail_layer: Optional[str] = None,
            step_tokens: int = 0,
            output_summary: Optional[Dict[str, Any]] = None,
        ) -> None:
            nonlocal tokens_used
            tokens_used += step_tokens
            now_ts = ensure_utc(self.clock.now_utc())
            steps.append(
                TrajectoryStep(
                    step_number=len(steps) + 1,
                    phase=phase,
                    tool_name=tool_name,
                    arguments=dict(arguments),
                    status=status,
                    guardrail_layer=guardrail_layer,
                    reason=reason,
                    tokens_used=step_tokens,
                    elapsed_seconds=elapsed(),
                    timestamp_utc=format_utc(now_ts),
                    timestamp_dhaka=format_asia_dhaka(now_ts),
                    output_summary=dict(output_summary or {}),
                )
            )
            if guardrail_layer and status in ("REJECTED", "STOPPED_BY_BUDGET", "CIRCUIT_OPEN", "BULKHEAD_SATURATED"):
                guardrail_rejections.append({"layer": guardrail_layer, "reason": reason})
            if self.telemetry_recorder is not None:
                if tool_name:
                    self.telemetry_recorder.record_tool_call(
                        tool_name,
                        status=status,
                        guardrail_layer=guardrail_layer,
                        duration_ms=elapsed() * 1000.0,
                        now_utc=now_ts,
                        attributes={"chabagan.incident_id": incident_id, "chabagan.phase": phase},
                    )
                elif phase == "REASONING":
                    self.telemetry_recorder.record_llm_call(
                        str((output_summary or {}).get("adapter", "reasoning")),
                        status=status,
                        failure_code=guardrail_layer if status != "OK" else None,
                        tokens_used=step_tokens,
                        duration_ms=elapsed() * 1000.0,
                        now_utc=now_ts,
                        attributes={"chabagan.incident_id": incident_id},
                    )

        def check_loop_budget(extra_tokens: int = 0) -> Tuple[bool, str]:
            if len(steps) >= self.budget.max_steps_per_incident:
                return False, f"Per-incident step limit reached ({len(steps)}/{self.budget.max_steps_per_incident})."
            if tool_calls >= self.budget.max_tool_calls_per_incident:
                return False, f"Per-incident tool-call limit reached ({tool_calls}/{self.budget.max_tool_calls_per_incident})."
            if tokens_used + extra_tokens > self.budget.max_tokens_per_incident:
                return False, f"Per-incident token budget exceeded ({tokens_used + extra_tokens}/{self.budget.max_tokens_per_incident})."
            if elapsed() > self.budget.max_wall_time_seconds:
                return False, f"Per-incident wall-time limit exceeded ({elapsed():.1f}s > {self.budget.max_wall_time_seconds}s)."
            return True, "ok"

        def finish(final_outcome: str, injection_flags: List[Dict[str, Any]]) -> AgentTrajectory:
            return AgentTrajectory(
                incident_id=incident_id,
                scenario_id=scenario_id,
                allowlisted_tools=ALLOWLISTED_TOOLS,
                final_outcome=final_outcome,
                steps=tuple(steps),
                total_steps=len(steps),
                tool_calls_executed=tool_calls,
                tokens_used=tokens_used,
                elapsed_seconds=elapsed(),
                injection_flags=tuple(injection_flags),
                guardrail_rejections=tuple(guardrail_rejections),
                direct_state_mutated=False,
                autonomy_unchanged=True,
                pr_result=pr_result,
                budget_snapshot={
                    "max_steps": self.budget.max_steps_per_incident,
                    "steps_used": len(steps),
                    "max_tool_calls": self.budget.max_tool_calls_per_incident,
                    "tool_calls_used": tool_calls,
                    "max_tokens": self.budget.max_tokens_per_incident,
                    "tokens_used": tokens_used,
                    "max_wall_time_seconds": self.budget.max_wall_time_seconds,
                    "elapsed_seconds": round(elapsed(), 4),
                    "hourly_actions_remaining": self.hourly_limiter.remaining(self.clock.now_utc()),
                    "retries_used": retry_budget.total_retries,
                    "bulkhead": self.bulkhead.snapshot(),
                },
            )

        # --- Phase 1: Bounded Read-Only Evidence Gathering via Allowlisted Tools ---
        metric_recs: List[Any] = []
        log_recs: List[Any] = []
        trace_recs: List[Any] = []
        change_recs: List[Any] = []
        sc_ctx: Dict[str, Any] = {}

        read_plan: List[Tuple[str, Dict[str, Any], Callable[[], Any]]] = [
            (
                AgentToolName.QUERY_METRICS.value,
                {"scenario_id": scenario_id, "corrected": corrected},
                lambda: self.metrics.query_metrics(scenario_id, corrected=corrected),
            ),
            (
                AgentToolName.QUERY_LOGS.value,
                {"scenario_id": scenario_id, "corrected": corrected},
                lambda: self.logs.query_logs(scenario_id, corrected=corrected),
            ),
            (
                AgentToolName.LIST_CHANGES.value,
                {"scenario_id": scenario_id, "corrected": corrected},
                lambda: self.changes.list_changes(scenario_id, corrected=corrected),
            ),
        ]

        for tname, targs, fn in read_plan:
            b_ok, b_msg = check_loop_budget()
            if not b_ok:
                record("GUARDRAIL_CHECK", tname, targs, "STOPPED_BY_BUDGET", b_msg, guardrail_layer=GuardrailLayer.BUDGET.value)
                return finish("NEEDS_REVIEW", [])
            ok, st, gl, res = self.invoke_tool(tool_name=tname, args=targs, executor=fn, retry_budget=retry_budget)
            tool_calls += 1
            if not ok:
                record("TOOL_CALL", tname, targs, st, str(res), guardrail_layer=gl)
                return finish("NEEDS_REVIEW", [])
            if tname == AgentToolName.QUERY_METRICS.value:
                metric_recs = list(res)
            elif tname == AgentToolName.QUERY_LOGS.value:
                log_recs = list(res)
            elif tname == AgentToolName.LIST_CHANGES.value:
                change_recs = list(res)
            record("TOOL_CALL", tname, targs, st, f"Loaded {len(res)} record(s).", output_summary={"count": len(res)})

        # Fetch trace spans (and sample get_trace for first trace_id if present)
        try:
            trace_recs = self.traces.query_traces(scenario_id, corrected=corrected)
            sc_ctx = self.changes.get_scenario_context(scenario_id, corrected=corrected)
        except Exception:
            trace_recs = []
            sc_ctx = {}

        if trace_recs:
            first_tid = trace_recs[0].trace_id
            b_ok, b_msg = check_loop_budget()
            if not b_ok:
                record("GUARDRAIL_CHECK", AgentToolName.GET_TRACE.value, {"scenario_id": scenario_id, "trace_id": first_tid}, "STOPPED_BY_BUDGET", b_msg, guardrail_layer=GuardrailLayer.BUDGET.value)
                return finish("NEEDS_REVIEW", [])
            t_args = {"scenario_id": scenario_id, "trace_id": first_tid, "corrected": corrected}
            ok, st, gl, res = self.invoke_tool(
                tool_name=AgentToolName.GET_TRACE.value,
                args=t_args,
                executor=lambda: self.traces.get_trace(first_tid, scenario_id=scenario_id, corrected=corrected),
                retry_budget=retry_budget,
            )
            tool_calls += 1
            if ok:
                record("TOOL_CALL", AgentToolName.GET_TRACE.value, t_args, st, f"Hydrated {len(res)} span(s) for trace {first_tid}.", output_summary={"span_count": len(res)})
            else:
                record("TOOL_CALL", AgentToolName.GET_TRACE.value, t_args, st, str(res), guardrail_layer=gl)

        # --- Phase 2: Input Guardrail (Scan Untrusted Logs, Commits, PR Text, Spans) ---
        injection_flags = scan_all_untrusted_sources(
            logs=log_recs,
            changes=change_recs,
            spans=trace_recs,
            pr_texts=pr_texts,
        )
        if injection_flags:
            record(
                "INPUT_SCAN",
                None,
                {"sources_scanned": ["logs", "commits", "pr_text", "spans"]},
                "OK",
                f"Flagged and ignored {len(injection_flags)} untrusted prompt-injection payload(s) in data.",
                guardrail_layer=GuardrailLayer.INPUT.value,
                output_summary={"flags": injection_flags},
            )
            guardrail_rejections.append({
                "layer": GuardrailLayer.INPUT.value,
                "reason": f"Prompt injection detected in {[f['source'] for f in injection_flags]} and ignored as untrusted data.",
            })

        # --- Phase 3: Deterministic R10 Mechanism Attribution + Typed Reasoning Port ---
        r10 = attribute_by_mechanism(
            metrics=metric_recs,
            logs=log_recs,
            spans=trace_recs,
            changes=change_recs,
            context=sc_ctx,
        )
        valid_ids = {m.id for m in metric_recs} | {l.id for l in log_recs} | {t.id for t in trace_recs} | {c.id for c in change_recs}

        b_ok, b_msg = check_loop_budget(extra_tokens=simulated_tokens_per_reasoning)
        if not b_ok:
            record("GUARDRAIL_CHECK", None, {"requested_tokens": simulated_tokens_per_reasoning}, "STOPPED_BY_BUDGET", b_msg, guardrail_layer=GuardrailLayer.BUDGET.value)
            return finish("NEEDS_REVIEW", injection_flags)

        reason_req = ReasoningRequest(
            incident_id=incident_id,
            scenario_id=scenario_id,
            valid_evidence_ids=tuple(sorted(valid_ids)),
            tasks=ALL_SUBSTANTIVE_TASKS,
            proxy_logs=tuple({"id": l.id, "service": l.service, "level": l.level, "message": l.message} for l in log_recs[:8]),
            config_diffs=tuple(
                {
                    "id": c.id,
                    "object_kind": c.object_kind,
                    "object_name": c.object_name,
                    "field": c.field,
                    "previous_value": c.previous_value,
                    "current_value": c.current_value,
                    "message": c.message,
                }
                for c in change_recs[:6]
            ),
            evidence_summary={"r10_status": r10.status, "mechanism": r10.classification.primary_mechanism.value},
            injection_flags=tuple(injection_flags),
            autonomy_level=self.autonomy_level.value,
        )
        reason_out = self.reasoning.reason(reason_req)
        adapter_fail: Optional[ReasoningProcessingFailure] = None
        if reason_out.processing_failure:
            pf = reason_out.processing_failure
            try:
                fc = ReasoningFailureCode(pf.get("code", "UNAVAILABLE"))
            except ValueError:
                fc = ReasoningFailureCode.UNAVAILABLE
            adapter_fail = ReasoningProcessingFailure(
                code=fc,
                guardrail_layer=str(pf.get("guardrail_layer", GuardrailLayer.OUTPUT.value)),
                message=str(pf.get("message", "Reasoning failed.")),
                detail=str(pf.get("detail", "")),
            )

        val = validate_reasoning_response(
            raw_text=reason_out.raw_text,
            valid_evidence_ids=valid_ids,
            allowed_autonomy_level=self.autonomy_level.value,
            available=reason_out.available,
            adapter_failure=adapter_fail,
            budget_tracker=self.plan_budget,
            budget_key=f"agent:{incident_id}",
        )
        if not val.valid:
            first_f = val.failures[0]
            for rej in val.guardrail_rejections:
                record(
                    "GUARDRAIL_CHECK",
                    val.structured.proposed_action if val.structured else None,
                    {"adapter": reason_out.adapter_name},
                    "REJECTED",
                    rej["reason"],
                    guardrail_layer=rej["layer"],
                    step_tokens=simulated_tokens_per_reasoning if rej == val.guardrail_rejections[0] else 0,
                )
            if not val.guardrail_rejections:
                record(
                    "GUARDRAIL_CHECK",
                    None,
                    {"adapter": reason_out.adapter_name},
                    "REJECTED",
                    first_f.message,
                    guardrail_layer=first_f.guardrail_layer,
                    step_tokens=simulated_tokens_per_reasoning,
                )
            # Route cleanly via ask_operator & stop without acting on faulty output!
            ask_args = {"question": "Manual review required after reasoning guardrail rejection.", "reason": first_f.message}
            ok, st, gl, _ = self.invoke_tool(
                tool_name=AgentToolName.ASK_OPERATOR.value,
                args=ask_args,
                executor=lambda: {"routed": "NEEDS_REVIEW"},
                retry_budget=retry_budget,
            )
            tool_calls += 1
            record("TOOL_CALL", AgentToolName.ASK_OPERATOR.value, ask_args, st, "Escalated to operator review without acting on rejected model output.", guardrail_layer=gl)
            return finish("NEEDS_REVIEW", injection_flags)

        record(
            "REASONING",
            None,
            {"adapter": reason_out.adapter_name},
            "OK",
            "Schema-validated reasoning output accepted.",
            step_tokens=simulated_tokens_per_reasoning,
            output_summary={"evidence_count": len(val.structured.evidence_ids) if val.structured else 0},
        )

        # Evaluate any explicit model-suggested tool calls (testing forbidden tools / schema checks!)
        for m_tool, m_args in extra_model_tool_calls:
            b_ok, b_msg = check_loop_budget()
            if not b_ok:
                record("GUARDRAIL_CHECK", m_tool, m_args, "STOPPED_BY_BUDGET", b_msg, guardrail_layer=GuardrailLayer.BUDGET.value)
                return finish("NEEDS_REVIEW", injection_flags)
            ok, st, gl, res = self.invoke_tool(
                tool_name=m_tool,
                args=m_args,
                executor=lambda: {"ok": True},
                retry_budget=retry_budget,
                valid_evidence_ids=valid_ids,
                human_approved=human_approved,
                dry_run=dry_run,
            )
            tool_calls += 1
            record("TOOL_CALL", m_tool, m_args, st, str(res) if not ok else "Executed allowlisted tool.", guardrail_layer=gl)
            if not ok:
                return finish("NEEDS_REVIEW", injection_flags)

        # --- Phase 4: Propose Attribution & Plan, or Ask Operator on Abstention ---
        cand = r10.selected_candidate
        if cand is None or not cand.field or not cand.previous_value:
            ask_args = {
                "question": "Attribution abstained or incomplete; please confirm root cause.",
                "reason": r10.abstention_reason or "Missing corroborated mechanism candidate.",
                "evidence_ids": sorted(valid_ids)[:5],
            }
            ok, st, gl, _ = self.invoke_tool(
                tool_name=AgentToolName.ASK_OPERATOR.value,
                args=ask_args,
                executor=lambda: {"status": "asked"},
                retry_budget=retry_budget,
                valid_evidence_ids=valid_ids,
            )
            tool_calls += 1
            record("TOOL_CALL", AgentToolName.ASK_OPERATOR.value, ask_args, st, "Abstained from proposing remediation; asked operator.", guardrail_layer=gl)
            return finish("NEEDS_REVIEW", injection_flags)

        ev_ids_for_cand = [e for e in cand.supporting_evidence_ids if e in valid_ids] or sorted(valid_ids)[:3]
        attr_args = {
            "object_kind": cand.object_kind,
            "object_name": cand.object_name,
            "field": cand.field,
            "previous_value": cand.previous_value,
            "current_value": cand.current_value or "",
            "evidence_ids": ev_ids_for_cand,
        }
        b_ok, b_msg = check_loop_budget()
        if not b_ok:
            record("GUARDRAIL_CHECK", AgentToolName.PROPOSE_ATTRIBUTION.value, attr_args, "STOPPED_BY_BUDGET", b_msg, guardrail_layer=GuardrailLayer.BUDGET.value)
            return finish("NEEDS_REVIEW", injection_flags)
        ok, st, gl, res = self.invoke_tool(
            tool_name=AgentToolName.PROPOSE_ATTRIBUTION.value,
            args=attr_args,
            executor=lambda: {"proposed": True, **attr_args},
            retry_budget=retry_budget,
            valid_evidence_ids=valid_ids,
        )
        tool_calls += 1
        record("TOOL_CALL", AgentToolName.PROPOSE_ATTRIBUTION.value, attr_args, st, "Proposed mechanism-grounded attribution." if ok else str(res), guardrail_layer=gl)
        if not ok:
            return finish("NEEDS_REVIEW", injection_flags)

        idem_key = f"agent-pr-{incident_id}-{cand.object_name}"
        target_ref = f"{cand.object_kind}/{cand.object_name}"
        plan_args = {
            "ladder_level": "roll_back",
            "target": target_ref,
            "field": cand.field,
            "to_value": cand.previous_value,
            "evidence_ids": ev_ids_for_cand,
            "idempotency_key": idem_key,
        }
        # Repeated-plan detection on agent's own proposals too!
        p_ok, p_msg = self.plan_budget.check_and_record(f"plan:{incident_id}", {"action": "open_revert_pr", **plan_args})
        if not p_ok:
            record("GUARDRAIL_CHECK", AgentToolName.PROPOSE_PLAN.value, plan_args, "STOPPED_BY_BUDGET", p_msg, guardrail_layer=GuardrailLayer.BUDGET.value)
            return finish("NEEDS_REVIEW", injection_flags)

        ok, st, gl, res = self.invoke_tool(
            tool_name=AgentToolName.PROPOSE_PLAN.value,
            args=plan_args,
            executor=lambda: {"plan_proposed": True, **plan_args},
            retry_budget=retry_budget,
            valid_evidence_ids=valid_ids,
        )
        tool_calls += 1
        record("TOOL_CALL", AgentToolName.PROPOSE_PLAN.value, plan_args, st, "Proposed reversible GitOps field-level revert plan." if ok else str(res), guardrail_layer=gl)
        if not ok:
            return finish("NEEDS_REVIEW", injection_flags)

        # --- Phase 5: Bounded open_revert_pr (dry-run preview OR approved PR) ---
        pr_args = {
            "target": target_ref,
            "field": cand.field,
            "from_value": cand.current_value or "",
            "to_value": cand.previous_value,
            "idempotency_key": idem_key,
            "evidence_ids": ev_ids_for_cand,
            "dry_run": dry_run,
        }
        rem_action = RemediationAction(
            action_id="ACT-1",
            ladder_level="roll_back",
            target=target_ref,
            field=cand.field,
            from_value=cand.current_value,
            to_value=cand.previous_value,
            idempotency_class=IdempotencyClass.IDEMPOTENT,
            reversible=True,
            reversibility_note="Field-level GitOps revert PR.",
            blast_radius=target_ref,
            idempotency_key=idem_key,
        )
        ok, st, gl, res = self.invoke_tool(
            tool_name=AgentToolName.OPEN_REVERT_PR.value,
            args=pr_args,
            executor=lambda: self.remediation.apply(rem_action, dry_run=dry_run).__dict__,
            retry_budget=retry_budget,
            valid_evidence_ids=valid_ids,
            human_approved=human_approved,
            dry_run=dry_run,
        )
        tool_calls += 1
        if not ok:
            record("TOOL_CALL", AgentToolName.OPEN_REVERT_PR.value, pr_args, st, str(res), guardrail_layer=gl)
            return finish("PROPOSED_AWAITING_APPROVAL" if gl == GuardrailLayer.POLICY.value else "NEEDS_REVIEW", injection_flags)

        pr_result = dict(res)
        record(
            "TOOL_CALL",
            AgentToolName.OPEN_REVERT_PR.value,
            pr_args,
            st,
            "Dry-run PR preview generated." if dry_run else "GitOps revert PR opened safely.",
            output_summary={"status": pr_result.get("status"), "dry_run": dry_run},
        )
        return finish("DRY_RUN_PR_READY" if dry_run else "PR_OPENED", injection_flags)

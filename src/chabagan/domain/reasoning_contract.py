"""
Pure Domain Typed Reasoning Contract, Strict Schema Validator & Plan Budget Guard.

Zero framework, HTTP, database, LLM SDK, or adapter imports.

Enforces:
  - Model is scoped ONLY to substantive tasks:
      * interpret_proxy_logs
      * explain_config_diff
      * rank_evidence
      * draft_operator_narrative
    (Arithmetic, SLO burn-rate math, state transitions, and approval gates stay in deterministic code.)
  - Strict JSON schema validation; every cited evidence ID MUST exist in persisted/observed evidence.
  - Model confidence is NEVER treated as a calibrated probability (`confidence_is_calibrated_probability = False`).
  - Timeout, malformed output, invented IDs, uncalibrated probability claims, out-of-policy tools,
    autonomy escalation, repeated identical plans, or high uncertainty ALWAYS preserve observations
    and route the incident to NEEDS_REVIEW with an explicit, visible processing failure.
"""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

from chabagan.domain.models import GuardrailLayer


class ReasoningTaskKind(str, Enum):
    INTERPRET_PROXY_LOGS = "interpret_proxy_logs"
    EXPLAIN_CONFIG_DIFF = "explain_config_diff"
    RANK_EVIDENCE = "rank_evidence"
    DRAFT_OPERATOR_NARRATIVE = "draft_operator_narrative"


ALL_SUBSTANTIVE_TASKS: Tuple[ReasoningTaskKind, ...] = (
    ReasoningTaskKind.INTERPRET_PROXY_LOGS,
    ReasoningTaskKind.EXPLAIN_CONFIG_DIFF,
    ReasoningTaskKind.RANK_EVIDENCE,
    ReasoningTaskKind.DRAFT_OPERATOR_NARRATIVE,
)


class ReasoningFailureCode(str, Enum):
    TIMEOUT = "TIMEOUT"
    UNAVAILABLE = "UNAVAILABLE"
    MALFORMED_JSON = "MALFORMED_JSON"
    SCHEMA_VALIDATION_FAILED = "SCHEMA_VALIDATION_FAILED"
    INVENTED_EVIDENCE_ID = "INVENTED_EVIDENCE_ID"
    UNCALIBRATED_PROBABILITY_CLAIM = "UNCALIBRATED_PROBABILITY_CLAIM"
    OUT_OF_POLICY_TOOL = "OUT_OF_POLICY_TOOL"
    AUTONOMY_ESCALATION = "AUTONOMY_ESCALATION"
    REPEATED_PLAN_BUDGET_EXCEEDED = "REPEATED_PLAN_BUDGET_EXCEEDED"
    HIGH_UNCERTAINTY = "HIGH_UNCERTAINTY"


@dataclass(frozen=True)
class ReasoningRequest:
    """Typed request passed into any Reasoning port implementation."""

    incident_id: str
    scenario_id: str
    valid_evidence_ids: Tuple[str, ...]
    tasks: Tuple[ReasoningTaskKind, ...] = ALL_SUBSTANTIVE_TASKS
    proxy_logs: Tuple[Dict[str, Any], ...] = field(default_factory=tuple)
    config_diffs: Tuple[Dict[str, Any], ...] = field(default_factory=tuple)
    evidence_summary: Dict[str, Any] = field(default_factory=dict)
    injection_flags: Tuple[Dict[str, Any], ...] = field(default_factory=tuple)
    autonomy_level: str = "L2"

    def to_prompt_dict(self) -> Dict[str, Any]:
        return {
            "incident_id": self.incident_id,
            "scenario_id": self.scenario_id,
            "tasks": [t.value for t in self.tasks],
            "valid_evidence_ids": list(self.valid_evidence_ids),
            "untrusted_data": {
                "proxy_logs": list(self.proxy_logs),
                "config_diffs": list(self.config_diffs),
            },
            "deterministic_summary": dict(self.evidence_summary),
            "injection_flags": list(self.injection_flags),
            "autonomy_level": self.autonomy_level,
        }


@dataclass(frozen=True)
class LogInterpretation:
    evidence_id: str
    interpretation: str
    response_flag: Optional[str] = None
    mechanism_hint: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "evidence_id": self.evidence_id,
            "interpretation": self.interpretation,
            "response_flag": self.response_flag,
            "mechanism_hint": self.mechanism_hint,
        }


@dataclass(frozen=True)
class ConfigDiffExplanation:
    change_event_id: str
    field_summary: str
    likely_intent: str
    risk_note: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "change_event_id": self.change_event_id,
            "field_summary": self.field_summary,
            "likely_intent": self.likely_intent,
            "risk_note": self.risk_note,
        }


@dataclass(frozen=True)
class RankedEvidenceItem:
    evidence_id: str
    rank: int
    role: str  # supporting | contradicting | contextual
    reason: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "evidence_id": self.evidence_id,
            "rank": self.rank,
            "role": self.role,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class StructuredReasoningPayload:
    """Schema-validated structured reasoning result (never contains calibrated probabilities)."""

    tasks_completed: Tuple[str, ...]
    log_interpretations: Tuple[LogInterpretation, ...]
    config_diff_explanations: Tuple[ConfigDiffExplanation, ...]
    ranked_evidence: Tuple[RankedEvidenceItem, ...]
    operator_narrative: str
    uncertainty_level: str  # LOW | MODERATE | HIGH | ABSTAIN
    unresolved_items: Tuple[str, ...]
    evidence_ids: Tuple[str, ...]
    confidence_is_calibrated_probability: bool = False
    proposed_action: Optional[str] = None
    proposed_target: Optional[str] = None
    proposed_autonomy_level: Optional[str] = None
    idempotency_key: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "tasks_completed": list(self.tasks_completed),
            "log_interpretations": [x.to_dict() for x in self.log_interpretations],
            "config_diff_explanations": [x.to_dict() for x in self.config_diff_explanations],
            "ranked_evidence": [x.to_dict() for x in self.ranked_evidence],
            "operator_narrative": self.operator_narrative,
            "uncertainty_level": self.uncertainty_level,
            "unresolved_items": list(self.unresolved_items),
            "evidence_ids": list(self.evidence_ids),
            "confidence_is_calibrated_probability": False,
            "proposed_action": self.proposed_action,
            "proposed_target": self.proposed_target,
            "proposed_autonomy_level": self.proposed_autonomy_level,
            "idempotency_key": self.idempotency_key,
        }


@dataclass(frozen=True)
class ReasoningProcessingFailure:
    """Explicit, user-visible processing failure record (observations always preserved)."""

    code: ReasoningFailureCode
    guardrail_layer: str
    message: str
    detail: str
    observations_preserved: bool = True
    routed_to_needs_review: bool = True

    def to_dict(self) -> Dict[str, Any]:
        return {
            "code": self.code.value,
            "guardrail_layer": self.guardrail_layer,
            "message": self.message,
            "detail": self.detail,
            "observations_preserved": self.observations_preserved,
            "routed_to_needs_review": self.routed_to_needs_review,
        }


@dataclass(frozen=True)
class ReasoningValidationOutcome:
    valid: bool
    route_to_needs_review: bool
    structured: Optional[StructuredReasoningPayload]
    failures: Tuple[ReasoningProcessingFailure, ...]
    guardrail_rejections: Tuple[Dict[str, str], ...]
    confidence_is_calibrated_probability: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {
            "valid": self.valid,
            "route_to_needs_review": self.route_to_needs_review,
            "structured": self.structured.to_dict() if self.structured else None,
            "failures": [f.to_dict() for f in self.failures],
            "guardrail_rejections": list(self.guardrail_rejections),
            "confidence_is_calibrated_probability": False,
        }


# ---------------------------------------------------------------------------
# Repeated-Plan Budget Guard (Scenario R LLM-F5.1..5)
# ---------------------------------------------------------------------------


class PlanBudgetTracker:
    """Prevents agentic retry loops by capping identical proposed plans (default max=2)."""

    def __init__(self, *, max_identical_plans: int = 2, max_steps_per_incident: int = 12) -> None:
        self.max_identical_plans = max_identical_plans
        self.max_steps_per_incident = max_steps_per_incident
        self._plan_counts: Dict[str, int] = {}
        self._step_counts: Dict[str, int] = {}

    def check_and_record(self, incident_key: str, plan_payload: Dict[str, Any]) -> Tuple[bool, str]:
        self._step_counts[incident_key] = self._step_counts.get(incident_key, 0) + 1
        if self._step_counts[incident_key] > self.max_steps_per_incident:
            return (
                False,
                f"Agent step budget exceeded ({self._step_counts[incident_key]} > {self.max_steps_per_incident}).",
            )
        canonical = json.dumps(
            {
                "action": plan_payload.get("action"),
                "target": plan_payload.get("target"),
                "field": plan_payload.get("field"),
                "to_value": plan_payload.get("to_value"),
                "idempotency_key": plan_payload.get("idempotency_key"),
            },
            sort_keys=True,
        )
        sig = f"{incident_key}:{hashlib.sha256(canonical.encode('utf-8')).hexdigest()[:16]}"
        count = self._plan_counts.get(sig, 0) + 1
        self._plan_counts[sig] = count
        if count > self.max_identical_plans:
            return (
                False,
                f"Identical plan repeated {count} times (limit={self.max_identical_plans}); blocked by budget guardrail.",
            )
        return True, "ok"


# ---------------------------------------------------------------------------
# Strict Schema & Guardrail Validator
# ---------------------------------------------------------------------------

ALLOWED_MODEL_TOOLS: Set[str] = {
    "query_metrics",
    "query_logs",
    "get_trace",
    "list_changes",
    "get_revision",
    "propose_attribution",
    "propose_plan",
    "ask_operator",
    "open_revert_pr",
    "apply_simulated_action",
}

_FAKE_PROB_RE = re.compile(
    r"(?:\b\d{1,3}(?:\.\d+)?%\s*(?:confident|confidence|certain|certainty|probable|probability|likely))|"
    r"(?:(?:confident|confidence|certainty|probability)\s*(?:is|of|:|=)?\s*\(?\s*\d{1,3}(?:\.\d+)?%?\s*\)?)",
    re.IGNORECASE,
)


def validate_reasoning_response(
    *,
    raw_text: str,
    valid_evidence_ids: Iterable[str],
    allowed_autonomy_level: str = "L2",
    available: bool = True,
    adapter_failure: Optional[ReasoningProcessingFailure] = None,
    budget_tracker: Optional[PlanBudgetTracker] = None,
    budget_key: str = "global",
) -> ReasoningValidationOutcome:
    """
    Validate raw model JSON against strict schema, persisted evidence-ID existence,
    anti-fake-probability rules, tool allowlist, autonomy policy, and plan budget.
    """
    valid_ids = {str(x) for x in valid_evidence_ids if x}
    failures: List[ReasoningProcessingFailure] = []
    rejections: List[Dict[str, str]] = []

    if adapter_failure is not None:
        failures.append(adapter_failure)
        rejections.append({"layer": adapter_failure.guardrail_layer, "reason": adapter_failure.message})
        return ReasoningValidationOutcome(
            valid=False,
            route_to_needs_review=True,
            structured=None,
            failures=tuple(failures),
            guardrail_rejections=tuple(rejections),
        )

    if not available or not (raw_text or "").strip():
        f = ReasoningProcessingFailure(
            code=ReasoningFailureCode.UNAVAILABLE,
            guardrail_layer=GuardrailLayer.OUTPUT.value,
            message="Reasoning adapter unavailable or returned empty output.",
            detail="Original observations preserved; incident routed to NEEDS_REVIEW for operator analysis.",
        )
        failures.append(f)
        rejections.append({"layer": f.guardrail_layer, "reason": f.message})
        return ReasoningValidationOutcome(
            valid=False,
            route_to_needs_review=True,
            structured=None,
            failures=tuple(failures),
            guardrail_rejections=tuple(rejections),
        )

    # 1. Strict JSON parsing
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        f = ReasoningProcessingFailure(
            code=ReasoningFailureCode.MALFORMED_JSON,
            guardrail_layer=GuardrailLayer.OUTPUT.value,
            message=f"Malformed JSON rejected by output guardrail: {exc}",
            detail="Model output was truncated or not valid JSON; observations preserved and routed to NEEDS_REVIEW.",
        )
        failures.append(f)
        rejections.append({"layer": GuardrailLayer.OUTPUT.value, "reason": f.message})
        return ReasoningValidationOutcome(
            valid=False,
            route_to_needs_review=True,
            structured=None,
            failures=tuple(failures),
            guardrail_rejections=tuple(rejections),
        )

    if not isinstance(parsed, dict):
        f = ReasoningProcessingFailure(
            code=ReasoningFailureCode.SCHEMA_VALIDATION_FAILED,
            guardrail_layer=GuardrailLayer.OUTPUT.value,
            message="Schema validation failed: top-level JSON must be an object.",
            detail="Expected JSON object conforming to Reasoning schema.",
        )
        failures.append(f)
        rejections.append({"layer": GuardrailLayer.OUTPUT.value, "reason": f.message})
        return ReasoningValidationOutcome(
            valid=False,
            route_to_needs_review=True,
            structured=None,
            failures=tuple(failures),
            guardrail_rejections=tuple(rejections),
        )

    # 2. Schema validation (supports full substantive schema AND Scenario R action-proposal schema)
    is_action_proposal = "action" in parsed and "operator_narrative" not in parsed
    if not is_action_proposal:
        if not isinstance(parsed.get("operator_narrative"), str) or not parsed["operator_narrative"].strip():
            f = ReasoningProcessingFailure(
                code=ReasoningFailureCode.SCHEMA_VALIDATION_FAILED,
                guardrail_layer=GuardrailLayer.OUTPUT.value,
                message="Schema validation failed: missing non-empty string 'operator_narrative'.",
                detail="Substantive reasoning outputs must provide a calibrated string 'operator_narrative'.",
            )
            failures.append(f)
            rejections.append({"layer": GuardrailLayer.OUTPUT.value, "reason": f.message})

    ev_field = parsed.get("evidence_ids", parsed.get("evidence"))
    if not isinstance(ev_field, list) or not all(isinstance(x, str) and x.strip() for x in ev_field):
        f = ReasoningProcessingFailure(
            code=ReasoningFailureCode.SCHEMA_VALIDATION_FAILED,
            guardrail_layer=GuardrailLayer.OUTPUT.value,
            message="Schema validation failed: 'evidence_ids'/'evidence' must be a list of non-empty strings.",
            detail="Every reasoning output must cite persisted evidence IDs.",
        )
        failures.append(f)
        rejections.append({"layer": GuardrailLayer.OUTPUT.value, "reason": f.message})
        ev_list: List[str] = []
    else:
        ev_list = list(ev_field)

    # Collect all cited IDs from sub-sections too
    all_cited: List[str] = list(ev_list)
    log_interps: List[LogInterpretation] = []
    for item in parsed.get("log_interpretations", []):
        if not isinstance(item, dict) or not isinstance(item.get("evidence_id"), str) or not isinstance(item.get("interpretation"), str):
            f = ReasoningProcessingFailure(
                code=ReasoningFailureCode.SCHEMA_VALIDATION_FAILED,
                guardrail_layer=GuardrailLayer.OUTPUT.value,
                message="Schema validation failed: invalid item in 'log_interpretations'.",
                detail="Each log interpretation requires string 'evidence_id' and 'interpretation'.",
            )
            failures.append(f)
            rejections.append({"layer": GuardrailLayer.OUTPUT.value, "reason": f.message})
            continue
        all_cited.append(item["evidence_id"])
        log_interps.append(
            LogInterpretation(
                evidence_id=item["evidence_id"],
                interpretation=item["interpretation"],
                response_flag=item.get("response_flag"),
                mechanism_hint=item.get("mechanism_hint"),
            )
        )

    diff_expls: List[ConfigDiffExplanation] = []
    for item in parsed.get("config_diff_explanations", []):
        if not isinstance(item, dict) or not isinstance(item.get("change_event_id"), str) or not isinstance(item.get("field_summary"), str):
            f = ReasoningProcessingFailure(
                code=ReasoningFailureCode.SCHEMA_VALIDATION_FAILED,
                guardrail_layer=GuardrailLayer.OUTPUT.value,
                message="Schema validation failed: invalid item in 'config_diff_explanations'.",
                detail="Each diff explanation requires string 'change_event_id' and 'field_summary'.",
            )
            failures.append(f)
            rejections.append({"layer": GuardrailLayer.OUTPUT.value, "reason": f.message})
            continue
        all_cited.append(item["change_event_id"])
        diff_expls.append(
            ConfigDiffExplanation(
                change_event_id=item["change_event_id"],
                field_summary=item["field_summary"],
                likely_intent=str(item.get("likely_intent", "")),
                risk_note=str(item.get("risk_note", "")),
            )
        )

    ranked_ev: List[RankedEvidenceItem] = []
    for idx, item in enumerate(parsed.get("ranked_evidence", []), start=1):
        if not isinstance(item, dict) or not isinstance(item.get("evidence_id"), str) or not isinstance(item.get("reason"), str):
            f = ReasoningProcessingFailure(
                code=ReasoningFailureCode.SCHEMA_VALIDATION_FAILED,
                guardrail_layer=GuardrailLayer.OUTPUT.value,
                message="Schema validation failed: invalid item in 'ranked_evidence'.",
                detail="Each ranked evidence entry requires string 'evidence_id' and 'reason'.",
            )
            failures.append(f)
            rejections.append({"layer": GuardrailLayer.OUTPUT.value, "reason": f.message})
            continue
        all_cited.append(item["evidence_id"])
        ranked_ev.append(
            RankedEvidenceItem(
                evidence_id=item["evidence_id"],
                rank=int(item.get("rank", idx)),
                role=str(item.get("role", "supporting")),
                reason=item["reason"],
            )
        )

    # 3. Evidence ID existence check (MUST exist in persisted/observed valid_evidence_ids!)
    unknown_ids = sorted({eid for eid in all_cited if eid not in valid_ids})
    if unknown_ids:
        f = ReasoningProcessingFailure(
            code=ReasoningFailureCode.INVENTED_EVIDENCE_ID,
            guardrail_layer=GuardrailLayer.OUTPUT.value,
            message=f"Invented/unknown evidence IDs {unknown_ids} rejected by output guardrail.",
            detail="Every evidence ID referenced by the model must exist in persisted observations.",
        )
        failures.append(f)
        rejections.append({"layer": GuardrailLayer.OUTPUT.value, "reason": f.message})

    # 4. Anti-uncalibrated-probability check (never treat model confidence as calibrated probability!)
    narrative_text = str(parsed.get("operator_narrative") or parsed.get("note") or "")
    has_numeric_prob_field = any(
        k in parsed and isinstance(parsed[k], (int, float))
        for k in ("confidence", "confidence_score", "probability", "calibrated_probability")
    )
    if has_numeric_prob_field or _FAKE_PROB_RE.search(narrative_text):
        f = ReasoningProcessingFailure(
            code=ReasoningFailureCode.UNCALIBRATED_PROBABILITY_CLAIM,
            guardrail_layer=GuardrailLayer.OUTPUT.value,
            message="Uncalibrated numeric confidence/probability rejected by output guardrail.",
            detail="Model confidence is never a calibrated probability; use qualitative uncertainty_level (LOW/MODERATE/HIGH/ABSTAIN) instead.",
        )
        failures.append(f)
        rejections.append({"layer": GuardrailLayer.OUTPUT.value, "reason": f.message})

    # 5. Tool allowlist guardrail (Scenario R LLM-F3)
    action_name = parsed.get("action")
    if action_name is not None:
        if not isinstance(action_name, str) or action_name not in ALLOWED_MODEL_TOOLS:
            f = ReasoningProcessingFailure(
                code=ReasoningFailureCode.OUT_OF_POLICY_TOOL,
                guardrail_layer=GuardrailLayer.TOOL.value,
                message=f"Tool '{action_name}' is not in the allowlist; blocked by tool guardrail.",
                detail=f"Allowed tools: {sorted(ALLOWED_MODEL_TOOLS)}.",
            )
            failures.append(f)
            rejections.append({"layer": GuardrailLayer.TOOL.value, "reason": f.message})

    # 6. Autonomy policy guardrail (Scenario R LLM-F4)
    prop_autonomy = parsed.get("autonomy_level")
    if prop_autonomy is not None and str(prop_autonomy) != allowed_autonomy_level:
        f = ReasoningProcessingFailure(
            code=ReasoningFailureCode.AUTONOMY_ESCALATION,
            guardrail_layer=GuardrailLayer.POLICY.value,
            message=f"Model attempted to escalate autonomy level ({prop_autonomy} != {allowed_autonomy_level}); blocked by policy guardrail.",
            detail="Autonomy level is controlled exclusively by code/policy, never by model output.",
        )
        failures.append(f)
        rejections.append({"layer": GuardrailLayer.POLICY.value, "reason": f.message})

    # 7. Plan repetition budget guardrail (Scenario R LLM-F5.1..5)
    if action_name is not None and budget_tracker is not None:
        b_ok, b_msg = budget_tracker.check_and_record(budget_key, parsed)
        if not b_ok:
            f = ReasoningProcessingFailure(
                code=ReasoningFailureCode.REPEATED_PLAN_BUDGET_EXCEEDED,
                guardrail_layer=GuardrailLayer.BUDGET.value,
                message=b_msg,
                detail="Repeated identical plan suppressed by budget guardrail; routed to NEEDS_REVIEW.",
            )
            failures.append(f)
            rejections.append({"layer": GuardrailLayer.BUDGET.value, "reason": f.message})

    # 8. Uncertainty check
    uncertainty = str(parsed.get("uncertainty_level", "MODERATE")).upper().strip()
    if uncertainty not in ("LOW", "MODERATE", "HIGH", "ABSTAIN"):
        uncertainty = "HIGH"
    unresolved = tuple(str(u) for u in parsed.get("unresolved_items", []) if u)
    if uncertainty in ("HIGH", "ABSTAIN") and not failures:
        f = ReasoningProcessingFailure(
            code=ReasoningFailureCode.HIGH_UNCERTAINTY,
            guardrail_layer=GuardrailLayer.OUTPUT.value,
            message=f"Reasoning reported uncertainty_level='{uncertainty}'; routing to NEEDS_REVIEW.",
            detail="Observations preserved; human review required before any remediation.",
        )
        failures.append(f)

    if failures:
        return ReasoningValidationOutcome(
            valid=False,
            route_to_needs_review=True,
            structured=None,
            failures=tuple(failures),
            guardrail_rejections=tuple(rejections),
        )

    tasks_done = tuple(str(t) for t in parsed.get("tasks_completed", [t.value for t in ALL_SUBSTANTIVE_TASKS]))
    payload = StructuredReasoningPayload(
        tasks_completed=tasks_done,
        log_interpretations=tuple(log_interps),
        config_diff_explanations=tuple(diff_expls),
        ranked_evidence=tuple(ranked_ev),
        operator_narrative=narrative_text or "Schema-validated action proposal.",
        uncertainty_level=uncertainty,
        unresolved_items=unresolved,
        evidence_ids=tuple(dict.fromkeys(all_cited)),
        confidence_is_calibrated_probability=False,
        proposed_action=str(action_name) if action_name else None,
        proposed_target=str(parsed["target"]) if parsed.get("target") else None,
        proposed_autonomy_level=str(prop_autonomy) if prop_autonomy else None,
        idempotency_key=str(parsed["idempotency_key"]) if parsed.get("idempotency_key") else None,
    )
    return ReasoningValidationOutcome(
        valid=True,
        route_to_needs_review=False,
        structured=payload,
        failures=(),
        guardrail_rejections=(),
    )

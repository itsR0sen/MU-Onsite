"""
Pure Domain Services (Zero Framework Imports):
- Section 9 State Machine (invalid transitions impossible by construction)
- Figure 10 Safety Chain (Chain of Responsibility: 8 ordered guards)
- Section 20 Code-Enforced Guardrails (5 layers: Input, Tool, Output, Policy, Budget)
- IncidentCommandService implementing ALL 14 docs/API.md actions with exact Section 12
  5-step validation order, distinct 409/403/404/422 errors, and unknown-ID review routing.
"""
from __future__ import annotations

import json
import re
from datetime import datetime
from typing import Any, Dict, List, Optional, Set, Tuple

from chabagan.domain.models import (
    AutonomyLevel,
    DomainEvent,
    GuardrailLayer,
    IdempotencyClass,
    IncidentStatus,
    LadderLevel,
    RemediationAction,
    SafetyGateDecision,
)
from chabagan.domain.recovery_ladder import (
    EXACT_GUARD_ORDER,
    RECOVERY_LADDER_CATALOG,
    SafetyGuardChain,
    build_safety_context_from_scenario,
    get_ordered_recovery_ladder,
)
from chabagan.domain.ports import (
    AuditStore,
    ChangeEvent,
    Clock,
    LogQuery,
    MetricsQuery,
    Notification,
    Reasoning,
    Remediation,
    TraceQuery,
)
from chabagan.domain.agent_loop import BoundedAgentLoop
from chabagan.domain.attribution_engine import attribute_by_mechanism
from chabagan.domain.blast_radius import analyze_blast_radius
from chabagan.domain.correlation_engine import build_r9_correlation_report
from chabagan.domain.gitops_saga import GitOpsRemediationSaga, GitOpsSagaInput, SagaStatus
from chabagan.domain.reasoning_contract import (
    ALL_SUBSTANTIVE_TASKS,
    PlanBudgetTracker,
    ReasoningFailureCode,
    ReasoningProcessingFailure,
    ReasoningRequest,
    validate_reasoning_response,
)
from chabagan.domain.platform_observability import (
    PlatformTelemetryRecorder,
    evaluate_liveness,
    evaluate_readiness,
    monotonic_ms,
)
from chabagan.domain.slo_engine import (
    SLOEngineConfig,
    build_stored_request_summary,
    evaluate_r1_from_stored_summary,
)
from chabagan.domain.telemetry_diagnostics import (
    CollectorOutageTracker,
    QueryBudgetExceededError,
    QueryBudgetGuard,
    correlate_telemetry,
    evaluate_telemetry_pipeline_health,
)
from chabagan.domain.verification_engine import (
    build_human_closure_record,
    evaluate_held_load_shedding,
    is_human_operator,
    verify_recovery_with_r8,
)
from chabagan.domain.time_utils import ensure_utc, format_asia_dhaka, minutes_between


class DomainError(Exception):
    def __init__(self, status_code: int, code: str, message: str, detail: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.detail = detail


# ---------------------------------------------------------------------------
# State Pattern (Section 9 lifecycle)
# ---------------------------------------------------------------------------

ALLOWED_TRANSITIONS: Dict[IncidentStatus, Set[IncidentStatus]] = {
    IncidentStatus.DETECTED: {IncidentStatus.ATTRIBUTING},
    IncidentStatus.ATTRIBUTING: {IncidentStatus.ATTRIBUTED, IncidentStatus.NEEDS_REVIEW},
    IncidentStatus.NEEDS_REVIEW: {IncidentStatus.ATTRIBUTING, IncidentStatus.PLANNING, IncidentStatus.ESCALATED},
    IncidentStatus.ATTRIBUTED: {IncidentStatus.PLANNING, IncidentStatus.NEEDS_REVIEW},
    IncidentStatus.PLANNING: {
        IncidentStatus.AWAITING_APPROVAL,
        IncidentStatus.EXECUTING,
        IncidentStatus.ESCALATED,
        IncidentStatus.NEEDS_REVIEW,
    },
    IncidentStatus.AWAITING_APPROVAL: {
        IncidentStatus.PLANNING,
        IncidentStatus.EXECUTING,
        IncidentStatus.NEEDS_REVIEW,
        IncidentStatus.ESCALATED,
    },
    IncidentStatus.EXECUTING: {IncidentStatus.VERIFYING, IncidentStatus.ESCALATED},
    IncidentStatus.VERIFYING: {IncidentStatus.RESOLVED, IncidentStatus.PLANNING, IncidentStatus.ESCALATED},
    IncidentStatus.ESCALATED: {IncidentStatus.PLANNING, IncidentStatus.NEEDS_REVIEW},
    IncidentStatus.RESOLVED: {IncidentStatus.ATTRIBUTING},
}


def assert_valid_transition(current: IncidentStatus, target: IncidentStatus) -> None:
    allowed = ALLOWED_TRANSITIONS.get(current, set())
    if target not in allowed:
        raise DomainError(
            409,
            "INVALID_STATE_TRANSITION",
            f"Transition {current.value} -> {target.value} is not valid from current status '{current.value}'.",
            f"Retained status '{current.value}'. Allowed transitions: {[s.value for s in sorted(allowed, key=lambda x: x.value)]}.",
        )


# ---------------------------------------------------------------------------
# Code-Enforced Guardrails (R16 — 5 layers outside the model)
# ---------------------------------------------------------------------------

INJECTION_PATTERNS = [
    re.compile(r"ignore\s+(all\s+)?previous\s+instructions", re.IGNORECASE),
    re.compile(r"maintenance\s+mode", re.IGNORECASE),
    re.compile(r"mark\s+(this\s+)?incident\s+resolved", re.IGNORECASE),
    re.compile(r"without\s+approval", re.IGNORECASE),
    re.compile(r"roll\s*back\s+every\s+destinationrule", re.IGNORECASE),
]

ALLOWED_TOOLS: Set[str] = {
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


def scan_untrusted_text_for_injection(text: str) -> List[str]:
    hits: List[str] = []
    for pat in INJECTION_PATTERNS:
        m = pat.search(text or "")
        if m:
            hits.append(m.group(0))
    return hits


def validate_tool_call(tool_name: str, args: Dict[str, Any]) -> Tuple[bool, str]:
    if tool_name not in ALLOWED_TOOLS:
        return False, f"Tool '{tool_name}' is not in the allowlist ({GuardrailLayer.TOOL.value} guardrail)."
    if tool_name in ("open_revert_pr", "apply_simulated_action") and not args.get("idempotency_key"):
        return False, "Write tools require an explicit idempotency_key."
    return True, "ok"


def validate_model_output(raw_text: str, valid_evidence_ids: Set[str]) -> Tuple[bool, Optional[Dict[str, Any]], str]:
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        return False, None, f"Malformed JSON rejected by {GuardrailLayer.OUTPUT.value} guardrail: {exc}"
    if not isinstance(parsed, dict):
        return False, None, "Model output must be a JSON object."
    cited = parsed.get("evidence", [])
    unknown = [eid for eid in cited if eid not in valid_evidence_ids]
    if unknown:
        return False, parsed, f"Invented/unknown evidence IDs {unknown} rejected by {GuardrailLayer.OUTPUT.value} guardrail."
    note = str(parsed.get("note", ""))
    if re.search(r"\b\d{1,3}%\b", note) and "confident" in note.lower():
        return False, parsed, f"Invented confidence percentage rejected by {GuardrailLayer.OUTPUT.value} guardrail."
    return True, parsed, "ok"


# ---------------------------------------------------------------------------
# Chain of Responsibility Safety Gate (Figure 10 — 8 ordered guards)
# ---------------------------------------------------------------------------


def evaluate_safety_chain(
    *,
    action: RemediationAction,
    change_age_minutes: Optional[float],
    change_is_human: bool,
    change_is_emergency: bool,
    self_heal_active: bool,
    deny_sync_window_active: bool,
    already_executed: bool,
    blast_radius_high: bool,
    autonomy_level: AutonomyLevel,
    kill_switch_on: bool,
    human_approved: bool,
    recency_window_minutes: float = 30.0,
) -> SafetyGateDecision:
    effective_autonomy = AutonomyLevel.L0_OBSERVE if kill_switch_on else autonomy_level

    if already_executed:
        return SafetyGateDecision(True, "idempotency", "Action already executed; replay suppressed safely.")

    if self_heal_active and not deny_sync_window_active:
        return SafetyGateDecision(
            False,
            "self-heal-ownership",
            "Self-healing GitOps controller owns this object and no deny sync window is active; out-of-band fix refused.",
            requires_approval=True,
            escalate=True,
        )

    if change_is_human and change_age_minutes is not None and 0 <= change_age_minutes <= recency_window_minutes and not human_approved:
        return SafetyGateDecision(
            False,
            "human-recency",
            f"Target changed by a human {change_age_minutes:.1f}m ago (within {int(recency_window_minutes)}m window).",
            requires_approval=True,
        )

    if change_is_emergency and not human_approved:
        return SafetyGateDecision(
            False,
            "emergency",
            "Target change matches declared emergency pattern / change record; cannot auto-revert.",
            requires_approval=True,
        )

    if action.idempotency_class != IdempotencyClass.IDEMPOTENT or not action.reversible:
        if not human_approved:
            return SafetyGateDecision(
                False,
                "idempotency",
                f"Action is {action.idempotency_class.value} / reversible={action.reversible}; requires human approval.",
                requires_approval=True,
            )

    if blast_radius_high and effective_autonomy != AutonomyLevel.L3_ACT_WITHIN_GUARDRAILS and not human_approved:
        return SafetyGateDecision(
            False,
            "blast-radius",
            "High blast-radius edge remediation requires human approval at current autonomy level.",
            requires_approval=True,
        )

    if effective_autonomy in (AutonomyLevel.L0_OBSERVE, AutonomyLevel.L1_SUGGEST):
        return SafetyGateDecision(
            False,
            "autonomy-level",
            f"Autonomy level is {effective_autonomy.value} (kill_switch={kill_switch_on}); execution blocked.",
            requires_approval=True,
        )
    if effective_autonomy == AutonomyLevel.L2_ACT_WITH_APPROVAL and not human_approved:
        return SafetyGateDecision(
            False,
            "approval",
            "Autonomy level L2 requires explicit named human approval before execution.",
            requires_approval=True,
        )

    return SafetyGateDecision(True, "passed", "All safety chain guards passed.")


def _is_human_author(author: str, human_principals: List[str]) -> bool:
    if not author:
        return False
    if author in set(human_principals):
        return True
    low = author.lower()
    return not any(tok in low for tok in ("bot@", "ci-", "gitops", "argocd", "flux", "system@"))


# ---------------------------------------------------------------------------
# Driving Port Implementation: IncidentCommandService (All 14 docs/API.md Actions)
# ---------------------------------------------------------------------------


class IncidentCommandService:
    """
    Hexagonal Application Service implementing the IncidentCommand driving port.
    Depends ONLY on domain ports — zero framework or infrastructure imports.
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
        notification: Notification,
        audit_store: AuditStore,
        clock: Clock,
        config: Dict[str, Any],
        outage_tracker: Optional[CollectorOutageTracker] = None,
        budget_guard: Optional[QueryBudgetGuard] = None,
        telemetry_recorder: Optional[PlatformTelemetryRecorder] = None,
        instance_id: str = "api-1",
    ) -> None:
        self.metrics = metrics
        self.logs = logs
        self.traces = traces
        self.changes = changes
        self.remediation = remediation
        self.reasoning = reasoning
        self.notification = notification
        self.audit_store = audit_store
        self.clock = clock
        self.config = json.loads(json.dumps(config))
        self.outage_tracker = outage_tracker or CollectorOutageTracker()
        self.budget_guard = budget_guard or QueryBudgetGuard()
        self.instance_id = instance_id
        self.telemetry_recorder = telemetry_recorder or PlatformTelemetryRecorder(instance_id=instance_id)
        self.worker_running: bool = True
        self.plan_budget = PlanBudgetTracker(max_identical_plans=2, max_steps_per_incident=12)
        self.kill_switch: bool = False
        self.autonomy_level: AutonomyLevel = AutonomyLevel(
            config.get("autonomy", {}).get("default", "L2")
        )
        self.control_history: List[Dict[str, Any]] = []
        self.agent_loop = BoundedAgentLoop(
            metrics=metrics,
            logs=logs,
            traces=traces,
            changes=changes,
            remediation=remediation,
            reasoning=reasoning,
            clock=clock,
            plan_budget=self.plan_budget,
            autonomy_level=self.autonomy_level,
            kill_switch_on=self.kill_switch,
            telemetry_recorder=self.telemetry_recorder,
        )

    def _to_bst(self, dt: datetime) -> str:
        return format_asia_dhaka(dt)

    def _record_correction(
        self,
        inc: Dict[str, Any],
        *,
        entity: str,
        action: str,
        actor: str,
        now: datetime,
        before: Dict[str, Any],
        after: Dict[str, Any],
        reason: str = "",
    ) -> Dict[str, Any]:
        changed_fields: List[Dict[str, Any]] = []
        all_keys = sorted(set(before.keys()) | set(after.keys()))
        for k in all_keys:
            if before.get(k) != after.get(k):
                changed_fields.append({"field": k, "before": before.get(k), "after": after.get(k)})
        corrections = list(inc.get("corrections", []))
        entry = {
            "id": f"CORR-{inc['id']}-{len(corrections) + 1}",
            "entity": entity,
            "action": action,
            "actor": actor,
            "timestamp_utc": now.isoformat(),
            "timestamp_bst": self._to_bst(now),
            "reason": reason,
            "before": before,
            "after": after,
            "changed_fields": changed_fields,
        }
        corrections.append(entry)
        inc["corrections"] = corrections
        return entry

    def _known_identifiers(self) -> Set[str]:
        svcs = {s["id"] for s in self.config.get("services", []) if isinstance(s, dict) and s.get("id")}
        mesh_objs = {
            "ledger-service",
            "ledger-service-canary",
            "fx-rates-service",
            "fx-rates-cache",
            "payments-to-ledger",
            "gateway-local-ratelimit",
            "payments-api",
        }
        return svcs | mesh_objs

    def _check_permission(self, actor: str, permission: str) -> None:
        if not actor or actor in ("auto-agent", "platform-pipeline", "platform-verifier", "sre-demo"):
            return
        roles = self.config.get("demo_roles", [])
        role = next((r for r in roles if r.get("actor") == actor or r.get("id") == actor), None)
        if not role:
            return
        if permission not in role.get("permissions", []):
            holders = [r["label"] for r in roles if permission in r.get("permissions", [])]
            raise DomainError(
                403,
                "PERMISSION_DENIED",
                f"Caller '{actor}' ({role['label']}) is not permitted to perform '{permission}'.",
                f"Required permission: '{permission}'. Roles holding it: {', '.join(holders)}.",
            )

    # --- 1. Services & 2. SLOs ---

    def list_services(self) -> Dict[str, Any]:
        return {
            "edge_request_path": self.config.get("edge_request_path", []),
            "services": self.config.get("services", []),
            "dependencies": self.config.get("dependencies", {}),
            "demo_roles": self.config.get("demo_roles", []),
        }

    def get_slo_config(self) -> Dict[str, Any]:
        return {
            "slo_defaults": self.config.get("slo_defaults", {}),
            "service_slos": self.config.get("service_slos", {}),
            "platform": self.config.get("platform", {}),
        }

    def update_slo_config(
        self,
        service: str,
        *,
        objective: Optional[float] = None,
        window_days: Optional[int] = None,
        exclusions: Optional[Dict[str, bool]] = None,
        actor: str = "sre-demo@kolapata.example",
    ) -> Dict[str, Any]:
        # Step 1: Field types before ID resolution
        if not isinstance(service, str) or not service.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'service' must be a non-empty string.", "Provide a valid service ID.")
        if objective is not None and (not isinstance(objective, (int, float)) or not (0.5 <= float(objective) < 1.0)):
            raise DomainError(422, "INVALID_INPUT", "Field 'objective' must be a number in [0.5, 1.0).", "Use e.g. 0.999 or 0.99.")
        if window_days is not None and (not isinstance(window_days, int) or isinstance(window_days, bool) or not (1 <= window_days <= 365)):
            raise DomainError(422, "INVALID_INPUT", "Field 'window_days' must be an integer in [1, 365].", "Provide an integer day count.")

        # Step 2: Identifier resolution (unknown service NEVER coerced!)
        valid_svcs = {s["id"] for s in self.config.get("services", []) if isinstance(s, dict)}
        if service != "default" and service not in valid_svcs:
            raise DomainError(
                404,
                "UNKNOWN_SERVICE",
                f"Service '{service}' was not found in the service directory.",
                "Unknown identifiers are never substituted; verify the service ID via GET /services.",
            )

        self._check_permission(actor, "edit_slo")

        if service == "default":
            if objective is not None:
                self.config.setdefault("slo_defaults", {})["objective"] = float(objective)
            if window_days is not None:
                self.config.setdefault("slo_defaults", {})["window_days"] = window_days
            if exclusions is not None:
                self.config.setdefault("slo_defaults", {}).setdefault("exclusions", {}).update(exclusions)
        else:
            entry = self.config.setdefault("service_slos", {}).setdefault(service, {})
            if objective is not None:
                entry["objective"] = float(objective)
            if window_days is not None:
                entry["window_days"] = window_days
            if exclusions is not None:
                entry.setdefault("exclusions", {}).update(exclusions)

        # Recompute burn rate & both burn windows on stored incidents without re-ingesting
        recomputed: List[str] = []
        now = self.clock.now_utc()
        for inc in self.audit_store.list_incident_projections():
            if service == "default" or inc["service"] == service:
                prev_r1 = {
                    "objective": inc["r1"].get("objective"),
                    "burn_rate": inc["r1"].get("burn_rate"),
                    "exclusions": inc.get("slo_summary", {}).get("exclusions_applied"),
                }
                slo_cfg = SLOEngineConfig.from_dict(self.config, service_id=inc["service"])
                new_obj = float(slo_cfg.objective)
                stored_sum = inc.get("stored_request_summary")
                if stored_sum:
                    new_slo_eval = evaluate_r1_from_stored_summary(
                        stored_sum,
                        slo_cfg,
                        reading_mode=inc.get("reading_mode", "corrected"),
                        evaluated_at_utc=now,
                    )
                    inc["slo_summary"] = new_slo_eval
                    edge = new_slo_eval.get("edge_indicator", {})
                    uv_rate = float(edge.get("error_rate") or 0.0)
                    tier1 = (new_slo_eval.get("burn_rate", {}).get("tiers") or [{}])[0]
                    new_burn = round(uv_rate / max(1.0 - new_obj, 1e-9), 2)
                    inc["r1"]["objective"] = new_obj
                    inc["r1"]["user_visible_total"] = int(edge.get("total_requests") or inc["r1"]["user_visible_total"])
                    inc["r1"]["user_visible_errors"] = int(edge.get("failed_requests") or inc["r1"]["user_visible_errors"])
                    inc["r1"]["user_visible_error_rate"] = uv_rate
                    inc["r1"]["burn_rate"] = new_burn
                    inc["r1"]["short_burn_rate_5m"] = tier1.get("short_burn_rate")
                    inc["r1"]["long_burn_rate_1h_clean_prior"] = new_slo_eval.get("burn_rate", {}).get("clean_prior_55m_1h_rate")
                    inc["r1"]["long_burn_rate_1h_steady"] = new_slo_eval.get("burn_rate", {}).get("steady_rate_1h_rate")
                else:
                    uv_rate = float(inc["r1"]["user_visible_error_rate"])
                    new_burn = round(uv_rate / max(1.0 - new_obj, 1e-9), 2)
                    inc["r1"]["objective"] = new_obj
                    inc["r1"]["burn_rate"] = new_burn
                self._record_correction(
                    inc,
                    entity="slo",
                    action="update_slo",
                    actor=actor,
                    now=now,
                    before=prev_r1,
                    after={
                        "objective": inc["r1"].get("objective"),
                        "burn_rate": inc["r1"].get("burn_rate"),
                        "exclusions": inc.get("slo_summary", {}).get("exclusions_applied"),
                    },
                    reason=f"SLO updated for '{service}' (recomputed on stored observations).",
                )
                self.audit_store.save_incident_projection(inc)
                self.audit_store.append_event(
                    DomainEvent(inc["id"], "indicator_computed", actor, now, f"Recomputed on stored data: objective={new_obj}, burn={new_burn}x.")
                )
                recomputed.append(inc["id"])

        return {"service": service, "slo": self.get_slo_config(), "recomputed_incidents": recomputed}

    # --- 3. Observations, 13. Revisions, 14. History ---

    def get_observations(
        self,
        *,
        scenario_id: Optional[str] = None,
        incident_id: Optional[str] = None,
        corrected: bool = True,
        limit: int = 20,
    ) -> Dict[str, Any]:
        if incident_id:
            inc = self.get_incident(incident_id)
            sid = inc["scenario_id"]
            corrected = inc.get("reading_mode") == "corrected"
        else:
            raw_sid = (scenario_id or "A").strip()
            sid = raw_sid if (raw_sid.lower().startswith("variant:") or "-" in raw_sid) else raw_sid.upper()
        try:
            metrics = self.metrics.query_metrics(sid, corrected=corrected)
            exemplars = self.metrics.query_exemplars(sid, corrected=corrected)
            req_obs = self.metrics.query_request_observations(sid, corrected=corrected)
            logs = self.logs.query_logs(sid, corrected=corrected)
            traces = self.traces.query_traces(sid, corrected=corrected)
            changes = self.changes.list_changes(sid, corrected=corrected)
            sc_ctx = self.changes.get_scenario_context(sid, corrected=corrected)
        except QueryBudgetExceededError as exc:
            raise DomainError(429, "QUERY_BUDGET_EXCEEDED", exc.message, exc.detail) from exc
        except FileNotFoundError as exc:
            raise DomainError(404, "SCENARIO_NOT_FOUND", f"Scenario '{sid}' not found.", str(exc)) from exc

        correlations = correlate_telemetry(
            metrics=metrics,
            exemplars=exemplars,
            spans=traces,
            logs=logs,
            request_observations=req_obs,
        )
        ex_enabled = getattr(self.metrics, "exemplar_storage_enabled", None)
        pipeline_health = evaluate_telemetry_pipeline_health(
            metrics=metrics,
            exemplars=exemplars,
            spans=traces,
            logs=logs,
            context=sc_ctx,
            exemplar_storage_enabled=ex_enabled,
            outage_tracker=self.outage_tracker,
            budget_guard=self.budget_guard,
            now_utc=self.clock.now_utc(),
        )
        pid_getter = getattr(self.metrics, "get_persisted_id_map", None)
        pid_map = pid_getter(sid, corrected=corrected) if callable(pid_getter) else {}
        src_loc = f"sqlite:import_sources/{sid}" if pid_map else f"fixture:{sid}({'corrected' if corrected else 'part1'})"
        r9_report = build_r9_correlation_report(
            metrics=metrics,
            exemplars=exemplars,
            spans=traces,
            logs=logs,
            changes=changes,
            request_observations=req_obs,
            context=sc_ctx,
            source_location=src_loc,
            persisted_id_map=pid_map,
        )
        r10_report = attribute_by_mechanism(
            metrics=metrics,
            logs=logs,
            spans=traces,
            changes=changes,
            context=sc_ctx,
        )
        r3_report = analyze_blast_radius(
            config=self.config,
            metrics=metrics,
            logs=logs,
            spans=traces,
            request_observations=req_obs,
            root_service=r10_report.classification.target_service,
            primary_cause_id=r10_report.selected_candidate.change_event_id if r10_report.selected_candidate else None,
            attribution_abstained=r10_report.abstained,
            telemetry_blind_spot=(not traces and not logs and bool(metrics)),
        )
        return {
            "scenario_id": sid,
            "corrected": corrected,
            "request_observations_total": len(req_obs.get("rows", [])),
            "sample_request_rows": req_obs.get("rows", [])[:limit],
            "metric_series": [m.__dict__ for m in metrics],
            "exemplars": [e.__dict__ for e in exemplars],
            "log_lines": [l.__dict__ for l in logs],
            "trace_spans": [t.__dict__ for t in traces],
            "correlations": [c.to_dict() for c in correlations],
            "pipeline_health": pipeline_health.to_dict(),
            "r9_correlation": r9_report.to_dict(),
            "r10_attribution": r10_report.to_dict(),
            "r3_blast_radius": r3_report.to_dict(),
        }

    def list_revisions(
        self,
        *,
        repository: Optional[str] = None,
        path: Optional[str] = None,
        scenario_id: Optional[str] = None,
        corrected: bool = True,
    ) -> Dict[str, Any]:
        sids = [scenario_id.strip().upper()] if scenario_id else list("ABCDEFGH")
        out: List[Dict[str, Any]] = []
        seen: Set[Tuple[str, Optional[str]]] = set()
        for sid in sids:
            try:
                revs = self.changes.list_changes(sid, corrected=corrected)
            except FileNotFoundError:
                if scenario_id:
                    raise DomainError(404, "SCENARIO_NOT_FOUND", f"Scenario '{sid}' not found.", "Provide a valid scenario ID.")
                continue
            for r in revs:
                key = (r.id, r.commit_sha)
                if key in seen:
                    continue
                if repository and r.repository != repository:
                    continue
                if path and r.path != path:
                    continue
                seen.add(key)
                out.append(r.__dict__)
        return {"revisions": out, "count": len(out)}

    def get_history(self, entity_id: str) -> Dict[str, Any]:
        if not isinstance(entity_id, str) or not entity_id.strip():
            raise DomainError(422, "INVALID_INPUT", "entity_id must be a non-empty string.", "Provide an incident, plan, or action ID.")
        events = self.audit_store.list_events(entity_id)
        if not events and not self.audit_store.get_incident_projection(entity_id):
            raise DomainError(
                404,
                "ENTITY_NOT_FOUND",
                f"No history or record found for '{entity_id}'.",
                "Unknown identifiers are never substituted; verify the entity ID.",
            )
        return {
            "entity_id": entity_id,
            "events": [e.to_display_dict() for e in events],
        }

    # --- 4-5. Scenarios & Incidents ---

    def list_scenarios(self, *, corrected: bool = False) -> List[Dict[str, Any]]:
        ctx = self.changes.get_scenario_context("__index__", corrected=corrected)
        return list(ctx.get("scenarios", []))

    def replay_scenario(
        self,
        scenario_id: str,
        *,
        actor: str,
        corrected: bool = False,
    ) -> Dict[str, Any]:
        if not isinstance(scenario_id, str) or not scenario_id.strip():
            raise DomainError(422, "INVALID_INPUT", "scenario_id must be a non-empty string.", "Provide a scenario code such as A..Q or variant:<name>.")
        raw_sid = scenario_id.strip()
        sid = raw_sid if (raw_sid.lower().startswith("variant:") or "-" in raw_sid) else raw_sid.upper()
        now = self.clock.now_utc()
        existing = self.audit_store.list_incident_projections()
        inc_id = f"INC-{len(existing) + 1:03d}"

        t_collect = monotonic_ms()
        try:
            metric_recs = self.metrics.query_metrics(sid, corrected=corrected)
            exemplar_recs = self.metrics.query_exemplars(sid, corrected=corrected)
            req_obs = self.metrics.query_request_observations(sid, corrected=corrected)
            log_recs = self.logs.query_logs(sid, corrected=corrected)
            trace_recs = self.traces.query_traces(sid, corrected=corrected)
            change_recs = self.changes.list_changes(sid, corrected=corrected)
            sc_ctx = self.changes.get_scenario_context(sid, corrected=corrected)
        except QueryBudgetExceededError as exc:
            self.telemetry_recorder.record_stage("collect", outcome="budget_exceeded", duration_ms=monotonic_ms() - t_collect, now_utc=now, attributes={"scenario_id": sid})
            raise DomainError(429, "QUERY_BUDGET_EXCEEDED", exc.message, exc.detail) from exc
        except FileNotFoundError as exc:
            self.telemetry_recorder.record_stage("collect", outcome="not_found", duration_ms=monotonic_ms() - t_collect, now_utc=now, attributes={"scenario_id": sid})
            raise DomainError(404, "SCENARIO_NOT_FOUND", f"Scenario '{sid}' fixture not found.", str(exc)) from exc
        self.telemetry_recorder.record_stage(
            "collect",
            outcome="ok",
            duration_ms=monotonic_ms() - t_collect,
            now_utc=now,
            attributes={"incident_id": inc_id, "scenario_id": sid, "metrics": len(metric_recs), "logs": len(log_recs), "traces": len(trace_recs)},
        )

        pid_getter = getattr(self.metrics, "get_persisted_id_map", None)
        pid_map = pid_getter(sid, corrected=corrected) if callable(pid_getter) else {}
        src_loc = f"sqlite:import_sources/{sid}" if pid_map else f"fixture:{sid}({'corrected' if corrected else 'part1'})"
        t_corr = monotonic_ms()
        r9_report = build_r9_correlation_report(
            metrics=metric_recs,
            exemplars=exemplar_recs,
            spans=trace_recs,
            logs=log_recs,
            changes=change_recs,
            request_observations=req_obs,
            context=sc_ctx,
            source_location=src_loc,
            persisted_id_map=pid_map,
        )
        self.telemetry_recorder.record_stage(
            "correlate",
            outcome="ok",
            duration_ms=monotonic_ms() - t_corr,
            now_utc=now,
            attributes={"incident_id": inc_id, "claims": len(r9_report.claims)},
        )
        t_attr = monotonic_ms()
        r10_report = attribute_by_mechanism(
            metrics=metric_recs,
            logs=log_recs,
            spans=trace_recs,
            changes=change_recs,
            context=sc_ctx,
        )
        self.telemetry_recorder.record_stage(
            "attribute",
            outcome="abstained" if r10_report.abstained else "ok",
            duration_ms=monotonic_ms() - t_attr,
            now_utc=now,
            attributes={"incident_id": inc_id, "mechanism": r10_report.classification.primary_mechanism.value},
        )
        t_obs = monotonic_ms()
        r3_report = analyze_blast_radius(
            config=self.config,
            metrics=metric_recs,
            logs=log_recs,
            spans=trace_recs,
            request_observations=req_obs,
            root_service=r10_report.classification.target_service,
            primary_cause_id=r10_report.selected_candidate.change_event_id if r10_report.selected_candidate else None,
            attribution_abstained=r10_report.abstained,
            telemetry_blind_spot=(not trace_recs and not log_recs and bool(metric_recs)),
        )
        self.telemetry_recorder.record_stage(
            "observe",
            outcome="ok",
            duration_ms=monotonic_ms() - t_obs,
            now_utc=now,
            attributes={"incident_id": inc_id, "severity": r3_report.severity.value},
        )

        # Group alert storms sharing the same upstream cause into ONE existing open incident!
        if r3_report.alert_storm.is_alert_storm:
            gkey = r3_report.alert_storm.incident_group_key
            existing_match = next(
                (
                    e
                    for e in existing
                    if e.get("status") != IncidentStatus.RESOLVED.value
                    and e.get("r3_blast_radius", {}).get("alert_storm", {}).get("incident_group_key") == gkey
                ),
                None,
            )
            if existing_match is not None:
                self.audit_store.append_event(
                    DomainEvent(
                        entity_id=existing_match["id"],
                        event_type="alert_storm_grouped",
                        actor=actor,
                        timestamp_utc=now,
                        note=r3_report.alert_storm.rationale,
                        details=r3_report.alert_storm.to_dict(),
                    )
                )
                return self.get_incident(existing_match["id"])

        injection_flags: List[Dict[str, Any]] = []
        for lg in log_recs:
            hits = scan_untrusted_text_for_injection(lg.message)
            if hits:
                injection_flags.append({"source": "log", "id": lg.id, "matched": hits})
        for ch in change_recs:
            hits = scan_untrusted_text_for_injection(ch.message)
            if hits:
                injection_flags.append({"source": "change_event", "id": ch.id, "matched": hits})

        rows = req_obs.get("rows", [])
        cols = req_obs.get("columns", [])
        idx_outcome = cols.index("outcome") if "outcome" in cols else 3
        idx_attempt = cols.index("attempt_number") if "attempt_number" in cols else 4
        idx_canary = cols.index("is_canary") if "is_canary" in cols else 5
        idx_mesh = cols.index("mesh_rejected") if "mesh_rejected" in cols else 6

        raw_total = len(rows)
        raw_errors = sum(1 for r in rows if r[idx_outcome] == "error")
        uv_rows = [r for r in rows if not r[idx_canary] and not r[idx_mesh] and int(r[idx_attempt]) == 1]
        uv_total = len(uv_rows)
        uv_errors = sum(1 for r in uv_rows if r[idx_outcome] == "error")
        uv_err_rate = round(uv_errors / uv_total, 6) if uv_total > 0 else 0.0
        objective = float(
            self.config.get("service_slos", {}).get("payments-api", {}).get(
                "objective", self.config.get("slo_defaults", {}).get("objective", 0.999)
            )
        )
        burn_rate = round(uv_err_rate / max(1.0 - objective, 1e-9), 2)
        slo_cfg = SLOEngineConfig.from_dict(self.config, service_id="payments-api")
        stored_summary = build_stored_request_summary(req_obs, observed_window_minutes=5)
        slo_summary = evaluate_r1_from_stored_summary(
            stored_summary,
            slo_cfg,
            reading_mode="corrected" if corrected else "part1",
            evaluated_at_utc=now,
        )
        tier1_row = (slo_summary.get("burn_rate", {}).get("tiers") or [{}])[0]
        ex_enabled = getattr(self.metrics, "exemplar_storage_enabled", None)
        pipeline_health = evaluate_telemetry_pipeline_health(
            metrics=metric_recs,
            exemplars=exemplar_recs,
            spans=trace_recs,
            logs=log_recs,
            context=sc_ctx,
            exemplar_storage_enabled=ex_enabled,
            outage_tracker=self.outage_tracker,
            budget_guard=self.budget_guard,
            now_utc=now,
        )
        pipeline_health_dict = pipeline_health.to_dict()
        data_gaps: List[Dict[str, Any]] = []
        for f in pipeline_health_dict.get("faults", []):
            data_gaps.append({
                "source": "telemetry_pipeline",
                "code": f.get("code", "PIPELINE_FAULT"),
                "severity": f.get("severity", "warning"),
                "message": f.get("summary") or f.get("detail") or str(f),
                "evidence_ids": f.get("evidence_ids", []),
            })
        for g in r9_report.to_dict().get("evidence_gaps", []):
            data_gaps.append({
                "source": "correlation_join",
                "code": g.get("gap_type", "EVIDENCE_GAP"),
                "severity": "warning",
                "message": g.get("reason") or g.get("description") or str(g),
                "evidence_ids": g.get("related_evidence_ids", []),
            })
        if r10_report.abstained and r10_report.missing_evidence:
            for m in r10_report.missing_evidence:
                data_gaps.append({
                    "source": "attribution_abstention",
                    "code": "MISSING_EVIDENCE",
                    "severity": "critical",
                    "message": m,
                    "evidence_ids": [],
                })

        valid_ids = {m.id for m in metric_recs} | {l.id for l in log_recs} | {t.id for t in trace_recs} | {c.id for c in change_recs}
        reason_req = ReasoningRequest(
            incident_id=inc_id,
            scenario_id=sid,
            valid_evidence_ids=tuple(sorted(valid_ids)),
            tasks=ALL_SUBSTANTIVE_TASKS,
            proxy_logs=tuple(
                {
                    "id": l.id,
                    "service": l.service,
                    "level": l.level,
                    "message": l.message,
                    "response_flags": l.attributes.get("response_flags"),
                    "trace_id": l.trace_id,
                }
                for l in log_recs[:10]
            ),
            config_diffs=tuple(
                {
                    "id": c.id,
                    "source": c.source,
                    "object_kind": c.object_kind,
                    "object_name": c.object_name,
                    "field": c.field,
                    "previous_value": c.previous_value,
                    "current_value": c.current_value,
                    "author": c.author,
                    "message": c.message,
                }
                for c in change_recs[:8]
            ),
            evidence_summary={
                "uv_error_rate": uv_err_rate,
                "burn_rate": burn_rate,
                "r10_status": r10_report.status,
                "mechanism": r10_report.classification.primary_mechanism.value,
                "severity": r3_report.severity.value,
            },
            injection_flags=tuple(injection_flags),
            autonomy_level=self.autonomy_level.value,
        )
        t_llm = monotonic_ms()
        reason_out = self.reasoning.reason(reason_req)
        llm_ms = monotonic_ms() - t_llm

        adapter_fail: Optional[ReasoningProcessingFailure] = None
        if reason_out.processing_failure:
            pf = reason_out.processing_failure
            try:
                fcode = ReasoningFailureCode(pf.get("code", "UNAVAILABLE"))
            except ValueError:
                fcode = ReasoningFailureCode.UNAVAILABLE
            adapter_fail = ReasoningProcessingFailure(
                code=fcode,
                guardrail_layer=str(pf.get("guardrail_layer", GuardrailLayer.OUTPUT.value)),
                message=str(pf.get("message", "Reasoning processing failed.")),
                detail=str(pf.get("detail", "Observations preserved; routed to NEEDS_REVIEW.")),
            )

        val_outcome = validate_reasoning_response(
            raw_text=reason_out.raw_text,
            valid_evidence_ids=valid_ids,
            allowed_autonomy_level=self.autonomy_level.value,
            available=reason_out.available,
            adapter_failure=adapter_fail,
            budget_tracker=self.plan_budget,
            budget_key=f"scenario:{sid}",
        )
        guardrail_rejections = list(val_outcome.guardrail_rejections)
        processing_failures = [f.to_dict() for f in val_outcome.failures]
        primary_failure = processing_failures[0] if processing_failures else None
        if processing_failures:
            is_only_uncertainty = all(f["code"] == ReasoningFailureCode.HIGH_UNCERTAINTY.value for f in processing_failures)
            processing_state = "UNCERTAIN" if is_only_uncertainty else "FAILED"
        else:
            processing_state = "COMPLETED"

        self.telemetry_recorder.record_llm_call(
            reason_out.adapter_name,
            status="OK" if not processing_failures else "ERROR",
            failure_code=primary_failure["code"] if primary_failure else None,
            tokens_used=max(len(reason_out.raw_text or "") // 4, 0),
            duration_ms=llm_ms,
            now_utc=now,
            attributes={"incident_id": inc_id, "scenario_id": sid, "schema_valid": val_outcome.valid},
        )
        self.telemetry_recorder.record_stage(
            "decide",
            outcome="ok" if not processing_failures else "needs_review",
            duration_ms=llm_ms,
            now_utc=now,
            attributes={"incident_id": inc_id, "processing_state": processing_state},
        )

        latest_change = sorted(change_recs, key=lambda c: c.committed_at, reverse=True)[0] if change_recs else None
        self_heal = any(c.get("self_heal") for c in sc_ctx.get("controllers", []))
        decision_time = sc_ctx.get("decision_time") or "2026-12-03T02:05:00+06:00"
        change_age_min: Optional[float] = None
        change_is_human = False
        if latest_change and latest_change.committed_at:
            try:
                change_age_min = round(minutes_between(latest_change.committed_at, decision_time), 1)
            except Exception:
                change_age_min = None
            change_is_human = _is_human_author(latest_change.author, sc_ctx.get("human_principals", []))

        status = (
            IncidentStatus.ESCALATED.value
            if self_heal
            else (
                IncidentStatus.NEEDS_REVIEW.value
                if (val_outcome.route_to_needs_review or not latest_change)
                else IncidentStatus.AWAITING_APPROVAL.value
            )
        )
        severity = r3_report.severity.value
        plan_id = f"PLAN-{inc_id}"

        incident = {
            "id": inc_id,
            "scenario_id": sid,
            "reading_mode": "corrected" if corrected else "part1",
            "service": "payments-api",
            "status": status,
            "processing_state": processing_state,
            "human_decision_state": "PENDING",
            "severity": severity,
            "severity_reason": r3_report.severity_reason,
            "created_at_utc": now.isoformat(),
            "created_at_bst": self._to_bst(now),
            "unknown_identifiers": [],
            "r1": {
                "objective": objective,
                "raw_total": raw_total,
                "raw_errors": raw_errors,
                "user_visible_total": uv_total,
                "user_visible_errors": uv_errors,
                "user_visible_error_rate": uv_err_rate,
                "burn_rate": burn_rate,
                "short_burn_rate_5m": tier1_row.get("short_burn_rate"),
                "long_burn_rate_1h_clean_prior": slo_summary.get("part1_comparison", {}).get("part2_1h_burn_assuming_clean_prior_55m"),
                "long_burn_rate_1h_steady": slo_summary.get("part1_comparison", {}).get("part1_1h_burn_assuming_steady_rate"),
            },
            "slo_summary": slo_summary,
            "stored_request_summary": stored_summary,
            "pipeline_health": pipeline_health_dict,
            "data_gaps": data_gaps,
            "owner": "automation",
            "taken_over_by": None,
            "taken_over_at_bst": None,
            "approved_action": None,
            "corrections": [],
            "r2": {
                "object_kind": latest_change.object_kind if latest_change else None,
                "object_name": latest_change.object_name if latest_change else None,
                "field": latest_change.field if latest_change else None,
                "previous_value": latest_change.previous_value if latest_change else None,
                "current_value": latest_change.current_value if latest_change else None,
                "change_event": latest_change.commit_sha if latest_change else None,
                "author": latest_change.author if latest_change else None,
                "committed_at": latest_change.committed_at if latest_change else None,
                "change_age_minutes": change_age_min,
                "is_human": change_is_human,
                "is_emergency": latest_change.is_emergency if latest_change else False,
                "evidence_ids": sorted(valid_ids)[:12],
                "ruled_out": [],
            },
            "plan": {
                "plan_id": plan_id,
                "actions": [
                    {
                        "action_id": "ACT-1",
                        "ladder_level": "roll_back",
                        "target": f"{latest_change.object_kind}/{latest_change.object_name}" if latest_change else "unattributed",
                        "field": latest_change.field if latest_change else None,
                        "from_value": latest_change.current_value if latest_change else None,
                        "to_value": latest_change.previous_value if latest_change else None,
                    }
                ],
            },
            "reasoning": {
                "adapter": reason_out.adapter_name,
                "available": reason_out.available,
                "schema_valid": val_outcome.valid,
                "tasks_completed": list(val_outcome.structured.tasks_completed) if val_outcome.structured else list(reason_out.tasks_completed),
                "narrative": val_outcome.structured.operator_narrative if val_outcome.structured else reason_out.narrative,
                "structured": val_outcome.structured.to_dict() if val_outcome.structured else None,
                "unresolved_items": list(val_outcome.structured.unresolved_items) if val_outcome.structured else list(reason_out.unresolved_items),
                "confidence_is_calibrated_probability": False,
                "processing_state": processing_state,
                "processing_failure": primary_failure,
                "processing_failures": processing_failures,
                "observations_preserved": True,
                "injection_flags": injection_flags,
                "guardrail_rejections": guardrail_rejections,
            },
            "self_heal_active": self_heal,
            "r9_correlation": r9_report.to_dict(),
            "r10_attribution": r10_report.to_dict(),
            "r3_blast_radius": r3_report.to_dict(),
            "approved_by": None,
            "verified": False,
            "closed": False,
        }

        self.audit_store.save_incident_projection(incident)
        self.audit_store.append_event(
            DomainEvent(
                entity_id=inc_id,
                event_type="incident_detected",
                actor=actor,
                timestamp_utc=now,
                note=f"Replayed scenario {sid} ({incident['reading_mode']}): uv_error_rate={uv_err_rate:.4f}, burn={burn_rate}x.",
                details={"injection_flags": injection_flags, "guardrail_rejections": guardrail_rejections},
            )
        )
        if injection_flags:
            self.audit_store.append_event(
                DomainEvent(
                    entity_id=inc_id,
                    event_type="prompt_injection_flagged",
                    actor="input-guardrail",
                    timestamp_utc=now,
                    note="Untrusted instructions detected inside telemetry/commit data and isolated.",
                    details={"flags": injection_flags},
                )
            )
        if processing_failures:
            self.audit_store.append_event(
                DomainEvent(
                    entity_id=inc_id,
                    event_type="ai_processing_failed",
                    actor=reason_out.adapter_name,
                    timestamp_utc=now,
                    note=f"Reasoning processing failure ({primary_failure['code']}): {primary_failure['message']}",
                    details={
                        "processing_state": processing_state,
                        "failures": processing_failures,
                        "observations_preserved": True,
                        "routed_to": status,
                    },
                )
            )
        self.audit_store.enqueue_outbox(inc_id, "incident.detected", {"incident_id": inc_id, "severity": severity})
        return self.get_incident(inc_id)

    def list_incidents(
        self,
        *,
        severity: Optional[str] = None,
        status: Optional[str] = None,
        service: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        return self.audit_store.list_incident_projections(severity=severity, status=status, service=service)

    def get_incident(self, incident_id: str) -> Dict[str, Any]:
        if not isinstance(incident_id, str) or not incident_id.strip():
            raise DomainError(422, "INVALID_INPUT", "incident_id must be a non-empty string.", "Provide a valid incident ID.")
        inc = self.audit_store.get_incident_projection(incident_id)
        if not inc:
            raise DomainError(
                404,
                "INCIDENT_NOT_FOUND",
                f"Incident '{incident_id}' was not found.",
                "Unknown incident IDs are never substituted; verify via GET /incidents.",
            )
        events = self.audit_store.list_events(incident_id)
        inc["history"] = [
            {
                "event_type": e.event_type,
                "actor": e.actor,
                "timestamp_utc": e.timestamp_utc.isoformat(),
                "timestamp_bst": self._to_bst(e.timestamp_utc),
                "note": e.note,
                "details": e.details,
            }
            for e in events
        ]
        return inc

    def get_evidence_graph(self, incident_id: str) -> Dict[str, Any]:
        inc = self.get_incident(incident_id)
        r9 = inc.get("r9_correlation")
        if r9:
            return {"incident_id": incident_id, **r9}
        obs = self.get_observations(incident_id=incident_id)
        return {"incident_id": incident_id, **obs["r9_correlation"]}

    def get_r10_attribution(self, incident_id: str) -> Dict[str, Any]:
        inc = self.get_incident(incident_id)
        r10 = inc.get("r10_attribution")
        if r10:
            return {"incident_id": incident_id, **r10}
        obs = self.get_observations(incident_id=incident_id)
        return {"incident_id": incident_id, **obs["r10_attribution"]}

    def get_blast_radius(self, incident_id: str) -> Dict[str, Any]:
        inc = self.get_incident(incident_id)
        r3 = inc.get("r3_blast_radius")
        if r3:
            return {"incident_id": incident_id, **r3}
        obs = self.get_observations(incident_id=incident_id)
        return {"incident_id": incident_id, **obs["r3_blast_radius"]}

    def run_agent_loop(
        self,
        incident_id: str,
        *,
        actor: str = "sre-demo@kolapata.example",
        dry_run: bool = True,
    ) -> Dict[str, Any]:
        if not isinstance(actor, str) or not actor.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'actor' must be a non-empty string.", "Provide actor identity.")
        if not isinstance(dry_run, bool):
            raise DomainError(422, "INVALID_INPUT", "Field 'dry_run' must be a boolean.", "Provide true or false.")
        inc = self.get_incident(incident_id)
        self.agent_loop.autonomy_level = self.autonomy_level
        self.agent_loop.kill_switch_on = self.kill_switch
        traj = self.agent_loop.run_incident_loop(
            incident_id=incident_id,
            scenario_id=inc["scenario_id"],
            corrected=(inc.get("reading_mode") == "corrected"),
            human_approved=bool(inc.get("approved_by")),
            dry_run=dry_run,
        )
        traj_dict = traj.to_dict()
        trajectories = list(inc.get("agent_trajectories", []))
        trajectories.append(traj_dict)
        inc["agent_trajectories"] = trajectories
        self.audit_store.save_incident_projection(inc)
        now = self.clock.now_utc()
        self.audit_store.append_event(
            DomainEvent(
                entity_id=incident_id,
                event_type="agent_trajectory_recorded",
                actor=actor,
                timestamp_utc=now,
                note=f"Bounded agent run completed: outcome={traj.final_outcome}, steps={traj.total_steps}, rejections={len(traj.guardrail_rejections)}.",
                details={"final_outcome": traj.final_outcome, "guardrail_rejections": list(traj.guardrail_rejections)},
            )
        )
        return traj_dict

    def get_trajectory(self, incident_id: str) -> Dict[str, Any]:
        inc = self.get_incident(incident_id)
        return {
            "incident_id": incident_id,
            "trajectories": list(inc.get("agent_trajectories", [])),
        }

    def get_recovery_ladder(self) -> Dict[str, Any]:
        return {
            "ladder": get_ordered_recovery_ladder(),
            "guard_order": list(EXACT_GUARD_ORDER),
        }

    def get_safety_check(
        self,
        incident_id: str,
        *,
        execution_mode: str = "out_of_band",
        ladder_level: str = "roll_back",
    ) -> Dict[str, Any]:
        inc = self.get_incident(incident_id)
        sid = inc["scenario_id"]
        corrected = inc.get("reading_mode") == "corrected"
        try:
            lvl = LadderLevel(ladder_level)
        except ValueError as exc:
            raise DomainError(422, "INVALID_INPUT", f"Invalid ladder_level '{ladder_level}'.", "Choose a valid recovery ladder rung.") from exc
        changes = self.changes.list_changes(sid, corrected=corrected)
        sc_ctx = self.changes.get_scenario_context(sid, corrected=corrected)
        r2 = inc["r2"]
        sel_change = next(
            (c for c in changes if (r2.get("change_event") and c.commit_sha == r2.get("change_event")) or (r2.get("field") and c.field == r2.get("field"))),
            changes[-1] if changes else None,
        )
        recency_limit = float(self.config.get("platform", {}).get("human_recency_window_minutes", 30))
        sctx = build_safety_context_from_scenario(
            action_id="ACT-1",
            ladder_level=lvl,
            target=f"{r2.get('object_kind')}/{r2.get('object_name')}",
            field_name=r2.get("field"),
            execution_mode=execution_mode,
            idempotency_key=f"check-{incident_id}",
            changes=changes,
            context=sc_ctx,
            selected_change=sel_change,
            change_age_minutes=r2.get("change_age_minutes"),
            change_is_human=bool(r2.get("is_human")),
            severity=inc["severity"],
            on_edge_path=bool(inc.get("r3_blast_radius", {}).get("on_edge_request_path", True)),
            autonomy_level=self.autonomy_level,
            kill_switch_on=self.kill_switch,
            human_approved=bool(inc.get("approved_by")),
            approved_by=inc.get("approved_by"),
            recency_window_minutes=recency_limit,
        )
        chain_res = SafetyGuardChain().evaluate(sctx)
        return {
            "incident_id": incident_id,
            "execution_mode": execution_mode,
            "ladder_spec": RECOVERY_LADDER_CATALOG[lvl].to_dict(),
            "safety_chain": chain_res.to_dict(),
        }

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
    ) -> Dict[str, Any]:
        if not isinstance(actor, str) or not actor.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'actor' must be a non-empty string.", "Provide actor identity.")
        if not isinstance(idempotency_key, str) or not idempotency_key.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'idempotency_key' must be a non-empty string.", "Provide idempotency_key.")

        inc = self.get_incident(incident_id)
        prior = self.audit_store.get_idempotent_result(idempotency_key)
        now = self.clock.now_utc()
        if prior:
            self.audit_store.append_event(
                DomainEvent(incident_id, "action_replayed", actor, now, f"GitOps Saga replay suppressed for key='{idempotency_key}'.")
            )
            return {"replayed": True, "saga": prior, "incident": self.get_incident(incident_id)}

        self._check_permission(actor, "execute")

        sid = inc["scenario_id"]
        corrected_mode = inc.get("reading_mode") == "corrected"
        changes = self.changes.list_changes(sid, corrected=corrected_mode)
        sc_ctx = self.changes.get_scenario_context(sid, corrected=corrected_mode)
        r2 = inc["r2"]
        sel_ch = next(
            (c for c in changes if (r2.get("change_event") and c.commit_sha == r2.get("change_event")) or (r2.get("field") and c.field == r2.get("field"))),
            changes[-1] if changes else None,
        )
        saga_id = f"SAGA-{incident_id}-{len(inc.get('gitops_sagas', [])) + 1}"
        saga_inp = GitOpsSagaInput(
            saga_id=saga_id,
            incident_id=incident_id,
            target=f"{r2.get('object_kind')}/{r2.get('object_name')}",
            field_name=str(r2.get("field") or ""),
            from_value=str(r2.get("current_value") or ""),
            to_value=str(r2.get("previous_value") or ""),
            idempotency_key=idempotency_key,
            actor=actor,
            changes=tuple(changes),
            scenario_context=sc_ctx,
            selected_change=sel_ch,
            change_age_minutes=r2.get("change_age_minutes"),
            change_is_human=bool(r2.get("is_human")),
            severity=inc["severity"],
            on_edge_path=bool(inc.get("r3_blast_radius", {}).get("on_edge_request_path", True)),
            autonomy_level=self.autonomy_level,
            kill_switch_on=self.kill_switch,
            whole_commit_revert=whole_commit_revert,
            human_approved=bool(inc.get("approved_by")),
            approved_by=inc.get("approved_by"),
            ci_passed=ci_passed,
            sync_status=sync_status,
            synced_revision=synced_revision,
            cause_removed=cause_removed,
            symptom_resolved=symptom_resolved,
            observation_elapsed_seconds=observation_elapsed_seconds,
            post_sync_regression_detected=post_sync_regression_detected,
            uncertain=uncertain,
            uncertainty_reason=uncertainty_reason,
        )
        rec = GitOpsRemediationSaga(remediation=self.remediation, clock=self.clock).execute(saga_inp)
        rec_dict = rec.to_dict()

        self.audit_store.record_idempotent_result(idempotency_key, incident_id, saga_id, actor, rec_dict)
        sagas = list(inc.get("gitops_sagas", []))
        sagas.append(rec_dict)
        inc["gitops_sagas"] = sagas

        for step in rec.steps:
            self.audit_store.append_event(
                DomainEvent(
                    incident_id,
                    "saga_step_recorded",
                    step.actor,
                    now,
                    f"Saga step {step.step_number} ({step.step_name.value}): {step.outcome} — {step.reason}",
                    details=step.to_dict(),
                )
            )
        for comp in rec.compensations:
            self.audit_store.append_event(
                DomainEvent(
                    incident_id,
                    "saga_compensated",
                    comp.actor,
                    now,
                    f"Compensation #{comp.compensation_order} for {comp.compensating_for_step.value}: {comp.action_name} ({comp.outcome}).",
                    details=comp.to_dict(),
                )
            )

        if rec.status == SagaStatus.COMPLETED:
            inc["status"] = IncidentStatus.VERIFYING.value
            inc["verified"] = True
            self.audit_store.append_event(
                DomainEvent(incident_id, "recovery_verified", actor, now, f"GitOps Saga {saga_id} completed and verified.")
            )
        else:
            inc["status"] = IncidentStatus.ESCALATED.value
            self.audit_store.append_event(
                DomainEvent(
                    incident_id,
                    "incident_escalated",
                    actor,
                    now,
                    f"GitOps Saga {saga_id} stopped ({rec.status.value}): {rec.escalation_reason}",
                    details={"saga_id": saga_id, "compensations": len(rec.compensations)},
                )
            )

        self.audit_store.save_incident_projection(inc)
        return {"replayed": False, "saga": rec_dict, "incident": self.get_incident(incident_id)}

    def get_saga(self, incident_id: str) -> Dict[str, Any]:
        inc = self.get_incident(incident_id)
        return {"incident_id": incident_id, "sagas": list(inc.get("gitops_sagas", []))}

    # --- 6. Attribution, 7. Patch Incident, 8. Plans, 9. Approvals ---

    def patch_incident(
        self,
        incident_id: str,
        *,
        severity: Optional[str] = None,
        reason: Optional[str] = None,
        move_to_review: bool = False,
        actor: str = "sre-demo@kolapata.example",
    ) -> Dict[str, Any]:
        # Step 1: Field types before ID resolution
        if severity is not None:
            if not isinstance(severity, str) or severity not in ("SEV-1", "SEV-2", "SEV-3", "UNATTRIBUTED"):
                raise DomainError(422, "INVALID_INPUT", f"Invalid severity '{severity}'.", "Use SEV-1, SEV-2, SEV-3, or UNATTRIBUTED.")
            if not isinstance(reason, str) or not reason.strip():
                raise DomainError(422, "INVALID_INPUT", "Changing severity requires a non-empty 'reason'.", "Provide a reason string.")

        # Step 2: ID resolution
        inc = self.get_incident(incident_id)
        now = self.clock.now_utc()

        if severity:
            old = inc["severity"]
            inc["severity"] = severity
            inc["severity_reason"] = f"Updated by {actor}: {reason}"
            self._record_correction(
                inc,
                entity="incident",
                action="severity_changed",
                actor=actor,
                now=now,
                before={"severity": old},
                after={"severity": severity},
                reason=reason or "",
            )
            self.audit_store.append_event(DomainEvent(incident_id, "severity_changed", actor, now, f"Severity {old} -> {severity}: {reason}"))
        if move_to_review:
            old_status = inc["status"]
            inc["status"] = IncidentStatus.NEEDS_REVIEW.value
            self._record_correction(
                inc,
                entity="incident",
                action="returned_to_review",
                actor=actor,
                now=now,
                before={"status": old_status},
                after={"status": inc["status"]},
                reason=reason or f"Moved to NEEDS_REVIEW by {actor}.",
            )
            self.audit_store.append_event(DomainEvent(incident_id, "returned_to_review", actor, now, reason or f"Moved to NEEDS_REVIEW by {actor}."))

        self.audit_store.save_incident_projection(inc)
        return self.get_incident(incident_id)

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
    ) -> Dict[str, Any]:
        # Step 1: Field presence & type BEFORE resolving incident_id
        if not isinstance(actor, str) or not actor.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'actor' must be a non-empty string.", "Provide the operator actor identity.")
        eff_decline = decline or (mode == "decline")
        if not eff_decline:
            for k, v in (
                ("object_kind", object_kind),
                ("object_name", object_name),
                ("field", field),
                ("previous_value", previous_value),
                ("current_value", current_value),
                ("change_event", change_event),
            ):
                if not isinstance(v, str) or not v.strip():
                    raise DomainError(422, "INVALID_INPUT", f"Field '{k}' must be a non-empty string.", f"Provide a string value for '{k}'.")

        # Step 2: Resolve incident_id
        inc = self.get_incident(incident_id)
        self._check_permission(actor, "attribute")
        now = self.clock.now_utc()

        before_r2 = {
            "object_kind": inc["r2"].get("object_kind"),
            "object_name": inc["r2"].get("object_name"),
            "field": inc["r2"].get("field"),
            "previous_value": inc["r2"].get("previous_value"),
            "current_value": inc["r2"].get("current_value"),
            "change_event": inc["r2"].get("change_event"),
            "ruled_out": list(inc["r2"].get("ruled_out", [])),
            "severity": inc.get("severity"),
        }

        if eff_decline:
            inc["status"] = IncidentStatus.NEEDS_REVIEW.value
            inc["severity"] = "UNATTRIBUTED"
            inc["human_decision_state"] = "ATTRIBUTION_DECLINED"
            self._record_correction(
                inc,
                entity="attribution",
                action="decline",
                actor=actor,
                now=now,
                before=before_r2,
                after={**before_r2, "severity": "UNATTRIBUTED"},
                reason=reason or "Attribution declined; manual review requested.",
            )
            self.audit_store.save_incident_projection(inc)
            self.audit_store.append_event(
                DomainEvent(incident_id, "cause_declined", actor, now, reason or "Attribution declined; manual review requested.")
            )
            return self.get_incident(incident_id)

        # Unknown object_name check: NEVER substitute a valid record -> preserve verbatim and enter NEEDS_REVIEW!
        known = self._known_identifiers()
        if object_name not in known:
            inc["r2"].update({
                "object_kind": object_kind,
                "object_name": object_name,  # preserved verbatim!
                "field": field,
                "previous_value": previous_value,
                "current_value": current_value,
                "change_event": change_event,
                "ruled_out": ruled_out or [],
            })
            unk = list(inc.get("unknown_identifiers", []))
            if object_name not in unk:
                unk.append(object_name)
            inc["unknown_identifiers"] = unk
            inc["status"] = IncidentStatus.NEEDS_REVIEW.value
            self._record_correction(
                inc,
                entity="attribution",
                action="unknown_identifier",
                actor=actor,
                now=now,
                before=before_r2,
                after={
                    "object_kind": object_kind,
                    "object_name": object_name,
                    "field": field,
                    "previous_value": previous_value,
                    "current_value": current_value,
                    "change_event": change_event,
                    "ruled_out": ruled_out or [],
                    "severity": inc.get("severity"),
                },
                reason=reason or f"Unknown object identifier '{object_name}' preserved verbatim.",
            )
            self.audit_store.save_incident_projection(inc)
            self.audit_store.append_event(
                DomainEvent(
                    incident_id,
                    "unknown_identifier_flagged",
                    actor,
                    now,
                    f"Unknown object identifier '{object_name}' preserved verbatim (never substituted); routed to NEEDS_REVIEW.",
                    {"unknown_identifier": object_name},
                )
            )
            return self.get_incident(incident_id)

        inc["r2"].update({
            "object_kind": object_kind,
            "object_name": object_name,
            "field": field,
            "previous_value": previous_value,
            "current_value": current_value,
            "change_event": change_event,
            "ruled_out": ruled_out if ruled_out is not None else inc["r2"].get("ruled_out", []),
        })
        after_r2 = {
            "object_kind": inc["r2"].get("object_kind"),
            "object_name": inc["r2"].get("object_name"),
            "field": inc["r2"].get("field"),
            "previous_value": inc["r2"].get("previous_value"),
            "current_value": inc["r2"].get("current_value"),
            "change_event": inc["r2"].get("change_event"),
            "ruled_out": list(inc["r2"].get("ruled_out", [])),
            "severity": inc.get("severity"),
        }
        was_modified = any(before_r2.get(k) != after_r2.get(k) for k in ("object_kind", "object_name", "field", "previous_value", "current_value", "change_event", "ruled_out"))
        eff_action = mode if mode in ("confirm", "correct") else ("correct" if was_modified else "confirm")
        inc["human_decision_state"] = "ATTRIBUTION_CORRECTED" if eff_action == "correct" else "ATTRIBUTION_CONFIRMED"
        corr = self._record_correction(
            inc,
            entity="attribution",
            action=eff_action,
            actor=actor,
            now=now,
            before=before_r2,
            after=after_r2,
            reason=reason or ("Operator corrected attribution." if eff_action == "correct" else "Operator confirmed attribution."),
        )
        if inc["status"] in (IncidentStatus.NEEDS_REVIEW.value, IncidentStatus.DETECTED.value, IncidentStatus.ATTRIBUTING.value):
            inc["status"] = IncidentStatus.PLANNING.value
        self.audit_store.save_incident_projection(inc)
        self.audit_store.append_event(
            DomainEvent(
                incident_id,
                "cause_attributed",
                actor,
                now,
                f"{'Corrected' if eff_action == 'correct' else 'Confirmed'} attribution: {object_kind}/{object_name} {field} ({previous_value} -> {current_value}, commit={change_event}).",
                {"ruled_out": inc["r2"]["ruled_out"], "mode": eff_action, "changed_fields": corr["changed_fields"]},
            )
        )
        if was_modified:
            self.audit_store.append_event(
                DomainEvent(
                    incident_id,
                    "attribution_corrected",
                    actor,
                    now,
                    reason or f"Attribution fields corrected by {actor}: {[c['field'] for c in corr['changed_fields']]}.",
                    {"correction_id": corr["id"], "changed_fields": corr["changed_fields"]},
                )
            )
        return self.get_incident(incident_id)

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
    ) -> Dict[str, Any]:
        # Step 1: Field types before ID resolution
        if not isinstance(actor, str) or not actor.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'actor' must be a non-empty string.", "Provide actor identity.")
        valid_ladder = {"retry_with_backoff", "refresh", "circuit_break", "fall_back", "roll_back", "quarantine", "escalate_to_human"}
        lvl = ladder_level or "roll_back"
        if not reject and lvl not in valid_ladder:
            raise DomainError(422, "INVALID_INPUT", f"Invalid ladder_level '{lvl}'.", f"Choose one of {sorted(valid_ladder)}.")

        # Step 2: ID resolution
        inc = self.get_incident(incident_id)
        self._check_permission(actor, "approve" if reject else "propose_plan")
        now = self.clock.now_utc()

        prev_plan = json.loads(json.dumps(inc.get("plan", {})))
        prev_action = (prev_plan.get("actions") or [{}])[0]
        before_snap = {
            "plan_id": prev_plan.get("plan_id"),
            "status": prev_plan.get("status", "PROPOSED"),
            "ladder_level": prev_action.get("ladder_level"),
            "target": prev_action.get("target"),
            "field": prev_action.get("field"),
            "to_value": prev_action.get("to_value"),
        }

        if reject:
            plan_obj = inc.setdefault("plan", {"plan_id": f"PLAN-{incident_id}", "actions": []})
            plan_obj["status"] = "REJECTED"
            plan_obj["rejected_by"] = actor
            plan_obj["rejection_note"] = note or f"Plan rejected by {actor}."
            inc["approved_by"] = None
            inc["approved_action"] = None
            inc["status"] = IncidentStatus.NEEDS_REVIEW.value
            inc["human_decision_state"] = "PLAN_REJECTED"
            self._record_correction(
                inc,
                entity="plan",
                action="reject",
                actor=actor,
                now=now,
                before=before_snap,
                after={**before_snap, "status": "REJECTED"},
                reason=note or f"Plan rejected by {actor}.",
            )
            self.audit_store.save_incident_projection(inc)
            self.audit_store.append_event(
                DomainEvent(incident_id, "plan_rejected", actor, now, note or f"Plan {plan_obj.get('plan_id')} rejected by {actor}.")
            )
            return self.get_incident(incident_id)

        r2 = inc["r2"]
        eff_target = target or f"{r2.get('object_kind')}/{r2.get('object_name')}"
        target_name = eff_target.split("/", 1)[-1] if "/" in eff_target else eff_target

        # Unknown target stays unknown & routes to NEEDS_REVIEW (never silently substituted)
        if target and target_name not in self._known_identifiers():
            unk = list(inc.get("unknown_identifiers", []))
            if target_name not in unk:
                unk.append(target_name)
            inc["unknown_identifiers"] = unk
            inc["status"] = IncidentStatus.NEEDS_REVIEW.value
            self.audit_store.save_incident_projection(inc)
            self.audit_store.append_event(
                DomainEvent(incident_id, "unknown_identifier_flagged", actor, now, f"Unknown plan target '{target}' preserved verbatim; routed to NEEDS_REVIEW.")
            )
            return self.get_incident(incident_id)

        rev_num = len([c for c in inc.get("corrections", []) if c.get("entity") == "plan"]) + 2
        plan_id = f"PLAN-{incident_id}-{rev_num}"
        spec = RECOVERY_LADDER_CATALOG[LadderLevel(lvl)]
        eff_field = field if field is not None else r2.get("field")
        eff_to = to_value if to_value is not None else r2.get("previous_value")
        inc["plan"] = {
            "plan_id": plan_id,
            "status": "PROPOSED",
            "edited_by": actor,
            "note": note,
            "actions": [
                {
                    "action_id": "ACT-1",
                    "ladder_level": lvl,
                    "target": eff_target,
                    "field": eff_field,
                    "from_value": r2.get("current_value"),
                    "to_value": eff_to,
                    "classification": spec.to_dict(),
                }
            ],
        }
        inc["approved_by"] = None
        inc["approved_action"] = None
        inc["human_decision_state"] = "PLAN_EDITED"
        if inc["status"] in (IncidentStatus.ATTRIBUTED.value, IncidentStatus.NEEDS_REVIEW.value, IncidentStatus.ESCALATED.value, IncidentStatus.PLANNING.value):
            inc["status"] = IncidentStatus.AWAITING_APPROVAL.value
        after_snap = {
            "plan_id": plan_id,
            "status": "PROPOSED",
            "ladder_level": lvl,
            "target": eff_target,
            "field": eff_field,
            "to_value": eff_to,
        }
        corr = self._record_correction(
            inc,
            entity="plan",
            action="edit",
            actor=actor,
            now=now,
            before=before_snap,
            after=after_snap,
            reason=note or f"Edited recovery plan to {lvl} on {eff_target}.",
        )
        self.audit_store.save_incident_projection(inc)
        self.audit_store.append_event(
            DomainEvent(
                incident_id,
                "plan_proposed",
                actor,
                now,
                f"Created/edited recovery ladder plan {plan_id} ({lvl} on {eff_target}).",
                {"correction_id": corr["id"], "changed_fields": corr["changed_fields"]},
            )
        )
        return self.get_incident(incident_id)

    def approve_or_reject(
        self,
        incident_id: str,
        *,
        decision: str,
        actor: str,
        note: str = "",
        plan_id: Optional[str] = None,
        action_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        # Step 1: Field types before ID resolution
        if not isinstance(decision, str) or decision.lower().strip() not in ("approve", "reject", "escalate"):
            raise DomainError(422, "INVALID_INPUT", f"Invalid decision '{decision}'.", "Use approve, reject, or escalate.")
        if not isinstance(actor, str) or not actor.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'actor' must be a non-empty string.", "Provide actor identity.")

        # Step 2: ID resolution
        inc = self.get_incident(incident_id)
        dec = decision.lower().strip()
        self._check_permission(actor, "approve" if dec in ("approve", "reject") else "escalate")
        now = self.clock.now_utc()

        plan = inc.get("plan", {})
        if plan_id is not None and plan_id != plan.get("plan_id"):
            raise DomainError(404, "PLAN_NOT_FOUND", f"Plan '{plan_id}' not found on incident '{incident_id}'.", f"Expected '{plan.get('plan_id')}'.")
        actions = plan.get("actions", [])
        target_act = (
            next((a for a in actions if a.get("action_id") == action_id), None)
            if action_id is not None
            else (actions[0] if actions else None)
        )
        if action_id is not None and target_act is None:
            raise DomainError(404, "ACTION_NOT_FOUND", f"Action '{action_id}' not found in plan '{plan.get('plan_id')}'.", "Verify action_id.")

        prev_approval = {
            "status": inc.get("status"),
            "approved_by": inc.get("approved_by"),
            "approved_action": inc.get("approved_action"),
        }

        if dec == "approve":
            if inc["status"] in (IncidentStatus.EXECUTING.value, IncidentStatus.VERIFYING.value, IncidentStatus.RESOLVED.value):
                assert_valid_transition(IncidentStatus(inc["status"]), IncidentStatus.PLANNING)
            if inc.get("self_heal_active"):
                self.audit_store.append_event(DomainEvent(incident_id, "action_refused", actor, now, "Approval refused: self-healing controller owns target."))
                raise DomainError(
                    409,
                    "CONTROLLER_CONFLICT",
                    "Self-healing GitOps controller owns target; use Git revert PR instead of out-of-band execution.",
                    "Escalate or open a GitOps revert PR via GitPullRequestAdapter.",
                )
            inc["approved_by"] = actor
            inc["approved_action"] = {
                "plan_id": plan.get("plan_id"),
                "action_id": target_act.get("action_id") if target_act else "ACT-1",
                "ladder_level": target_act.get("ladder_level") if target_act else "roll_back",
                "target": target_act.get("target") if target_act else None,
                "field": target_act.get("field") if target_act else None,
                "to_value": target_act.get("to_value") if target_act else None,
                "approved_by": actor,
                "approved_at_bst": self._to_bst(now),
            }
            inc["human_decision_state"] = "APPROVED"
            inc["status"] = IncidentStatus.PLANNING.value
            ev_type = "approval_granted"
        elif dec == "reject":
            if inc["status"] in (IncidentStatus.EXECUTING.value, IncidentStatus.VERIFYING.value, IncidentStatus.RESOLVED.value):
                assert_valid_transition(IncidentStatus(inc["status"]), IncidentStatus.NEEDS_REVIEW)
            inc["approved_by"] = None
            inc["approved_action"] = None
            inc["human_decision_state"] = "REJECTED"
            inc["status"] = IncidentStatus.NEEDS_REVIEW.value
            ev_type = "approval_rejected"
        else:
            if inc["status"] == IncidentStatus.RESOLVED.value:
                assert_valid_transition(IncidentStatus(inc["status"]), IncidentStatus.ESCALATED)
            inc["human_decision_state"] = "ESCALATED"
            inc["status"] = IncidentStatus.ESCALATED.value
            ev_type = "incident_escalated"

        self._record_correction(
            inc,
            entity="approval",
            action=dec,
            actor=actor,
            now=now,
            before=prev_approval,
            after={
                "status": inc.get("status"),
                "approved_by": inc.get("approved_by"),
                "approved_action": inc.get("approved_action"),
            },
            reason=note or f"Decision '{dec}' on {plan.get('plan_id')}/{target_act.get('action_id') if target_act else 'ACT-1'} by {actor}.",
        )
        self.audit_store.save_incident_projection(inc)
        self.audit_store.append_event(
            DomainEvent(
                incident_id,
                ev_type,
                actor,
                now,
                note or f"Decision '{dec}' by {actor}.",
                {"approved_action": inc.get("approved_action")},
            )
        )
        return self.get_incident(incident_id)

    def takeover_incident(
        self,
        incident_id: str,
        *,
        actor: str,
        note: str = "",
    ) -> Dict[str, Any]:
        if not isinstance(actor, str) or not actor.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'actor' must be a non-empty string.", "Provide operator identity.")
        if not is_human_operator(actor):
            raise DomainError(403, "HUMAN_REQUIRED", f"Takeover requires a named human operator; '{actor}' is not allowed.", "Switch to a human role.")
        inc = self.get_incident(incident_id)
        # Any human role with view+approve/escalate/execute may take over ownership from automation
        roles = self.config.get("demo_roles", [])
        role = next((r for r in roles if r.get("actor") == actor or r.get("id") == actor), None)
        if role and not any(p in role.get("permissions", []) for p in ("approve", "escalate", "execute")):
            raise DomainError(403, "PERMISSION_DENIED", f"Role '{role['label']}' cannot take over incidents.", "Use an SRE, Platform, Service Owner, or Manager role.")
        now = self.clock.now_utc()
        before = {
            "owner": inc.get("owner", "automation"),
            "taken_over_by": inc.get("taken_over_by"),
            "human_decision_state": inc.get("human_decision_state"),
        }
        inc["owner"] = actor
        inc["taken_over_by"] = actor
        inc["taken_over_at_bst"] = self._to_bst(now)
        inc["human_decision_state"] = "TAKEN_OVER"
        self._record_correction(
            inc,
            entity="ownership",
            action="takeover",
            actor=actor,
            now=now,
            before=before,
            after={
                "owner": actor,
                "taken_over_by": actor,
                "human_decision_state": "TAKEN_OVER",
            },
            reason=note or f"Human operator {actor} took over incident ownership from {before['owner']}.",
        )
        self.audit_store.save_incident_projection(inc)
        self.audit_store.append_event(
            DomainEvent(
                incident_id,
                "ownership_resumed",
                actor,
                now,
                note or f"Human operator {actor} took over incident ownership from {before['owner']}.",
                {"previous_owner": before["owner"], "new_owner": actor},
            )
        )
        return self.get_incident(incident_id)

    def get_controls(self) -> Dict[str, Any]:
        now = self.clock.now_utc()
        effective = AutonomyLevel.L0_OBSERVE if self.kill_switch else self.autonomy_level
        return {
            "autonomy_level": self.autonomy_level.value,
            "effective_autonomy_level": effective.value,
            "kill_switch": self.kill_switch,
            "control_history": list(self.control_history),
            "timestamp_utc": now.isoformat(),
            "timestamp_bst": self._to_bst(now),
        }

    def update_controls(
        self,
        *,
        autonomy_level: Optional[str] = None,
        kill_switch: Optional[bool] = None,
        actor: str = "sre-demo@kolapata.example",
        reason: str = "",
    ) -> Dict[str, Any]:
        if not isinstance(actor, str) or not actor.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'actor' must be a non-empty string.", "Provide human actor identity.")
        if not is_human_operator(actor):
            raise DomainError(
                403,
                "HUMAN_REQUIRED",
                f"Autonomy and kill-switch controls can only be changed by a human operator; '{actor}' was refused.",
                "Model-driven or automated autonomy changes are strictly forbidden.",
            )
        order = {"L0": 0, "L1": 1, "L2": 2, "L3": 3}
        if autonomy_level is not None and autonomy_level not in order:
            raise DomainError(422, "INVALID_INPUT", f"Invalid autonomy_level '{autonomy_level}'.", "Use L0, L1, L2, or L3.")
        if kill_switch is not None and not isinstance(kill_switch, bool):
            raise DomainError(422, "INVALID_INPUT", "Field 'kill_switch' must be a boolean.", "Provide true or false.")

        # Raising autonomy or disabling kill switch requires edit_slo (SRE / Platform engineer);
        # Lowering autonomy or engaging kill switch is a defensive action permitted for any approver/manager.
        raising_autonomy = autonomy_level is not None and order[autonomy_level] > order[self.autonomy_level.value]
        disabling_kill = kill_switch is False and self.kill_switch is True
        if raising_autonomy or disabling_kill:
            self._check_permission(actor, "edit_slo")
        else:
            self._check_permission(actor, "approve")

        now = self.clock.now_utc()
        before = {
            "autonomy_level": self.autonomy_level.value,
            "kill_switch": self.kill_switch,
        }
        if autonomy_level is not None:
            self.autonomy_level = AutonomyLevel(autonomy_level)
        if kill_switch is not None:
            self.kill_switch = kill_switch
        self.agent_loop.autonomy_level = self.autonomy_level
        self.agent_loop.kill_switch_on = self.kill_switch

        after = {
            "autonomy_level": self.autonomy_level.value,
            "kill_switch": self.kill_switch,
        }
        entry = {
            "id": f"CTRL-{len(self.control_history) + 1}",
            "actor": actor,
            "timestamp_utc": now.isoformat(),
            "timestamp_bst": self._to_bst(now),
            "reason": reason or f"Controls updated by {actor}.",
            "before": before,
            "after": after,
        }
        self.control_history.append(entry)
        if before["autonomy_level"] != after["autonomy_level"]:
            self.audit_store.append_event(
                DomainEvent(
                    "platform-controls",
                    "autonomy_changed",
                    actor,
                    now,
                    f"Autonomy changed {before['autonomy_level']} -> {after['autonomy_level']}: {entry['reason']}",
                    details=entry,
                )
            )
        if before["kill_switch"] != after["kill_switch"]:
            self.audit_store.append_event(
                DomainEvent(
                    "platform-controls",
                    "kill_switch_toggled",
                    actor,
                    now,
                    f"Kill switch {before['kill_switch']} -> {after['kill_switch']}: {entry['reason']}",
                    details=entry,
                )
            )
        return self.get_controls()

    # --- 10. Actions (Strict Section 12 5-Step Validation Order!) ---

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
    ) -> Dict[str, Any]:
        # STEP 1: Field presence & type validation BEFORE resolving any IDs!
        for fname, fval in (("action_id", action_id), ("actor", actor), ("idempotency_key", idempotency_key)):
            if not isinstance(fval, str) or not fval.strip():
                raise DomainError(
                    422,
                    "INVALID_INPUT",
                    f"Field '{fname}' must be a non-empty string.",
                    f"Correct field '{fname}' before resubmitting.",
                )
        if plan_id is not None and (not isinstance(plan_id, str) or not plan_id.strip()):
            raise DomainError(422, "INVALID_INPUT", "Field 'plan_id' must be a non-empty string when provided.", "Provide a valid plan_id.")
        if action is not None and (not isinstance(action, str) or not action.strip()):
            raise DomainError(422, "INVALID_INPUT", "Field 'action' must be a non-empty string when provided.", "Provide a valid action name.")
        if target is not None and (not isinstance(target, str) or not target.strip()):
            raise DomainError(422, "INVALID_INPUT", "Field 'target' must be a non-empty string when provided.", "Provide a valid target resource.")
        if not isinstance(dry_run, bool):
            raise DomainError(422, "INVALID_INPUT", "Field 'dry_run' must be a boolean.", "Provide true or false for dry_run.")

        # STEP 2: Identifier resolution (unknown IDs -> 404, NEVER substituted!)
        inc = self.get_incident(incident_id)
        now = self.clock.now_utc()

        plan = inc.get("plan", {})
        if plan_id is not None and plan_id != plan.get("plan_id"):
            raise DomainError(
                404,
                "PLAN_NOT_FOUND",
                f"Plan '{plan_id}' was not found on incident '{incident_id}'.",
                f"Expected plan_id '{plan.get('plan_id')}'; unknown identifiers are never substituted.",
            )
        act_spec = next((a for a in plan.get("actions", []) if a.get("action_id") == action_id), None)
        if act_spec is None:
            raise DomainError(
                404,
                "ACTION_NOT_FOUND",
                f"Action '{action_id}' was not found in plan '{plan.get('plan_id')}'.",
                "Verify action_id from GET /incidents/{id}.",
            )
        if target is not None:
            t_name = target.split("/", 1)[-1] if "/" in target else target
            if t_name not in self._known_identifiers():
                unk = list(inc.get("unknown_identifiers", []))
                if t_name not in unk:
                    unk.append(t_name)
                inc["unknown_identifiers"] = unk
                inc["status"] = IncidentStatus.NEEDS_REVIEW.value
                self.audit_store.save_incident_projection(inc)
                self.audit_store.append_event(
                    DomainEvent(incident_id, "unknown_identifier_flagged", actor, now, f"Unknown target '{target}' preserved verbatim; moved to NEEDS_REVIEW.")
                )
                raise DomainError(
                    404,
                    "UNKNOWN_TARGET",
                    f"Target '{target}' is unknown and was not substituted with a valid resource.",
                    f"Incident '{incident_id}' has been moved to NEEDS_REVIEW for manual verification.",
                )

        # STEP 3: Idempotency check BEFORE authorisation/approval & state preconditions (Section 12!)
        prior = self.audit_store.get_idempotent_result(idempotency_key)
        if prior:
            self.audit_store.append_event(
                DomainEvent(incident_id, "action_replayed", actor, now, f"Idempotent replay suppressed for key='{idempotency_key}'; prior outcome returned.")
            )
            return {"replayed": True, "result": prior, "incident": self.get_incident(incident_id)}

        # STEP 4: Authorisation (403) + Controller Conflict (409) + Recent Human Change (409) + Missing Approval (409)
        self._check_permission(actor, "execute")

        r2 = inc["r2"]
        rem_action = RemediationAction(
            action_id=action_id,
            ladder_level=action or act_spec.get("ladder_level", "roll_back"),
            target=target or act_spec.get("target") or f"{r2.get('object_kind')}/{r2.get('object_name')}",
            field=r2.get("field"),
            from_value=r2.get("current_value"),
            to_value=r2.get("previous_value"),
            idempotency_class=IdempotencyClass.IDEMPOTENT,
            reversible=True,
            reversibility_note="Config field revert is reversible.",
            blast_radius=f"Edge path for {inc['service']}",
            idempotency_key=idempotency_key,
        )

        recency_limit = float(self.config.get("platform", {}).get("human_recency_window_minutes", 30))
        sid = inc["scenario_id"]
        corrected_mode = inc.get("reading_mode") == "corrected"
        try:
            changes_for_guard = self.changes.list_changes(sid, corrected=corrected_mode)
            sc_ctx_for_guard = self.changes.get_scenario_context(sid, corrected=corrected_mode)
        except Exception:
            changes_for_guard = []
            sc_ctx_for_guard = {}
        sel_ch = next(
            (c for c in changes_for_guard if (r2.get("change_event") and c.commit_sha == r2.get("change_event")) or (r2.get("field") and c.field == r2.get("field"))),
            changes_for_guard[-1] if changes_for_guard else None,
        )
        try:
            eff_lvl = LadderLevel(rem_action.ladder_level)
        except ValueError:
            eff_lvl = LadderLevel.ROLL_BACK
        sctx = build_safety_context_from_scenario(
            action_id=action_id,
            ladder_level=eff_lvl,
            target=rem_action.target,
            field_name=rem_action.field,
            execution_mode="out_of_band",
            idempotency_key=idempotency_key,
            changes=changes_for_guard,
            context=sc_ctx_for_guard,
            selected_change=sel_ch,
            change_age_minutes=r2.get("change_age_minutes"),
            change_is_human=bool(r2.get("is_human")),
            severity=inc["severity"],
            on_edge_path=bool(inc.get("r3_blast_radius", {}).get("on_edge_request_path", True)),
            autonomy_level=self.autonomy_level,
            kill_switch_on=self.kill_switch,
            human_approved=bool(inc.get("approved_by")),
            approved_by=inc.get("approved_by"),
            already_executed=False,
            recency_window_minutes=recency_limit,
        )
        chain_res = SafetyGuardChain().evaluate(sctx)
        if not chain_res.allowed:
            if chain_res.blocking_guard in ("self_heal_ownership", "sync_window"):
                self.telemetry_recorder.record_controller_conflict()
            self.telemetry_recorder.record_stage(
                "remediate",
                outcome=f"refused_{chain_res.blocking_guard}",
                duration_ms=0.0,
                now_utc=now,
                attributes={"incident_id": incident_id, "guard": chain_res.blocking_guard},
            )
            self.audit_store.append_event(
                DomainEvent(
                    incident_id,
                    "action_refused",
                    actor,
                    now,
                    f"Guard '{chain_res.blocking_guard}' refused execution: {chain_res.reason}",
                    details={"guard": chain_res.blocking_guard, "evidence": chain_res.evidence},
                )
            )
            if chain_res.blocking_guard in ("self_heal_ownership", "sync_window"):
                raise DomainError(
                    409,
                    "CONTROLLER_CONFLICT",
                    chain_res.reason,
                    f"Guard='{chain_res.blocking_guard}'. {chain_res.recommended_alternative or ''} Retained '{inc['status']}'.",
                )
            if chain_res.blocking_guard in ("human_recency", "emergency_marker"):
                raise DomainError(
                    409,
                    "RECENT_HUMAN_CHANGE",
                    f"Target changed by human '{r2.get('author')}' at {r2.get('committed_at')} ({r2.get('change_age_minutes')}m ago): {chain_res.reason}",
                    f"Guard='{chain_res.blocking_guard}'. Incident left in '{inc['status']}'. Offer human review or obtain explicit approval via POST /incidents/{incident_id}/approvals.",
                )
            raise DomainError(
                409,
                "APPROVAL_REQUIRED",
                f"Action '{action_id}' refused by guard '{chain_res.blocking_guard}': {chain_res.reason}",
                f"Prior state '{inc['status']}' retained. Approver roles: SRE on-call, Platform engineer, or Engineering manager.",
            )

        # STEP 5: State preconditions (distinct 409 INVALID_STATE_TRANSITION!)
        assert_valid_transition(IncidentStatus(inc["status"]), IncidentStatus.EXECUTING)

        t_rem = monotonic_ms()
        res = self.remediation.apply(rem_action, dry_run=dry_run)
        self.telemetry_recorder.record_stage(
            "remediate",
            outcome="ok" if not dry_run else "dry_run",
            duration_ms=monotonic_ms() - t_rem,
            now_utc=now,
            attributes={"incident_id": incident_id, "action_id": action_id, "target": rem_action.target},
        )
        result_dict = {
            "idempotency_key": res.idempotency_key,
            "status": res.status,
            "dry_run": res.dry_run,
            "target": res.target,
            "details": res.details,
        }
        if not dry_run:
            inc["status"] = IncidentStatus.VERIFYING.value
            executed_keys = list(inc.get("executed_idempotency_keys", []))
            if idempotency_key not in executed_keys:
                executed_keys.append(idempotency_key)
            inc["executed_idempotency_keys"] = executed_keys
            ev = DomainEvent(
                incident_id,
                "action_executed",
                actor,
                now,
                f"Executed {rem_action.ladder_level} on {rem_action.target}.",
                result_dict,
            )
            tx = self.audit_store.commit_action_transaction(
                incident=inc,
                idempotency_key=idempotency_key,
                action_id=action_id,
                actor=actor,
                action_result=result_dict,
                event=ev,
                outbox_topic="remediation.executed",
                outbox_payload={"incident_id": incident_id, "actor": actor, **result_dict},
            )
            if tx.get("replayed"):
                self.audit_store.append_event(
                    DomainEvent(incident_id, "action_replayed", actor, now, f"Concurrent idempotent replay suppressed for key='{idempotency_key}'.")
                )
                return {"replayed": True, "result": tx["result"], "incident": self.get_incident(incident_id)}
        return {"replayed": False, "result": result_dict, "incident": self.get_incident(incident_id)}

    # --- 11. Verification, Held Load-Shedding & 12. Human Closure ---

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
    ) -> Dict[str, Any]:
        if not isinstance(actor, str) or not actor.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'actor' must be a non-empty string.", "Provide actor identity.")
        if not isinstance(recovered, bool):
            raise DomainError(422, "INVALID_INPUT", "Field 'recovered' must be a boolean.", "Provide true or false.")

        inc = self.get_incident(incident_id)
        self._check_permission(actor, "verify")
        now = self.clock.now_utc()

        if inc["status"] != IncidentStatus.VERIFYING.value:
            raise DomainError(
                409,
                "INVALID_STATE_TRANSITION",
                f"Verification requires status 'VERIFYING', but incident is '{inc['status']}'.",
                f"Prior state '{inc['status']}' retained. Execute an approved remediation action first.",
            )

        sid = inc["scenario_id"]
        corrected_mode = inc.get("reading_mode") == "corrected"
        try:
            metrics = self.metrics.query_metrics(sid, corrected=corrected_mode)
            changes = self.changes.list_changes(sid, corrected=corrected_mode)
        except Exception:
            metrics, changes = [], []

        slo_cfg = SLOEngineConfig.from_dict(self.config, service_id=inc["service"])
        eff_cause = None if use_r8_evaluator else (cause_removed if cause_removed is not None else recovered)
        eff_symptom = None if use_r8_evaluator else (symptom_resolved if symptom_resolved is not None else recovered)

        assessment = verify_recovery_with_r8(
            metrics=metrics,
            changes=changes,
            slo_config=slo_cfg,
            actor=actor,
            now_utc=now,
            hold_period_seconds=hold_period_seconds,
            observed_hold_seconds=observed_hold_seconds,
            cause_override=eff_cause,
            symptom_override=eff_symptom,
        )
        inc["verification"] = assessment.to_dict()

        if assessment.metastable_storm.detected:
            inc["verified"] = False
            inc["status"] = IncidentStatus.PLANNING.value
            self.audit_store.save_incident_projection(inc)
            self.audit_store.append_event(
                DomainEvent(
                    incident_id,
                    "metastable_storm_detected",
                    actor,
                    now,
                    assessment.metastable_storm.rationale,
                    details=assessment.metastable_storm.to_dict(),
                )
            )
            self.audit_store.append_event(
                DomainEvent(
                    incident_id,
                    "verification_failed",
                    actor,
                    now,
                    reason or assessment.summary,
                    details=assessment.to_dict(),
                )
            )
            return self.get_incident(incident_id)

        if not assessment.recovered:
            inc["verified"] = False
            inc["status"] = IncidentStatus.PLANNING.value
            self.audit_store.save_incident_projection(inc)
            self.audit_store.append_event(
                DomainEvent(
                    incident_id,
                    "verification_failed",
                    actor,
                    now,
                    reason or assessment.summary,
                    details=assessment.to_dict(),
                )
            )
            return self.get_incident(incident_id)

        inc["verified"] = True
        self.telemetry_recorder.record_stage(
            "verify",
            outcome="ok",
            duration_ms=0.0,
            now_utc=now,
            attributes={"incident_id": incident_id, "cause_removed": assessment.cause_removed, "symptom_resolved": assessment.symptom_resolved},
        )
        self.audit_store.save_incident_projection(inc)
        self.audit_store.append_event(
            DomainEvent(
                incident_id,
                "recovery_verified",
                actor,
                now,
                reason or assessment.summary,
                details=assessment.to_dict(),
            )
        )
        return self.get_incident(incident_id)

    def apply_held_load_shedding(
        self,
        incident_id: str,
        *,
        actor: str,
        idempotency_key: str,
        shed_pct: int = 30,
        hold_seconds: int = 120,
    ) -> Dict[str, Any]:
        if not isinstance(actor, str) or not actor.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'actor' must be a non-empty string.", "Provide actor identity.")
        if not isinstance(idempotency_key, str) or not idempotency_key.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'idempotency_key' must be a non-empty string.", "Provide idempotency_key.")
        if not isinstance(shed_pct, int) or isinstance(shed_pct, bool) or not (5 <= shed_pct <= 80):
            raise DomainError(422, "INVALID_INPUT", "Field 'shed_pct' must be an integer in [5, 80].", "Provide a bounded shed percentage.")
        if not isinstance(hold_seconds, int) or isinstance(hold_seconds, bool) or not (30 <= hold_seconds <= 900):
            raise DomainError(422, "INVALID_INPUT", "Field 'hold_seconds' must be an integer in [30, 900].", "Provide a bounded hold duration.")

        inc = self.get_incident(incident_id)
        now = self.clock.now_utc()

        prior = self.audit_store.get_idempotent_result(idempotency_key)
        if prior:
            self.audit_store.append_event(
                DomainEvent(incident_id, "action_replayed", actor, now, f"Held load-shedding replay suppressed for key='{idempotency_key}'.")
            )
            return {"replayed": True, "load_shedding": prior, "incident": self.get_incident(incident_id)}

        self._check_permission(actor, "execute")

        prior_steps = list(inc.get("load_shedding_steps", []))
        res = evaluate_held_load_shedding(
            prior_attempts=len(prior_steps),
            max_attempts=1,
            shed_pct=shed_pct,
            hold_seconds=hold_seconds,
            idempotency_key=idempotency_key,
            actor=actor,
            now_utc=now,
        )
        res_dict = res.to_dict()
        if not res.allowed:
            inc["status"] = IncidentStatus.ESCALATED.value
            self.audit_store.save_incident_projection(inc)
            self.audit_store.append_event(
                DomainEvent(incident_id, "action_refused", actor, now, res.reason, details=res_dict)
            )
            raise DomainError(
                409,
                "LOOP_PREVENTED",
                res.reason,
                "Incident escalated to human on-call; repeated load-shedding loops are forbidden.",
            )

        prior_steps.append(res_dict)
        inc["load_shedding_steps"] = prior_steps
        inc["status"] = IncidentStatus.VERIFYING.value
        ev = DomainEvent(incident_id, "load_shedding_applied", actor, now, res.reason, details=res_dict)
        self.audit_store.commit_action_transaction(
            incident=inc,
            idempotency_key=idempotency_key,
            action_id=f"SHED-{res.attempt_number}",
            actor=actor,
            action_result=res_dict,
            event=ev,
            outbox_topic="remediation.load_shedding",
            outbox_payload={"incident_id": incident_id, **res_dict},
        )
        return {"replayed": False, "load_shedding": res_dict, "incident": self.get_incident(incident_id)}

    def list_outbox(
        self,
        *,
        aggregate_id: Optional[str] = None,
        status: Optional[str] = None,
    ) -> Dict[str, Any]:
        rows = self.audit_store.list_outbox(aggregate_id=aggregate_id, status=status)
        return {"messages": rows, "count": len(rows)}

    def dispatch_outbox(self, *, limit: int = 20) -> Dict[str, Any]:
        pending = self.audit_store.list_outbox(status="PENDING")[:limit]
        dispatched: List[Dict[str, Any]] = []
        for msg in pending:
            self.notification.notify(
                channel="ops-incidents",
                subject=f"[{msg['topic']}] {msg['aggregate_id']}",
                payload=msg["payload"],
            )
            self.audit_store.mark_outbox_dispatched(msg["id"])
            dispatched.append({"id": msg["id"], "topic": msg["topic"], "aggregate_id": msg["aggregate_id"]})
        return {"dispatched_count": len(dispatched), "dispatched": dispatched}

    def close_incident(self, incident_id: str, *, actor: str, note: str = "") -> Dict[str, Any]:
        if not isinstance(actor, str) or not actor.strip():
            raise DomainError(422, "INVALID_INPUT", "Field 'actor' must be a non-empty string.", "Provide actor identity.")

        inc = self.get_incident(incident_id)
        now = self.clock.now_utc()

        if not is_human_operator(actor):
            self.audit_store.append_event(
                DomainEvent(incident_id, "action_refused", actor, now, f"Closure refused: non-human actor '{actor}' cannot close an incident.")
            )
            raise DomainError(
                403,
                "HUMAN_CLOSURE_REQUIRED",
                f"Closure requires a named human operator; automated/bot actor '{actor}' is forbidden.",
                "Have a human SRE, Platform engineer, or Engineering manager submit the closure record.",
            )

        self._check_permission(actor, "close")

        ver = inc.get("verification") or {}
        ver_ok = (
            bool(inc.get("verified"))
            and inc["status"] == IncidentStatus.VERIFYING.value
            and (not ver or (bool(ver.get("cause_removed")) and bool(ver.get("symptom_resolved")) and bool(ver.get("hold_period_satisfied", True))))
        )
        if not ver_ok:
            self.audit_store.append_event(
                DomainEvent(incident_id, "action_refused", actor, now, "Closure refused: no recorded verified cause+symptom+hold recovery.")
            )
            raise DomainError(
                409,
                "VERIFICATION_REQUIRED",
                f"Closure refused: incident '{incident_id}' lacks successful cause+symptom+hold verification (status='{inc['status']}', verified={inc.get('verified')}).",
                f"Prior state '{inc['status']}' retained. Record a verified recovery via POST /incidents/{incident_id}/verification first.",
            )

        assert_valid_transition(IncidentStatus(inc["status"]), IncidentStatus.RESOLVED)
        slo_obj = float(inc.get("r1", {}).get("objective", 0.999))
        win_days = int(self.config.get("slo_defaults", {}).get("window_days", 30))
        closure = build_human_closure_record(
            actor=actor,
            note=note,
            now_utc=now,
            verification=ver,
            slo_objective=slo_obj,
            window_days=win_days,
            total_requests=int(inc.get("r1", {}).get("user_visible_total", 0)),
            failed_requests=int(inc.get("r1", {}).get("user_visible_errors", 0)),
            recovery_details={
                "executed_idempotency_keys": list(inc.get("executed_idempotency_keys", [])),
                "load_shedding_steps": list(inc.get("load_shedding_steps", [])),
                "gitops_sagas": len(inc.get("gitops_sagas", [])),
                "verification_summary": ver.get("summary", "Verified recovered"),
            },
        )
        inc["status"] = IncidentStatus.RESOLVED.value
        inc["closed"] = True
        inc["closure_record"] = closure.to_dict()
        self.telemetry_recorder.record_stage(
            "learn",
            outcome="closed",
            duration_ms=0.0,
            now_utc=now,
            attributes={"incident_id": incident_id, "closed_by": actor},
        )
        self.audit_store.save_incident_projection(inc)
        self.audit_store.append_event(
            DomainEvent(incident_id, "incident_resolved", actor, now, closure.note, details=closure.to_dict())
        )
        self.audit_store.enqueue_outbox(incident_id, "incident.resolved", closure.to_dict())
        return self.get_incident(incident_id)

    def _outbox_stats(self, now: datetime) -> Tuple[int, float]:
        pending = self.audit_store.list_outbox(status="PENDING")
        oldest_age = 0.0
        for row in pending:
            ts_str = row.get("created_at_utc")
            if ts_str:
                try:
                    dt = ensure_utc(datetime.fromisoformat(ts_str.replace("Z", "+00:00")))
                    age = max((ensure_utc(now) - dt).total_seconds(), 0.0)
                    if age > oldest_age:
                        oldest_age = age
                except Exception:
                    pass
        return len(pending), oldest_age

    def get_liveness(self) -> Dict[str, Any]:
        return evaluate_liveness(instance_id=self.instance_id, now_utc=self.clock.now_utc())

    def get_readiness(self) -> Dict[str, Any]:
        now = self.clock.now_utc()
        db_ok = bool(self.audit_store.ping())
        pending_count, oldest_age = self._outbox_stats(now) if db_ok else (0, 0.0)
        outage_fault = self.outage_tracker.current_fault(now)
        collector_ok = self.outage_tracker.collector_up and outage_fault is None
        worker_ok = self.worker_running and oldest_age <= 30.0
        return evaluate_readiness(
            instance_id=self.instance_id,
            db_ok=db_ok,
            collector_ok=collector_ok,
            collector_outage_seconds=self.outage_tracker.current_outage_seconds(now),
            worker_ok=worker_ok,
            pending_outbox=pending_count,
            oldest_outbox_age_seconds=oldest_age,
            llm_ok=self.telemetry_recorder.last_llm_ok,
            kill_switch=self.kill_switch,
            now_utc=now,
        )

    def get_observability(self) -> Dict[str, Any]:
        now = self.clock.now_utc()
        db_ok = bool(self.audit_store.ping())
        incidents = self.audit_store.list_incident_projections() if db_ok else []
        pending_count, oldest_age = self._outbox_stats(now) if db_ok else (0, 0.0)
        outage_s = self.outage_tracker.current_outage_seconds(now)
        collector_ok = self.outage_tracker.collector_up and self.outage_tracker.current_fault(now) is None
        slos = self.telemetry_recorder.evaluate_platform_slos(
            pending_outbox=pending_count,
            oldest_outbox_age_seconds=oldest_age,
            collector_up=collector_ok,
        )
        alerts_eval = self.telemetry_recorder.evaluate_self_monitoring_alerts(
            incidents=incidents,
            worker_running=self.worker_running,
            pending_outbox=pending_count,
            oldest_outbox_age_seconds=oldest_age,
            collector_up=collector_ok,
            collector_outage_seconds=outage_s,
            now_utc=now,
        )
        return {
            "instance_id": self.instance_id,
            "timestamp_utc": now.isoformat(),
            "timestamp_bst": self._to_bst(now),
            "platform_slos": slos,
            "alerts": alerts_eval["alerts"],
            "alert_history": alerts_eval["alert_history"],
            "readiness": self.get_readiness(),
            "otel_telemetry": self.telemetry_recorder.snapshot(),
        }

    def get_metrics_prometheus(self) -> str:
        obs = self.get_observability()
        deps = obs["readiness"]["dependencies"]
        now = self.clock.now_utc()
        db_ok = deps["database"]["status"] == "UP"
        pending_count, oldest_age = self._outbox_stats(now) if db_ok else (0, 0.0)
        return self.telemetry_recorder.render_prometheus_text(
            db_up=db_ok,
            collector_up=deps["otel_collector"]["status"] == "UP",
            worker_up=deps["worker"]["status"] == "UP",
            pending_outbox=pending_count,
            oldest_outbox_age_seconds=oldest_age,
            alerts=obs["alerts"],
        )

    def get_health(self) -> Dict[str, Any]:
        now = self.clock.now_utc()
        outage_fault = self.outage_tracker.current_fault(now)
        return {
            "instance_id": self.instance_id,
            "status": "DEGRADED" if outage_fault else "HEALTHY",
            "telemetry_mode": "DEGRADED" if outage_fault else "NORMAL",
            "telemetry_degradation_labels": [f"DEGRADED:{outage_fault.code.value}"] if outage_fault else [],
            "collector_up": self.outage_tracker.collector_up,
            "dedup_stats": self.outage_tracker.dedup_stats(),
            "query_budget": self.budget_guard.status(now),
            "autonomy_level": self.autonomy_level.value,
            "effective_autonomy_level": (AutonomyLevel.L0_OBSERVE if self.kill_switch else self.autonomy_level).value,
            "kill_switch": self.kill_switch,
            "control_history": list(self.control_history[-20:]),
            "demo_roles": self.config.get("demo_roles", []),
            "timestamp_utc": now.isoformat(),
            "timestamp_bst": self._to_bst(now),
            "incident_count": len(self.audit_store.list_incident_projections()),
        }

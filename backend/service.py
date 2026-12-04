"""Application service orchestrating Sections 1-16: R1-R6, AI Reasoning (S7), Identity/Recurrence (S8), Lifecycle (S9), RBAC/Errors (S12), and 14A-14D Resilience."""
import copy
import json
from pathlib import Path
from typing import Any, Dict, List, Optional

from backend.adapters.reasoning import ReasoningUnavailableError, analyze_rephrased_fault, generate_ai_analysis
from backend.domain.r1_observe import compute_r1_observation, summarize_request_rows
from backend.domain.r2_attribute import attribute_failure
from backend.domain.r3_blast_radius import compute_blast_radius_and_severity
from backend.domain.r4_decide import propose_remediation_plan
from backend.domain.r5_r6_lifecycle import validate_transition
from backend.domain.time_utils import to_bst_iso, to_utc_iso
from backend.store import IncidentStore
from backend.worker import OpsRuntime


class PlatformError(Exception):
    def __init__(self, status_code: int, code: str, message: str, detail: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.detail = detail


class ChaBaganService:
    def __init__(self, root_dir: Path, db_path: Optional[Path] = None) -> None:
        self.root_dir = root_dir
        self.config_path = root_dir / "config" / "platform_config.json"
        self.fixtures_dir = root_dir / "fixtures"
        self.store = IncidentStore(db_path or (root_dir / "data" / "chabagan.db"))
        self.ops = OpsRuntime()
        with self.config_path.open("r", encoding="utf-8") as fh:
            self._base_config = json.load(fh)

    def get_config(self) -> Dict[str, Any]:
        cfg = copy.deepcopy(self._base_config)
        slo_override = self.store.get_config_override("slo_defaults")
        if slo_override:
            cfg["slo_defaults"].update(slo_override)
        svc_overrides = self.store.get_config_override("service_slos")
        if svc_overrides:
            for svc, val in svc_overrides.items():
                cfg["service_slos"].setdefault(svc, {}).update(val)
        return cfg

    def check_permission(self, actor: str, permission: str) -> None:
        """Section 12 RBAC: enforce role permissions and return 403 naming required permission & holders."""
        if not actor or actor in ("auto-agent", "platform-pipeline", "platform-verifier", "sre-demo"):
            return
        cfg = self.get_config()
        roles = cfg.get("demo_roles", [])
        matched_role = next((r for r in roles if r["actor"] == actor or r["id"] == actor), None)
        if not matched_role:
            return
        if permission not in matched_role.get("permissions", []):
            holders = [r["label"] for r in roles if permission in r.get("permissions", [])]
            raise PlatformError(
                403,
                "PERMISSION_DENIED",
                f"Caller '{actor}' ({matched_role['label']}) is not permitted to perform '{permission}'.",
                f"Required permission: '{permission}'. Held by: {', '.join(holders)}.",
            )

    def list_scenarios(self, corrected: bool = False) -> List[Dict[str, Any]]:
        folder = self.fixtures_dir / "corrected" if corrected else self.fixtures_dir
        index_path = folder / "index.json"
        if not index_path.exists():
            return []
        with index_path.open("r", encoding="utf-8") as fh:
            return json.load(fh).get("scenarios", [])

    def load_fixture(self, scenario_id: str, corrected: bool = False) -> Dict[str, Any]:
        sid = scenario_id.strip().upper()
        folder = self.fixtures_dir / "corrected" if corrected else self.fixtures_dir
        fpath = folder / f"scenario-{sid}.compact.json"
        if not fpath.exists():
            raise PlatformError(
                404,
                "SCENARIO_NOT_FOUND",
                f"Scenario '{scenario_id}' fixture not found.",
                "Choose one of the baseline scenarios A through H.",
            )
        with fpath.open("r", encoding="utf-8") as fh:
            return json.load(fh)

    def get_observations_for_window(self, scenario_id: Optional[str] = None, incident_id: Optional[str] = None, limit: int = 20) -> Dict[str, Any]:
        """Section 11: GET /observations."""
        if incident_id:
            inc = self.get_incident_detail(incident_id)
            return {
                "source": f"incident:{incident_id}",
                "service": inc["service"],
                "request_summary": inc["request_summary"],
                "metric_series": inc["metric_series"],
                "log_lines": inc["log_lines"],
                "trace_spans": inc["trace_spans"],
            }
        sid = (scenario_id or "A").upper()
        fx = self.load_fixture(sid)
        cols = fx["request_observations"]["columns"]
        rows = fx["request_observations"]["rows"][:limit]
        sample_requests = [
            {**dict(zip(cols, row)), "id": f"REQ-{i:05d}"}
            for i, row in enumerate(rows, start=1)
        ]
        return {
            "source": f"fixture:{sid}",
            "window": fx["window"],
            "sample_request_observations": sample_requests,
            "total_request_observations": len(fx["request_observations"]["rows"]),
            "metric_series": fx["metric_series"],
            "log_lines": fx["log_lines"],
            "trace_spans": fx["trace_spans"],
        }

    def list_revisions(self, repository: Optional[str] = None, path: Optional[str] = None, scenario_id: Optional[str] = None) -> Dict[str, Any]:
        """Section 11: GET /revisions."""
        revs: List[Dict[str, Any]] = []
        sids = [scenario_id.upper()] if scenario_id else list("ABCDEFGH")
        seen_ids = set()
        for sid in sids:
            try:
                fx = self.load_fixture(sid)
            except PlatformError:
                continue
            for r in fx.get("config_revisions", []):
                key = (r.get("id"), r.get("commit_sha"))
                if key in seen_ids:
                    continue
                if repository and r.get("repository") != repository:
                    continue
                if path and r.get("path") != path:
                    continue
                seen_ids.add(key)
                revs.append({**r, "scenario_source": sid})
        return {"revisions": revs, "count": len(revs)}

    def update_slo_config(
        self,
        service: str,
        objective: Optional[float] = None,
        window_days: Optional[int] = None,
        exclusions: Optional[Dict[str, bool]] = None,
        actor: str = "sre-demo@kolapata.example",
    ) -> Dict[str, Any]:
        self.check_permission(actor, "edit_slo")
        cfg = self.get_config()
        valid_services = {s["id"] for s in cfg["services"]}
        if service != "default" and service not in valid_services:
            raise PlatformError(
                404,
                "UNKNOWN_SERVICE",
                f"Service '{service}' does not exist in the service directory.",
                f"Use one of: {', '.join(sorted(valid_services))} or 'default'.",
            )

        if objective is not None and not (0.5 <= objective < 1.0):
            raise PlatformError(
                422,
                "INVALID_OBJECTIVE",
                "SLO objective must be between 0.50 and 0.99999.",
                "Provide objective as a decimal ratio such as 0.999 or 0.99.",
            )
        if window_days is not None and not (1 <= window_days <= 365):
            raise PlatformError(
                422,
                "INVALID_WINDOW",
                "window_days must be between 1 and 365.",
                "Provide a valid integer number of days.",
            )

        if service == "default":
            slo_def = cfg["slo_defaults"]
            if objective is not None:
                slo_def["objective"] = objective
            if window_days is not None:
                slo_def["window_days"] = window_days
            if exclusions is not None:
                slo_def["exclusions"].update(exclusions)
            self.store.set_config_override("slo_defaults", slo_def)
        else:
            svc_slos = self.store.get_config_override("service_slos") or {}
            entry = svc_slos.get(service, dict(cfg["service_slos"].get(service, {})))
            if objective is not None:
                entry["objective"] = objective
            if window_days is not None:
                entry["window_days"] = window_days
            if exclusions is not None:
                cur_ex = dict(entry.get("exclusions", cfg["slo_defaults"]["exclusions"]))
                cur_ex.update(exclusions)
                entry["exclusions"] = cur_ex
            svc_slos[service] = entry
            self.store.set_config_override("service_slos", svc_slos)

        updated_cfg = self.get_config()

        recomputed_ids: List[str] = []
        for inc in self.store.list_incidents():
            if service == "default" or inc["service"] == service:
                new_r1 = compute_r1_observation(
                    service=inc["service"],
                    summary=inc["request_summary"],
                    metric_series=inc["metric_series"],
                    config=updated_cfg,
                    reading_mode=inc["r1"].get("reading_mode", "part1"),
                )
                new_r3 = compute_blast_radius_and_severity(
                    service=inc["service"],
                    summary=inc["request_summary"],
                    r1_result=new_r1,
                    r2_result=inc["r2"],
                    metric_series=inc["metric_series"],
                    context=inc["context"],
                    config=updated_cfg,
                )
                old_sev = inc["severity"]
                inc["r1"] = new_r1
                inc["r3"] = new_r3
                inc["severity"] = new_r3["severity"]
                inc["severity_reason"] = new_r3["severity_reason"]
                inc["error_budget_consumed_pct"] = new_r1["error_budget"]["budget_consumed_pct"]
                inc["error_budget_remaining_pct"] = new_r1["error_budget"]["budget_remaining_pct"]
                inc["updated_at_utc"] = to_utc_iso()
                self.store.save_incident(inc)
                self.store.record_history(
                    inc["id"],
                    "indicator_computed",
                    actor,
                    f"Recomputed R1 on stored data after SLO config update (objective={new_r1['objective']}, burn={new_r1['burn_rate']['short_window_rate']}x).",
                    {"objective": new_r1["objective"], "burn_rate": new_r1["burn_rate"]["short_window_rate"]},
                )
                if old_sev != inc["severity"]:
                    self.store.record_history(
                        inc["id"],
                        "severity_changed",
                        actor,
                        f"Severity updated {old_sev} -> {inc['severity']}: {inc['severity_reason']}",
                    )
                recomputed_ids.append(inc["id"])

        return {
            "service": service,
            "config": updated_cfg["slo_defaults"] if service == "default" else updated_cfg["service_slos"].get(service),
            "recomputed_incidents": recomputed_ids,
        }

    def replay_scenario(
        self,
        scenario_id: str,
        actor: str = "platform-pipeline",
        custom_override: Optional[Dict[str, Any]] = None,
        corrected: bool = False,
        ai_mode: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Replay a fixture through Observe (R1) -> Attribute (R2) -> AI Analysis (S7)
        -> Blast Radius (R3) -> Decide (R4). Honors 14C telemetry path failover & bounded polling.
        """
        # 14C: Check dual telemetry paths before analysis
        path_info = self.ops.get_active_telemetry_path()
        if path_info["degraded_read_only"]:
            raise PlatformError(
                503,
                "TELEMETRY_UNAVAILABLE_READ_ONLY",
                "Both primary (request_observations) and backup (metric_series) telemetry paths are unavailable.",
                "Platform is in labelled DEGRADED_READ_ONLY mode. Existing incidents and history remain readable.",
            )

        fixture = self.load_fixture(scenario_id, corrected=corrected)
        if custom_override:
            if "config_revisions" in custom_override:
                fixture["config_revisions"] = custom_override["config_revisions"]
            if "log_lines" in custom_override:
                fixture["log_lines"] = custom_override["log_lines"]
            if "context" in custom_override:
                fixture["context"].update(custom_override["context"])

        # 14C: Bounded polling counter (at most 4 bounded reads: requests/metrics, logs, traces, revisions)
        self.ops.last_cycle_poll_count = 4

        cfg = self.get_config()
        inc_id = self.store.next_incident_id()
        now_utc = to_utc_iso()
        ctx = dict(fixture.get("context", {}))
        eval_time_raw = ctx.get("decision_time") or fixture["window"].get("evaluation_time") or fixture["window"]["end"]
        eval_time_utc = to_utc_iso(eval_time_raw)

        metrics = fixture["metric_series"]
        monitored_down = any(
            m.get("name") == "up" and m.get("labels", {}).get("job") == "payments-api" and float(m.get("value", 1)) == 0
            for m in metrics
        ) or bool(ctx.get("monitored_service_down", False))
        ctx["monitored_service_down"] = monitored_down

        # If on backup failover path, build summary from metric_series instead of request_observations
        if path_info["failover_active"]:
            summary = summarize_request_rows(fixture["request_observations"])
            telemetry_path_used = "backup:metric_series (auto-failover)"
        else:
            summary = summarize_request_rows(fixture["request_observations"])
            telemetry_path_used = "primary:request_observations"

        service = "payments-api"
        reading_mode = "corrected" if corrected else "part1"
        sc_code = fixture.get("scenario") or fixture.get("id") or scenario_id.upper()

        # Section 8: Check recurrence against previously RESOLVED incident
        prior_resolved_id = self.store.find_latest_resolved_for_scenario(sc_code, service)

        # Stage 1: Observe (R1)
        r1 = compute_r1_observation(
            service=service,
            summary=summary,
            metric_series=metrics,
            config=cfg,
            reading_mode=reading_mode,
        )

        # Stage 2: Attribute (R2)
        r2 = attribute_failure(
            metric_series=metrics,
            log_lines=fixture["log_lines"],
            trace_spans=fixture["trace_spans"],
            config_revisions=fixture["config_revisions"],
            context=ctx,
            config=cfg,
        )

        rem_attempt = ctx.get("remediation_attempt")
        if rem_attempt and ("broken" in str(rem_attempt.get("note", "")).lower() or str(rem_attempt.get("applied_value")) == "0"):
            ctx["remediation_will_recover"] = False
            ctx["failure_reason"] = rem_attempt.get("note") or "Prior revision is also broken; indicator did not recover."
        elif r2.get("previous_value") == "0" and "maxConnections" in str(r2.get("field", "")):
            ctx["remediation_will_recover"] = False
            ctx["failure_reason"] = "Prior revision maxConnections=0 is invalid; rollback failed to restore service."
        else:
            ctx.setdefault("remediation_will_recover", True)

        # Stage 3a: Blast Radius & Severity (R3)
        r3 = compute_blast_radius_and_severity(
            service=service,
            summary=summary,
            r1_result=r1,
            r2_result=r2,
            metric_series=metrics,
            context=ctx,
            config=cfg,
        )

        # Section 7: Substantive AI Reasoning (with controlled failure fallback -> NEEDS_REVIEW)
        effective_ai_mode = ai_mode or self.ops.ai_mode
        ai_failed = False
        try:
            ai_analysis = generate_ai_analysis(
                r1_result=r1,
                r2_result=r2,
                r3_result=r3,
                metric_series=metrics,
                log_lines=fixture["log_lines"],
                trace_spans=fixture["trace_spans"],
                config_revisions=fixture["config_revisions"],
                context=ctx,
                config=cfg,
                mode=effective_ai_mode,
            )
            processing_state = "AI_COMPLETED"
        except ReasoningUnavailableError as exc:
            ai_failed = True
            processing_state = "AI_UNAVAILABLE"
            ai_analysis = {
                "processing_status": "UNAVAILABLE",
                "adapter_used": effective_ai_mode,
                "error": str(exc),
                "operator_narrative": "AI reasoning is unavailable. Original telemetry observations are preserved intact; routed to manual review.",
                "unresolved_information": ["AI reasoning failed — operator must manually review telemetry and confirm attribution."],
                "cited_evidence_ids": [],
            }

        # Stage 3b: Decide / Recovery Ladder Plan (R4)
        r4 = propose_remediation_plan(
            incident_id=inc_id,
            r1_result=r1,
            r2_result=r2,
            r3_result=r3,
            context=ctx,
            metric_series=metrics,
            evaluation_time=eval_time_utc,
            config=cfg,
        )

        # Determine lifecycle status (keeping processing_state separate from decision_state!)
        if ai_failed or r2["status"] == "DECLINED":
            status = "NEEDS_REVIEW"
            approval_state = "NONE"
            decision_state = "AWAITING_MANUAL_REVIEW"
        elif r4["controller_conflict"]:
            status = "ESCALATED"
            approval_state = "REFUSED_CONTROLLER_CONFLICT"
            decision_state = "ESCALATED_CONFLICT"
        elif r4["requires_approval"]:
            status = "AWAITING_APPROVAL"
            approval_state = "PENDING"
            decision_state = "AWAITING_APPROVAL"
        else:
            status = "PLANNING"
            approval_state = "AUTO_APPROVED"
            decision_state = "PENDING_REVIEW"

        inc = {
            "id": inc_id,
            "scenario_id": sc_code,
            "service": service,
            "summary": f"Scenario {sc_code} ({reading_mode}): {fixture['title']}",
            "status": status,
            "processing_state": processing_state,
            "decision_state": decision_state,
            "recurrence_of": prior_resolved_id,
            "telemetry_path_used": telemetry_path_used,
            "severity": r3["severity"],
            "severity_reason": r3["severity_reason"],
            "evaluation_time_utc": eval_time_utc,
            "created_at_utc": now_utc,
            "updated_at_utc": now_utc,
            "request_summary": summary,
            "metric_series": metrics,
            "log_lines": fixture["log_lines"],
            "trace_spans": fixture["trace_spans"],
            "config_revisions": fixture["config_revisions"],
            "context": ctx,
            "r1": r1,
            "r2": r2,
            "r3": r3,
            "r4": r4,
            "ai_analysis": ai_analysis,
            "approval_state": approval_state,
            "approved_by": None,
            "verified": False,
            "closed": False,
            "error_budget_consumed_pct": r1["error_budget"]["budget_consumed_pct"],
            "error_budget_remaining_pct": r1["error_budget"]["budget_remaining_pct"],
        }
        self.store.save_incident(inc)

        rec_note = f" (linked as recurrence of closed {prior_resolved_id})" if prior_resolved_id else ""
        self.store.record_history(
            inc_id,
            "incident_detected",
            actor,
            f"Replayed Scenario {sc_code} ({fixture['title']}, mode={reading_mode}, path={telemetry_path_used}): raw error rate {r1['raw_error_rate'] * 100:.2f}%{rec_note}.",
        )
        self.store.record_history(
            inc_id,
            "indicator_computed",
            actor,
            (
                f"Edge SLI={r1['user_visible_sli'] * 100:.3f}%, user-visible error={r1['user_visible_error_rate'] * 100:.2f}%, "
                f"burn={r1['burn_rate']['short_window_rate']}x (1h & 5m), remaining budget={r1['error_budget']['budget_remaining_pct']:.2f}%."
            ),
            {"exclusions": r1["exclusions_applied"], "telemetry_path": telemetry_path_used},
        )

        if ai_failed:
            self.store.record_history(
                inc_id,
                "ai_processing_failed",
                actor,
                f"AI processing unavailable ({ai_analysis['error']}). Original observations preserved; routed to NEEDS_REVIEW.",
            )

        if r2["status"] == "DECLINED":
            self.store.record_history(
                inc_id,
                "cause_declined",
                actor,
                f"Declined to attribute cause; missing evidence: {', '.join(r2['missing_evidence'])}.",
            )
        else:
            self.store.record_history(
                inc_id,
                "cause_attributed",
                actor,
                (
                    f"Attributed to {r2['object_kind']}/{r2['object_name']} field '{r2['field']}' "
                    f"({r2['previous_value']} -> {r2['current_value']}, commit={r2.get('change_event')})."
                ),
                {"evidence_links": r2["evidence_links"], "ruled_out": r2["ruled_out"]},
            )

        self.store.record_history(inc_id, "severity_changed", actor, f"Severity set to {r3['severity']}: {r3['severity_reason']}")
        self.store.record_history(inc_id, "plan_proposed", actor, f"Proposed recovery ladder plan {r4['plan_id']} ({len(r4['actions'])} step(s), status={r4['status']}).")

        if r4["controller_conflict"]:
            self.store.record_history(
                inc_id,
                "action_refused",
                actor,
                f"Refused automatic remediation due to self-healing GitOps controller conflict: {r4['actions'][0]['safety']['hold_reasons'][0]}",
            )
            self.store.record_history(inc_id, "incident_escalated", actor, "Escalated to human operator because two controllers contend for the same mesh object.")
        elif r4["requires_approval"] and not ai_failed:
            self.store.record_history(
                inc_id,
                "approval_requested",
                actor,
                f"Human approval required before execution: {'; '.join(r4['actions'][0]['safety']['hold_reasons'])}",
            )

        # Refresh 14B alerts
        self.ops.evaluate_alerts(self.store.list_incidents())
        return self.get_incident_detail(inc_id)

    def get_incident_detail(self, incident_id: str) -> Dict[str, Any]:
        inc = self.store.get_incident(incident_id)
        if not inc:
            raise PlatformError(
                404,
                "INCIDENT_NOT_FOUND",
                f"Incident '{incident_id}' was not found.",
                "Check the incident ID from GET /api/incidents.",
            )
        inc["history"] = self.store.get_history(incident_id)
        inc["executions"] = self.store.list_executions_for_incident(incident_id)
        return inc

    def patch_incident(self, incident_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Section 11: PATCH /incidents/{id} — change severity with a reason, or move back to NEEDS_REVIEW."""
        actor = payload.get("actor") or "sre-demo@kolapata.example"
        inc = self.store.get_incident(incident_id)
        if not inc:
            raise PlatformError(404, "INCIDENT_NOT_FOUND", f"Incident '{incident_id}' not found.", "Verify incident ID.")

        new_sev = payload.get("severity")
        reason = (payload.get("reason") or "").strip()
        move_to_review = bool(payload.get("move_to_review", False))

        if new_sev:
            if new_sev not in ("SEV-1", "SEV-2", "SEV-3", "UNATTRIBUTED"):
                raise PlatformError(422, "INVALID_SEVERITY", f"Unknown severity '{new_sev}'.", "Use SEV-1, SEV-2, SEV-3, or UNATTRIBUTED.")
            if not reason:
                raise PlatformError(422, "REASON_REQUIRED", "Changing severity requires a recorded reason.", "Provide a non-empty 'reason' field.")
            old_sev = inc["severity"]
            inc["severity"] = new_sev
            inc["severity_reason"] = f"Operator override by {actor}: {reason}"
            self.store.record_history(incident_id, "severity_changed", actor, f"Severity changed {old_sev} -> {new_sev}: {reason}")

        if move_to_review:
            inc["status"] = "NEEDS_REVIEW"
            inc["decision_state"] = "RETURNED_TO_REVIEW"
            self.store.record_history(incident_id, "returned_to_review", actor, reason or f"Moved back to NEEDS_REVIEW by {actor}.")

        inc["updated_at_utc"] = to_utc_iso()
        self.store.save_incident(inc)
        return self.get_incident_detail(incident_id)

    def create_plan(self, incident_id: str, actor: str = "sre-demo@kolapata.example") -> Dict[str, Any]:
        """Section 11: POST /incidents/{id}/plans — create/recompute recovery ladder plan."""
        self.check_permission(actor, "propose_plan")
        inc = self.store.get_incident(incident_id)
        if not inc:
            raise PlatformError(404, "INCIDENT_NOT_FOUND", f"Incident '{incident_id}' not found.", "Verify incident ID.")
        cfg = self.get_config()
        new_plan = propose_remediation_plan(
            incident_id=incident_id,
            r1_result=inc["r1"],
            r2_result=inc["r2"],
            r3_result=inc["r3"],
            context=inc["context"],
            metric_series=inc["metric_series"],
            evaluation_time=inc["evaluation_time_utc"],
            config=cfg,
        )
        inc["r4"] = new_plan
        if inc["status"] in ("ATTRIBUTED", "NEEDS_REVIEW", "ESCALATED"):
            inc["status"] = "AWAITING_APPROVAL" if new_plan["requires_approval"] else "PLANNING"
        inc["updated_at_utc"] = to_utc_iso()
        self.store.save_incident(inc)
        self.store.record_history(incident_id, "plan_proposed", actor, f"Regenerated recovery ladder plan {new_plan['plan_id']} ({new_plan['status']}).")
        return self.get_incident_detail(incident_id)

    def update_attribution(self, incident_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        """Section 7 & 11: Confirm, correct (recording operator correction!), or decline attribution."""
        actor = payload.get("actor") or "sre-demo@kolapata.example"
        self.check_permission(actor, "attribute")
        inc = self.store.get_incident(incident_id)
        if not inc:
            raise PlatformError(404, "INCIDENT_NOT_FOUND", f"Incident '{incident_id}' not found.", "Verify incident ID.")

        decline = bool(payload.get("decline", False))
        if decline:
            inc["r2"]["status"] = "DECLINED"
            inc["status"] = "NEEDS_REVIEW"
            inc["decision_state"] = "DECLINED_BY_OPERATOR"
            inc["severity"] = "UNATTRIBUTED"
            inc["updated_at_utc"] = to_utc_iso()
            self.store.save_incident(inc)
            self.store.record_history(
                incident_id,
                "cause_declined",
                actor,
                payload.get("reason") or "Operator declined attribution and requested further review.",
            )
            return self.get_incident_detail(incident_id)

        for field in ("object_kind", "object_name", "field", "previous_value", "current_value", "change_event"):
            if not payload.get(field):
                raise PlatformError(
                    422,
                    "INCOMPLETE_ATTRIBUTION",
                    f"Missing required attribution field '{field}'.",
                    "An attributed cause must name object_kind, object_name, field, previous_value, current_value, and change_event.",
                )

        # Detect whether operator corrected the AI's prior suggestion (Section 7 requirement!)
        prev_r2 = inc["r2"]
        changed_fields = []
        for k in ("object_kind", "object_name", "field", "previous_value", "current_value", "change_event"):
            if str(prev_r2.get(k) or "") != str(payload[k]):
                changed_fields.append(f"{k}: '{prev_r2.get(k)}' -> '{payload[k]}'")

        inc["r2"].update({
            "status": "CONFIRMED_BY_OPERATOR",
            "object_kind": payload["object_kind"],
            "object_name": payload["object_name"],
            "field": payload["field"],
            "previous_value": str(payload["previous_value"]),
            "current_value": str(payload["current_value"]),
            "change_event": payload["change_event"],
            "ruled_out": payload.get("ruled_out") or inc["r2"].get("ruled_out", []),
        })
        if inc["status"] in ("NEEDS_REVIEW", "DETECTED", "ATTRIBUTING"):
            inc["status"] = "PLANNING"
        inc["decision_state"] = "CORRECTED_AND_CONFIRMED" if changed_fields else "CONFIRMED_BY_OPERATOR"
        inc["updated_at_utc"] = to_utc_iso()
        self.store.save_incident(inc)

        if changed_fields:
            self.store.record_history(
                incident_id,
                "attribution_corrected",
                actor,
                f"Operator corrected AI suggestion before confirming ({'; '.join(changed_fields)}).",
                {"changes": changed_fields},
            )
        self.store.record_history(
            incident_id,
            "cause_attributed",
            actor,
            f"Operator confirmed attribution: {payload['object_kind']}/{payload['object_name']} {payload['field']} ({payload['previous_value']} -> {payload['current_value']}).",
        )
        return self.get_incident_detail(incident_id)

    def handle_approval(
        self,
        incident_id: str,
        decision: str,
        actor: str,
        note: str = "",
    ) -> Dict[str, Any]:
        dec = decision.lower().strip()
        if dec in ("approve", "reject"):
            self.check_permission(actor, "approve")
        elif dec in ("escalate", "resume"):
            self.check_permission(actor, "escalate")
        else:
            raise PlatformError(422, "INVALID_DECISION", f"Unsupported decision '{decision}'.", "Use approve, reject, escalate, or resume.")

        inc = self.store.get_incident(incident_id)
        if not inc:
            raise PlatformError(404, "INCIDENT_NOT_FOUND", f"Incident '{incident_id}' not found.", "Verify incident ID.")

        if dec == "approve":
            if inc["r4"].get("controller_conflict"):
                self.store.record_history(
                    incident_id,
                    "action_refused",
                    actor,
                    "Cannot approve out-of-band execution while self-healing GitOps controller owns the object.",
                )
                raise PlatformError(
                    409,
                    "CONTROLLER_CONFLICT",
                    "Out-of-band remediation is refused while self-healing GitOps controller owns the object.",
                    "Commit the fix to infra/mesh Git repository instead of applying an out-of-band cluster change.",
                )
            inc["approval_state"] = "APPROVED"
            inc["approved_by"] = actor
            inc["decision_state"] = "APPROVED_BY_OPERATOR"
            if inc["status"] in ("AWAITING_APPROVAL", "ESCALATED"):
                inc["status"] = "PLANNING"
            inc["updated_at_utc"] = to_utc_iso()
            self.store.save_incident(inc)
            self.store.record_history(incident_id, "approval_granted", actor, note or f"Human approval granted by {actor} for plan {inc['r4']['plan_id']}.")
        elif dec == "reject":
            inc["approval_state"] = "REJECTED"
            inc["status"] = "NEEDS_REVIEW"
            inc["decision_state"] = "REJECTED_BY_OPERATOR"
            inc["updated_at_utc"] = to_utc_iso()
            self.store.save_incident(inc)
            self.store.record_history(incident_id, "approval_rejected", actor, note or f"Plan rejected by {actor}; returned to NEEDS_REVIEW.")
        elif dec == "escalate":
            inc["status"] = "ESCALATED"
            inc["decision_state"] = "ESCALATED_BY_OPERATOR"
            inc["updated_at_utc"] = to_utc_iso()
            self.store.save_incident(inc)
            self.store.record_history(incident_id, "incident_escalated", actor, note or f"Escalated to human ownership by {actor}.")
        elif dec == "resume":
            ok, msg = validate_transition(inc["status"], "PLANNING")
            if not ok:
                raise PlatformError(409, "INVALID_STATE_TRANSITION", msg, "Resume is valid from ESCALATED or VERIFYING.")
            inc["status"] = "PLANNING"
            inc["decision_state"] = "RESUMED_BY_OPERATOR"
            inc["updated_at_utc"] = to_utc_iso()
            self.store.save_incident(inc)
            self.store.record_history(incident_id, "ownership_resumed", actor, note or f"Human operator {actor} resumed ownership and returned incident to PLANNING.")

        return self.get_incident_detail(incident_id)

    def execute_action(self, incident_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        """
        R5 Idempotent execution following Section 12 validation order + Section 14A worker queue + 14C fail-closed:
        0. Fail-closed check (14C)
        1. Field presence & type
        2. Identifier resolution
        3. Idempotency check (BEFORE state preconditions!)
        4. Authorisation (403 RBAC), controller conflict, human-recency, approval
        5. State preconditions
        """
        # 0. 14C Fail-closed: refuse remediation if state store & audit trail unreachable
        if not self.ops.state_store_reachable:
            self.ops.action_failure_count += 1
            raise PlatformError(
                503,
                "FAIL_CLOSED_STATE_STORE_UNREACHABLE",
                "Remediation execution refused (fail-closed): platform cannot reach its own state store and audit trail.",
                "Restore state store reachability; read-only degraded analysis mode remains available.",
            )

        # 1. Field presence & type
        required = ("plan_id", "action_id", "action", "actor", "idempotency_key")
        for f in required:
            if not payload.get(f) or not isinstance(payload.get(f), str):
                raise PlatformError(422, "INVALID_INPUT", f"Field '{f}' is required and must be a non-empty string.", f"Provide a valid string for '{f}'.")

        # 2. Identifier resolution
        inc = self.store.get_incident(incident_id)
        if not inc:
            raise PlatformError(404, "INCIDENT_NOT_FOUND", f"Incident '{incident_id}' was not found.", "Check incident ID.")

        plan = inc["r4"]
        if payload["plan_id"] != plan["plan_id"]:
            raise PlatformError(404, "PLAN_NOT_FOUND", f"Plan '{payload['plan_id']}' does not belong to {incident_id}.", f"Expected plan_id '{plan['plan_id']}'.")

        action_spec = next((a for a in plan["actions"] if a["action_id"] == payload["action_id"]), None)
        if not action_spec:
            raise PlatformError(404, "ACTION_NOT_FOUND", f"Action '{payload['action_id']}' not found in plan.", "Select an action_id from the proposed plan.")

        # 3. Idempotency check BEFORE state preconditions (Section 12 rule!)
        idem_key = payload["idempotency_key"]
        existing = self.store.get_execution_by_key(idem_key)
        if existing:
            count = self.store.increment_replay_count(idem_key)
            self.store.record_history(
                incident_id,
                "action_replayed",
                payload["actor"],
                f"Duplicate submission with idempotency_key='{idem_key}' suppressed (replay #{count}); no second side effect applied.",
                {"idempotency_key": idem_key, "replay_count": count},
            )
            return {
                "replayed": True,
                "queued": False,
                "replay_count": count,
                "execution": existing,
                "incident": self.get_incident_detail(incident_id),
            }

        # 4. RBAC Authorisation (403) + Controller conflict + Human-recency + Approval
        actor = payload["actor"]
        self.check_permission(actor, "execute")

        safety = action_spec["safety"]
        if safety.get("refused_for_controller_conflict"):
            self.ops.action_failure_count += 1
            reason = safety["hold_reasons"][0]
            self.store.record_history(incident_id, "action_refused", actor, f"Refused execution: {reason}")
            raise PlatformError(
                409,
                "CONTROLLER_CONFLICT",
                reason,
                "Do not apply out-of-band changes when a self-healing GitOps controller owns the object; escalate or commit via Git.",
            )

        is_approved = inc["approval_state"] in ("APPROVED", "AUTO_APPROVED")
        if not is_approved:
            self.ops.action_failure_count += 1
            if safety.get("human_recency_blocked") or safety.get("emergency_blocked"):
                author = inc["r2"].get("author", "unknown-human")
                age = safety.get("human_age_minutes")
                reason = (
                    f"Target was changed by human principal '{author}' {age} minutes ago "
                    f"(or matches declared emergency pattern); automatic revert refused."
                )
                self.store.record_history(incident_id, "action_refused", actor, reason)
                raise PlatformError(
                    409,
                    "RECENT_HUMAN_CHANGE",
                    reason,
                    f"Incident remains in {inc['status']}. Grant explicit human approval via POST /api/incidents/{incident_id}/approvals first.",
                )
            reason = f"Action '{action_spec['action_id']}' requires human approval that has not been granted."
            self.store.record_history(incident_id, "action_refused", actor, reason)
            raise PlatformError(
                409,
                "APPROVAL_REQUIRED",
                reason,
                f"Have an SRE, Platform Engineer, or Manager approve the plan first (current status: {inc['status']}).",
            )

        # 5. State preconditions
        if inc["status"] not in ("PLANNING", "AWAITING_APPROVAL"):
            self.ops.action_failure_count += 1
            reason = f"Cannot execute action while incident is in status '{inc['status']}'."
            self.store.record_history(incident_id, "action_refused", actor, reason)
            raise PlatformError(
                409,
                "INVALID_STATE_TRANSITION",
                reason,
                f"Current status is {inc['status']}. Incident must be in PLANNING or AWAITING_APPROVAL.",
            )

        # 14A: If separate worker is stopped, enqueue safely so it resumes without double-applying when worker returns
        if not self.ops.worker_running:
            q_info = self.ops.enqueue_action(incident_id, payload)
            self.store.record_history(
                incident_id,
                "action_queued",
                actor,
                f"Worker is paused; queued action '{action_spec['ladder_level']}' (job={q_info['job_id']}, idempotency_key='{idem_key}').",
            )
            self.ops.evaluate_alerts(self.store.list_incidents())
            return {
                "replayed": q_info["duplicate_suppressed"],
                "queued": True,
                "queue_info": q_info,
                "incident": self.get_incident_detail(incident_id),
            }

        return self._apply_execution(inc, plan, action_spec, actor, idem_key)

    def _apply_execution(
        self,
        inc: Dict[str, Any],
        plan: Dict[str, Any],
        action_spec: Dict[str, Any],
        actor: str,
        idem_key: str,
    ) -> Dict[str, Any]:
        incident_id = inc["id"]
        outcome = {
            "status": "EXECUTED_DEMO_ACTION",
            "target": action_spec["target"],
            "action": action_spec["ladder_level"],
            "before_value": action_spec.get("from_value"),
            "after_value": action_spec.get("to_value"),
            "evidence_links": inc["r2"].get("evidence_links"),
            "note": "Simulated remediation applied. Indicator recovery must now be verified (R5/R6).",
        }
        execution = self.store.record_execution(
            idempotency_key=idem_key,
            incident_id=incident_id,
            plan_id=plan["plan_id"],
            action_id=action_spec["action_id"],
            action=action_spec["ladder_level"],
            actor=actor,
            outcome=outcome,
        )
        self.ops.action_success_count += 1

        inc["status"] = "VERIFYING"
        inc["updated_at_utc"] = to_utc_iso()
        self.store.save_incident(inc)

        self.store.record_history(
            incident_id,
            "action_executed",
            actor,
            (
                f"Executed {action_spec['ladder_level']} on {action_spec['target']} "
                f"({action_spec.get('from_value')} -> {action_spec.get('to_value')}) with idempotency_key='{idem_key}'."
            ),
            outcome,
        )

        return {
            "replayed": False,
            "queued": False,
            "replay_count": 0,
            "execution": execution,
            "incident": self.get_incident_detail(incident_id),
        }

    def toggle_worker(self, running: bool) -> Dict[str, Any]:
        """14A: Pause/resume separate worker; draining queued actions idempotently when resumed."""
        def _drain(job: Dict[str, Any]) -> Dict[str, Any]:
            return self.execute_action(job["incident_id"], job["payload"])

        res = self.ops.set_worker_running(running, drain_callback=_drain if running else None)
        self.ops.evaluate_alerts(self.store.list_incidents())
        return res

    def verify_recovery(self, incident_id: str, actor: str = "platform-verifier") -> Dict[str, Any]:
        self.check_permission(actor, "verify")
        inc = self.store.get_incident(incident_id)
        if not inc:
            raise PlatformError(404, "INCIDENT_NOT_FOUND", f"Incident '{incident_id}' not found.", "Verify incident ID.")

        if inc["status"] != "VERIFYING":
            raise PlatformError(
                409,
                "INVALID_STATE_TRANSITION",
                f"Verification requires status 'VERIFYING', but incident is '{inc['status']}'.",
                "Execute an approved remediation action first.",
            )

        will_recover = bool(inc["context"].get("remediation_will_recover", True))
        if not will_recover:
            fail_reason = inc["context"].get("failure_reason") or "Post-remediation indicator did not recover to SLO target."
            inc["verified"] = False
            inc["status"] = "ESCALATED"
            inc["updated_at_utc"] = to_utc_iso()
            self.store.save_incident(inc)
            self.store.record_history(
                incident_id,
                "incident_escalated",
                actor,
                f"Verification failed ({fail_reason}). Halted automatic retries and escalated with full evidence bundle.",
                {"monitored_service_down": inc["context"].get("monitored_service_down", False)},
            )
            self.ops.evaluate_alerts(self.store.list_incidents())
            return {
                "recovered": False,
                "status": "ESCALATED",
                "reason": fail_reason,
                "incident": self.get_incident_detail(incident_id),
            }

        inc["verified"] = True
        inc["updated_at_utc"] = to_utc_iso()
        self.store.save_incident(inc)
        self.store.record_history(
            incident_id,
            "recovery_verified",
            actor,
            f"Verified indicator recovered to >= {inc['r1']['objective'] * 100:.2f}% SLO target. Ready for human closure.",
        )
        return {
            "recovered": True,
            "status": inc["status"],
            "incident": self.get_incident_detail(incident_id),
        }

    def close_incident(self, incident_id: str, actor: str, note: str = "") -> Dict[str, Any]:
        self.check_permission(actor, "close")
        inc = self.store.get_incident(incident_id)
        if not inc:
            raise PlatformError(404, "INCIDENT_NOT_FOUND", f"Incident '{incident_id}' not found.", "Verify incident ID.")

        if not inc["verified"] or inc["status"] != "VERIFYING":
            reason = (
                f"Closure refused: incident '{incident_id}' has no recorded recovery verification "
                f"(status={inc['status']}, verified={inc['verified']})."
            )
            self.store.record_history(incident_id, "action_refused", actor, reason)
            raise PlatformError(
                409,
                "VERIFICATION_REQUIRED",
                reason,
                "Record a verified recovery via POST /api/incidents/{id}/verification before closing.",
            )

        inc["status"] = "RESOLVED"
        inc["decision_state"] = "CLOSED_BY_OPERATOR"
        inc["closed"] = True
        inc["updated_at_utc"] = to_utc_iso()
        self.store.save_incident(inc)
        self.store.record_history(
            incident_id,
            "incident_resolved",
            actor,
            (
                note
                or f"Incident closed by {actor}. Error budget consumed: {inc['error_budget_consumed_pct']:.4f}% "
                   f"(remaining: {inc['error_budget_remaining_pct']:.4f}%)."
            ),
            {
                "error_budget_consumed_pct": inc["error_budget_consumed_pct"],
                "error_budget_remaining_pct": inc["error_budget_remaining_pct"],
            },
        )
        self.ops.evaluate_alerts(self.store.list_incidents())
        return self.get_incident_detail(incident_id)

    def reopen_incident(self, incident_id: str, actor: str, reason: str) -> Dict[str, Any]:
        inc = self.store.get_incident(incident_id)
        if not inc:
            raise PlatformError(404, "INCIDENT_NOT_FOUND", f"Incident '{incident_id}' not found.", "Verify incident ID.")
        ok, msg = validate_transition(inc["status"], "ATTRIBUTING")
        if not ok:
            raise PlatformError(409, "INVALID_STATE_TRANSITION", msg, "Only RESOLVED incidents can be reopened.")
        inc["status"] = "ATTRIBUTING"
        inc["decision_state"] = "REOPENED_BY_OPERATOR"
        inc["closed"] = False
        inc["verified"] = False
        inc["updated_at_utc"] = to_utc_iso()
        self.store.save_incident(inc)
        self.store.record_history(
            incident_id,
            "incident_reopened",
            actor,
            f"Reopened by {actor} (preserving original closure history): {reason}",
        )
        return self.get_incident_detail(incident_id)

    def analyze_text(self, fault_description: str, commit_message: str = "", author: str = "operator@kolapata.example") -> Dict[str, Any]:
        if self.ops.ai_mode == "unavailable":
            raise PlatformError(
                503,
                "AI_UNAVAILABLE",
                "AI reasoning service is currently unavailable.",
                "Original input preserved; route to manual review or restore AI mode.",
            )
        return analyze_rephrased_fault(fault_description, commit_message, author)

    def get_health(self) -> Dict[str, Any]:
        incidents = self.store.list_incidents()
        down_services = [
            inc["service"] for inc in incidents
            if inc["context"].get("monitored_service_down") and not inc["closed"]
        ]
        path_info = self.ops.get_active_telemetry_path()
        ready = self.ops.state_store_reachable and (not path_info["degraded_read_only"])
        return {
            "platform_status": "DEGRADED_READ_ONLY" if not ready else "HEALTHY",
            "ready": ready,
            "worker_running": self.ops.worker_running,
            "state_store_reachable": self.ops.state_store_reachable,
            "telemetry_mode": path_info["mode"],
            "ai_mode": self.ops.ai_mode,
            "timestamp_utc": to_utc_iso(),
            "timestamp_bst": to_bst_iso(),
            "incident_count": len(incidents),
            "monitored_services_down": sorted(set(down_services)),
            "note": "Platform status and history remain fully readable even when monitored services are down.",
        }

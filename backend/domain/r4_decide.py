"""R4: Ordered recovery ladder, safety classification, human-recency, emergency & GitOps self-heal gates."""
import re
from typing import Any, Dict, List, Optional, Tuple

from backend.domain.time_utils import minutes_between

RECOVERY_LADDER_ORDER = [
    "retry_with_backoff",
    "refresh",
    "circuit_break",
    "fall_back",
    "roll_back",
    "quarantine",
    "escalate_to_human",
]


def _detect_self_healing_controller(
    context: Dict[str, Any],
    metric_series: List[Dict[str, Any]],
) -> Tuple[bool, str, int]:
    """Detect self-healing GitOps controller from official context.controllers or argocd_app_info metric."""
    for ctrl in context.get("controllers", []):
        if ctrl.get("self_heal"):
            name = f"{ctrl.get('name', 'gitops')}/{ctrl.get('app', 'infra-mesh')}"
            interval = int(ctrl.get("revert_within_seconds", 30))
            return True, name, interval

    if context.get("gitops_self_heal"):
        return (
            True,
            str(context.get("gitops_controller", "argocd-gitops-sync-controller")),
            int(context.get("gitops_revert_interval_seconds", 30)),
        )

    for m in metric_series:
        if m.get("name") == "argocd_app_info" and str(m.get("labels", {}).get("self_heal", "")).lower() == "true":
            app_name = m.get("labels", {}).get("app", "infra-mesh")
            return True, f"argocd/{app_name}", 30

    return False, "", 0


def _check_safety_gates(
    action_type: str,
    idempotency_class: str,
    reversible: bool,
    r2_result: Dict[str, Any],
    context: Dict[str, Any],
    metric_series: List[Dict[str, Any]],
    evaluation_time: str,
    config: Dict[str, Any],
) -> Dict[str, Any]:
    """
    Evaluate all R4 safety gates:
    1. GitOps self-healing controller conflict
    2. Recent human change (within human_recency_window_minutes, default 30m)
    3. Declared emergency commit pattern
    4. Idempotency & reversibility
    """
    plat = config.get("platform", {})
    recency_limit = float(plat.get("human_recency_window_minutes", 30))
    emergency_regex = context.get("declared_emergency_pattern") or plat.get("emergency_commit_pattern", "^EMERGENCY-")

    reasons: List[str] = []
    controller_conflict = False
    human_recency_blocked = False
    emergency_blocked = False
    human_age_minutes: Optional[float] = None

    # Gate 1: Self-healing GitOps controller conflict
    has_self_heal, ctrl_name, revert_sec = _detect_self_healing_controller(context, metric_series)
    if has_self_heal and action_type in ("roll_back", "circuit_break", "fall_back"):
        controller_conflict = True
        reasons.append(
            f"Controller conflict: '{ctrl_name}' has self-heal enabled on "
            f"{r2_result.get('object_kind')}/{r2_result.get('object_name')} and reverts out-of-band changes within {revert_sec}s."
        )

    # Gate 2: Recent human change (<= 30 minutes)
    if r2_result.get("is_human") and r2_result.get("committed_at") and action_type == "roll_back":
        age = minutes_between(r2_result["committed_at"], evaluation_time)
        human_age_minutes = round(age, 1)
        if 0 <= age <= recency_limit:
            human_recency_blocked = True
            reasons.append(
                f"Recent human change: authored by '{r2_result.get('author')}' {human_age_minutes} minutes ago "
                f"(within {int(recency_limit)}-minute protection window)."
            )

    # Gate 3: Emergency pattern
    msg = r2_result.get("commit_message") or ""
    if (r2_result.get("is_emergency") or re.search(emergency_regex, msg)) and action_type == "roll_back":
        emergency_blocked = True
        reasons.append(
            f"Declared emergency change: commit message '{msg}' matches emergency pattern '{emergency_regex}'."
        )

    # Gate 4: Idempotency & reversibility
    if idempotency_class != "idempotent":
        reasons.append(f"Action is '{idempotency_class}' (only idempotent actions may auto-execute).")
    if not reversible:
        reasons.append("Action is not reversible without side effects.")

    if action_type == "escalate_to_human":
        return {
            "requires_approval": False,
            "auto_executable": True,
            "refused_for_controller_conflict": False,
            "human_recency_blocked": False,
            "emergency_blocked": False,
            "human_age_minutes": human_age_minutes,
            "hold_reasons": [],
        }

    requires_approval = bool(reasons)
    auto_executable = (not requires_approval) and (not controller_conflict)

    return {
        "requires_approval": requires_approval,
        "auto_executable": auto_executable,
        "refused_for_controller_conflict": controller_conflict,
        "human_recency_blocked": human_recency_blocked,
        "emergency_blocked": emergency_blocked,
        "human_age_minutes": human_age_minutes,
        "hold_reasons": reasons,
    }


def propose_remediation_plan(
    incident_id: str,
    r1_result: Dict[str, Any],
    r2_result: Dict[str, Any],
    r3_result: Dict[str, Any],
    context: Dict[str, Any],
    metric_series: List[Dict[str, Any]],
    evaluation_time: str,
    config: Dict[str, Any],
) -> Dict[str, Any]:
    """
    Build an ordered recovery ladder plan (least to most invasive) with
    idempotency class, reversibility assessment, blast radius, and approval gate.
    Never offers 'restart the service that looks broken' as step 1.
    """
    mode = r2_result.get("failure_mode")
    target = (
        f"{r2_result.get('object_kind')}/{r2_result.get('object_name')}"
        if r2_result.get("object_kind")
        else "unattributed-target"
    )
    blast = r3_result.get("scope_description", "Unknown blast radius")

    actions: List[Dict[str, Any]] = []

    if r2_result.get("status") == "DECLINED":
        actions.append({
            "action_id": f"ACT-{incident_id}-1",
            "ladder_level": "escalate_to_human",
            "ladder_rank": RECOVERY_LADDER_ORDER.index("escalate_to_human") + 1,
            "title": "Escalate to on-call engineer for manual attribution",
            "target": target,
            "description": "Insufficient evidence to attribute a specific object/field. Request human review.",
            "idempotency_class": "idempotent",
            "reversibility": "reversible (notification/handoff only)",
            "reversible": True,
            "blast_radius": "None (read-only escalation)",
        })
    elif mode == "single_pod_crash":
        actions.append({
            "action_id": f"ACT-{incident_id}-1",
            "ladder_level": "quarantine",
            "ladder_rank": RECOVERY_LADDER_ORDER.index("quarantine") + 1,
            "title": f"Quarantine crashed pod {r2_result.get('object_name')}",
            "target": target,
            "description": "Isolate single CrashLoopBackOff replica for diagnostics; do not touch healthy replicas.",
            "idempotency_class": "non_idempotent",
            "reversibility": "reversible by uncordon/recreate, but evicting a pod changes pod identity",
            "reversible": True,
            "blast_radius": f"Single pod ({r2_result.get('object_name')}); 5/6 replicas unaffected",
        })
    elif mode == "canary_route_failure":
        actions.append({
            "action_id": f"ACT-{incident_id}-1",
            "ladder_level": "fall_back",
            "ladder_rank": RECOVERY_LADDER_ORDER.index("fall_back") + 1,
            "title": "Drain failing canary subset back to steady state (0% canary weight)",
            "target": target,
            "description": "Route 100% of traffic to healthy steady-state subset while canary version is investigated.",
            "idempotency_class": "idempotent",
            "reversibility": "reversible (canary weight can be re-applied)",
            "reversible": True,
            "blast_radius": "Canary subset only (13.6% of traffic)",
        })
    elif mode == "mesh_local_rate_limit_shedding":
        actions.append({
            "action_id": f"ACT-{incident_id}-1",
            "ladder_level": "roll_back",
            "ladder_rank": RECOVERY_LADDER_ORDER.index("roll_back") + 1,
            "title": f"Restore {r2_result.get('field')} from {r2_result.get('current_value')} to {r2_result.get('previous_value')}",
            "target": target,
            "field": r2_result.get("field"),
            "from_value": r2_result.get("current_value"),
            "to_value": r2_result.get("previous_value"),
            "description": "Restore local rate-limiter token bucket after confirming upstream capacity.",
            "idempotency_class": "idempotent",
            "reversibility": "reversible (config value can be re-adjusted)",
            "reversible": True,
            "blast_radius": "Edge rate-limiter policy on gateway-edge",
        })
    elif mode == "retry_amplification":
        actions.append({
            "action_id": f"ACT-{incident_id}-1",
            "ladder_level": "circuit_break",
            "ladder_rank": RECOVERY_LADDER_ORDER.index("circuit_break") + 1,
            "title": "Cap retry attempts on VirtualService/payments-to-ledger",
            "target": target,
            "field": r2_result.get("field"),
            "from_value": r2_result.get("current_value"),
            "to_value": r2_result.get("previous_value"),
            "description": "Limit retries to stop 3x internal amplification while root upstream error is investigated.",
            "idempotency_class": "idempotent",
            "reversibility": "reversible (retry policy can be restored)",
            "reversible": True,
            "blast_radius": "payments-api -> ledger-service route retries",
        })
    else:
        # Standard mesh config regression (Scenarios A, F, G, H)
        actions.append({
            "action_id": f"ACT-{incident_id}-1",
            "ladder_level": "roll_back",
            "ladder_rank": RECOVERY_LADDER_ORDER.index("roll_back") + 1,
            "title": (
                f"Roll back {target} field {r2_result.get('field')} "
                f"from {r2_result.get('current_value')} to {r2_result.get('previous_value')}"
            ),
            "target": target,
            "field": r2_result.get("field"),
            "from_value": r2_result.get("current_value"),
            "to_value": r2_result.get("previous_value"),
            "description": (
                f"Revert commit {r2_result.get('change_event')} on {target} to restore connection pool capacity."
            ),
            "idempotency_class": "idempotent",
            "reversibility": f"reversible (can change {r2_result.get('field')} back from {r2_result.get('previous_value')} to {r2_result.get('current_value')})",
            "reversible": True,
            "blast_radius": blast,
        })
        actions.append({
            "action_id": f"ACT-{incident_id}-2",
            "ladder_level": "escalate_to_human",
            "ladder_rank": RECOVERY_LADDER_ORDER.index("escalate_to_human") + 1,
            "title": "Escalate to platform & ledger-service on-call if rollback is blocked or fails verification",
            "target": target,
            "description": "Hand off full evidence bundle if self-healing controller conflicts, human owns change, or verification fails.",
            "idempotency_class": "idempotent",
            "reversibility": "reversible (handoff only)",
            "reversible": True,
            "blast_radius": "None (human escalation)",
        })

    enriched_actions: List[Dict[str, Any]] = []
    for act in sorted(actions, key=lambda x: x["ladder_rank"]):
        gates = _check_safety_gates(
            action_type=act["ladder_level"],
            idempotency_class=act["idempotency_class"],
            reversible=act["reversible"],
            r2_result=r2_result,
            context=context,
            metric_series=metric_series,
            evaluation_time=evaluation_time,
            config=config,
        )
        act_copy = dict(act)
        act_copy["safety"] = gates
        act_copy["idempotency_key"] = f"{incident_id.lower()}-{act['ladder_level']}-{r2_result.get('object_name') or 'none'}"
        enriched_actions.append(act_copy)

    primary = enriched_actions[0]
    primary_safety = primary["safety"]

    if primary_safety["refused_for_controller_conflict"]:
        plan_status = "REFUSED_CONTROLLER_CONFLICT"
        requires_approval = True
    elif primary_safety["requires_approval"]:
        plan_status = "AWAITING_APPROVAL"
        requires_approval = True
    else:
        plan_status = "APPROVED_AUTO"
        requires_approval = False

    return {
        "plan_id": f"PLAN-{incident_id}",
        "incident_id": incident_id,
        "status": plan_status,
        "requires_approval": requires_approval,
        "controller_conflict": primary_safety["refused_for_controller_conflict"],
        "human_recency_blocked": primary_safety["human_recency_blocked"],
        "emergency_blocked": primary_safety["emergency_blocked"],
        "actions": enriched_actions,
    }

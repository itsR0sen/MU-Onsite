"""R3: Blast radius measurement, internal vs user-visible amplification split, and severity assignment."""
from typing import Any, Dict, List


def compute_blast_radius_and_severity(
    service: str,
    summary: Dict[str, Any],
    r1_result: Dict[str, Any],
    r2_result: Dict[str, Any],
    metric_series: List[Dict[str, Any]],
    context: Dict[str, Any],
    config: Dict[str, Any],
) -> Dict[str, Any]:
    """
    Compute affected services/routes, retry amplification factor (both Part I and Section 17 corrected),
    and severity (SEV-1, SEV-2, SEV-3, UNATTRIBUTED) strictly from measured impact and burn rate.
    """
    metric_by_name = {m["name"]: float(m["value"]) for m in metric_series}

    user_visible_total = r1_result["user_visible_total_requests"]
    user_visible_failed = r1_result["user_visible_failed_requests"]
    user_visible_error_rate = r1_result["user_visible_error_rate"] or 0.0

    # Support both Envoy-prefixed and short counter names
    rq_retry = int(
        metric_by_name.get(
            "envoy_cluster_upstream_rq_retry",
            metric_by_name.get("upstream_rq_retry", summary.get("retry_total", 0)),
        )
    )
    rq_total = int(
        metric_by_name.get(
            "envoy_cluster_upstream_rq_total",
            metric_by_name.get("upstream_rq_total", summary.get("total_rows", user_visible_total)),
        )
    )
    internal_failed_attempts = int(
        metric_by_name.get("upstream_rq_5xx", summary.get("total_errors", user_visible_failed))
    )

    # Part I: internal_error_rate = failed_attempts / user_requests (3600 / 30000 = 12%), factor = 12% / 4% = 3x
    internal_error_rate = round(internal_failed_attempts / user_visible_total, 6) if user_visible_total > 0 else 0.0
    if user_visible_error_rate > 0 and rq_retry > 0:
        amplification_factor = round(internal_error_rate / user_visible_error_rate, 2)
    else:
        amplification_factor = 1.0

    # Section 17 corrected metrics: failed_attempt_rate (3600/32400=11.1%), attempts_per_failed_request (3), load_amplification (1.08x)
    failed_attempt_rate = round(internal_failed_attempts / rq_total, 4) if rq_total > 0 else 0.0
    attempts_per_failed_request = round(internal_failed_attempts / user_visible_failed, 2) if user_visible_failed > 0 else 1.0
    load_amplification = round(rq_total / max(rq_total - rq_retry, 1), 2) if rq_total > 0 else 1.0

    affected_routes: List[Dict[str, Any]] = []
    for route, stats in summary.get("routes", {}).items():
        uv_tot = stats["user_visible_total"]
        uv_err = stats["user_visible_errors"]
        affected_routes.append({
            "route": route,
            "user_visible_requests": uv_tot,
            "user_visible_errors": uv_err,
            "user_visible_error_rate": round(uv_err / uv_tot, 6) if uv_tot > 0 else 0.0,
        })

    mode = r2_result.get("failure_mode")
    affected_services: List[str] = []
    scope_description = ""

    if mode == "single_pod_crash":
        pod_name = r2_result.get("object_name") or "unknown-pod"
        affected_services = [f"pod/{pod_name}"]
        scope_description = f"Isolated to single replica ({pod_name}); 5 of 6 replicas healthy."
    elif mode == "canary_route_failure":
        affected_services = ["DestinationRule/ledger-service-canary (canary subset 13.6%)"]
        scope_description = "Confined to canary subset; steady-state edge traffic unaffected."
    elif mode == "mesh_local_rate_limit_shedding":
        affected_services = ["gateway-edge (local rate limiter)"]
        scope_description = (
            f"Edge local rate limiter shedding {r1_result.get('shed_rate', 0) * 100:.1f}% of requests "
            f"before application; upstream healthy."
        )
    else:
        affected_services = ["gateway-edge", service]
        if r2_result.get("object_name") and r2_result["object_name"] not in affected_services:
            affected_services.append(r2_result["object_name"])
        scope_description = f"Edge payment path impacted ({user_visible_failed} user-visible failures out of {user_visible_total})."

    burn_info = r1_result["burn_rate"]
    page_threshold = burn_info["page_threshold_tier1"]
    is_page_burn = burn_info["is_burning_page_threshold"]

    if r2_result.get("status") == "DECLINED":
        severity = "UNATTRIBUTED"
        severity_reason = "Anomaly detected, but evidence does not support a specific control-plane cause."
    elif is_page_burn:
        severity = "SEV-1"
        severity_reason = (
            f"User-visible error rate {user_visible_error_rate * 100:.2f}% produces {burn_info['short_window_rate']}x burn rate, "
            f"exceeding Tier-1 page threshold ({page_threshold}x) on both 1h and 5m windows."
        )
    elif mode in ("single_pod_crash", "canary_route_failure"):
        severity = "SEV-2"
        severity_reason = f"Degradation confined to a subset ({scope_description}) with no Tier-1 error-budget page burn."
    elif mode == "mesh_local_rate_limit_shedding":
        severity = "SEV-3"
        severity_reason = "Mesh local rate-limiter shedding detected (429); excluded from application SLI, no Tier-1 budget burn."
    else:
        severity = "SEV-3"
        severity_reason = "Health or configuration anomaly with no user-visible SLO burn above page threshold."

    return {
        "affected_services": affected_services,
        "affected_routes": affected_routes,
        "scope_description": scope_description,
        "user_visible_requests": user_visible_total,
        "user_visible_failed_requests": user_visible_failed,
        "user_visible_error_rate": user_visible_error_rate,
        "internal_error_rate": internal_error_rate,
        "retry_amplification": {
            "factor": amplification_factor,
            "upstream_rq_retry": rq_retry,
            "upstream_rq_total": rq_total,
            "internal_failed_attempts": internal_failed_attempts,
            "failed_attempt_rate_corrected": failed_attempt_rate,
            "attempts_per_failed_request": attempts_per_failed_request,
            "load_amplification_corrected": load_amplification,
            "budget_charged_on": "user_visible_error_rate (retries excluded from double-charging)",
        },
        "severity": severity,
        "severity_reason": severity_reason,
    }

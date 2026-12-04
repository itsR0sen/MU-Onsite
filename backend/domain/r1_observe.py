"""R1: Honest SLI computation, configurable exclusions, dual-path metrics, and multi-window burn-rate ladder."""
from typing import Any, Dict, List, Optional


def _safe_div(num: float, den: float) -> float:
    return num / den if den > 0 else 0.0


def summarize_request_rows(request_observations: Dict[str, Any]) -> Dict[str, Any]:
    """
    Aggregate raw columnar request observations in a single pass so stored
    aggregates allow instant R1 recomputation when SLO/exclusion config changes.
    """
    columns: List[str] = request_observations.get("columns", [])
    rows: List[List[Any]] = request_observations.get("rows", [])

    col_idx = {name: i for i, name in enumerate(columns)}
    i_route = col_idx.get("route", 1)
    i_service = col_idx.get("service", 2)
    i_outcome = col_idx.get("outcome", 3)
    i_attempt = col_idx.get("attempt_number", 4)
    i_canary = col_idx.get("is_canary", 5)
    i_mesh_rej = col_idx.get("mesh_rejected", 6)

    total_rows = len(rows)
    total_errors = 0

    canary_total = 0
    canary_errors = 0

    mesh_rej_total = 0
    mesh_rej_errors = 0

    retry_total = 0
    retry_errors = 0

    # Bitmask: bit0=is_canary, bit1=mesh_rejected, bit2=is_retry
    bucket_total = [0] * 8
    bucket_error = [0] * 8

    routes_seen: Dict[str, Dict[str, int]] = {}
    services_seen: Dict[str, int] = {}

    for r in rows:
        is_err = r[i_outcome] == "error"
        is_canary = bool(r[i_canary])
        is_mesh_rej = bool(r[i_mesh_rej])
        is_retry = int(r[i_attempt]) > 1
        route = str(r[i_route])
        svc = str(r[i_service])

        if is_err:
            total_errors += 1
        if is_canary:
            canary_total += 1
            if is_err:
                canary_errors += 1
        if is_mesh_rej:
            mesh_rej_total += 1
            if is_err:
                mesh_rej_errors += 1
        if is_retry:
            retry_total += 1
            if is_err:
                retry_errors += 1

        mask = (1 if is_canary else 0) | (2 if is_mesh_rej else 0) | (4 if is_retry else 0)
        bucket_total[mask] += 1
        if is_err:
            bucket_error[mask] += 1

        if route not in routes_seen:
            routes_seen[route] = {"total": 0, "errors": 0, "user_visible_total": 0, "user_visible_errors": 0}
        routes_seen[route]["total"] += 1
        if is_err:
            routes_seen[route]["errors"] += 1
        if not is_canary and not is_mesh_rej and not is_retry:
            routes_seen[route]["user_visible_total"] += 1
            if is_err:
                routes_seen[route]["user_visible_errors"] += 1

        services_seen[svc] = services_seen.get(svc, 0) + 1

    return {
        "total_rows": total_rows,
        "total_errors": total_errors,
        "canary_total": canary_total,
        "canary_errors": canary_errors,
        "mesh_rejected_total": mesh_rej_total,
        "mesh_rejected_errors": mesh_rej_errors,
        "retry_total": retry_total,
        "retry_errors": retry_errors,
        "bucket_total": bucket_total,
        "bucket_error": bucket_error,
        "routes": routes_seen,
        "services": services_seen,
    }


def _eval_from_buckets(
    bucket_total: List[int],
    bucket_error: List[int],
    excl_canary: bool,
    excl_mesh: bool,
    excl_retry: bool,
) -> Dict[str, Any]:
    kept_total = 0
    kept_errors = 0
    for mask in range(8):
        if excl_canary and (mask & 1):
            continue
        if excl_mesh and (mask & 2):
            continue
        if excl_retry and (mask & 4):
            continue
        kept_total += bucket_total[mask]
        kept_errors += bucket_error[mask]
    error_rate = _safe_div(kept_errors, kept_total)
    sli = 1.0 - error_rate if kept_total > 0 else 1.0
    return {
        "total_requests": kept_total,
        "failed_requests": kept_errors,
        "successful_requests": kept_total - kept_errors,
        "error_rate": round(error_rate, 6),
        "sli": round(sli, 6),
    }


def compute_metric_path_sli(
    metric_series: List[Dict[str, Any]],
    exclusions: Dict[str, bool],
) -> Dict[str, Any]:
    """
    Independent second route (Appendix A.3): compute SLI directly from labelled metric_series.
    Supports both official Envoy-prefixed names and short names.
    """
    stable_total = None
    stable_err = None
    all_total = None
    all_err = 0.0
    err_429 = 0.0
    err_503 = 0.0
    canary_total = 0.0
    canary_err = 0.0
    rq_retry = 0.0
    rq_total = None

    for m in metric_series:
        name = m.get("name", "")
        labels = m.get("labels", {})
        val = float(m.get("value", 0))
        rollout = labels.get("rollout")
        status = str(labels.get("status", ""))

        if name == "http_requests_total":
            if rollout == "stable":
                stable_total = val
            elif rollout == "canary":
                canary_total = val
            else:
                all_total = val
        elif name == "http_requests_errors_total":
            if rollout == "stable":
                stable_err = val
            elif rollout == "canary":
                canary_err = val
            elif status == "429":
                err_429 = val
            elif status == "503":
                err_503 = val
            else:
                all_err += val
        elif name in ("envoy_http_local_rate_limited", "envoy_http_local_rate_limit_enforced"):
            err_429 = max(err_429, val)
        elif name in ("envoy_cluster_upstream_rq_retry", "upstream_rq_retry"):
            rq_retry = val
        elif name in ("envoy_cluster_upstream_rq_total", "upstream_rq_total"):
            rq_total = val

    if exclusions.get("exclude_canary", True) and stable_total is not None and stable_err is not None:
        total = stable_total
        errors = stable_err
    else:
        total = all_total if all_total is not None else (stable_total or 0.0) + canary_total
        if err_429 > 0 or err_503 > 0:
            if exclusions.get("exclude_mesh_rejected", True):
                total = max(total - err_429, 0.0)
                errors = err_503
            else:
                errors = err_429 + err_503
        else:
            errors = all_err if all_err > 0 else (stable_err or 0.0) + canary_err

    error_rate = _safe_div(errors, total)
    return {
        "source": "metric_series",
        "total_requests": int(total),
        "failed_requests": int(errors),
        "error_rate": round(error_rate, 6),
        "sli": round(1.0 - error_rate, 6) if total > 0 else 1.0,
        "upstream_rq_retry": int(rq_retry),
        "upstream_rq_total": int(rq_total) if rq_total is not None else int(total),
    }


def compute_r1_observation(
    service: str,
    summary: Dict[str, Any],
    metric_series: List[Dict[str, Any]],
    config: Dict[str, Any],
    window_minutes: int = 5,
    reading_mode: str = "part1",
) -> Dict[str, Any]:
    """
    Compute full R1 Observe output from stored summary + live config.
    Can be re-executed anytime SLO objective, window, or exclusions change.
    """
    edge_path = set(config.get("edge_request_path", []))
    on_edge = service in edge_path

    slo_defaults = config.get("slo_defaults", {})
    svc_override = config.get("service_slos", {}).get(service, {})

    objective = float(svc_override.get("objective", slo_defaults.get("objective", 0.999)))
    window_days = int(svc_override.get("window_days", slo_defaults.get("window_days", 30)))
    exclusions = dict(slo_defaults.get("exclusions", {
        "exclude_canary": True,
        "exclude_mesh_rejected": True,
        "exclude_retries": True,
    }))
    if "exclusions" in svc_override:
        exclusions.update(svc_override["exclusions"])

    ladder = slo_defaults.get("burn_rate_ladder", [])
    rps = float(config.get("platform", {}).get("default_request_rate_rps", 100))

    bucket_total = summary["bucket_total"]
    bucket_error = summary["bucket_error"]

    excl_canary = bool(exclusions.get("exclude_canary", True))
    excl_mesh = bool(exclusions.get("exclude_mesh_rejected", True))
    excl_retry = bool(exclusions.get("exclude_retries", True))

    main_eval = _eval_from_buckets(bucket_total, bucket_error, excl_canary, excl_mesh, excl_retry)
    raw_eval = _eval_from_buckets(bucket_total, bucket_error, False, False, False)

    without_canary = _eval_from_buckets(bucket_total, bucket_error, False, excl_mesh, excl_retry)
    without_mesh = _eval_from_buckets(bucket_total, bucket_error, excl_canary, False, excl_retry)
    without_retries = _eval_from_buckets(bucket_total, bucket_error, excl_canary, excl_mesh, False)

    exclusions_report = [
        {
            "rule": "exclude_canary",
            "label": "Active canary route traffic",
            "enabled": excl_canary,
            "removed_requests": summary["canary_total"] if excl_canary else 0,
            "removed_errors": summary["canary_errors"] if excl_canary else 0,
            "indicator_without_exclusion": without_canary["sli"],
            "error_rate_without_exclusion": without_canary["error_rate"],
        },
        {
            "rule": "exclude_mesh_rejected",
            "label": "Mesh local rate-limiter rejections (429)",
            "enabled": excl_mesh,
            "removed_requests": summary["mesh_rejected_total"] if excl_mesh else 0,
            "removed_errors": summary["mesh_rejected_errors"] if excl_mesh else 0,
            "indicator_without_exclusion": without_mesh["sli"],
            "error_rate_without_exclusion": without_mesh["error_rate"],
        },
        {
            "rule": "exclude_retries",
            "label": "Retried attempts of already-failed requests",
            "enabled": excl_retry,
            "removed_requests": summary["retry_total"] if excl_retry else 0,
            "removed_errors": summary["retry_errors"] if excl_retry else 0,
            "indicator_without_exclusion": without_retries["sli"],
            "error_rate_without_exclusion": without_retries["error_rate"],
        },
    ]

    # Section 17 supplemental transparency metrics (canary health + shed rate)
    shed_rate = round(_safe_div(summary["mesh_rejected_total"], summary["total_rows"]), 6)
    canary_failure_rate = round(_safe_div(summary["canary_errors"], summary["canary_total"]), 6) if summary["canary_total"] > 0 else 0.0

    # Error budget & burn-rate arithmetic (Appendix C)
    permitted_error_rate = max(1.0 - objective, 1e-9)
    total_window_requests = rps * 86400 * window_days
    budget_total_failures = total_window_requests * permitted_error_rate
    budget_consumed_failures = main_eval["failed_requests"]
    budget_consumed_pct = min(_safe_div(budget_consumed_failures, budget_total_failures) * 100.0, 100.0)
    budget_remaining_pct = max(100.0 - budget_consumed_pct, 0.0)

    observed_error_rate = main_eval["error_rate"]
    short_window_burn_rate = round(_safe_div(observed_error_rate, permitted_error_rate), 2)
    long_window_burn_rate = short_window_burn_rate
    single_window_raw_burn_rate = round(_safe_div(raw_eval["error_rate"], permitted_error_rate), 2)

    tier_results = []
    highest_firing_tier: Optional[Dict[str, Any]] = None
    for t in ladder:
        thresh = float(t["burn_rate_threshold"])
        long_firing = long_window_burn_rate >= thresh
        short_firing = short_window_burn_rate >= thresh
        both_firing = on_edge and long_firing and short_firing
        entry = {
            "tier": t["tier"],
            "long_window": t["long_window"],
            "short_window": t["short_window"],
            "threshold": thresh,
            "budget_exhaustion": t["budget_exhaustion"],
            "long_window_burn_rate": long_window_burn_rate,
            "short_window_burn_rate": short_window_burn_rate,
            "firing": both_firing,
        }
        tier_results.append(entry)
        if both_firing and highest_firing_tier is None:
            highest_firing_tier = entry

    is_burning = bool(on_edge and highest_firing_tier is not None and highest_firing_tier["tier"] == 1)
    any_tier_burning = bool(on_edge and highest_firing_tier is not None)

    metric_path = compute_metric_path_sli(metric_series, exclusions)

    return {
        "service": service,
        "reading_mode": reading_mode,
        "on_edge_request_path": on_edge,
        "measurement_point": "gateway-edge" if on_edge else "internal-metrics-only",
        "objective": objective,
        "window_days": window_days,
        "window_minutes": window_minutes,
        "user_visible_sli": main_eval["sli"] if on_edge else None,
        "user_visible_error_rate": main_eval["error_rate"] if on_edge else None,
        "user_visible_total_requests": main_eval["total_requests"],
        "user_visible_failed_requests": main_eval["failed_requests"],
        "raw_error_rate": raw_eval["error_rate"],
        "raw_sli": raw_eval["sli"],
        "raw_total_requests": raw_eval["total_requests"],
        "raw_failed_requests": raw_eval["failed_requests"],
        "shed_rate": shed_rate,
        "canary_failure_rate": canary_failure_rate,
        "exclusions_applied": exclusions_report,
        "burn_rate": {
            "short_window": "5m",
            "long_window": "1h",
            "short_window_rate": short_window_burn_rate,
            "long_window_rate": long_window_burn_rate,
            "single_window_raw_rate": single_window_raw_burn_rate,
            "window_assumption": "Sustained steady rate across 1h long window and 5m short window (5-minute fixture).",
            "page_threshold_tier1": ladder[0]["burn_rate_threshold"] if ladder else 14.4,
            "is_burning_page_threshold": is_burning,
            "any_tier_firing": any_tier_burning,
            "highest_firing_tier": highest_firing_tier,
            "tiers": tier_results,
        },
        "error_budget": {
            "window_days": window_days,
            "permitted_error_rate": round(permitted_error_rate, 6),
            "budget_total_failures": int(budget_total_failures),
            "budget_consumed_failures": int(budget_consumed_failures),
            "budget_consumed_pct": round(budget_consumed_pct, 4),
            "budget_remaining_pct": round(budget_remaining_pct, 4),
        },
        "metric_path_check": metric_path,
    }

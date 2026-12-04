"""
Pure Domain R1 / R8 SLO & Burn-Rate Engine (Zero Framework / External Imports).

Implements:
- Four fixed burn-rate tiers with BOTH long and short windows strictly ANDed:
    Tier 1: 1h / 5m at 14.4x
    Tier 2: 6h / 30m at 6.0x
    Tier 3: 1d / 2h at 3.0x
    Tier 4: 3d / 6h at 1.0x
- Explicit Long-Window Assumption Policy (NEVER silently infers an unavailable long window):
    * "clean_prior": assumes healthy prior minutes (Section 17 #5; Scenario A -> 11.8x 1h burn vs 142.0x 5m burn!)
    * "steady_rate": extrapolates observed short rate across full window (Part I comparison, explicitly labeled)
    * "unavailable": refuses to infer windows longer than observed data (burn=None, firing=False)
- Counter-reset-safe increase computation, scrape-gap detection & no-data alerts (never treats None as 0).
- Configurable Traffic Tiers (HIGH / MEDIUM / LOW) and Low-Traffic Guard (/v1/payments/payout).
- Part II Section 17 errata compliance: explicit canary health & local rate-limit shed rate.
- Recomputes directly from stored observations/counters on config change (zero re-ingestion).
- OpenSLO v1 and Prometheus alerting-rule YAML export.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from chabagan.domain.models import MetricSeriesRecord
from chabagan.domain.time_utils import ensure_utc, format_asia_dhaka, format_utc


# ---------------------------------------------------------------------------
# Configuration Value Objects (Loaded from config, never hard-coded in logic)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class BurnRateTierSpec:
    tier: int
    long_window_minutes: int
    short_window_minutes: int
    long_label: str
    short_label: str
    threshold: float
    budget_exhaustion: str
    action: str = "page"


@dataclass(frozen=True)
class ExclusionSpec:
    rule_id: str  # canary-route | mesh-local-rate-limit | retried-attempt
    label: str
    enabled: bool = True


@dataclass(frozen=True)
class LatencySLOSpec:
    threshold_ms: float = 300.0
    objective: float = 0.99
    eval_window_minutes: int = 30
    p99_threshold_ms: float = 1000.0


@dataclass(frozen=True)
class TrafficTierSpec:
    """Traffic tier thresholds (requests per evaluation window) & low-traffic guard."""

    low_max_requests: int = 100       # < 100 req/window -> LOW (low-traffic guard active!)
    medium_max_requests: int = 10000  # 100..9,999 -> MEDIUM; >= 10,000 -> HIGH
    eval_window_minutes: int = 60

    def classify(self, request_count: int) -> str:
        if request_count < self.low_max_requests:
            return "LOW"
        if request_count < self.medium_max_requests:
            return "MEDIUM"
        return "HIGH"


@dataclass(frozen=True)
class LowTrafficGuardSpec:
    min_requests_per_window: int = 100
    eval_window_minutes: int = 60


@dataclass(frozen=True)
class SLOEngineConfig:
    service_id: str = "payments-api"
    on_edge_path: bool = True
    objective: float = 0.999
    window_days: int = 30
    budgeting_method: str = "occurrences"  # occurrences | timeslices
    timeslice_good_error_threshold: float = 0.001
    default_rps: float = 100.0
    # Short-fixture long-window assumption: "clean_prior" | "steady_rate" | "unavailable"
    short_fixture_long_window_assumption: str = "clean_prior"
    exclusions: Tuple[ExclusionSpec, ...] = (
        ExclusionSpec("canary-route", "Active canary route traffic", True),
        ExclusionSpec("mesh-local-rate-limit", "Mesh local rate-limiter rejections (429)", True),
        ExclusionSpec("retried-attempt", "Retried attempts of already-failed requests", True),
    )
    ladder: Tuple[BurnRateTierSpec, ...] = (
        BurnRateTierSpec(1, 60, 5, "1h", "5m", 14.4, "about 2 days", "page"),
        BurnRateTierSpec(2, 360, 30, "6h", "30m", 6.0, "about 5 days", "page"),
        BurnRateTierSpec(3, 1440, 120, "1d", "2h", 3.0, "about 10 days", "page"),
        BurnRateTierSpec(4, 4320, 360, "3d", "6h", 1.0, "about 30 days", "page"),
    )
    latency_slo: LatencySLOSpec = field(default_factory=LatencySLOSpec)
    low_traffic_guard: LowTrafficGuardSpec = field(default_factory=LowTrafficGuardSpec)
    traffic_tiers: TrafficTierSpec = field(default_factory=TrafficTierSpec)
    per_merchant_window_minutes: int = 120
    per_merchant_objective: float = 0.99

    def __post_init__(self) -> None:
        if not (0.5 <= self.objective < 1.0):
            raise ValueError(f"SLO objective must be in [0.5, 1.0), got {self.objective}")
        if self.budgeting_method not in ("occurrences", "timeslices"):
            raise ValueError(f"budgeting_method must be 'occurrences' or 'timeslices', got '{self.budgeting_method}'")
        if self.short_fixture_long_window_assumption not in ("clean_prior", "steady_rate", "unavailable"):
            raise ValueError(
                f"short_fixture_long_window_assumption must be 'clean_prior', 'steady_rate', or 'unavailable', "
                f"got '{self.short_fixture_long_window_assumption}'"
            )

    @classmethod
    def from_dict(cls, cfg: Dict[str, Any], service_id: str = "payments-api") -> "SLOEngineConfig":
        """Build an SLOEngineConfig from a plain config dict (JSON or parsed YAML)."""
        defaults = cfg.get("slo_defaults", cfg)
        services_raw = cfg.get("services")
        svc_from_services = services_raw.get(service_id, {}) if isinstance(services_raw, dict) else {}
        svc_override = cfg.get("service_slos", {}).get(service_id, svc_from_services)

        objective = float(svc_override.get("objective", defaults.get("objective", 0.999)))
        window_days = int(svc_override.get("window_days", defaults.get("window_days", 30)))
        budgeting_method = str(svc_override.get("budgeting_method", defaults.get("budgeting_method", "occurrences")))
        lw_assumption = str(
            svc_override.get(
                "short_fixture_long_window_assumption",
                defaults.get("short_fixture_long_window_assumption", "clean_prior"),
            )
        )

        raw_ex = svc_override.get("exclusions", defaults.get("exclusions"))
        if isinstance(raw_ex, dict):
            exclusions = (
                ExclusionSpec("canary-route", "Active canary route traffic", bool(raw_ex.get("exclude_canary", True))),
                ExclusionSpec("mesh-local-rate-limit", "Mesh local rate-limiter rejections (429)", bool(raw_ex.get("exclude_mesh_rejected", True))),
                ExclusionSpec("retried-attempt", "Retried attempts of already-failed requests", bool(raw_ex.get("exclude_retries", True))),
            )
        elif isinstance(raw_ex, list):
            exclusions = tuple(
                ExclusionSpec(str(e["id"]), str(e.get("label", e["id"])), bool(e.get("enabled", True)))
                for e in raw_ex
            )
        else:
            exclusions = cls.exclusions

        raw_ladder = defaults.get("burn_rate_ladder")
        if isinstance(raw_ladder, list) and raw_ladder:
            win_map = {"5m": 5, "30m": 30, "1h": 60, "2h": 120, "6h": 360, "1d": 1440, "3d": 4320}
            tiers: List[BurnRateTierSpec] = []
            for t in raw_ladder:
                lw = str(t.get("long_window", t.get("long", "1h")))
                sw = str(t.get("short_window", t.get("short", "5m")))
                tiers.append(
                    BurnRateTierSpec(
                        tier=int(t["tier"]),
                        long_window_minutes=win_map.get(lw, 60),
                        short_window_minutes=win_map.get(sw, 5),
                        long_label=lw,
                        short_label=sw,
                        threshold=float(t.get("burn_rate_threshold", t.get("factor", 14.4))),
                        budget_exhaustion=str(t.get("budget_exhaustion", "")),
                        action=str(t.get("action", "page")),
                    )
                )
            ladder = tuple(tiers)
        else:
            ladder = cls.ladder

        lat_cfg = defaults.get("latency_slo", {})
        ltg_cfg = defaults.get("low_traffic_guard", {})
        tt_cfg = defaults.get("traffic_tiers", {})
        edge_list = cfg.get(
            "edge_request_path",
            ["gateway-edge", "payments-api", "ledger-service", "kyc-service", "fx-rates-service"],
        )

        min_req = int(ltg_cfg.get("min_requests_per_window", tt_cfg.get("low_max_requests", 100)))
        eval_win = int(ltg_cfg.get("eval_window_minutes", tt_cfg.get("eval_window_minutes", 60)))

        return cls(
            service_id=service_id,
            on_edge_path=service_id in set(edge_list),
            objective=objective,
            window_days=window_days,
            budgeting_method=budgeting_method,
            timeslice_good_error_threshold=float(defaults.get("timeslice_good_error_threshold", round(1.0 - objective, 6))),
            default_rps=float(cfg.get("platform", {}).get("default_request_rate_rps", 100.0)),
            short_fixture_long_window_assumption=lw_assumption,
            exclusions=exclusions,
            ladder=ladder,
            latency_slo=LatencySLOSpec(
                threshold_ms=float(lat_cfg.get("threshold_ms", 300.0)),
                objective=float(lat_cfg.get("objective", 0.99)),
                eval_window_minutes=int(lat_cfg.get("eval_window_minutes", 30)),
                p99_threshold_ms=float(lat_cfg.get("p99_threshold_ms", 1000.0)),
            ),
            low_traffic_guard=LowTrafficGuardSpec(min_requests_per_window=min_req, eval_window_minutes=eval_win),
            traffic_tiers=TrafficTierSpec(
                low_max_requests=min_req,
                medium_max_requests=int(tt_cfg.get("medium_max_requests", 10000)),
                eval_window_minutes=eval_win,
            ),
            per_merchant_window_minutes=int(defaults.get("per_merchant_window_minutes", 120)),
            per_merchant_objective=float(defaults.get("per_merchant_objective", 0.99)),
        )


def _safe_div(num: float, den: float) -> float:
    return num / den if den > 0 else 0.0


def _infer_window_burn(
    *,
    observed_minutes: int,
    target_window_minutes: int,
    observed_error_rate: float,
    permitted_error_rate: float,
    assumption: str,
) -> Tuple[Optional[float], bool, str]:
    """
    Compute burn rate for `target_window_minutes` given only `observed_minutes` of data.
    NEVER infers an unavailable longer window without returning an explicit assumption label!
    Returns (burn_rate, is_inferred, assumption_label).
    """
    short_burn = _safe_div(observed_error_rate, permitted_error_rate)
    if target_window_minutes <= observed_minutes:
        return round(short_burn, 2), False, f"measured_over_{observed_minutes}m"

    unobserved_minutes = target_window_minutes - observed_minutes
    if assumption == "clean_prior":
        # Section 17 #5: unobserved prior minutes assumed clean (0% error at steady traffic)
        # e.g., Scenario A: 14.2% over 5m + 0% over prior 55m -> 14.2% * (5/60) / 0.1% = 11.83x (11.8x)
        scaled_rate = observed_error_rate * (observed_minutes / float(target_window_minutes))
        return (
            round(_safe_div(scaled_rate, permitted_error_rate), 2),
            True,
            f"clean_prior_{unobserved_minutes}m (assumed 0% error for unobserved prior {unobserved_minutes}m)",
        )
    if assumption == "steady_rate":
        return (
            round(short_burn, 2),
            True,
            f"steady_rate_extrapolation (assumed {observed_minutes}m rate persisted across {target_window_minutes}m)",
        )
    return (
        None,
        True,
        f"unavailable_window (only {observed_minutes}m observed; {target_window_minutes}m window not inferred)",
    )


# ---------------------------------------------------------------------------
# R1 Stored Request Observations Evaluator (5-min Part I & Corrected)
# ---------------------------------------------------------------------------


def build_stored_request_summary(request_observations: Dict[str, Any], observed_window_minutes: int = 5) -> Dict[str, Any]:
    """
    Single-pass aggregation of stored request observations (columnar or named records)
    so any future SLO config change recomputes instantly without re-ingestion.
    """
    records = request_observations.get("records")
    columns = request_observations.get("columns", [])
    rows = request_observations.get("rows", [])

    bucket_total = [0] * 8
    bucket_error = [0] * 8
    canary_total = canary_errors = 0
    mesh_total = mesh_errors = 0
    retry_total = retry_errors = 0
    routes: Dict[str, Dict[str, int]] = {}
    latencies_ms: List[float] = []
    per_minute: Dict[int, Dict[str, int]] = {}

    if records is not None:
        iterable = (
            (
                str(r.get("route", "/")),
                str(r.get("outcome", "success")),
                int(r.get("attempt_number", 1)),
                bool(r.get("is_canary", False)),
                bool(r.get("mesh_rejected", False)),
                float(r.get("latency_ms", 0.0)),
                int(r.get("timestamp_offset_seconds", idx // 100)) // 60,
            )
            for idx, r in enumerate(records)
        )
    else:
        cidx = {name: i for i, name in enumerate(columns)}
        i_ts = cidx.get("timestamp", 0)
        i_rt = cidx.get("route", 1)
        i_oc = cidx.get("outcome", 3)
        i_at = cidx.get("attempt_number", 4)
        i_cn = cidx.get("is_canary", 5)
        i_mr = cidx.get("mesh_rejected", 6)
        i_lt = cidx.get("latency_ms", 7)

        def _row_iter():
            for idx, r in enumerate(rows):
                raw_ts = r[i_ts]
                minute_idx = int(raw_ts) // 60 if isinstance(raw_ts, (int, float)) else idx // 6000
                yield (
                    str(r[i_rt]),
                    str(r[i_oc]),
                    int(r[i_at]),
                    bool(r[i_cn]),
                    bool(r[i_mr]),
                    float(r[i_lt]),
                    minute_idx,
                )

        iterable = _row_iter()

    total_rows = 0
    total_errors = 0
    for route, outcome, attempt, is_canary, is_mesh, latency, minute_idx in iterable:
        total_rows += 1
        is_err = outcome == "error"
        is_retry = attempt > 1
        if is_err:
            total_errors += 1
        if is_canary:
            canary_total += 1
            if is_err:
                canary_errors += 1
        if is_mesh:
            mesh_total += 1
            if is_err:
                mesh_errors += 1
        if is_retry:
            retry_total += 1
            if is_err:
                retry_errors += 1

        mask = (1 if is_canary else 0) | (2 if is_mesh else 0) | (4 if is_retry else 0)
        bucket_total[mask] += 1
        if is_err:
            bucket_error[mask] += 1

        if route not in routes:
            routes[route] = {"total": 0, "errors": 0, "user_visible_total": 0, "user_visible_errors": 0}
        routes[route]["total"] += 1
        if is_err:
            routes[route]["errors"] += 1
        if not is_canary and not is_mesh and not is_retry:
            routes[route]["user_visible_total"] += 1
            if is_err:
                routes[route]["user_visible_errors"] += 1
            latencies_ms.append(latency)
            mb = per_minute.setdefault(minute_idx, {"total": 0, "errors": 0})
            mb["total"] += 1
            if is_err:
                mb["errors"] += 1

    latencies_ms.sort()
    return {
        "observed_window_minutes": observed_window_minutes,
        "total_rows": total_rows,
        "total_errors": total_errors,
        "canary_total": canary_total,
        "canary_errors": canary_errors,
        "mesh_rejected_total": mesh_total,
        "mesh_rejected_errors": mesh_errors,
        "retry_total": retry_total,
        "retry_errors": retry_errors,
        "bucket_total": bucket_total,
        "bucket_error": bucket_error,
        "routes": routes,
        "per_minute": per_minute,
        "latencies_sorted_count": len(latencies_ms),
        "p95_latency_ms": latencies_ms[int(0.95 * (len(latencies_ms) - 1))] if latencies_ms else 0.0,
        "p99_latency_ms": latencies_ms[int(0.99 * (len(latencies_ms) - 1))] if latencies_ms else 0.0,
        "within_300ms_count": sum(1 for v in latencies_ms if v <= 300.0),
    }


def _eval_buckets(
    bt: List[int],
    be: List[int],
    excl_canary: bool,
    excl_mesh: bool,
    excl_retry: bool,
) -> Dict[str, Any]:
    tot = err = 0
    for mask in range(8):
        if excl_canary and (mask & 1):
            continue
        if excl_mesh and (mask & 2):
            continue
        if excl_retry and (mask & 4):
            continue
        tot += bt[mask]
        err += be[mask]
    rate = _safe_div(err, tot)
    return {
        "total": tot,
        "errors": err,
        "error_rate": round(rate, 6),
        "sli": round(1.0 - rate, 6) if tot > 0 else 1.0,
    }


def evaluate_r1_from_stored_summary(
    summary: Dict[str, Any],
    cfg: SLOEngineConfig,
    *,
    reading_mode: str = "corrected",
    evaluated_at_utc: Optional[datetime] = None,
) -> Dict[str, Any]:
    """
    Pure-domain R1 evaluation from a pre-aggregated stored summary.
    - Evaluates all 4 tiers with long AND short windows explicitly ANDed.
    - Never infers an unavailable long window without labeling the assumption.
    - Shows clean-prior-55m 1h burn (11.8x on Scenario A) separately from the 5m short window (142.0x).
    - Applies traffic tiers & low-traffic guard, and surfaces canary health + shed rate explicitly.
    """
    now_utc = ensure_utc(evaluated_at_utc) if evaluated_at_utc else datetime.now(timezone.utc)
    obs_minutes = int(summary.get("observed_window_minutes", 5))
    ex_map = {e.rule_id: e.enabled for e in cfg.exclusions}
    excl_canary = ex_map.get("canary-route", True)
    excl_mesh = ex_map.get("mesh-local-rate-limit", True)
    excl_retry = ex_map.get("retried-attempt", True)

    bt = summary["bucket_total"]
    be = summary["bucket_error"]

    main_occ = _eval_buckets(bt, be, excl_canary, excl_mesh, excl_retry)
    raw = _eval_buckets(bt, be, False, False, False)
    all_user_impact = _eval_buckets(bt, be, False, False, True)

    wo_canary = _eval_buckets(bt, be, False, excl_mesh, excl_retry)
    wo_mesh = _eval_buckets(bt, be, excl_canary, False, excl_retry)
    wo_retry = _eval_buckets(bt, be, excl_canary, excl_mesh, False)

    exclusions_report = [
        {
            "rule_id": "canary-route",
            "label": "Active canary route traffic",
            "enabled": excl_canary,
            "removed_requests": summary["canary_total"] if excl_canary else 0,
            "removed_errors": summary["canary_errors"] if excl_canary else 0,
            "counterfactual_sli_without_rule": wo_canary["sli"],
            "counterfactual_error_rate_without_rule": wo_canary["error_rate"],
            "explanation": f"removed {summary['canary_total']} requests (rollout = canary)" if excl_canary else "disabled by config",
        },
        {
            "rule_id": "mesh-local-rate-limit",
            "label": "Mesh local rate-limiter rejections (429)",
            "enabled": excl_mesh,
            "removed_requests": summary["mesh_rejected_total"] if excl_mesh else 0,
            "removed_errors": summary["mesh_rejected_errors"] if excl_mesh else 0,
            "counterfactual_sli_without_rule": wo_mesh["sli"],
            "counterfactual_error_rate_without_rule": wo_mesh["error_rate"],
            "explanation": f"removed {summary['mesh_rejected_total']} requests (mesh_rejected = true)" if excl_mesh else "disabled by config",
        },
        {
            "rule_id": "retried-attempt",
            "label": "Retried attempts of already-failed requests",
            "enabled": excl_retry,
            "removed_requests": summary["retry_total"] if excl_retry else 0,
            "removed_errors": summary["retry_errors"] if excl_retry else 0,
            "counterfactual_sli_without_rule": wo_retry["sli"],
            "counterfactual_error_rate_without_rule": wo_retry["error_rate"],
            "explanation": f"removed {summary['retry_total']} requests (attempt_number > 1)" if excl_retry else "disabled by config",
        },
    ]

    per_min = summary.get("per_minute", {})
    if cfg.budgeting_method == "timeslices" and per_min:
        good_slices = sum(
            1 for m in per_min.values()
            if _safe_div(m["errors"], m["total"]) <= cfg.timeslice_good_error_threshold
        )
        total_slices = len(per_min)
        eff_sli = round(_safe_div(good_slices, total_slices), 6)
        eff_error_rate = round(1.0 - eff_sli, 6)
        budgeting_detail = {"method": "timeslices", "good_minutes": good_slices, "total_minutes": total_slices}
    else:
        eff_sli = main_occ["sli"]
        eff_error_rate = main_occ["error_rate"]
        budgeting_detail = {"method": "occurrences", "good_requests": main_occ["total"] - main_occ["errors"], "total_requests": main_occ["total"]}

    # Traffic tier & low-traffic guard on aggregate edge traffic
    traffic_tier = cfg.traffic_tiers.classify(main_occ["total"])
    edge_low_traffic_guarded = traffic_tier == "LOW"

    permitted = max(1.0 - cfg.objective, 1e-9)
    short_5m_burn = round(_safe_div(eff_error_rate, permitted), 2)
    clean_prior_55m_1h_burn, _, clean_prior_label = _infer_window_burn(
        observed_minutes=obs_minutes,
        target_window_minutes=60,
        observed_error_rate=eff_error_rate,
        permitted_error_rate=permitted,
        assumption="clean_prior",
    )
    steady_1h_burn, _, steady_label = _infer_window_burn(
        observed_minutes=obs_minutes,
        target_window_minutes=60,
        observed_error_rate=eff_error_rate,
        permitted_error_rate=permitted,
        assumption="steady_rate",
    )

    # Evaluate all 4 burn-rate tiers with BOTH long and short windows ANDed + labeled assumptions!
    assumption_mode = cfg.short_fixture_long_window_assumption
    tiers = []
    highest_firing = None
    for t in cfg.ladder:
        l_burn, l_inferred, l_label = _infer_window_burn(
            observed_minutes=obs_minutes,
            target_window_minutes=t.long_window_minutes,
            observed_error_rate=eff_error_rate,
            permitted_error_rate=permitted,
            assumption=assumption_mode,
        )
        s_burn, s_inferred, s_label = _infer_window_burn(
            observed_minutes=obs_minutes,
            target_window_minutes=t.short_window_minutes,
            observed_error_rate=eff_error_rate,
            permitted_error_rate=permitted,
            assumption=assumption_mode,
        )
        long_firing = (l_burn is not None) and (l_burn >= t.threshold)
        short_firing = (s_burn is not None) and (s_burn >= t.threshold)
        anded_firing = cfg.on_edge_path and (not edge_low_traffic_guarded) and long_firing and short_firing

        row = {
            "tier": t.tier,
            "long_window": t.long_label,
            "short_window": t.short_label,
            "threshold": t.threshold,
            "long_burn_rate": l_burn,
            "short_burn_rate": s_burn,
            "long_window_firing": long_firing,
            "short_window_firing": short_firing,
            "long_window_inferred": l_inferred,
            "short_window_inferred": s_inferred,
            "long_window_assumption": l_label,
            "short_window_assumption": s_label,
            "firing": anded_firing,
            "suppressed_by_low_traffic_guard": (long_firing and short_firing) and edge_low_traffic_guarded,
            "action": t.action,
        }
        tiers.append(row)
        if anded_firing and highest_firing is None:
            highest_firing = row

    tier1 = tiers[0] if tiers else None
    total_budget_reqs = cfg.default_rps * 86400 * cfg.window_days
    budget_total_failures = int(total_budget_reqs * permitted)
    consumed_failures = main_occ["errors"]
    consumed_pct = round(min(_safe_div(consumed_failures, budget_total_failures) * 100.0, 100.0), 4)
    remaining_pct = round(max(100.0 - consumed_pct, 0.0), 4)

    canary_share = round(_safe_div(summary["canary_total"], all_user_impact["total"]), 6)
    canary_fail_rate = round(_safe_div(summary["canary_errors"], summary["canary_total"]), 6) if summary["canary_total"] > 0 else 0.0
    shed_rate = round(_safe_div(summary["mesh_rejected_total"], all_user_impact["total"]), 6)

    route_indicators = []
    for route, stats in summary.get("routes", {}).items():
        uv_t = stats["user_visible_total"]
        uv_e = stats["user_visible_errors"]
        rt_err = round(_safe_div(uv_e, uv_t), 6)
        rt_tier = cfg.traffic_tiers.classify(uv_t)
        route_indicators.append({
            "route": route,
            "user_visible_total": uv_t,
            "user_visible_errors": uv_e,
            "user_visible_error_rate": rt_err,
            "sli": round(1.0 - rt_err, 6) if uv_t > 0 else 1.0,
            "traffic_tier": rt_tier,
            "low_traffic_guarded": rt_tier == "LOW",
        })

    lat_count = summary.get("latencies_sorted_count", 0)
    within_300 = summary.get("within_300ms_count", 0)
    lat_sli = round(_safe_div(within_300, lat_count), 6) if lat_count > 0 else 1.0

    part1_comparison = {
        "label": "Part I (exclusions applied, steady-rate) vs. Part II (clean-prior-55m & real user impact transparent)",
        "reading_mode": reading_mode,
        "part1_excluded_app_sli": main_occ["sli"],
        "part1_excluded_app_error_rate": main_occ["error_rate"],
        "part2_total_user_facing_error_rate_incl_canary_and_shed": all_user_impact["error_rate"],
        "part2_1h_burn_assuming_clean_prior_55m": clean_prior_55m_1h_burn,
        "part1_1h_burn_assuming_steady_rate": steady_1h_burn,
    }

    return {
        "service_id": cfg.service_id,
        "on_edge_path": cfg.on_edge_path,
        "reading_mode": reading_mode,
        "evaluated_at_utc": format_utc(now_utc),
        "evaluated_at_dhaka": format_asia_dhaka(now_utc),
        "observed_window_minutes": obs_minutes,
        "objective": cfg.objective,
        "window_days": cfg.window_days,
        "traffic_tier": traffic_tier,
        "low_traffic_guarded": edge_low_traffic_guarded,
        "budgeting": budgeting_detail,
        "edge_indicator": {
            "sli": eff_sli if cfg.on_edge_path else None,
            "error_rate": eff_error_rate if cfg.on_edge_path else None,
            "total_requests": main_occ["total"],
            "failed_requests": main_occ["errors"],
            "raw_error_rate": raw["error_rate"],
            "raw_total_requests": raw["total"],
            "raw_failed_requests": raw["errors"],
        },
        "canary_health": {
            "canary_requests": summary["canary_total"],
            "canary_failures": summary["canary_errors"],
            "canary_traffic_share": canary_share,
            "canary_failure_rate": canary_fail_rate,
            "warning": "Canary requests are real user failures; reported explicitly per Section 17 #9." if summary["canary_errors"] > 0 else None,
        },
        "local_rate_limit_shedding": {
            "shed_requests": summary["mesh_rejected_total"],
            "shed_rate": shed_rate,
            "warning": "Rate-limited 429 requests are real user rejections; reported explicitly per Section 17 #9." if summary["mesh_rejected_total"] > 0 else None,
        },
        "exclusions_applied": exclusions_report,
        "route_indicators": route_indicators,
        "latency_indicator": {
            "threshold_ms": cfg.latency_slo.threshold_ms,
            "objective": cfg.latency_slo.objective,
            "sli": lat_sli,
            "p95_ms": summary.get("p95_latency_ms", 0.0),
            "p99_ms": summary.get("p99_latency_ms", 0.0),
            "firing": lat_sli < cfg.latency_slo.objective,
        },
        "burn_rate": {
            "long_window": "1h",
            "short_window": "5m",
            "assumption_mode": assumption_mode,
            "short_window_rate": short_5m_burn,
            "long_window_rate": tier1["long_burn_rate"] if tier1 else None,
            "long_window_inferred": tier1["long_window_inferred"] if tier1 else True,
            "long_window_assumption": tier1["long_window_assumption"] if tier1 else "",
            "clean_prior_55m_1h_rate": clean_prior_55m_1h_burn,
            "clean_prior_55m_label": clean_prior_label,
            "steady_rate_1h_rate": steady_1h_burn,
            "steady_rate_label": steady_label,
            "single_window_raw_rate": round(_safe_div(raw["error_rate"], permitted), 2),
            "is_burning_page_threshold": bool(highest_firing and highest_firing["tier"] == 1),
            "highest_firing_tier": highest_firing,
            "tiers": tiers,
        },
        "error_budget": {
            "window_days": cfg.window_days,
            "permitted_error_rate": round(permitted, 6),
            "budget_total_failures": budget_total_failures,
            "budget_consumed_failures": consumed_failures,
            "budget_consumed_pct": consumed_pct,
            "budget_remaining_pct": remaining_pct,
        },
        "part1_comparison": part1_comparison,
    }


# ---------------------------------------------------------------------------
# R8 72-Hour Counter Evaluator (Resets, Scrape Gaps, Traffic Tiers, Low-Traffic Guard)
# ---------------------------------------------------------------------------


def counter_per_minute_deltas(values: List[Optional[float]]) -> Tuple[List[Optional[float]], int, List[int]]:
    """
    Convert a 1-minute cumulative counter array into per-minute increments:
    - Handles counter resets (v[i] < prev -> delta = v[i], increments reset_count).
    - Preserves `None` scrape gaps (never treats `None` as 0 or reset!).
    Returns (deltas, reset_count, gap_indices).
    """
    deltas: List[Optional[float]] = []
    reset_count = 0
    gap_indices: List[int] = []
    prev_val: Optional[float] = None

    for idx, val in enumerate(values):
        if val is None:
            gap_indices.append(idx)
            deltas.append(None)
            continue
        if prev_val is None:
            deltas.append(0.0)
        elif val < prev_val:
            reset_count += 1
            deltas.append(float(val))
        else:
            deltas.append(float(val - prev_val))
        prev_val = float(val)

    return deltas, reset_count, gap_indices


def _sum_window(deltas: List[Optional[float]], window_minutes: int) -> Tuple[float, int]:
    """Sum non-null per-minute deltas over the last `window_minutes` points; returns (total, gap_count)."""
    tail = deltas[-window_minutes:] if window_minutes < len(deltas) else deltas
    total = 0.0
    gaps = 0
    for v in tail:
        if v is None:
            gaps += 1
        else:
            total += v
    return total, gaps


def _interpolate_quantile(bucket_deltas: Dict[str, float], q: float) -> float:
    """Prometheus histogram_quantile interpolation over finite `le` buckets + `+Inf`."""
    total = bucket_deltas.get("+Inf", 0.0)
    if total <= 0:
        return 0.0
    target = q * total
    finite = sorted((float(k), v) for k, v in bucket_deltas.items() if k != "+Inf")
    prev_bound = 0.0
    prev_count = 0.0
    for bound, count in finite:
        if count >= target:
            bucket_span = count - prev_count
            if bucket_span <= 0:
                return bound
            frac = (target - prev_count) / bucket_span
            return round(prev_bound + frac * (bound - prev_bound), 2)
        prev_bound = bound
        prev_count = count
    return finite[-1][0] * 1.5 if finite else 0.0


def evaluate_r8_72h_counters(
    counters: List[MetricSeriesRecord],
    cfg: SLOEngineConfig,
    *,
    evaluated_at_utc: Optional[datetime] = None,
) -> Dict[str, Any]:
    """
    Pure-domain R8 evaluation over 72 hours (4,320 1-minute points) of stored cumulative counters.
    Handles all 4 ANDed burn-rate tiers, counter resets, scrape gaps, no-data alerts,
    traffic tiers, low-traffic guard, per-merchant SLIs, and latency SLIs.
    """
    now_utc = ensure_utc(evaluated_at_utc) if evaluated_at_utc else datetime.now(timezone.utc)

    delta_map: List[Tuple[MetricSeriesRecord, List[Optional[float]], int, List[int]]] = []
    all_gap_indices: set = set()
    detected_resets: List[Dict[str, Any]] = []

    for c in counters:
        if c.series_type == "gauge":
            delta_map.append((c, list(c.points), 0, [i for i, v in enumerate(c.points) if v is None]))
            continue
        deltas, resets, gaps = counter_per_minute_deltas(c.points)
        all_gap_indices.update(gaps)
        if resets > 0:
            detected_resets.append({"series_id": c.id, "name": c.name, "labels": c.labels, "resets": resets})
        delta_map.append((c, deltas, resets, gaps))

    n_points = max((len(c.points) for c in counters), default=0)

    good_per_min = [0.0] * n_points
    bad_per_min = [0.0] * n_points
    gap_mask = [False] * n_points
    for g in all_gap_indices:
        if g < n_points:
            gap_mask[g] = True

    for c, deltas, _, _ in delta_map:
        lbl = c.labels
        if c.name == "istio_requests_total" and "pod" not in lbl and "route" not in lbl:
            code = str(lbl.get("response_code", ""))
            reporter = lbl.get("reporter", "")
            dst = lbl.get("destination_service", "")
            if reporter == "destination" and dst == cfg.service_id and code == "200":
                for i, v in enumerate(deltas):
                    if v is not None:
                        good_per_min[i] += v
            elif code.startswith("5"):
                if (reporter == "destination" and dst == cfg.service_id) or (
                    reporter == "source" and lbl.get("source_workload") == cfg.service_id
                ):
                    for i, v in enumerate(deltas):
                        if v is not None:
                            bad_per_min[i] += v

    def _window_stats(win_mins: int) -> Dict[str, Any]:
        """Compute window error rate, traffic count, valid minutes, gap minutes, and no_data flag."""
        start = max(n_points - win_mins, 0)
        span = n_points - start
        gap_mins = sum(1 for i in range(start, n_points) if gap_mask[i])
        valid_mins = span - gap_mins
        if valid_mins <= 0:
            return {"error_rate": None, "good": 0.0, "bad": 0.0, "total": 0.0, "gap_minutes": gap_mins, "no_data": True, "insufficient_history": span < win_mins}

        if cfg.budgeting_method == "timeslices":
            good_slices = 0
            tot_g = tot_b = 0.0
            for i in range(start, n_points):
                if gap_mask[i]:
                    continue
                g_i, b_i = good_per_min[i], bad_per_min[i]
                tot_g += g_i
                tot_b += b_i
                if _safe_div(b_i, g_i + b_i) <= cfg.timeslice_good_error_threshold:
                    good_slices += 1
            err_rate = round(1.0 - _safe_div(good_slices, valid_mins), 6)
            return {"error_rate": err_rate, "good": tot_g, "bad": tot_b, "total": tot_g + tot_b, "gap_minutes": gap_mins, "no_data": False, "insufficient_history": span < win_mins}

        tot_g = sum(good_per_min[i] for i in range(start, n_points) if not gap_mask[i])
        tot_b = sum(bad_per_min[i] for i in range(start, n_points) if not gap_mask[i])
        tot = tot_g + tot_b
        err_rate = round(_safe_div(tot_b, tot), 6) if tot > 0 else 0.0
        return {"error_rate": err_rate, "good": tot_g, "bad": tot_b, "total": tot, "gap_minutes": gap_mins, "no_data": False, "insufficient_history": span < win_mins}

    stats_1h = _window_stats(60)
    stats_72h = _window_stats(n_points)
    edge_traffic_tier = cfg.traffic_tiers.classify(int(stats_1h["total"]))
    edge_low_traffic_guarded = edge_traffic_tier == "LOW"

    # Evaluate all 4 burn-rate tiers with BOTH long & short windows strictly ANDed
    permitted = max(1.0 - cfg.objective, 1e-9)
    tier_results = []
    highest_firing = None
    for t in cfg.ladder:
        ls = _window_stats(t.long_window_minutes)
        ss = _window_stats(t.short_window_minutes)

        if ls["no_data"]:
            l_burn: Optional[float] = None
            l_label = "no_data_in_window"
            l_inferred = False
        elif ls["insufficient_history"]:
            l_burn, l_inferred, l_label = _infer_window_burn(
                observed_minutes=n_points,
                target_window_minutes=t.long_window_minutes,
                observed_error_rate=ls["error_rate"],
                permitted_error_rate=permitted,
                assumption=cfg.short_fixture_long_window_assumption,
            )
        else:
            l_burn = round(_safe_div(ls["error_rate"], permitted), 2)
            l_inferred = False
            l_label = f"measured_{t.long_label}"

        if ss["no_data"]:
            s_burn: Optional[float] = None
            s_label = "no_data_in_window"
            s_inferred = False
        elif ss["insufficient_history"]:
            s_burn, s_inferred, s_label = _infer_window_burn(
                observed_minutes=n_points,
                target_window_minutes=t.short_window_minutes,
                observed_error_rate=ss["error_rate"],
                permitted_error_rate=permitted,
                assumption=cfg.short_fixture_long_window_assumption,
            )
        else:
            s_burn = round(_safe_div(ss["error_rate"], permitted), 2)
            s_inferred = False
            s_label = f"measured_{t.short_label}"

        long_firing = (l_burn is not None) and (l_burn >= t.threshold)
        short_firing = (s_burn is not None) and (s_burn >= t.threshold)
        anded_firing = cfg.on_edge_path and (not edge_low_traffic_guarded) and long_firing and short_firing

        entry = {
            "tier": t.tier,
            "long_window": t.long_label,
            "short_window": t.short_label,
            "threshold": t.threshold,
            "long_error_rate": ls["error_rate"],
            "short_error_rate": ss["error_rate"],
            "long_burn_rate": l_burn,
            "short_burn_rate": s_burn,
            "long_window_firing": long_firing,
            "short_window_firing": short_firing,
            "long_window_inferred": l_inferred,
            "short_window_inferred": s_inferred,
            "long_window_assumption": l_label,
            "short_window_assumption": s_label,
            "long_window_gap_minutes": ls["gap_minutes"],
            "short_window_gap_minutes": ss["gap_minutes"],
            "firing": anded_firing,
            "suppressed_by_low_traffic_guard": (long_firing and short_firing) and edge_low_traffic_guarded,
            "action": t.action,
        }
        tier_results.append(entry)
        if anded_firing and highest_firing is None:
            highest_firing = entry

    # Scrape gap / No-data alert
    sorted_gaps = sorted(all_gap_indices)
    window_no_data = any(t["long_burn_rate"] is None or t["short_burn_rate"] is None for t in tier_results)
    no_data_alert = {
        "firing": len(sorted_gaps) > 0 or window_no_data,
        "gap_minutes": len(sorted_gaps),
        "gap_indices": sorted_gaps,
        "window_completely_empty": window_no_data,
        "note": f"Detected {len(sorted_gaps)}-minute scrape gap at indices {sorted_gaps}; no-data alert triggered and gaps excluded from error rate."
        if sorted_gaps
        else ("Complete no-data window detected." if window_no_data else "No scrape gaps detected."),
    }

    # Per-merchant SLI
    merchant_buckets: Dict[str, Dict[str, List[Optional[float]]]] = {}
    for c, deltas, _, _ in delta_map:
        if c.name == "payments_requests_total" and "merchant" in c.labels:
            m_id = c.labels["merchant"]
            outcome = c.labels.get("outcome", "success")
            merchant_buckets.setdefault(m_id, {})[outcome] = deltas

    per_merchant_slis = []
    for m_id, outcomes in sorted(merchant_buckets.items()):
        succ_sum, _ = _sum_window(outcomes.get("success", []), cfg.per_merchant_window_minutes)
        err_sum, _ = _sum_window(outcomes.get("error", []), cfg.per_merchant_window_minutes)
        tot = succ_sum + err_sum
        m_err_rate = round(_safe_div(err_sum, tot), 6)
        m_sli = round(1.0 - m_err_rate, 6) if tot > 0 else 1.0
        m_tier = cfg.traffic_tiers.classify(int(tot))
        per_merchant_slis.append({
            "merchant": m_id,
            "window_minutes": cfg.per_merchant_window_minutes,
            "total_requests": int(tot),
            "failed_requests": int(err_sum),
            "error_rate": m_err_rate,
            "sli": m_sli,
            "traffic_tier": m_tier,
            "objective": cfg.per_merchant_objective,
            "firing": (tot > 0) and (m_sli < cfg.per_merchant_objective),
        })

    # Per-route indicators with Traffic Tier & Low-Traffic Guard
    route_buckets: Dict[str, Dict[str, List[Optional[float]]]] = {}
    for c, deltas, _, _ in delta_map:
        if c.name == "istio_requests_total" and "route" in c.labels:
            rt = c.labels["route"]
            code = str(c.labels.get("response_code", "200"))
            kind = "error" if code.startswith("5") else "success"
            route_buckets.setdefault(rt, {})[kind] = deltas

    route_slis = []
    ltg_win = cfg.low_traffic_guard.eval_window_minutes
    ltg_min = cfg.low_traffic_guard.min_requests_per_window
    for rt, outcomes in sorted(route_buckets.items()):
        s_val, _ = _sum_window(outcomes.get("success", []), ltg_win)
        e_val, _ = _sum_window(outcomes.get("error", []), ltg_win)
        tot = s_val + e_val
        r_err = round(_safe_div(e_val, tot), 6)
        r_sli = round(1.0 - r_err, 6) if tot > 0 else 1.0
        rt_tier = cfg.traffic_tiers.classify(int(tot))
        guarded = rt_tier == "LOW"
        raw_breach = (tot > 0) and (r_sli < cfg.objective)
        route_slis.append({
            "route": rt,
            "window_minutes": ltg_win,
            "total_requests": int(tot),
            "failed_requests": int(e_val),
            "error_rate": r_err,
            "sli": r_sli,
            "traffic_tier": rt_tier,
            "low_traffic_guarded": guarded,
            "min_requests_threshold": ltg_min,
            "firing": raw_breach and not guarded,
            "suppressed_by_low_traffic_guard": raw_breach and guarded,
        })

    # Latency SLI from histogram buckets + queueing-before-first-503 detection
    hist_by_route: Dict[str, Dict[str, List[Optional[float]]]] = {}
    for c, deltas, _, _ in delta_map:
        if c.name == "istio_request_duration_milliseconds_bucket":
            rt = c.labels.get("route", "/v1/payments/charge")
            le = str(c.labels.get("le", "+Inf"))
            hist_by_route.setdefault(rt, {})[le] = deltas

    first_503_idx: Optional[int] = next((i for i in range(n_points) if bad_per_min[i] >= 10), None)
    latency_indicators = []
    lat_win = cfg.latency_slo.eval_window_minutes
    thresh_key = str(int(cfg.latency_slo.threshold_ms))

    for rt, buckets in sorted(hist_by_route.items()):
        win_sums = {le: _sum_window(d, lat_win)[0] for le, d in buckets.items()}
        inf_tot = win_sums.get("+Inf", 0.0)
        fast_tot = win_sums.get(thresh_key, win_sums.get("300", 0.0))
        lat_sli = round(_safe_div(fast_tot, inf_tot), 6) if inf_tot > 0 else 1.0
        p95 = _interpolate_quantile(win_sums, 0.95)
        p99 = _interpolate_quantile(win_sums, 0.99)
        lat_firing = (lat_sli < cfg.latency_slo.objective) or (p99 > cfg.latency_slo.p99_threshold_ms)

        fast_series = buckets.get(thresh_key, buckets.get("300", []))
        inf_series = buckets.get("+Inf", [])
        lat_onset_idx: Optional[int] = None
        for i in range(max(n_points - 180, 0), n_points):
            if i < len(fast_series) and i < len(inf_series):
                fv, iv = fast_series[i], inf_series[i]
                if fv is not None and iv is not None and iv > 20 and (fv / iv) < 0.90:
                    lat_onset_idx = i
                    break

        queueing_before_503 = bool(
            lat_onset_idx is not None and first_503_idx is not None and lat_onset_idx < first_503_idx
        )
        lead_minutes = (first_503_idx - lat_onset_idx) if queueing_before_503 else 0

        latency_indicators.append({
            "route": rt,
            "window_minutes": lat_win,
            "threshold_ms": cfg.latency_slo.threshold_ms,
            "objective": cfg.latency_slo.objective,
            "sli": lat_sli,
            "p95_ms": p95,
            "p99_ms": p99,
            "firing": lat_firing,
            "latency_degradation_onset_minute": lat_onset_idx,
            "first_503_minute": first_503_idx,
            "queueing_detected_before_first_503": queueing_before_503,
            "queueing_lead_minutes": lead_minutes,
        })

    err_1h = stats_1h["error_rate"] if stats_1h["error_rate"] is not None else 0.0
    err_72h = stats_72h["error_rate"] if stats_72h["error_rate"] is not None else 0.0

    return {
        "service_id": cfg.service_id,
        "evaluated_at_utc": format_utc(now_utc),
        "evaluated_at_dhaka": format_asia_dhaka(now_utc),
        "points_evaluated": n_points,
        "objective": cfg.objective,
        "budgeting_method": cfg.budgeting_method,
        "traffic_tier": edge_traffic_tier,
        "low_traffic_guarded": edge_low_traffic_guarded,
        "availability_sli": {
            "window_1h_sli": round(1.0 - err_1h, 6),
            "window_1h_error_rate": err_1h,
            "window_1h_total": int(stats_1h["total"]),
            "window_1h_errors": int(stats_1h["bad"]),
            "window_72h_sli": round(1.0 - err_72h, 6),
            "window_72h_error_rate": err_72h,
            "firing": highest_firing is not None,
        },
        "burn_rate_tiers": tier_results,
        "highest_firing_tier": highest_firing,
        "counter_resets": detected_resets,
        "no_data_alert": no_data_alert,
        "latency_indicators": latency_indicators,
        "per_merchant_slis": per_merchant_slis,
        "route_indicators": route_slis,
    }


# ---------------------------------------------------------------------------
# OpenSLO & Prometheus Alerting-Rule YAML Exporters (R8, Pure Stdlib)
# ---------------------------------------------------------------------------


def export_openslo_yaml(cfg: SLOEngineConfig) -> str:
    """Export configured availability & latency SLOs as OpenSLO v1 YAML."""
    return (
        "apiVersion: openslo/v1\n"
        "kind: SLO\n"
        "metadata:\n"
        f"  name: {cfg.service_id}-availability\n"
        f"  displayName: {cfg.service_id} Edge Availability ({cfg.budgeting_method})\n"
        "spec:\n"
        f"  service: {cfg.service_id}\n"
        f"  budgetingMethod: {cfg.budgeting_method.capitalize()}\n"
        "  timeWindow:\n"
        f"    - duration: {cfg.window_days}d\n"
        "      isRolling: true\n"
        "  objectives:\n"
        f"    - displayName: Edge Availability\n"
        f"      target: {cfg.objective}\n"
        "---\n"
        "apiVersion: openslo/v1\n"
        "kind: SLO\n"
        "metadata:\n"
        f"  name: {cfg.service_id}-latency\n"
        f"  displayName: {cfg.service_id} Edge Latency <= {int(cfg.latency_slo.threshold_ms)}ms\n"
        "spec:\n"
        f"  service: {cfg.service_id}\n"
        f"  budgetingMethod: {cfg.budgeting_method.capitalize()}\n"
        "  objectives:\n"
        f"    - displayName: Requests under {int(cfg.latency_slo.threshold_ms)}ms\n"
        f"      target: {cfg.latency_slo.objective}\n"
    )


def export_prometheus_rules_yaml(cfg: SLOEngineConfig) -> str:
    """Export 4-tier multi-window multi-burn-rate & no-data alerting rules as Prometheus YAML."""
    permitted = max(1.0 - cfg.objective, 1e-9)
    lines = [
        "groups:",
        f"  - name: {cfg.service_id}-slo-burn-rules",
        "    rules:",
    ]
    for t in cfg.ladder:
        rate_thresh = round(permitted * t.threshold, 6)
        lines.extend([
            f"      - alert: {cfg.service_id}_SLOBurnTier{t.tier}",
            f"        expr: (sum(rate(istio_requests_total{{destination_service=\"{cfg.service_id}\",response_code=~\"5..\"}}[{t.long_label}])) / sum(rate(istio_requests_total{{destination_service=\"{cfg.service_id}\"}}[{t.long_label}])) > {rate_thresh}) and (sum(rate(istio_requests_total{{destination_service=\"{cfg.service_id}\",response_code=~\"5..\"}}[{t.short_label}])) / sum(rate(istio_requests_total{{destination_service=\"{cfg.service_id}\"}}[{t.short_label}])) > {rate_thresh})",
            "        labels:",
            f"          severity: {'critical' if t.tier <= 2 else 'warning'}",
            f"          tier: \"{t.tier}\"",
            "        annotations:",
            f"          summary: \"{cfg.service_id} burning budget >= {t.threshold}x on {t.long_label} & {t.short_label}\"",
        ])
    lines.extend([
        f"      - alert: {cfg.service_id}_TelemetryScrapeGap",
        f"        expr: absent(istio_requests_total{{destination_service=\"{cfg.service_id}\"}})",
        "        for: 2m",
        "        labels:",
        "          severity: warning",
        "        annotations:",
        f"          summary: \"No-data scrape gap detected for {cfg.service_id}\"",
    ])
    return "\n".join(lines) + "\n"

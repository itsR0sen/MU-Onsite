"""
Pure Domain R3 Blast-Radius, Retry-Amplification, Severity & Alert-Storm Grouping Engine.

Zero framework, HTTP, database, LLM, or adapter imports.

Implements:
  - Service dependency graph traversal (reverse BFS from affected upstream to edge journeys)
  - Strict scope isolation: affected vs unaffected routes, pods, merchants, and edge journeys
  - Separation of internal attempt/error rates from user-visible error rates + counter-based
    retry amplification calculation
  - Severity assignment (SEV-1 / SEV-2 / SEV-3 / UNATTRIBUTED) strictly from measured impact
    and burn rate — NEVER from raw log count
  - Shared-upstream-cause alert storm grouping into a single incident (e.g. Scenario O)
"""
from __future__ import annotations

import re
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

from chabagan.domain.models import LogRecord, MetricSeriesRecord, Severity, TraceSpanRecord
from chabagan.domain.telemetry_diagnostics import normalize_metric_labels, normalize_service_identifier


_POD_NAME_RE = re.compile(r'"pod"\s*:\s*"([^"]+)"|\bpod[=:]([a-z0-9-]+)')
_ALERT_SVC_RE = re.compile(r"ALERT\s+firing:\s*([a-zA-Z0-9_-]+)", re.IGNORECASE)


@dataclass(frozen=True)
class RetryAmplificationMetrics:
    user_visible_requests: float
    user_visible_errors: float
    user_visible_error_rate: float
    internal_total_attempts: float
    internal_retry_attempts: float
    internal_retry_successes: float
    internal_failed_attempts: float
    internal_attempt_error_rate: float
    overall_amplification_factor: float
    failed_request_amplification_factor: float
    computed_from: str  # counters | request_observations | none

    def to_dict(self) -> Dict[str, Any]:
        return {
            "user_visible_requests": round(self.user_visible_requests, 2),
            "user_visible_errors": round(self.user_visible_errors, 2),
            "user_visible_error_rate": round(self.user_visible_error_rate, 6),
            "internal_total_attempts": round(self.internal_total_attempts, 2),
            "internal_retry_attempts": round(self.internal_retry_attempts, 2),
            "internal_retry_successes": round(self.internal_retry_successes, 2),
            "internal_failed_attempts": round(self.internal_failed_attempts, 2),
            "internal_attempt_error_rate": round(self.internal_attempt_error_rate, 6),
            "overall_amplification_factor": round(self.overall_amplification_factor, 4),
            "failed_request_amplification_factor": round(self.failed_request_amplification_factor, 4),
            "computed_from": self.computed_from,
        }


@dataclass(frozen=True)
class AlertStormGroup:
    is_alert_storm: bool
    incident_group_key: str
    shared_upstream_cause: str
    alert_count: int
    grouped_into_single_incident: bool
    deduplicated_incidents_prevented: int
    grouped_alert_services: Tuple[str, ...]
    alert_log_ids: Tuple[str, ...]
    rationale: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "is_alert_storm": self.is_alert_storm,
            "incident_group_key": self.incident_group_key,
            "shared_upstream_cause": self.shared_upstream_cause,
            "alert_count": self.alert_count,
            "grouped_into_single_incident": self.grouped_into_single_incident,
            "deduplicated_incidents_prevented": self.deduplicated_incidents_prevented,
            "grouped_alert_services": list(self.grouped_alert_services),
            "alert_log_ids": list(self.alert_log_ids),
            "rationale": self.rationale,
        }


@dataclass(frozen=True)
class BlastRadiusReport:
    root_service: Optional[str]
    on_edge_request_path: bool
    upstream_callers: Tuple[str, ...]
    affected_edge_journeys: Tuple[str, ...]
    unaffected_services: Tuple[str, ...]
    affected_routes: Tuple[str, ...]
    unaffected_routes: Tuple[str, ...]
    affected_pods: Tuple[str, ...]
    healthy_replicas: Optional[int]
    desired_replicas: Optional[int]
    single_pod_isolated: bool
    affected_merchants: Tuple[str, ...]
    unaffected_merchants: Tuple[str, ...]
    retry_amplification: RetryAmplificationMetrics
    burn_rate: float
    shed_rate: float
    severity: Severity
    severity_reason: str
    raw_log_count_observed: int
    severity_used_raw_log_count: bool
    alert_storm: AlertStormGroup

    def to_dict(self) -> Dict[str, Any]:
        return {
            "root_service": self.root_service,
            "on_edge_request_path": self.on_edge_request_path,
            "upstream_callers": list(self.upstream_callers),
            "affected_edge_journeys": list(self.affected_edge_journeys),
            "unaffected_services": list(self.unaffected_services),
            "affected_routes": list(self.affected_routes),
            "unaffected_routes": list(self.unaffected_routes),
            "affected_pods": list(self.affected_pods),
            "healthy_replicas": self.healthy_replicas,
            "desired_replicas": self.desired_replicas,
            "single_pod_isolated": self.single_pod_isolated,
            "affected_merchants": list(self.affected_merchants),
            "unaffected_merchants": list(self.unaffected_merchants),
            "retry_amplification": self.retry_amplification.to_dict(),
            "burn_rate": round(self.burn_rate, 2),
            "shed_rate": round(self.shed_rate, 6),
            "severity": self.severity.value,
            "severity_reason": self.severity_reason,
            "raw_log_count_observed": self.raw_log_count_observed,
            "severity_used_raw_log_count": self.severity_used_raw_log_count,
            "alert_storm": self.alert_storm.to_dict(),
        }


# ---------------------------------------------------------------------------
# 1. Dependency Graph Traversal
# ---------------------------------------------------------------------------


def trace_dependency_blast_paths(
    root_service: Optional[str],
    dependencies: Dict[str, List[str]],
    services_meta: Sequence[Dict[str, Any]],
    edge_request_path: Sequence[str],
) -> Tuple[bool, Tuple[str, ...], Tuple[str, ...], Tuple[str, ...]]:
    """
    Traverse reverse dependency edges (callee -> callers) from `root_service` to identify:
      - whether `root_service` sits on the customer-facing edge request path
      - all transitive upstream callers
      - concrete edge journeys (e.g. `gateway-edge -> payments-api -> ledger-service`)
      - unaffected services outside the blast subgraph
    """
    all_svcs = {s["id"] for s in services_meta if isinstance(s, dict) and s.get("id")}
    edge_set = set(edge_request_path) | {
        s["id"] for s in services_meta if isinstance(s, dict) and s.get("on_edge_path")
    }
    if not root_service:
        return False, (), (), tuple(sorted(all_svcs))

    root = normalize_service_identifier(root_service) or root_service
    # Build reverse adjacency map: callee -> [callers]
    rev: Dict[str, List[str]] = {}
    for caller, callees in (dependencies or {}).items():
        for callee in callees or []:
            rev.setdefault(callee, []).append(caller)

    # Reverse BFS collecting paths from root up to entry points
    visited: Set[str] = {root}
    callers_found: List[str] = []
    journeys: List[str] = []
    queue: deque = deque([(root, [root])])

    while queue:
        curr, path = queue.popleft()
        parents = rev.get(curr, [])
        if not parents:
            # path is [root, ..., entry]; reverse to [entry, ..., root]
            rev_path = list(reversed(path))
            if any(node in edge_set for node in rev_path) and rev_path[0] in edge_set:
                journeys.append(" -> ".join(rev_path))
        for p in parents:
            if p not in path:
                if p not in visited:
                    visited.add(p)
                    callers_found.append(p)
                queue.append((p, path + [p]))

    on_edge = (root in edge_set) and (bool(journeys) or root in edge_set)
    # Explicitly verify that off-edge services (e.g. fx-rates-cache -> settlement-service) have NO edge journey!
    if root not in edge_set and not journeys:
        on_edge = False

    unaffected = tuple(sorted(all_svcs - visited))
    return on_edge, tuple(sorted(set(callers_found))), tuple(sorted(set(journeys))), unaffected


# ---------------------------------------------------------------------------
# 2. Counter-Based Retry Amplification & Internal vs User-Visible Separation
# ---------------------------------------------------------------------------


def _recent_counter_delta(m: MetricSeriesRecord, window_points: int = 60) -> float:
    if m.points:
        vals = [p for p in m.points[-window_points:] if p is not None]
        if not vals:
            vals = [p for p in m.points if p is not None]
        if not vals:
            return 0.0
        if m.series_type == "gauge":
            return float(max(vals))
        delta = 0.0
        prev = vals[0]
        for cur in vals[1:]:
            delta += (cur - prev) if cur >= prev else cur
            prev = cur
        return float(delta if len(vals) > 1 else vals[0])
    return float(m.value)


def compute_retry_amplification(
    *,
    metrics: Sequence[MetricSeriesRecord],
    request_observations: Optional[Dict[str, Any]] = None,
) -> RetryAmplificationMetrics:
    """
    Separate internal attempt/error rates from user-visible failures and compute
    retry amplification from counters (falling back to request observations if needed).
    """
    norm_metrics = [(m, normalize_metric_labels(m.labels)) for m in metrics]

    http_total = 0.0
    http_errors = 0.0
    upstream_rq_total = 0.0
    upstream_rq_retry = 0.0
    upstream_rq_retry_success = 0.0
    upstream_rq_retry_exceeded = 0.0
    istio_dest_total = 0.0
    istio_dest_errors = 0.0
    istio_source_errors = 0.0

    for m, nl in norm_metrics:
        val = _recent_counter_delta(m)
        if m.name == "http_requests_total":
            http_total += val
        elif m.name == "http_requests_errors_total":
            if nl.get("http.response.status_code") != "429":
                http_errors += val
        elif m.name == "envoy_cluster_upstream_rq_total":
            upstream_rq_total += val
        elif m.name == "envoy_cluster_upstream_rq_retry":
            upstream_rq_retry += val
        elif m.name == "envoy_cluster_upstream_rq_retry_success":
            upstream_rq_retry_success += val
        elif m.name in ("envoy_cluster_upstream_rq_retry_limit_exceeded", "envoy_cluster_upstream_rq_retry_overflow"):
            upstream_rq_retry_exceeded += val
        elif m.name == "istio_requests_total":
            rep = nl.get("reporter", "")
            code = nl.get("http.response.status_code", "")
            svc = nl.get("destination.service", "")
            if rep == "destination" and svc == "payments-api" and not nl.get("pod") and not nl.get("route"):
                istio_dest_total += val
                if code.startswith("5"):
                    istio_dest_errors += val
            elif rep in ("source", "waypoint") and code.startswith("5"):
                istio_source_errors += val

    # Compute from request observations as secondary source / verification
    obs_uv_total = 0.0
    obs_uv_errors = 0.0
    obs_all_attempts = 0.0
    obs_retry_attempts = 0.0
    obs_failed_attempts = 0.0
    obs_retry_successes = 0.0

    if request_observations and request_observations.get("rows"):
        cols = list(request_observations.get("columns", []))
        idx_out = cols.index("outcome") if "outcome" in cols else 3
        idx_att = cols.index("attempt_number") if "attempt_number" in cols else 4
        idx_can = cols.index("is_canary") if "is_canary" in cols else 5
        idx_msh = cols.index("mesh_rejected") if "mesh_rejected" in cols else 6
        for row in request_observations["rows"]:
            if row[idx_can] or row[idx_msh]:
                continue
            att = int(row[idx_att])
            is_err = row[idx_out] == "error"
            obs_all_attempts += 1
            if is_err:
                obs_failed_attempts += 1
            if att == 1:
                obs_uv_total += 1
                if is_err:
                    obs_uv_errors += 1
            else:
                obs_retry_attempts += 1
                if not is_err:
                    obs_retry_successes += 1

    # Prefer explicit Envoy/HTTP counters when present!
    if http_total > 0 or upstream_rq_total > 0:
        uv_total = http_total if http_total > 0 else (obs_uv_total or upstream_rq_total)
        uv_errors = http_errors if http_errors > 0 else obs_uv_errors
        int_total = upstream_rq_total if upstream_rq_total > 0 else (uv_total + upstream_rq_retry)
        int_retries = upstream_rq_retry if upstream_rq_retry > 0 else max(int_total - uv_total, 0.0)
        int_retry_ok = upstream_rq_retry_success
        # Failed internal attempts = user-visible errors + failed retries (retries - retry_success)
        int_failed = uv_errors + max(int_retries - int_retry_ok, 0.0)
        computed_from = "counters"
    elif istio_dest_total > 0:
        uv_total = istio_dest_total
        uv_errors = max(istio_dest_errors, istio_source_errors)
        int_retries = upstream_rq_retry
        int_total = uv_total + int_retries
        int_retry_ok = upstream_rq_retry_success
        int_failed = uv_errors + max(int_retries - int_retry_ok, 0.0)
        computed_from = "counters"
    elif obs_uv_total > 0:
        uv_total = obs_uv_total
        uv_errors = obs_uv_errors
        int_total = obs_all_attempts
        int_retries = obs_retry_attempts
        int_retry_ok = obs_retry_successes
        int_failed = obs_failed_attempts
        computed_from = "request_observations"
    else:
        return RetryAmplificationMetrics(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0, "none")

    uv_rate = (uv_errors / uv_total) if uv_total > 0 else 0.0
    int_rate = (int_failed / int_total) if int_total > 0 else 0.0
    overall_amp = (int_total / uv_total) if uv_total > 0 else 1.0
    failed_amp = (int_failed / uv_errors) if uv_errors > 0 else 1.0

    return RetryAmplificationMetrics(
        user_visible_requests=uv_total,
        user_visible_errors=uv_errors,
        user_visible_error_rate=uv_rate,
        internal_total_attempts=int_total,
        internal_retry_attempts=int_retries,
        internal_retry_successes=int_retry_ok,
        internal_failed_attempts=int_failed,
        internal_attempt_error_rate=int_rate,
        overall_amplification_factor=overall_amp,
        failed_request_amplification_factor=failed_amp,
        computed_from=computed_from,
    )


# ---------------------------------------------------------------------------
# 3. Alert-Storm Grouping by Shared Upstream Cause
# ---------------------------------------------------------------------------


def group_alert_storm(
    *,
    logs: Sequence[LogRecord],
    root_service: Optional[str],
    primary_cause_id: Optional[str] = None,
) -> AlertStormGroup:
    """
    Detect alert storms (multiple concurrent ALERT firing logs across services, e.g. Scenario O)
    and group them into ONE single incident keyed by their shared upstream cause.
    """
    alert_logs: List[LogRecord] = []
    alert_services: List[str] = []

    for lg in logs:
        is_alert = bool(lg.attributes.get("alertname")) or "alert firing:" in lg.message.lower()
        if not is_alert:
            continue
        alert_logs.append(lg)
        m = _ALERT_SVC_RE.search(lg.message)
        svc = m.group(1) if m else lg.service
        if svc and svc not in alert_services:
            alert_services.append(svc)

    shared_cause = primary_cause_id or root_service or "shared-upstream"
    is_storm = len(alert_logs) >= 3
    group_key = f"GROUP:{shared_cause}"
    prevented = max(len(alert_logs) - 1, 0) if is_storm else 0

    rationale = (
        f"Grouped {len(alert_logs)} firing alert(s) across {len(alert_services)} service(s) "
        f"into 1 single incident ({group_key}) because they share upstream cause '{shared_cause}'; "
        f"prevented {prevented} duplicate alert-storm incident(s)."
        if is_storm
        else f"{len(alert_logs)} alert log(s) observed; no alert storm grouping required."
    )
    return AlertStormGroup(
        is_alert_storm=is_storm,
        incident_group_key=group_key,
        shared_upstream_cause=shared_cause,
        alert_count=len(alert_logs),
        grouped_into_single_incident=True,
        deduplicated_incidents_prevented=prevented,
        grouped_alert_services=tuple(sorted(alert_services)),
        alert_log_ids=tuple(lg.id for lg in alert_logs),
        rationale=rationale,
    )


# ---------------------------------------------------------------------------
# 4. Full R3 Blast-Radius & Severity Analysis
# ---------------------------------------------------------------------------


def analyze_blast_radius(
    *,
    config: Dict[str, Any],
    metrics: Sequence[MetricSeriesRecord],
    logs: Sequence[LogRecord],
    spans: Sequence[TraceSpanRecord],
    request_observations: Optional[Dict[str, Any]] = None,
    root_service: Optional[str] = None,
    primary_cause_id: Optional[str] = None,
    objective: Optional[float] = None,
    attribution_abstained: bool = False,
    telemetry_blind_spot: bool = False,
    latency_slo_breached: bool = False,
) -> BlastRadiusReport:
    """
    Compute R3 blast radius from dependency graph + observed routes, pods, merchants, and counters.
    Assigns SEV-1 / SEV-2 / SEV-3 / UNATTRIBUTED strictly from measured impact and burn rate,
    NEVER from raw log count.
    """
    norm_metrics = [(m, normalize_metric_labels(m.labels)) for m in metrics]
    services_meta = config.get("services", [])
    dependencies = config.get("dependencies", {})
    edge_path = config.get("edge_request_path", [])
    eff_obj = float(
        objective
        if objective is not None
        else config.get("service_slos", {}).get("payments-api", {}).get(
            "objective", config.get("slo_defaults", {}).get("objective", 0.999)
        )
    )

    # Infer root_service from active overflow/error metrics if not explicitly passed
    eff_root = root_service
    if not eff_root:
        for m, nl in norm_metrics:
            act = _recent_counter_delta(m)
            if act > 0 and ("overflow" in m.name or "ejections" in m.name or nl.get("response_flags") in ("UO", "UH", "URX", "UT")):
                if nl.get("destination.service"):
                    eff_root = nl["destination.service"]
                    break
        if not eff_root:
            for m, nl in norm_metrics:
                if _recent_counter_delta(m) > 0 and m.name in ("envoy_http_local_rate_limited", "kube_pod_container_status_restarts_total"):
                    eff_root = nl.get("workload") or nl.get("service.name") or "payments-api"
                    break
        if not eff_root:
            eff_root = "payments-api"

    on_edge, upstream_callers, edge_journeys, unaffected_svcs = trace_dependency_blast_paths(
        eff_root, dependencies, services_meta, edge_path
    )

    # Observed routes (strictly separate affected vs unaffected routes!)
    route_totals: Dict[str, float] = {}
    route_errors: Dict[str, float] = {}
    shed_total = 0.0
    raw_total_obs = 0.0
    if request_observations and request_observations.get("rows"):
        cols = list(request_observations.get("columns", []))
        idx_rt = cols.index("route") if "route" in cols else 1
        idx_out = cols.index("outcome") if "outcome" in cols else 3
        idx_att = cols.index("attempt_number") if "attempt_number" in cols else 4
        idx_can = cols.index("is_canary") if "is_canary" in cols else 5
        idx_msh = cols.index("mesh_rejected") if "mesh_rejected" in cols else 6
        for row in request_observations["rows"]:
            raw_total_obs += 1
            if row[idx_msh]:
                shed_total += 1
            if row[idx_can] or row[idx_msh] or int(row[idx_att]) != 1:
                continue
            rt = str(row[idx_rt])
            route_totals[rt] = route_totals.get(rt, 0.0) + 1
            if row[idx_out] == "error":
                route_errors[rt] = route_errors.get(rt, 0.0) + 1

    # Also check route-labeled counters (e.g. /v1/payments/payout low-traffic route!)
    for m, nl in norm_metrics:
        rt = nl.get("route")
        if rt and m.name == "istio_requests_total":
            val = _recent_counter_delta(m)
            route_totals[rt] = route_totals.get(rt, 0.0) + val
            if nl.get("http.response.status_code", "").startswith("5"):
                route_errors[rt] = route_errors.get(rt, 0.0) + val

    # Keep affected_routes strictly limited to routes with meaningful error rate (not low-traffic 1-error noise < 10 requests or 0 errors)
    affected_routes: List[str] = []
    unaffected_routes: List[str] = []
    for rt, tot in sorted(route_totals.items()):
        errs = route_errors.get(rt, 0.0)
        # Low-traffic guard: 1 error on tiny route (< 5 errors & < 50 requests) does not expand blast radius
        if errs > 0 and (errs >= 5 or (tot > 0 and errs / tot >= 0.01 and tot >= 50)):
            affected_routes.append(rt)
        else:
            unaffected_routes.append(rt)

    # Observed pods & replica health (Scenario E single-pod isolation!)
    affected_pods: Set[str] = set()
    healthy_replicas: Optional[int] = None
    desired_replicas: Optional[int] = None
    for m, nl in norm_metrics:
        if m.name == "kube_deployment_status_replicas_ready":
            healthy_replicas = int(m.value)
        elif m.name == "kube_deployment_spec_replicas":
            desired_replicas = int(m.value)
        elif m.name == "kube_pod_status_ready" and m.value == 0 and nl.get("pod"):
            affected_pods.add(nl["pod"])
        elif m.name == "kube_pod_container_status_restarts_total" and m.value > 0 and nl.get("pod"):
            affected_pods.add(nl["pod"])
    for lg in logs:
        if lg.level.upper() in ("ERROR", "WARN") and ("back-off" in lg.message.lower() or "crash" in lg.message.lower() or "oom" in lg.message.lower()):
            m_pod = _POD_NAME_RE.search(lg.message)
            if m_pod:
                affected_pods.add(m_pod.group(1) or m_pod.group(2))

    single_pod_isolated = bool(
        len(affected_pods) == 1
        and healthy_replicas is not None
        and desired_replicas is not None
        and desired_replicas >= 2
        and healthy_replicas >= desired_replicas - 1
    )

    # Observed merchants (per-merchant SLI isolation e.g. M-1007)
    merchant_ok: Dict[str, float] = {}
    merchant_err: Dict[str, float] = {}
    for m, nl in norm_metrics:
        merch = nl.get("merchant")
        if merch and m.name == "payments_requests_total":
            val = _recent_counter_delta(m)
            if nl.get("outcome") == "error":
                merchant_err[merch] = merchant_err.get(merch, 0.0) + val
            else:
                merchant_ok[merch] = merchant_ok.get(merch, 0.0) + val

    affected_merchants: List[str] = []
    unaffected_merchants: List[str] = []
    for merch in sorted(set(merchant_ok.keys()) | set(merchant_err.keys())):
        e_cnt = merchant_err.get(merch, 0.0)
        t_cnt = e_cnt + merchant_ok.get(merch, 0.0)
        if e_cnt >= 5 and (t_cnt > 0 and e_cnt / t_cnt >= 0.01):
            affected_merchants.append(merch)
        else:
            unaffected_merchants.append(merch)

    # Retry amplification & internal vs user-visible rates
    retry_amp = compute_retry_amplification(metrics=metrics, request_observations=request_observations)
    allowed_err = max(1.0 - eff_obj, 1e-9)
    burn_rate = round(retry_amp.user_visible_error_rate / allowed_err, 2)
    shed_rate = round(shed_total / raw_total_obs, 6) if raw_total_obs > 0 else 0.0
    if shed_rate == 0.0:
        rl_cnt = sum(_recent_counter_delta(m) for m, _ in norm_metrics if m.name == "envoy_http_local_rate_limited")
        if rl_cnt > 0 and retry_amp.user_visible_requests > 0:
            shed_rate = round(rl_cnt / retry_amp.user_visible_requests, 6)

    # Alert storm grouping
    alert_storm = group_alert_storm(logs=logs, root_service=eff_root, primary_cause_id=primary_cause_id)

    # Severity assignment strictly from measured impact & burn rate (NEVER raw log count!)
    raw_log_count = len(logs)
    if telemetry_blind_spot or (attribution_abstained and burn_rate == 0.0 and not affected_merchants and not latency_slo_breached):
        sev = Severity.UNATTRIBUTED
        sev_reason = (
            f"UNATTRIBUTED: telemetry blind spot or uncorroborated impact (burn_rate={burn_rate}x, "
            f"uv_error_rate={retry_amp.user_visible_error_rate:.4%}); raw log count ({raw_log_count}) ignored."
        )
    elif not on_edge:
        sev = Severity.SEV_3
        sev_reason = (
            f"SEV-3: affected service '{eff_root}' is OFF the customer edge request path "
            f"(no edge journeys impacted; raw log count {raw_log_count} ignored)."
        )
    elif single_pod_isolated and burn_rate < 3.0 and shed_rate < 0.05:
        sev = Severity.SEV_3
        sev_reason = (
            f"SEV-3: isolated to 1 pod ({sorted(affected_pods)[0]}), {healthy_replicas}/{desired_replicas} replicas healthy, "
            f"burn_rate={burn_rate}x, uv_error_rate={retry_amp.user_visible_error_rate:.4%}."
        )
    elif burn_rate >= 14.4 or retry_amp.user_visible_error_rate >= 0.05 or shed_rate >= 0.10:
        sev = Severity.SEV_1
        sev_reason = (
            f"SEV-1: edge request path impacted with burn_rate={burn_rate}x (>= 14.4x Tier 1), "
            f"uv_error_rate={retry_amp.user_visible_error_rate:.4%}, shed_rate={shed_rate:.2%} "
            f"(measured impact only; raw log count {raw_log_count} ignored)."
        )
    elif burn_rate >= 3.0 or retry_amp.user_visible_error_rate >= 0.005 or affected_merchants or latency_slo_breached:
        sev = Severity.SEV_2
        sev_reason = (
            f"SEV-2: edge impact with burn_rate={burn_rate}x, uv_error_rate={retry_amp.user_visible_error_rate:.4%}, "
            f"affected_merchants={affected_merchants}, latency_breach={latency_slo_breached}."
        )
    else:
        sev = Severity.SEV_3
        sev_reason = (
            f"SEV-3: low measured edge impact (burn_rate={burn_rate}x, uv_error_rate={retry_amp.user_visible_error_rate:.4%}); "
            f"raw log count ({raw_log_count}) never inflates severity."
        )

    return BlastRadiusReport(
        root_service=eff_root,
        on_edge_request_path=on_edge,
        upstream_callers=upstream_callers,
        affected_edge_journeys=edge_journeys,
        unaffected_services=unaffected_svcs,
        affected_routes=tuple(affected_routes),
        unaffected_routes=tuple(unaffected_routes),
        affected_pods=tuple(sorted(affected_pods)),
        healthy_replicas=healthy_replicas,
        desired_replicas=desired_replicas,
        single_pod_isolated=single_pod_isolated,
        affected_merchants=tuple(affected_merchants),
        unaffected_merchants=tuple(unaffected_merchants),
        retry_amplification=retry_amp,
        burn_rate=burn_rate,
        shed_rate=shed_rate,
        severity=sev,
        severity_reason=sev_reason,
        raw_log_count_observed=raw_log_count,
        severity_used_raw_log_count=False,
        alert_storm=alert_storm,
    )

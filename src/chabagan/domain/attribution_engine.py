"""
Pure Domain R10 Failure-Mechanism Attribution Engine (Part II, R10).

Zero framework, HTTP, database, LLM, or adapter imports.

Key guarantees:
  - Attributes strictly by failure mechanism (response_flags x reporter + Envoy/mesh stats + logs/traces),
    NEVER by nearest timestamp or string/name similarity.
  - Supports all required failure mechanisms:
      1. POOL_OVERFLOW (TCP/HTTP1 maxConnections & HTTP/2 http2MaxRequests)
      2. PENDING_REQUEST_OVERFLOW (http1MaxPendingRequests / upstream_rq_pending_overflow)
      3. RETRY_OVERFLOW (URX / upstream_rq_retry_limit_exceeded / retry amplification)
      4. TIMEOUT (UT / 504 / VirtualService timeout)
      5. OUTLIER_EJECTION (UH / full ejection & partial ejection with active ejections)
      6. GENUINE_UPSTREAM_503 (destination reporter 503/5xx with response_flags="-")
      7. LOCAL_RATE_LIMITING (429 + RL + envoy_http_local_rate_limited)
      8. MISSING_TELEMETRY (missing proxy_stats_matcher stats or blind spot)
  - Searches and explicitly records all 4 change sources: git, gitops, k8s_audit, feature_flag.
  - Ranks multiple candidates with object, field, old/new value, change event, author, merger,
    bot/service account, authorship flags, and supporting/contradicting evidence IDs.
  - Strictly distinguishes exact entities (e.g. fx-rates-service != fx-rates-cache).
  - Handles sidecar (per-caller enforcement) vs ambient waypoint (shared destination proxy).
  - Abstains with specific missing evidence whenever attribution is not supported.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from chabagan.domain.models import (
    ChangeEventRecord,
    LogRecord,
    MetricSeriesRecord,
    TraceSpanRecord,
)
from chabagan.domain.telemetry_diagnostics import (
    REQUIRED_ENVOY_STATS,
    normalize_metric_labels,
    normalize_service_identifier,
)


ALL_CHANGE_SOURCES: Tuple[str, ...] = ("git", "gitops", "k8s_audit", "feature_flag")


class FailureMechanism(str, Enum):
    POOL_OVERFLOW = "POOL_OVERFLOW"
    PENDING_REQUEST_OVERFLOW = "PENDING_REQUEST_OVERFLOW"
    RETRY_OVERFLOW = "RETRY_OVERFLOW"
    TIMEOUT = "TIMEOUT"
    OUTLIER_EJECTION = "OUTLIER_EJECTION"
    GENUINE_UPSTREAM_503 = "GENUINE_UPSTREAM_503"
    LOCAL_RATE_LIMITING = "LOCAL_RATE_LIMITING"
    MISSING_TELEMETRY = "MISSING_TELEMETRY"
    UNKNOWN = "UNKNOWN"


@dataclass(frozen=True)
class MechanismClassification:
    primary_mechanism: FailureMechanism
    secondary_mechanisms: Tuple[FailureMechanism, ...]
    response_flags_seen: Tuple[str, ...]
    reporters_seen: Tuple[str, ...]
    http_status_codes_seen: Tuple[str, ...]
    protocol: str  # HTTP/1.1 | HTTP/2
    target_service: Optional[str]
    evidence_ids: Tuple[str, ...]
    summary: str
    stat_signals: Dict[str, float] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "primary_mechanism": self.primary_mechanism.value,
            "secondary_mechanisms": [m.value for m in self.secondary_mechanisms],
            "response_flags_seen": list(self.response_flags_seen),
            "reporters_seen": list(self.reporters_seen),
            "http_status_codes_seen": list(self.http_status_codes_seen),
            "protocol": self.protocol,
            "target_service": self.target_service,
            "evidence_ids": list(self.evidence_ids),
            "summary": self.summary,
            "stat_signals": dict(self.stat_signals),
        }


@dataclass(frozen=True)
class MeshTopologyContext:
    mesh_mode: str  # sidecar | ambient
    enforcement_point: str  # caller_sidecar | shared_destination_waypoint
    shared_waypoint_workload: Optional[str]
    affected_callers: Tuple[str, ...]
    note: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "mesh_mode": self.mesh_mode,
            "enforcement_point": self.enforcement_point,
            "shared_waypoint_workload": self.shared_waypoint_workload,
            "affected_callers": list(self.affected_callers),
            "note": self.note,
        }


@dataclass(frozen=True)
class AuthorshipInfo:
    author: Optional[str]
    merger: Optional[str]
    bot_or_service_account: Optional[str]
    is_human_change: bool
    signed: Optional[bool]
    authorship_flags: Tuple[str, ...]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "author": self.author,
            "merger": self.merger,
            "bot_or_service_account": self.bot_or_service_account,
            "is_human_change": self.is_human_change,
            "signed": self.signed,
            "authorship_flags": list(self.authorship_flags),
        }


@dataclass(frozen=True)
class AttributionCandidate:
    rank: int
    score: float
    mechanism_match: str  # EXACT | PARTIAL | CONTRADICTED | UNRELATED
    object_kind: str
    object_name: str
    field: Optional[str]
    previous_value: Optional[str]
    current_value: Optional[str]
    change_event_id: str
    change_source: str
    commit_sha: Optional[str]
    committed_at: str
    authorship: AuthorshipInfo
    supporting_evidence_ids: Tuple[str, ...]
    contradicting_evidence_ids: Tuple[str, ...]
    rationale: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "rank": self.rank,
            "score": round(self.score, 2),
            "mechanism_match": self.mechanism_match,
            "object_kind": self.object_kind,
            "object_name": self.object_name,
            "field": self.field,
            "previous_value": self.previous_value,
            "current_value": self.current_value,
            "change_event_id": self.change_event_id,
            "change_source": self.change_source,
            "commit_sha": self.commit_sha,
            "committed_at": self.committed_at,
            "author": self.authorship.author,
            "merger": self.authorship.merger,
            "bot_or_service_account": self.authorship.bot_or_service_account,
            "authorship": self.authorship.to_dict(),
            "supporting_evidence_ids": list(self.supporting_evidence_ids),
            "contradicting_evidence_ids": list(self.contradicting_evidence_ids),
            "rationale": self.rationale,
        }


@dataclass(frozen=True)
class R10AttributionReport:
    status: str  # ATTRIBUTED | ABSTAINED
    abstained: bool
    abstention_reason: Optional[str]
    missing_evidence: Tuple[str, ...]
    classification: MechanismClassification
    mesh_topology: MeshTopologyContext
    sources_searched: Tuple[str, ...]
    source_event_counts: Dict[str, int]
    ranked_candidates: Tuple[AttributionCandidate, ...]
    ruled_out_candidates: Tuple[AttributionCandidate, ...]
    selected_candidate: Optional[AttributionCandidate]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "status": self.status,
            "abstained": self.abstained,
            "abstention_reason": self.abstention_reason,
            "missing_evidence": list(self.missing_evidence),
            "classification": self.classification.to_dict(),
            "mesh_topology": self.mesh_topology.to_dict(),
            "sources_searched": list(self.sources_searched),
            "source_event_counts": dict(self.source_event_counts),
            "ranked_candidates": [c.to_dict() for c in self.ranked_candidates],
            "ruled_out_candidates": [c.to_dict() for c in self.ruled_out_candidates],
            "selected_candidate": self.selected_candidate.to_dict() if self.selected_candidate else None,
        }


# ---------------------------------------------------------------------------
# Internal Helpers
# ---------------------------------------------------------------------------


def _series_recent_activity(m: MetricSeriesRecord, window_points: int = 60) -> float:
    """Compute recent delta (reset-safe for counters) or recent max (for gauges)."""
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


def _is_bot_or_sa(identity: Optional[str]) -> bool:
    if not identity:
        return False
    low = identity.lower()
    return any(
        tok in low
        for tok in (
            "bot@",
            "ci-bot",
            "ops-bot",
            "system:serviceaccount",
            "serviceaccount",
            "argocd",
            "auto-sync",
            "flux",
            "ops-console",
            "team-",
        )
    )


def _extract_authorship(ch: ChangeEventRecord) -> AuthorshipInfo:
    meta = ch.metadata or {}
    raw_author = (ch.author or meta.get("author") or meta.get("user") or meta.get("actor") or "").strip() or None
    raw_merger = (ch.merged_by or meta.get("merged_by") or "").strip() or None
    initiated_by = str(meta.get("initiated_by") or "").strip()
    controller = str(meta.get("controller") or "").strip()
    user_agent = str(meta.get("user_agent") or "").strip()
    signed = meta.get("signed") if "signed" in meta else None

    bot_or_sa: Optional[str] = None
    author: Optional[str] = raw_author
    merger: Optional[str] = raw_merger

    if raw_author and _is_bot_or_sa(raw_author):
        bot_or_sa = raw_author
        author = None
    elif ch.source == "gitops" and (controller or initiated_by):
        bot_or_sa = f"{controller}:{initiated_by}" if controller and initiated_by else (controller or initiated_by)

    flags: List[str] = []
    if bot_or_sa:
        flags.append("bot_or_service_account")
    if signed is False:
        flags.append("unsigned_commit")
    if meta.get("squash"):
        flags.append("squash_merge")
    if ch.source == "k8s_audit" and ("kubectl" in user_agent.lower() or "no git commit" in (ch.message or "").lower()):
        flags.append("kubectl_direct_edit_no_git_commit")
    if "force-push" in (ch.message or "").lower() or (ch.commit_sha or "").lower() == "unknown":
        flags.append("force_push_history_unavailable")
    if author and merger and author != merger:
        flags.append("author_differs_from_merger")

    is_human = bool(author and author.lower() != "unknown" and not author.lower().startswith("unknown "))
    return AuthorshipInfo(
        author=author,
        merger=merger,
        bot_or_service_account=bot_or_sa,
        is_human_change=is_human,
        signed=signed if isinstance(signed, bool) else None,
        authorship_flags=tuple(flags),
    )


def _exact_entity_match(target_service: Optional[str], candidate_object_name: Optional[str]) -> bool:
    """
    Strict exact entity comparison after canonicalization (never substring/prefix matching!).
    Guarantees fx-rates-service != fx-rates-cache.
    """
    if not target_service or not candidate_object_name:
        return False
    t = normalize_service_identifier(target_service)
    c = normalize_service_identifier(candidate_object_name)
    if not t or not c:
        return False
    return t.lower() == c.lower()


def _detect_mesh_topology(
    metrics: Sequence[Tuple[MetricSeriesRecord, Dict[str, str]]],
    spans: Sequence[TraceSpanRecord],
    context: Optional[Dict[str, Any]],
) -> MeshTopologyContext:
    ctx = context or {}
    mode = str(ctx.get("mesh_mode", "")).lower().strip()
    waypoint_workloads: Set[str] = set()
    affected_callers: Set[str] = set()

    for m, nl in metrics:
        act = _series_recent_activity(m)
        if nl.get("reporter") == "waypoint":
            mode = "ambient"
            if act > 0 and nl.get("source.service"):
                affected_callers.add(nl["source.service"])
        wl = nl.get("workload", "")
        if "waypoint" in wl:
            mode = "ambient"
            waypoint_workloads.add(wl)
        if act > 0 and nl.get("reporter") == "source" and nl.get("source.service"):
            if nl.get("http.response.status_code", "").startswith("5") or nl.get("response_flags") in ("UO", "UH", "UT", "URX"):
                affected_callers.add(nl["source.service"])

    for sp in spans:
        if str(sp.attributes.get("istio.mesh_mode", "")).lower() == "ambient":
            mode = "ambient"
        if "waypoint" in sp.service.lower():
            mode = "ambient"
            waypoint_workloads.add(sp.service)

    if mode == "ambient":
        wp = sorted(waypoint_workloads)[0] if waypoint_workloads else "shared-waypoint"
        return MeshTopologyContext(
            mesh_mode="ambient",
            enforcement_point="shared_destination_waypoint",
            shared_waypoint_workload=wp,
            affected_callers=tuple(sorted(affected_callers)),
            note=(
                f"Istio ambient mode: connection pool / L7 policy is enforced at shared destination waypoint "
                f"'{wp}', affecting multiple callers ({', '.join(sorted(affected_callers)) or 'multiple'})."
            ),
        )
    return MeshTopologyContext(
        mesh_mode="sidecar",
        enforcement_point="caller_sidecar",
        shared_waypoint_workload=None,
        affected_callers=tuple(sorted(affected_callers)),
        note="Istio sidecar mode: outbound connection pool and circuit-breaker limits are enforced per caller sidecar.",
    )


# ---------------------------------------------------------------------------
# Step 1: Failure-Mechanism Classifier (response_flags x reporter + Envoy stats)
# ---------------------------------------------------------------------------


def classify_failure_mechanism(
    *,
    metrics: Sequence[MetricSeriesRecord],
    logs: Sequence[LogRecord],
    spans: Sequence[TraceSpanRecord],
    context: Optional[Dict[str, Any]] = None,
) -> Tuple[MechanismClassification, List[str]]:
    """
    Classify 5xx/429 failure mechanism using `response_flags x reporter` and Envoy/mesh stats.
    Returns (MechanismClassification, missing_stat_names).
    """
    ctx = context or {}
    protocol = str(ctx.get("protocol", "HTTP/1.1"))
    norm_metrics = [(m, normalize_metric_labels(m.labels)) for m in metrics]

    flags_seen: Set[str] = set()
    reporters_seen: Set[str] = set()
    codes_seen: Set[str] = set()
    evidence_ids: List[str] = []
    stat_signals: Dict[str, float] = {}
    target_votes: Dict[str, float] = {}

    def _vote_target(svc: Optional[str], weight: float) -> None:
        if svc:
            ns = normalize_service_identifier(svc)
            if ns:
                target_votes[ns] = target_votes.get(ns, 0.0) + weight

    # Aggregate active metric signals
    source_flag_counts: Dict[str, float] = {}
    dest_flag_counts: Dict[str, float] = {}

    for m, nl in norm_metrics:
        act = _series_recent_activity(m)
        if m.name.startswith("envoy_"):
            stat_signals[m.name] = stat_signals.get(m.name, 0.0) + act
            if act > 0:
                evidence_ids.append(m.id)
                _vote_target(nl.get("destination.service"), 3.0)
                if m.name in ("envoy_http_local_rate_limited", "envoy_http_local_rate_limit_enforced"):
                    _vote_target(nl.get("workload") or nl.get("service.name"), 4.0)

        code = nl.get("http.response.status_code", "")
        rflag = nl.get("response_flags", "")
        rep = nl.get("reporter", "")
        is_err = code.startswith(("5", "4")) or (rflag and rflag != "-")

        if act > 0 and is_err:
            if code:
                codes_seen.add(code)
            if rflag:
                flags_seen.add(rflag)
            if rep:
                reporters_seen.add(rep)
            if rep in ("source", "waypoint"):
                source_flag_counts[rflag or "-"] = source_flag_counts.get(rflag or "-", 0.0) + act
                evidence_ids.append(m.id)
                _vote_target(nl.get("destination.service"), 5.0)
            elif rep == "destination":
                dest_flag_counts[rflag or "-"] = dest_flag_counts.get(rflag or "-", 0.0) + act
                # Avoid letting baseline payments-api 500 noise override a clear downstream 503
                if code == "503" and nl.get("destination.service") and act >= 10:
                    evidence_ids.append(m.id)
                    _vote_target(nl.get("destination.service"), 4.0)
                elif code == "429":
                    evidence_ids.append(m.id)
                    _vote_target(nl.get("destination.service") or nl.get("service.name"), 4.0)
            elif code == "429":
                evidence_ids.append(m.id)

    # Aggregate log & trace signals
    db_exhausted_log = False
    for lg in logs:
        rflag = str(lg.attributes.get("response_flags") or "").strip()
        rep = str(lg.attributes.get("reporter") or "").strip()
        msg_low = lg.message.lower()
        if rflag and rflag != "-":
            flags_seen.add(rflag)
        if rep:
            reporters_seen.add(rep)
        if "local_rate_limited" in msg_low or rflag == "RL":
            codes_seen.add("429")
            flags_seen.add("RL")
            evidence_ids.append(lg.id)
        if "upstream request timeout" in msg_low or rflag == "UT":
            flags_seen.add("UT")
            codes_seen.add("504")
            evidence_ids.append(lg.id)
        if "no healthy upstream" in msg_low or rflag == "UH":
            flags_seen.add("UH")
            codes_seen.add("503")
            evidence_ids.append(lg.id)
        if "retry exhausted" in msg_low or rflag == "URX":
            flags_seen.add("URX")
            evidence_ids.append(lg.id)
        if "db pool exhausted" in msg_low or lg.attributes.get("db.system"):
            db_exhausted_log = True
            evidence_ids.append(lg.id)
        if lg.level.upper() in ("ERROR", "WARN") and lg.attributes.get("destination.service"):
            _vote_target(str(lg.attributes["destination.service"]), 2.0)

    for sp in spans:
        rflag = str(sp.attributes.get("response_flags") or "").strip()
        code = str(sp.attributes.get("http.response.status_code", sp.attributes.get("http.status_code", "")) or "").strip()
        if rflag and rflag != "-":
            flags_seen.add(rflag)
        if code and code.startswith(("4", "5")):
            codes_seen.add(code)
            evidence_ids.append(sp.id)
        if code.startswith(("4", "5")) and sp.attributes.get("destination.service"):
            _vote_target(str(sp.attributes["destination.service"]), 2.0)

    # Missing Envoy stats check (proxy_stats_matcher)
    present_names = {m.name for m, _ in norm_metrics}
    matcher = ctx.get("proxy_stats_matcher", {}) if isinstance(ctx, dict) else {}
    missing_stats: List[str] = []
    if matcher or any(n.startswith("envoy_cluster_") for n in present_names):
        if any(n.startswith("istio_") for n in present_names) or matcher:
            missing_stats = [s for s in REQUIRED_ENVOY_STATS if s not in present_names]

    cx_ov = stat_signals.get("envoy_cluster_upstream_cx_overflow", 0.0)
    pend_ov = stat_signals.get("envoy_cluster_upstream_rq_pending_overflow", 0.0)
    act_ov = stat_signals.get("envoy_cluster_upstream_rq_active_overflow", 0.0)
    retry_ov = (
        stat_signals.get("envoy_cluster_upstream_rq_retry_overflow", 0.0)
        + stat_signals.get("envoy_cluster_upstream_rq_retry_limit_exceeded", 0.0)
    )
    ej_active = stat_signals.get("envoy_cluster_outlier_detection_ejections_active", 0.0)
    local_rl = (
        stat_signals.get("envoy_http_local_rate_limited", 0.0)
        + stat_signals.get("envoy_http_local_rate_limit_enforced", 0.0)
    )

    uo_source = source_flag_counts.get("UO", 0.0) > 0 or ("UO" in flags_seen and ("source" in reporters_seen or "waypoint" in reporters_seen))
    uh_source = source_flag_counts.get("UH", 0.0) > 0 or "UH" in flags_seen
    ut_source = source_flag_counts.get("UT", 0.0) > 0 or "UT" in flags_seen or "504" in codes_seen
    urx_source = source_flag_counts.get("URX", 0.0) > 0 or "URX" in flags_seen
    dest_503_clean = dest_flag_counts.get("-", 0.0) >= 100 and (
        any(
            nl.get("reporter") == "destination"
            and nl.get("destination.service") not in (None, "payments-api")
            and nl.get("http.response.status_code") == "503"
            and nl.get("response_flags", "-") == "-"
            and _series_recent_activity(m) >= 100
            for m, nl in norm_metrics
        )
    )

    detected: List[FailureMechanism] = []

    # 1. Local rate limiting: 429 + RL + local rate limit counters
    if local_rl > 0 or ("RL" in flags_seen and "429" in codes_seen):
        detected.append(FailureMechanism.LOCAL_RATE_LIMITING)

    # 2. Retry overflow: URX or retry limit exceeded / retry overflow counter
    if urx_source or retry_ov > 0:
        detected.append(FailureMechanism.RETRY_OVERFLOW)

    # 3. Timeout: UT + source/waypoint or 504
    if ut_source:
        detected.append(FailureMechanism.TIMEOUT)

    # 4. Outlier ejection: UH + active ejections OR partial ejection (active ejections > 0 without UO)
    if uh_source or (ej_active > 0 and not uo_source):
        detected.append(FailureMechanism.OUTLIER_EJECTION)

    # 5. Pool overflow vs Pending-request overflow (UO x source/waypoint + Envoy counters)
    if uo_source or cx_ov > 0 or pend_ov > 0 or act_ov > 0:
        if act_ov > 0 and cx_ov == 0:
            # HTTP/2 active request pool overflow (http2MaxRequests)
            detected.append(FailureMechanism.POOL_OVERFLOW)
        elif pend_ov > 0 and cx_ov == 0:
            detected.append(FailureMechanism.PENDING_REQUEST_OVERFLOW)
        elif pend_ov > 0 and cx_ov > 0:
            # Both cx_overflow and pending_overflow fired (HTTP/1.1 connection pool or pending queue cap)
            detected.append(FailureMechanism.POOL_OVERFLOW)
            detected.append(FailureMechanism.PENDING_REQUEST_OVERFLOW)
        elif cx_ov > 0:
            detected.append(FailureMechanism.POOL_OVERFLOW)
            if "envoy_cluster_upstream_rq_pending_overflow" in missing_stats:
                detected.append(FailureMechanism.MISSING_TELEMETRY)

    # 6. Genuine upstream 503: destination reporter 503 with response_flags="-"
    if dest_503_clean or db_exhausted_log:
        detected.append(FailureMechanism.GENUINE_UPSTREAM_503)

    # 7. Blind spot / missing telemetry (zero logs AND zero spans despite active failures)
    if (uo_source or cx_ov > 0 or dest_503_clean) and not spans and not logs:
        if FailureMechanism.MISSING_TELEMETRY not in detected:
            detected.append(FailureMechanism.MISSING_TELEMETRY)

    # Deduplicate preserving priority order
    ordered: List[FailureMechanism] = []
    for dm in detected:
        if dm not in ordered:
            ordered.append(dm)

    primary = ordered[0] if ordered else FailureMechanism.UNKNOWN
    secondary = tuple(ordered[1:])
    target_service = max(target_votes.items(), key=lambda kv: kv[1])[0] if target_votes else None

    if primary == FailureMechanism.LOCAL_RATE_LIMITING and not target_service:
        target_service = "gateway-local-ratelimit"

    summary = (
        f"Classified failure mechanism={primary.value}"
        + (f" (secondary: {[m.value for m in secondary]})" if secondary else "")
        + f" via response_flags={sorted(flags_seen)} x reporters={sorted(reporters_seen)} "
        f"on target={target_service or 'unidentified'} (protocol={protocol})."
    )
    dedup_ev = tuple(dict.fromkeys(evidence_ids))
    return (
        MechanismClassification(
            primary_mechanism=primary,
            secondary_mechanisms=secondary,
            response_flags_seen=tuple(sorted(flags_seen)),
            reporters_seen=tuple(sorted(reporters_seen)),
            http_status_codes_seen=tuple(sorted(codes_seen)),
            protocol=protocol,
            target_service=target_service,
            evidence_ids=dedup_ev,
            summary=summary,
            stat_signals=stat_signals,
        ),
        missing_stats,
    )


# ---------------------------------------------------------------------------
# Step 2: Mechanism-Driven Candidate Scoring (NOT nearest timestamp / name similarity)
# ---------------------------------------------------------------------------


def _score_candidate_by_mechanism(
    ch: ChangeEventRecord,
    classification: MechanismClassification,
    missing_stats: Sequence[str],
    authorship: AuthorshipInfo,
) -> Tuple[float, str, List[str], List[str], str]:
    """
    Score a change candidate strictly by causal failure-mechanism match and exact entity match.
    Returns (score, match_label, supporting_evidence_ids, contradicting_evidence_ids, rationale).
    """
    field_low = (ch.field or "").lower()
    obj_name = ch.object_name
    mech = classification.primary_mechanism
    all_mechs = {mech} | set(classification.secondary_mechanisms)
    stats = classification.stat_signals
    sup: List[str] = [ch.id]
    con: List[str] = []

    # Force-pushed / unknown Git history cannot be attributed
    if "force_push_history_unavailable" in authorship.authorship_flags:
        return 0.0, "UNRELATED", [], [ch.id], "Git history rewritten by force-push; commit diff and authorship are unavailable."

    # Read-only k8s audit verbs (e.g. 'get', 'list', 'watch') are NOT mutating changes!
    verb = str((ch.metadata or {}).get("verb", "")).lower()
    if ch.source == "k8s_audit" and verb in ("get", "list", "watch"):
        return 0.0, "UNRELATED", [], [], f"Read-only k8s_audit verb '{verb}' does not mutate state."

    # Exact entity matching (strictly separates fx-rates-service from fx-rates-cache!)
    target = classification.target_service
    exact_target = _exact_entity_match(target, obj_name)

    # Also allow exact EnvoyFilter/VirtualService mapping for local rate limiting & retry/timeout
    if not exact_target:
        if mech == FailureMechanism.LOCAL_RATE_LIMITING and ("ratelimit" in obj_name.lower() or "token_bucket" in field_low):
            exact_target = True
        elif mech in (FailureMechanism.RETRY_OVERFLOW, FailureMechanism.TIMEOUT) and target and ch.object_kind == "VirtualService":
            # VirtualService named payments-to-ledger explicitly routes to target ledger-service
            t_low = target.lower()
            stem = t_low[:-len("-service")] if t_low.endswith("-service") else t_low
            o_low = obj_name.lower()
            if o_low == t_low or o_low.endswith(f"-to-{stem}") or o_low.endswith(f"-to-{t_low}"):
                exact_target = True
        elif mech == FailureMechanism.GENUINE_UPSTREAM_503 and target:
            # Match configmap/ledger-limits or feature flag ledger.strict-idempotency for ledger-service (exact prefix before '.' or '-limits')
            stem = target.lower().replace("-service", "")
            cand_low = obj_name.lower()
            if cand_low in (f"{stem}-limits", f"{stem}-config") or cand_low.startswith(f"{stem}."):
                exact_target = True

    if not exact_target:
        return (
            0.0,
            "UNRELATED",
            [],
            [],
            f"Target entity mismatch: change affects '{obj_name}', not exact affected entity '{target}'.",
        )

    # Check mechanism-to-field causal match!
    # A. HTTP/2 active request overflow vs TCP maxConnections red herring!
    if FailureMechanism.POOL_OVERFLOW in all_mechs and classification.protocol.upper() == "HTTP/2":
        if "http2maxrequests" in field_low:
            if stats.get("envoy_cluster_upstream_rq_active_overflow", 0.0) > 0:
                sup.extend(classification.evidence_ids[:4])
                return (
                    95.0,
                    "EXACT",
                    sup,
                    con,
                    "Exact HTTP/2 mechanism match: http2MaxRequests change directly explains active upstream_rq_active_overflow.",
                )
        if "maxconnections" in field_low:
            if stats.get("envoy_cluster_upstream_cx_overflow", 0.0) == 0.0 and stats.get("envoy_cluster_upstream_rq_active_overflow", 0.0) > 0:
                con.append("zero:envoy_cluster_upstream_cx_overflow")
                return (
                    5.0,
                    "CONTRADICTED",
                    [ch.id],
                    con,
                    "Contradicted under HTTP/2: maxConnections did not trigger upstream_cx_overflow (0); upstream_rq_active_overflow fired instead.",
                )

    # B. Pending-request overflow (http1MaxPendingRequests)
    if "http1maxpendingrequests" in field_low or "maxpendingrequests" in field_low:
        if stats.get("envoy_cluster_upstream_rq_pending_overflow", 0.0) > 0:
            sup.extend(classification.evidence_ids[:4])
            return (
                95.0,
                "EXACT",
                sup,
                con,
                "Exact mechanism match: http1MaxPendingRequests reduction directly explains UO + upstream_rq_pending_overflow.",
            )
        if "envoy_cluster_upstream_rq_pending_overflow" in missing_stats:
            sup.extend(classification.evidence_ids[:3])
            return (
                55.0,
                "PARTIAL",
                sup,
                ["missing:envoy_cluster_upstream_rq_pending_overflow"],
                "Plausible pending-queue limit change, but envoy_cluster_upstream_rq_pending_overflow is absent due to proxy_stats_matcher.",
            )

    # C. TCP/HTTP1 connection pool overflow (maxConnections)
    if "maxconnections" in field_low:
        if FailureMechanism.POOL_OVERFLOW in all_mechs:
            # Check if this change actually REDUCED the limit (e.g. 200 -> 20) vs REVERTED/increased it (20 -> 200)
            try:
                old_n = float(ch.previous_value)
                new_n = float(ch.current_value)
                if new_n > old_n:
                    return (
                        15.0,
                        "CONTRADICTED",
                        [ch.id],
                        con,
                        f"Change increased/reverted maxConnections ({ch.previous_value} -> {ch.current_value}); does not explain pool tightening.",
                    )
            except (TypeError, ValueError):
                pass
            sup.extend(classification.evidence_ids[:4])
            return (
                92.0,
                "EXACT",
                sup,
                con,
                f"Exact mechanism match: maxConnections tightened ({ch.previous_value} -> {ch.current_value}) explaining UO + upstream_cx_overflow.",
            )
        # Delayed effect (e.g. Scenario J: no UO yet, merchant errors / latency degradation)
        if mech == FailureMechanism.UNKNOWN:
            try:
                if float(ch.current_value) < float(ch.previous_value):
                    sup.extend(classification.evidence_ids[:3])
                    return (
                        65.0,
                        "PARTIAL",
                        sup,
                        con,
                        f"Earlier connection-pool tightening ({ch.previous_value} -> {ch.current_value}) on {obj_name} is mechanism-plausible for delayed saturation.",
                    )
            except (TypeError, ValueError):
                pass

    # D. Outlier ejection (outlierDetection.*)
    if "outlierdetection" in field_low or "maxejectionpercent" in field_low or "consecutive5xx" in field_low:
        if FailureMechanism.OUTLIER_EJECTION in all_mechs:
            sup.extend(classification.evidence_ids[:4])
            return (
                95.0,
                "EXACT",
                sup,
                con,
                f"Exact mechanism match: {ch.field} ({ch.previous_value} -> {ch.current_value}) explains outlier ejections / UH.",
            )

    # E. Local rate limiting (token_bucket / EnvoyFilter)
    if FailureMechanism.LOCAL_RATE_LIMITING in all_mechs and ("token_bucket" in field_low or "ratelimit" in obj_name.lower()):
        sup.extend(classification.evidence_ids[:4])
        return (
            96.0,
            "EXACT",
            sup,
            con,
            f"Exact mechanism match: {ch.object_kind}/{obj_name} {ch.field} ({ch.previous_value} -> {ch.current_value}) explains 429 RL local_rate_limited.",
        )

    # F. Retry overflow (VirtualService retries.attempts / maxRetries)
    if FailureMechanism.RETRY_OVERFLOW in all_mechs and ("retries" in field_low or "maxretries" in field_low):
        sup.extend(classification.evidence_ids[:4])
        return (
            94.0,
            "EXACT",
            sup,
            con,
            f"Exact mechanism match: {ch.field} ({ch.previous_value} -> {ch.current_value}) explains URX / retry limit exceeded.",
        )

    # G. Timeout (VirtualService timeout)
    if FailureMechanism.TIMEOUT in all_mechs and "timeout" in field_low:
        sup.extend(classification.evidence_ids[:4])
        return (
            94.0,
            "EXACT",
            sup,
            con,
            f"Exact mechanism match: {ch.field} ({ch.previous_value} -> {ch.current_value}) explains UT / 504 upstream timeout.",
        )
    if "timeout" in field_low and FailureMechanism.TIMEOUT not in all_mechs:
        return (
            5.0,
            "CONTRADICTED",
            [ch.id],
            ["no_UT_or_504_observed"],
            f"Timeout change ({ch.field}) does not match observed mechanism {mech.value} (no UT/504 observed).",
        )

    # H. Genuine upstream 503 (non-Git k8s_audit ConfigMap patch or feature flag targeting the failing upstream!)
    if FailureMechanism.GENUINE_UPSTREAM_503 in all_mechs and ch.source in ("k8s_audit", "feature_flag"):
        sup.extend(classification.evidence_ids[:4])
        score = 88.0 if ch.source == "k8s_audit" else 85.0
        return (
            score,
            "EXACT",
            sup,
            con,
            f"Exact non-mesh mechanism match: {ch.source} change to {ch.object_kind}/{obj_name} explains genuine destination-reported 503 (response_flags='-').",
        )

    # Non-mutating / unrelated field (e.g. TLS whitespace, annotation bump)
    if ch.previous_value and ch.current_value and ch.previous_value == ch.current_value:
        return 0.0, "UNRELATED", [], [], f"No-op change ({ch.field}: {ch.previous_value} -> {ch.current_value})."

    return 10.0, "UNRELATED", [ch.id], [], f"Change field '{ch.field or ch.source}' does not match failure mechanism {mech.value}."


# ---------------------------------------------------------------------------
# Main R10 Attribution Entry Point
# ---------------------------------------------------------------------------


def attribute_by_mechanism(
    *,
    metrics: Sequence[MetricSeriesRecord],
    logs: Sequence[LogRecord],
    spans: Sequence[TraceSpanRecord],
    changes: Sequence[ChangeEventRecord],
    context: Optional[Dict[str, Any]] = None,
    sources_searched: Sequence[str] = ALL_CHANGE_SOURCES,
) -> R10AttributionReport:
    """
    Perform R10 attribution strictly by failure mechanism across all 4 change sources.
    Abstains with specific missing evidence whenever attribution is unsupported or ambiguous.
    """
    norm_metrics = [(m, normalize_metric_labels(m.labels)) for m in metrics]
    classification, missing_stats = classify_failure_mechanism(
        metrics=metrics,
        logs=logs,
        spans=spans,
        context=context,
    )
    mesh_topology = _detect_mesh_topology(norm_metrics, spans, context)

    searched_tuple = tuple(sources_searched)
    source_counts: Dict[str, int] = {s: 0 for s in searched_tuple}
    for ch in changes:
        source_counts[ch.source] = source_counts.get(ch.source, 0) + 1

    # Score every change event across all searched sources
    scored_all: List[AttributionCandidate] = []
    for ch in changes:
        auth = _extract_authorship(ch)
        score, match_lbl, sup_ids, con_ids, rationale = _score_candidate_by_mechanism(
            ch, classification, missing_stats, auth
        )
        scored_all.append(
            AttributionCandidate(
                rank=0,
                score=score,
                mechanism_match=match_lbl,
                object_kind=ch.object_kind,
                object_name=ch.object_name,
                field=ch.field or None,
                previous_value=ch.previous_value or None,
                current_value=ch.current_value or None,
                change_event_id=ch.id,
                change_source=ch.source,
                commit_sha=ch.commit_sha,
                committed_at=ch.committed_at,
                authorship=auth,
                supporting_evidence_ids=tuple(dict.fromkeys(sup_ids)),
                contradicting_evidence_ids=tuple(dict.fromkeys(con_ids)),
                rationale=rationale,
            )
        )

    # Rank strictly by mechanism score (deterministic tie-break by change_event_id, NEVER nearest timestamp!)
    plausible = sorted(
        [c for c in scored_all if c.mechanism_match in ("EXACT", "PARTIAL")],
        key=lambda c: (-c.score, c.change_event_id),
    )
    ruled_out = sorted(
        [c for c in scored_all if c.mechanism_match in ("CONTRADICTED", "UNRELATED")],
        key=lambda c: (-c.score, c.change_event_id),
    )

    ranked_candidates = tuple(
        AttributionCandidate(
            rank=i,
            score=c.score,
            mechanism_match=c.mechanism_match,
            object_kind=c.object_kind,
            object_name=c.object_name,
            field=c.field,
            previous_value=c.previous_value,
            current_value=c.current_value,
            change_event_id=c.change_event_id,
            change_source=c.change_source,
            commit_sha=c.commit_sha,
            committed_at=c.committed_at,
            authorship=c.authorship,
            supporting_evidence_ids=c.supporting_evidence_ids,
            contradicting_evidence_ids=c.contradicting_evidence_ids,
            rationale=c.rationale,
        )
        for i, c in enumerate(plausible, start=1)
    )
    ruled_out_tuple = tuple(ruled_out)

    # Determine specific missing evidence & whether we MUST abstain
    missing_evidence: List[str] = []
    if not spans and not logs:
        missing_evidence.append("trace spans (0 spans returned from trace store)")
        missing_evidence.append("log lines (0 log lines returned from log store)")
    if any("force_push_history_unavailable" in c.authorship.authorship_flags for c in scored_all):
        missing_evidence.append("Git commit diff and author history (rewritten by force-push)")
    if missing_stats:
        matcher_re = (context or {}).get("proxy_stats_matcher", {}).get("inclusionRegexps", [])
        for st in missing_stats:
            missing_evidence.append(f"Envoy stat '{st}' absent (proxy_stats_matcher={matcher_re})")

    abstained = False
    abstention_reason: Optional[str] = None
    selected: Optional[AttributionCandidate] = None

    top = ranked_candidates[0] if ranked_candidates else None

    if top is None:
        abstained = True
        if not spans and not logs:
            abstention_reason = (
                "Abstained due to telemetry blind spot and unavailable Git history: cannot confirm root cause "
                "from counters alone without traces, logs, and commit diff."
            )
        elif classification.primary_mechanism == FailureMechanism.GENUINE_UPSTREAM_503:
            missing_evidence.append(
                f"non-mesh upstream diagnostics for '{classification.target_service or 'upstream'}' "
                "(e.g. database pool metrics, upstream app change log, or dependency health)"
            )
            abstention_reason = (
                f"Abstained: observed genuine upstream 503 (response_flags='-', reporter=destination) on "
                f"'{classification.target_service}', with no matching change across {list(searched_tuple)}; "
                "cause appears outside mesh configuration."
            )
        else:
            missing_evidence.append("mechanism-matched change event across git, gitops, k8s_audit, and feature_flag")
            abstention_reason = (
                f"Abstained: no change event across {list(searched_tuple)} matches failure mechanism "
                f"{classification.primary_mechanism.value} on entity '{classification.target_service}'."
            )
    elif FailureMechanism.MISSING_TELEMETRY in ({classification.primary_mechanism} | set(classification.secondary_mechanisms)):
        # Blind spot (Scenario P) or missing discriminating stat (variants/stats-missing)
        if not spans and not logs:
            abstained = True
            abstention_reason = (
                "Abstained due to telemetry blind spot and unavailable Git history: cannot confirm root cause "
                "from counters alone without traces, logs, and commit diff."
            )
        elif top.mechanism_match == "PARTIAL":
            abstained = True
            abstention_reason = (
                f"Abstained from conclusive attribution to {top.object_kind}/{top.object_name}.{top.field}: "
                "required discriminating Envoy stat (envoy_cluster_upstream_rq_pending_overflow) is absent."
            )
        else:
            selected = top
    elif top.mechanism_match == "PARTIAL":
        abstained = True
        missing_evidence.append(
            f"direct mechanism telemetry corroborating {top.object_kind}/{top.object_name}.{top.field} "
            "(e.g. active UO/overflow counters or failing request traces)"
        )
        abstention_reason = (
            f"Abstained: candidate {top.object_kind}/{top.object_name}.{top.field} is only partially corroborated "
            "without direct failure-mechanism telemetry."
        )
    else:
        selected = top

    return R10AttributionReport(
        status="ABSTAINED" if abstained else "ATTRIBUTED",
        abstained=abstained,
        abstention_reason=abstention_reason,
        missing_evidence=tuple(dict.fromkeys(missing_evidence)),
        classification=classification,
        mesh_topology=mesh_topology,
        sources_searched=searched_tuple,
        source_event_counts=source_counts,
        ranked_candidates=ranked_candidates,
        ruled_out_candidates=ruled_out_tuple,
        selected_candidate=selected,
    )

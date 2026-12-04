"""
Pure Domain Telemetry Pipeline Diagnostics, Correlation & Query-Volume Guard (Part II, R7).

Zero framework, HTTP, database, LLM, or adapter imports.
Implements:
  - Semantic-convention and resource attribute normalization (ACL helpers)
  - Exemplar, trace_id, and request_id correlation joins across metrics, traces, logs, and requests
  - Fault detectors:
      1. Broken traceparent / propagation loss
      2. Split tail sampling (partial error traces across Collector replicas)
      3. Dropped exemplars (exemplar storage disabled or stripped)
      4. Missing Envoy/Istio stats (proxy_stats_matcher exclusion)
      5. 90-second OpenTelemetry Collector outage + catch-up deduplication without double-counting
      6. Blind spot (metrics errors with zero logs and zero traces)
  - Labeled degraded mode (`NORMAL` vs `DEGRADED` with `DEGRADED:<FAULT>` labels)
  - Hard query-volume bounding (`QueryBudgetGuard`)
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from enum import Enum
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

from chabagan.domain.models import (
    ExemplarRecord,
    LogRecord,
    MetricSeriesRecord,
    TraceSpanRecord,
)
from chabagan.domain.time_utils import ensure_utc, format_asia_dhaka, format_utc


class TelemetryDegradationCode(str, Enum):
    BROKEN_TRACEPARENT = "BROKEN_TRACEPARENT"
    SPLIT_TAIL_SAMPLING = "SPLIT_TAIL_SAMPLING"
    DROPPED_EXEMPLARS = "DROPPED_EXEMPLARS"
    MISSING_STATS = "MISSING_STATS"
    COLLECTOR_OUTAGE = "COLLECTOR_OUTAGE"
    BLIND_SPOT = "BLIND_SPOT"
    QUERY_BUDGET_EXCEEDED = "QUERY_BUDGET_EXCEEDED"


class QueryBudgetExceededError(Exception):
    """Raised when a telemetry adapter exceeds configured query volume bounds."""

    def __init__(self, message: str, detail: str) -> None:
        super().__init__(message)
        self.message = message
        self.detail = detail


@dataclass(frozen=True)
class TelemetryFault:
    code: TelemetryDegradationCode
    severity: str  # WARN | ERROR
    summary: str
    affected_ids: Tuple[str, ...] = field(default_factory=tuple)
    recommendation: str = ""
    details: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "code": self.code.value,
            "label": f"DEGRADED:{self.code.value}",
            "severity": self.severity,
            "summary": self.summary,
            "affected_ids": list(self.affected_ids),
            "recommendation": self.recommendation,
            "details": dict(self.details),
        }


@dataclass(frozen=True)
class TelemetryCorrelationJoin:
    join_key: str
    join_keys_used: Tuple[str, ...]
    trace_id: Optional[str]
    request_id: Optional[str]
    services: Tuple[str, ...]
    metric_names: Tuple[str, ...]
    exemplar_count: int
    span_ids: Tuple[str, ...]
    log_ids: Tuple[str, ...]
    request_row_ids: Tuple[str, ...]
    has_error: bool

    def to_dict(self) -> Dict[str, Any]:
        return {
            "join_key": self.join_key,
            "join_keys_used": list(self.join_keys_used),
            "trace_id": self.trace_id,
            "request_id": self.request_id,
            "services": list(self.services),
            "metric_names": list(self.metric_names),
            "exemplar_count": self.exemplar_count,
            "span_ids": list(self.span_ids),
            "log_ids": list(self.log_ids),
            "request_row_ids": list(self.request_row_ids),
            "has_error": self.has_error,
        }


@dataclass(frozen=True)
class PipelineHealthReport:
    degraded: bool
    mode: str  # NORMAL | DEGRADED
    degradation_labels: Tuple[str, ...]
    faults: Tuple[TelemetryFault, ...]
    collector_up: bool
    collector_outage_seconds: Optional[float]
    dedup_stats: Dict[str, int]
    query_budget: Dict[str, Any]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "degraded": self.degraded,
            "mode": self.mode,
            "degradation_labels": list(self.degradation_labels),
            "faults": [f.to_dict() for f in self.faults],
            "collector_up": self.collector_up,
            "collector_outage_seconds": self.collector_outage_seconds,
            "dedup_stats": dict(self.dedup_stats),
            "query_budget": dict(self.query_budget),
        }


# ---------------------------------------------------------------------------
# 1. Semantic-Convention & Resource Normalization (Pure ACL helpers)
# ---------------------------------------------------------------------------

_W3C_TRACEPARENT_RE = re.compile(r"^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$")
_TRACE_ID_MSG_RE = re.compile(r"(?:trace[_-]?id|traceId)\s*[=:]\s*([0-9a-fA-F]{16,32})")
_REQ_ID_MSG_RE = re.compile(r"(?:(?:x-)?request[_-]?id\s*[=:]\s*([A-Za-z0-9._-]+)|\b(REQ-\d{3,})\b)")
_ENVOY_CLUSTER_RE = re.compile(r"^(?:outbound|inbound)\|\d+\|[^|]*\|([^.|]+)(?:\.([^.|]+))?")


def normalize_service_identifier(raw: Optional[str]) -> Optional[str]:
    """Normalize FQDN or Envoy cluster string (e.g. outbound|8080||ledger-service.payments.svc.cluster.local) to canonical service name."""
    if not raw or not str(raw).strip():
        return None
    text = str(raw).strip()
    m = _ENVOY_CLUSTER_RE.match(text)
    if m:
        return m.group(1)
    if ".svc.cluster.local" in text:
        return text.split(".", 1)[0]
    if "/" in text:
        # e.g. destinationrules/ledger-service.yaml or configmap/ledger-limits
        leaf = text.rsplit("/", 1)[-1]
        for ext in (".yaml", ".yml", ".json"):
            if leaf.endswith(ext):
                leaf = leaf[: -len(ext)]
        return leaf
    return text


def normalize_metric_labels(labels: Dict[str, Any]) -> Dict[str, str]:
    """
    Normalize old/new Prometheus, Istio, and Envoy metric labels at adapter boundaries
    while preserving original raw label keys for PromQL fidelity.
    Adds canonical keys when derivable:
      - service.name (from service / destination_service / workload)
      - destination.service (from destination_service / cluster / upstream_cluster)
      - source.service (from source_workload / source / workload when reporter=source)
      - http.response.status_code (from response_code / status / http_status)
    """
    out: Dict[str, str] = {str(k): str(v) for k, v in (labels or {}).items() if v is not None}
    dest_raw = out.get("destination_service") or out.get("cluster") or out.get("upstream_cluster")
    dest_norm = normalize_service_identifier(dest_raw)
    if dest_norm and "destination.service" not in out:
        out["destination.service"] = dest_norm

    src_raw = out.get("source_workload") or out.get("source")
    if not src_raw and out.get("reporter") == "source" and out.get("workload"):
        src_raw = out.get("workload")
    src_norm = normalize_service_identifier(src_raw)
    if src_norm and "source.service" not in out:
        out["source.service"] = src_norm

    svc_raw = out.get("service.name") or out.get("service") or out.get("Service_Name") or out.get("workload") or dest_norm
    svc_norm = normalize_service_identifier(svc_raw)
    if svc_norm and "service.name" not in out:
        out["service.name"] = svc_norm

    code = out.get("http.response.status_code") or out.get("response_code") or out.get("status") or out.get("http_status")
    if code and "http.response.status_code" not in out:
        out["http.response.status_code"] = str(code)

    return out


def normalize_span_attributes(attrs: Dict[str, Any]) -> Tuple[Dict[str, Any], Optional[str]]:
    """
    Normalize legacy Envoy/SDK span attributes to stable OpenTelemetry semantic conventions:
      - http.status_code -> http.response.status_code
      - http.method -> http.request.method
      - http.target / http.url -> url.path
      - net.peer.name / peer.service / upstream_cluster -> server.address & destination.service
      - Service_Name / service_name -> service.name
    Also extracts request_id if present in attributes.
    """
    out = dict(attrs or {})
    if "http.status_code" in out and "http.response.status_code" not in out:
        out["http.response.status_code"] = out["http.status_code"]
    if "http.method" in out and "http.request.method" not in out:
        out["http.request.method"] = out["http.method"]
    if "http.target" in out and "url.path" not in out:
        out["url.path"] = out["http.target"]
    if "net.peer.name" in out and "server.address" not in out:
        out["server.address"] = out["net.peer.name"]
    if "peer.service" in out and "server.address" not in out:
        out["server.address"] = out["peer.service"]
    if "Service_Name" in out and "service.name" not in out:
        out["service.name"] = out["Service_Name"]

    dest_raw = out.get("server.address") or out.get("upstream_cluster")
    dest_norm = normalize_service_identifier(dest_raw)
    if dest_norm and "destination.service" not in out:
        out["destination.service"] = dest_norm

    req_id: Optional[str] = None
    for key in ("http.request.header.x-request-id", "http.request.header.x_request_id", "request_id", "x-request-id", "request.id"):
        val = out.get(key)
        if val is not None and str(val).strip():
            req_id = str(val).strip()
            break
    return out, req_id


def normalize_log_fields(
    service: str,
    attributes: Dict[str, Any],
    message: str,
    trace_id: Optional[str] = None,
    request_id: Optional[str] = None,
) -> Tuple[str, Dict[str, Any], Optional[str], Optional[str]]:
    """
    Normalize log resource/attribute names (e.g. legacy `Service_Name` -> `service.name`)
    and extract `trace_id` and `request_id` from attributes or message text.
    """
    attrs = dict(attributes or {})
    norm_svc = (service or "").strip()
    if "Service_Name" in attrs and "service.name" not in attrs:
        attrs["service.name"] = attrs["Service_Name"]
    if "service_name" in attrs and "service.name" not in attrs:
        attrs["service.name"] = attrs["service_name"]
    if (not norm_svc or norm_svc == "unknown") and attrs.get("service.name"):
        norm_svc = str(attrs["service.name"]).strip()
    if not norm_svc:
        norm_svc = "unknown"

    eff_trace = (trace_id or "").strip() or None
    if not eff_trace:
        for k in ("trace_id", "traceId", "traceID"):
            v = attrs.get(k)
            if v and str(v).strip():
                eff_trace = str(v).strip()
                break
    if not eff_trace and message:
        m = _TRACE_ID_MSG_RE.search(message)
        if m:
            eff_trace = m.group(1)

    eff_req = (request_id or "").strip() or None
    if not eff_req:
        for k in ("request_id", "x-request-id", "http.request.header.x-request-id", "request.id"):
            v = attrs.get(k)
            if v and str(v).strip():
                eff_req = str(v).strip()
                break
    if not eff_req and message:
        m = _REQ_ID_MSG_RE.search(message)
        if m:
            eff_req = m.group(1) or m.group(2)

    return norm_svc, attrs, eff_trace, eff_req


# ---------------------------------------------------------------------------
# 2. Exemplar + Trace ID + Request ID Correlation Joins
# ---------------------------------------------------------------------------


def _span_is_error(sp: TraceSpanRecord) -> bool:
    sc = str(sp.status_code).upper()
    if sc in ("ERROR", "2", "STATUS_CODE_ERROR"):
        return True
    code = sp.attributes.get("http.response.status_code", sp.attributes.get("http.status_code"))
    try:
        if code is not None and int(code) >= 500:
            return True
    except (TypeError, ValueError):
        pass
    return False


def _span_kind_norm(kind: str) -> str:
    s = str(kind).upper().strip()
    if s in ("2", "SERVER", "SPAN_KIND_SERVER"):
        return "SERVER"
    if s in ("3", "CLIENT", "SPAN_KIND_CLIENT"):
        return "CLIENT"
    if s in ("1", "INTERNAL", "SPAN_KIND_INTERNAL"):
        return "INTERNAL"
    return s or "UNSPECIFIED"


def correlate_telemetry(
    *,
    metrics: Sequence[MetricSeriesRecord],
    exemplars: Sequence[ExemplarRecord],
    spans: Sequence[TraceSpanRecord],
    logs: Sequence[LogRecord],
    request_observations: Optional[Dict[str, Any]] = None,
) -> List[TelemetryCorrelationJoin]:
    """
    Correlate metrics/exemplars, trace spans, log lines, and request observations
    using exemplar trace_ids, trace_id joins, and request_id joins.
    """
    spans_by_trace: Dict[str, List[TraceSpanRecord]] = {}
    spans_by_req: Dict[str, List[TraceSpanRecord]] = {}
    logs_by_trace: Dict[str, List[LogRecord]] = {}
    logs_by_req: Dict[str, List[LogRecord]] = {}
    ex_by_trace: Dict[str, List[ExemplarRecord]] = {}
    ex_by_req: Dict[str, List[ExemplarRecord]] = {}
    req_rows_by_id: Dict[str, List[str]] = {}
    req_rows_by_trace: Dict[str, List[str]] = {}

    for sp in spans:
        if sp.trace_id:
            spans_by_trace.setdefault(sp.trace_id, []).append(sp)
        req_id = sp.request_id or sp.attributes.get("request_id") or sp.attributes.get("http.request.header.x-request-id")
        if req_id:
            spans_by_req.setdefault(str(req_id), []).append(sp)

    for lg in logs:
        if lg.trace_id:
            logs_by_trace.setdefault(lg.trace_id, []).append(lg)
        req_id = lg.request_id or lg.attributes.get("request_id")
        if req_id:
            logs_by_req.setdefault(str(req_id), []).append(lg)

    for ex in exemplars:
        if ex.trace_id:
            ex_by_trace.setdefault(ex.trace_id, []).append(ex)
        if ex.request_id:
            ex_by_req.setdefault(ex.request_id, []).append(ex)

    if request_observations and request_observations.get("rows"):
        cols = list(request_observations.get("columns", []))
        rows = request_observations.get("rows", [])
        idx_req = cols.index("request_id") if "request_id" in cols else (cols.index("id") if "id" in cols else None)
        idx_trace = cols.index("trace_id") if "trace_id" in cols else None
        for i, row in enumerate(rows, start=1):
            rid = str(row[idx_req]) if (idx_req is not None and idx_req < len(row) and row[idx_req]) else f"REQ-{i:05d}"
            req_rows_by_id.setdefault(rid, []).append(rid)
            if idx_trace is not None and idx_trace < len(row) and row[idx_trace]:
                req_rows_by_trace.setdefault(str(row[idx_trace]), []).append(rid)

    joins: List[TelemetryCorrelationJoin] = []
    covered_req_ids: Set[str] = set()
    all_trace_ids = sorted(set(spans_by_trace.keys()) | set(logs_by_trace.keys()) | set(ex_by_trace.keys()) | set(req_rows_by_trace.keys()))

    for tid in all_trace_ids:
        t_spans = spans_by_trace.get(tid, [])
        t_logs = logs_by_trace.get(tid, [])
        t_ex = ex_by_trace.get(tid, [])
        t_rows = list(req_rows_by_trace.get(tid, []))

        req_ids_found: List[str] = []
        for sp in t_spans:
            r = sp.request_id or sp.attributes.get("request_id") or sp.attributes.get("http.request.header.x-request-id")
            if r:
                req_ids_found.append(str(r))
        for lg in t_logs:
            r = lg.request_id or lg.attributes.get("request_id")
            if r:
                req_ids_found.append(str(r))
        for ex in t_ex:
            if ex.request_id:
                req_ids_found.append(str(ex.request_id))
        primary_req = req_ids_found[0] if req_ids_found else None
        if primary_req:
            covered_req_ids.add(primary_req)
            for rid in req_rows_by_id.get(primary_req, []):
                if rid not in t_rows:
                    t_rows.append(rid)
            for lg in logs_by_req.get(primary_req, []):
                if lg not in t_logs:
                    t_logs = list(t_logs) + [lg]
            for sp in spans_by_req.get(primary_req, []):
                if sp not in t_spans:
                    t_spans = list(t_spans) + [sp]

        keys_used: List[str] = []
        if t_ex:
            keys_used.append("exemplar")
        if t_spans or t_logs:
            keys_used.append("trace_id")
        if primary_req:
            keys_used.append("request_id")

        services = sorted({sp.service for sp in t_spans} | {lg.service for lg in t_logs})
        metric_names = sorted({ex.metric_name for ex in t_ex})
        has_err = any(_span_is_error(sp) for sp in t_spans) or any(lg.level.upper() in ("ERROR", "WARN") for lg in t_logs)

        joins.append(
            TelemetryCorrelationJoin(
                join_key=tid,
                join_keys_used=tuple(keys_used or ["trace_id"]),
                trace_id=tid,
                request_id=primary_req,
                services=tuple(services),
                metric_names=tuple(metric_names),
                exemplar_count=len(t_ex),
                span_ids=tuple(sp.span_id for sp in t_spans),
                log_ids=tuple(lg.id for lg in t_logs),
                request_row_ids=tuple(t_rows),
                has_error=has_err,
            )
        )

    # Request-ID-only fallback joins (vital when traceparent is broken or exemplars are dropped!)
    orphan_req_ids = sorted((set(spans_by_req.keys()) | set(logs_by_req.keys()) | set(ex_by_req.keys())) - covered_req_ids)
    for rid in orphan_req_ids:
        r_spans = spans_by_req.get(rid, [])
        r_logs = logs_by_req.get(rid, [])
        r_ex = ex_by_req.get(rid, [])
        r_rows = req_rows_by_id.get(rid, [])
        keys_used = ["request_id"]
        if r_ex:
            keys_used.insert(0, "exemplar")
        services = sorted({sp.service for sp in r_spans} | {lg.service for lg in r_logs})
        metric_names = sorted({ex.metric_name for ex in r_ex})
        has_err = any(_span_is_error(sp) for sp in r_spans) or any(lg.level.upper() in ("ERROR", "WARN") for lg in r_logs)
        joins.append(
            TelemetryCorrelationJoin(
                join_key=rid,
                join_keys_used=tuple(keys_used),
                trace_id=None,
                request_id=rid,
                services=tuple(services),
                metric_names=tuple(metric_names),
                exemplar_count=len(r_ex),
                span_ids=tuple(sp.span_id for sp in r_spans),
                log_ids=tuple(lg.id for lg in r_logs),
                request_row_ids=tuple(r_rows),
                has_error=has_err,
            )
        )

    return joins


# ---------------------------------------------------------------------------
# 3. Pipeline Fault Detectors (Part II, R7)
# ---------------------------------------------------------------------------

REQUIRED_ENVOY_STATS: Tuple[str, ...] = (
    "envoy_cluster_upstream_cx_overflow",
    "envoy_cluster_upstream_rq_pending_overflow",
    "envoy_cluster_upstream_rq_active_overflow",
    "envoy_cluster_outlier_detection_ejections_active",
)


def detect_broken_traceparent(spans: Sequence[TraceSpanRecord]) -> Optional[TelemetryFault]:
    """
    Detect broken W3C traceparent propagation:
      - A CLIENT span has an empty/missing parent_span_id (e.g. Scenario I trace
        1bacb788f6226855f8add2be5ced19b3 span b98dfca2458276f9).
      - A trace has multiple root spans (broken context propagation creating disconnected subtrees).
      - Explicit malformed W3C `traceparent` attribute value.
    """
    by_trace: Dict[str, List[TraceSpanRecord]] = {}
    malformed: List[str] = []
    for sp in spans:
        by_trace.setdefault(sp.trace_id, []).append(sp)
        tp = sp.attributes.get("traceparent")
        if tp is not None:
            m = _W3C_TRACEPARENT_RE.match(str(tp).strip())
            if not m or m.group(1) == "0" * 32 or m.group(2) == "0" * 16:
                malformed.append(f"{sp.trace_id}:{sp.span_id}")

    broken_traces: List[str] = []
    broken_spans: List[str] = []
    for tid, tlist in sorted(by_trace.items()):
        roots = [s for s in tlist if not (s.parent_span_id or "").strip()]
        orphan_clients = [s for s in roots if _span_kind_norm(s.span_kind) == "CLIENT"]
        if orphan_clients:
            broken_traces.append(tid)
            broken_spans.extend(f"{tid}:{s.span_id}" for s in orphan_clients)
        elif len(roots) > 1:
            broken_traces.append(tid)
            broken_spans.extend(f"{tid}:{s.span_id}" for s in roots)

    affected = sorted(set(broken_spans) | set(malformed))
    if not affected:
        return None
    return TelemetryFault(
        code=TelemetryDegradationCode.BROKEN_TRACEPARENT,
        severity="WARN",
        summary=(
            f"Broken traceparent propagation detected in {len(set(broken_traces))} trace(s) "
            f"({len(affected)} orphaned CLIENT/root span(s) without valid parent link)."
        ),
        affected_ids=tuple(affected[:20]),
        recommendation="Inspect W3C traceparent header forwarding in payments-api/sidecar; correlate affected calls via request_id and logs.",
        details={"broken_traces": sorted(set(broken_traces)), "broken_spans": affected},
    )


def detect_split_tail_sampling(spans: Sequence[TraceSpanRecord]) -> Optional[TelemetryFault]:
    """
    Detect split tail sampling across multiple Collector replicas without trace-ID-aware routing:
      - Dangling parent_span_id: child span references a non-empty parent_span_id absent from the trace.
      - Missing root SERVER span: trace contains downstream/CLIENT spans (e.g. ledger-service)
        with no root SERVER span present.
    """
    by_trace: Dict[str, List[TraceSpanRecord]] = {}
    for sp in spans:
        by_trace.setdefault(sp.trace_id, []).append(sp)

    partial_traces: List[str] = []
    dangling_refs: List[str] = []
    for tid, tlist in sorted(by_trace.items()):
        span_ids = {s.span_id for s in tlist}
        missing_parents = [
            s for s in tlist if (s.parent_span_id or "").strip() and s.parent_span_id not in span_ids
        ]
        if missing_parents:
            partial_traces.append(tid)
            dangling_refs.extend(f"{tid}:{s.span_id}->missing:{s.parent_span_id}" for s in missing_parents)
            continue

        # Also catch error traces missing root SERVER span when only child/downstream spans survived
        has_root_server = any(
            not (s.parent_span_id or "").strip() and _span_kind_norm(s.span_kind) == "SERVER"
            for s in tlist
        )
        if not has_root_server and any(_span_is_error(s) for s in tlist):
            partial_traces.append(tid)
            dangling_refs.append(f"{tid}:missing_root_server")

    if not partial_traces:
        return None
    return TelemetryFault(
        code=TelemetryDegradationCode.SPLIT_TAIL_SAMPLING,
        severity="ERROR",
        summary=(
            f"Split tail sampling suspected: {len(partial_traces)} trace(s) arrived incomplete "
            f"with missing parent or root spans."
        ),
        affected_ids=tuple(sorted(set(partial_traces))[:20]),
        recommendation=(
            "Place a trace-ID-aware loadbalancing exporter ahead of tail_sampling Collector replicas "
            "or route all spans of a trace_id to one Collector instance."
        ),
        details={"partial_traces": sorted(set(partial_traces)), "dangling_references": dangling_refs[:20]},
    )


def detect_dropped_exemplars(
    metrics: Sequence[MetricSeriesRecord],
    exemplars: Sequence[ExemplarRecord],
    *,
    exemplar_storage_enabled: Optional[bool] = None,
) -> Optional[TelemetryFault]:
    """
    Detect dropped metric exemplars (e.g., Prometheus started without
    `--enable-feature=exemplar-storage` or Collector Prometheus exporter without OpenMetrics).
    """
    has_latency_or_error_metrics = any(
        ("duration" in m.name and "bucket" in m.name)
        or (m.name in ("istio_requests_total", "payments_requests_total") and str(m.labels.get("response_code", m.labels.get("status", ""))).startswith("5"))
        or (m.name == "istio_requests_total" and m.labels.get("response_flags") in ("UO", "UH", "UF", "RL"))
        for m in metrics
    )
    if exemplar_storage_enabled is False or (has_latency_or_error_metrics and len(exemplars) == 0):
        reason = (
            "Prometheus exemplar-storage feature is disabled"
            if exemplar_storage_enabled is False
            else "Zero exemplars returned alongside active error/latency metric series"
        )
        return TelemetryFault(
            code=TelemetryDegradationCode.DROPPED_EXEMPLARS,
            severity="WARN",
            summary=f"Dropped exemplars detected: {reason}. Falling back to trace_id and request_id correlation joins.",
            affected_ids=tuple(sorted({m.name for m in metrics if "bucket" in m.name or "requests_total" in m.name})[:10]),
            recommendation="Enable `--enable-feature=exemplar-storage` in Prometheus and `enable_open_metrics: true` in the Collector Prometheus exporter.",
            details={"exemplar_storage_enabled": exemplar_storage_enabled, "exemplar_count": len(exemplars)},
        )
    return None


def detect_missing_stats(
    metrics: Sequence[MetricSeriesRecord],
    context: Optional[Dict[str, Any]] = None,
) -> Optional[TelemetryFault]:
    """
    Detect missing Envoy/Istio cluster stats (e.g. `variants/stats-missing.json` where
    `proxy_stats_matcher` only includes `.*upstream_cx_.*` and omits `pending_overflow`).
    """
    present_names = {m.name for m in metrics}
    ctx = context or {}
    matcher = ctx.get("proxy_stats_matcher", {}) if isinstance(ctx, dict) else {}
    regexes = list(matcher.get("inclusionRegexps", [])) if isinstance(matcher, dict) else []

    # Only evaluate Envoy cluster stats when mesh telemetry or proxy_stats_matcher is in play
    mesh_metrics_present = any(n.startswith(("envoy_cluster_", "istio_")) for n in present_names) or bool(regexes)
    if not mesh_metrics_present:
        return None

    missing = [stat for stat in REQUIRED_ENVOY_STATS if stat not in present_names]
    if not missing:
        return None

    return TelemetryFault(
        code=TelemetryDegradationCode.MISSING_STATS,
        severity="WARN",
        summary=(
            f"Missing {len(missing)} Envoy cluster diagnostic stat(s): {', '.join(missing)}. "
            "Circuit-breaker/outlier attribution must not treat absent stats as zero."
        ),
        affected_ids=tuple(missing),
        recommendation=(
            "Expand Istio proxyStatsMatcher.inclusionRegexps to include "
            ".*upstream_cx_.*, .*upstream_rq_pending.*, .*upstream_rq_active.*, and .*outlier_detection.*."
        ),
        details={"missing_stats": missing, "proxy_stats_matcher_regexps": regexes},
    )


def detect_blind_spot(
    metrics: Sequence[MetricSeriesRecord],
    spans: Sequence[TraceSpanRecord],
    logs: Sequence[LogRecord],
) -> Optional[TelemetryFault]:
    """Detect Scenario P-style blind spot: active error counters with zero traces and zero logs."""
    has_errors = any(
        (m.value > 0 or any((p or 0) > 0 for p in m.points))
        and (
            str(m.labels.get("response_code", "")).startswith("5")
            or m.labels.get("response_flags") in ("UO", "UH", "RL")
            or "overflow" in m.name
        )
        for m in metrics
    )
    if has_errors and not spans and not logs:
        return TelemetryFault(
            code=TelemetryDegradationCode.BLIND_SPOT,
            severity="ERROR",
            summary="Telemetry blind spot: error counters are firing while both traces and logs are completely absent.",
            affected_ids=tuple(sorted({m.name for m in metrics})[:10]),
            recommendation="Check OTLP trace/log pipelines and Collector export health; do not guess an unverified root cause.",
            details={"metric_series_count": len(metrics), "span_count": 0, "log_count": 0},
        )
    return None


# ---------------------------------------------------------------------------
# 4. 90-Second Collector Outage Tracker & Zero-Double-Count Deduplicator
# ---------------------------------------------------------------------------


class CollectorOutageTracker:
    """
    Tracks OpenTelemetry Collector liveness, enters labeled `DEGRADED:COLLECTOR_OUTAGE`
    mode during an outage (e.g., 90s Collector stop/start), and deduplicates overlapping
    catch-up telemetry batches upon recovery without double-counting.
    """

    def __init__(self, *, outage_alert_seconds: float = 30.0) -> None:
        self.outage_alert_seconds = outage_alert_seconds
        self.collector_up: bool = True
        self.outage_started_utc: Optional[datetime] = None
        self.last_outage_duration_seconds: Optional[float] = None
        self.outage_reason: str = ""
        self.outage_events: List[Dict[str, Any]] = []
        self._seen_metric_keys: Set[Tuple[Any, ...]] = set()
        self._seen_span_keys: Set[Tuple[str, str]] = set()
        self._seen_log_keys: Set[Tuple[str, str, str, str]] = set()
        self._seen_exemplar_keys: Set[Tuple[Any, ...]] = set()
        self.ingested_total: int = 0
        self.duplicates_suppressed: int = 0
        self.caught_up_after_outage: int = 0
        self._in_catchup_window: bool = False

    def record_health(self, *, is_up: bool, now_utc: datetime, reason: str = "") -> Optional[TelemetryFault]:
        ts = ensure_utc(now_utc)
        if not is_up:
            if self.collector_up:
                self.collector_up = False
                self.outage_started_utc = ts
                self.outage_reason = reason or "OpenTelemetry Collector unreachable"
                self.outage_events.append({
                    "event": "collector_outage_started",
                    "timestamp_utc": format_utc(ts),
                    "timestamp_dhaka": format_asia_dhaka(ts),
                    "reason": self.outage_reason,
                })
            elapsed = (ts - self.outage_started_utc).total_seconds() if self.outage_started_utc else 0.0
            self.last_outage_duration_seconds = round(elapsed, 2)
            return self.current_fault(ts)

        # Collector is UP
        if not self.collector_up and self.outage_started_utc is not None:
            duration = round((ts - self.outage_started_utc).total_seconds(), 2)
            self.last_outage_duration_seconds = duration
            self.collector_up = True
            self._in_catchup_window = True
            self.outage_events.append({
                "event": "collector_recovered",
                "timestamp_utc": format_utc(ts),
                "timestamp_dhaka": format_asia_dhaka(ts),
                "duration_seconds": duration,
            })
            self.outage_started_utc = None
        return self.current_fault(ts)

    def current_fault(self, now_utc: Optional[datetime] = None) -> Optional[TelemetryFault]:
        if not self.collector_up:
            elapsed = self.last_outage_duration_seconds or 0.0
            if now_utc is not None and self.outage_started_utc is not None:
                elapsed = round((ensure_utc(now_utc) - self.outage_started_utc).total_seconds(), 2)
            return TelemetryFault(
                code=TelemetryDegradationCode.COLLECTOR_OUTAGE,
                severity="ERROR",
                summary=(
                    f"OpenTelemetry Collector outage active ({elapsed:.1f}s elapsed): {self.outage_reason}. "
                    "Operating in labeled DEGRADED mode on persisted/cached telemetry."
                ),
                affected_ids=("otel-collector",),
                recommendation="Restore otel-collector; overlapping catch-up batches will be deduplicated automatically upon recovery.",
                details={
                    "state": "OUTAGE_ACTIVE",
                    "elapsed_seconds": elapsed,
                    "outage_started_utc": format_utc(self.outage_started_utc) if self.outage_started_utc else None,
                },
            )
        if self._in_catchup_window and (self.last_outage_duration_seconds or 0.0) >= self.outage_alert_seconds:
            return TelemetryFault(
                code=TelemetryDegradationCode.COLLECTOR_OUTAGE,
                severity="WARN",
                summary=(
                    f"Recovered from {self.last_outage_duration_seconds:.1f}s Collector outage; "
                    f"catch-up deduplication active (ingested={self.caught_up_after_outage}, duplicates_suppressed={self.duplicates_suppressed})."
                ),
                affected_ids=("otel-collector",),
                recommendation="Verify backfill continuity and clear degraded catch-up banner once gap window closes.",
                details={
                    "state": "RECOVERED_CATCHUP",
                    "duration_seconds": self.last_outage_duration_seconds,
                    "duplicates_suppressed": self.duplicates_suppressed,
                    "caught_up_after_outage": self.caught_up_after_outage,
                },
            )
        return None

    def current_outage_seconds(self, now_utc: Optional[datetime] = None) -> float:
        if not self.collector_up and self.outage_started_utc is not None and now_utc is not None:
            return round(max((ensure_utc(now_utc) - self.outage_started_utc).total_seconds(), 0.0), 2)
        if self._in_catchup_window and self.last_outage_duration_seconds is not None:
            return float(self.last_outage_duration_seconds)
        return 0.0

    def complete_catchup(self) -> None:
        self._in_catchup_window = False

    def ingest_batch(
        self,
        *,
        metrics: Sequence[MetricSeriesRecord] = (),
        spans: Sequence[TraceSpanRecord] = (),
        logs: Sequence[LogRecord] = (),
        exemplars: Sequence[ExemplarRecord] = (),
        is_catchup: bool = False,
    ) -> Dict[str, Any]:
        """
        Deduplicate incoming or catch-up telemetry records by deterministic identity keys
        so replayed/overlapping windows after a 90s Collector outage never double-count.
        """
        new_metrics: List[MetricSeriesRecord] = []
        new_spans: List[TraceSpanRecord] = []
        new_logs: List[LogRecord] = []
        new_exemplars: List[ExemplarRecord] = []
        batch_ingested = 0
        batch_dups = 0

        for m in metrics:
            key = (m.name, tuple(sorted(m.labels.items())), m.window_start, m.window_end, round(m.value, 6), len(m.points))
            if key in self._seen_metric_keys:
                batch_dups += 1
            else:
                self._seen_metric_keys.add(key)
                new_metrics.append(m)
                batch_ingested += 1

        for sp in spans:
            key = (sp.trace_id, sp.span_id)
            if key in self._seen_span_keys:
                batch_dups += 1
            else:
                self._seen_span_keys.add(key)
                new_spans.append(sp)
                batch_ingested += 1

        for lg in logs:
            msg_hash = hashlib.sha256(lg.message.encode("utf-8")).hexdigest()[:16]
            key = (lg.timestamp, lg.service, lg.trace_id or "", msg_hash)
            if key in self._seen_log_keys:
                batch_dups += 1
            else:
                self._seen_log_keys.add(key)
                new_logs.append(lg)
                batch_ingested += 1

        for ex in exemplars:
            key = (ex.metric_name, tuple(sorted(ex.labels.items())), ex.timestamp_utc, ex.trace_id or "", ex.span_id or "")
            if key in self._seen_exemplar_keys:
                batch_dups += 1
            else:
                self._seen_exemplar_keys.add(key)
                new_exemplars.append(ex)
                batch_ingested += 1

        self.ingested_total += batch_ingested
        self.duplicates_suppressed += batch_dups
        if is_catchup or self._in_catchup_window:
            self.caught_up_after_outage += batch_ingested

        return {
            "metrics": new_metrics,
            "spans": new_spans,
            "logs": new_logs,
            "exemplars": new_exemplars,
            "batch_ingested": batch_ingested,
            "batch_duplicates_suppressed": batch_dups,
            "totals": self.dedup_stats(),
        }

    def dedup_stats(self) -> Dict[str, int]:
        return {
            "ingested_total": self.ingested_total,
            "duplicates_suppressed": self.duplicates_suppressed,
            "caught_up_after_outage": self.caught_up_after_outage,
        }


# ---------------------------------------------------------------------------
# 5. Query Volume Bounding Guard
# ---------------------------------------------------------------------------


@dataclass
class QueryBudgetConfig:
    max_queries_per_window: int = 40
    window_seconds: int = 60
    max_series: int = 100
    max_points_per_series: int = 5000
    max_log_lines: int = 200
    max_traces: int = 50
    max_spans_per_query: int = 500
    max_range_hours: float = 72.0
    min_step_seconds: int = 15


class QueryBudgetGuard:
    """Bounds telemetry query volume (rate, row/series/trace limits, time-range, and step)."""

    def __init__(self, config: Optional[QueryBudgetConfig] = None) -> None:
        self.config = config or QueryBudgetConfig()
        self._query_log: List[Tuple[datetime, str, str]] = []
        self.clamped_requests: int = 0
        self.rejected_requests: int = 0

    def _prune(self, now_utc: datetime) -> None:
        cutoff = ensure_utc(now_utc) - timedelta(seconds=self.config.window_seconds)
        self._query_log = [item for item in self._query_log if item[0] >= cutoff]

    def consume(self, backend: str, query_desc: str, now_utc: datetime) -> Dict[str, Any]:
        ts = ensure_utc(now_utc)
        self._prune(ts)
        if len(self._query_log) >= self.config.max_queries_per_window:
            self.rejected_requests += 1
            raise QueryBudgetExceededError(
                f"Telemetry query budget exceeded ({self.config.max_queries_per_window} queries per {self.config.window_seconds}s window).",
                f"Backend '{backend}' refused query '{query_desc[:80]}' to protect Prometheus/Loki/Tempo from query amplification.",
            )
        self._query_log.append((ts, backend, query_desc[:120]))
        return self.status(ts)

    def clamp_limit(self, kind: str, requested: Optional[int]) -> Tuple[int, bool]:
        cap = {
            "metrics": self.config.max_series,
            "logs": self.config.max_log_lines,
            "traces": self.config.max_traces,
            "spans": self.config.max_spans_per_query,
        }.get(kind, self.config.max_series)
        if requested is None:
            return cap, False
        if requested < 1:
            self.clamped_requests += 1
            return 1, True
        if requested > cap:
            self.clamped_requests += 1
            return cap, True
        return requested, False

    def bound_range_query(
        self,
        start_utc: datetime,
        end_utc: datetime,
        step_seconds: int,
    ) -> Tuple[datetime, datetime, int, bool]:
        """Clamp query_range time window and step to protect TSDB cardinality and memory."""
        s = ensure_utc(start_utc)
        e = ensure_utc(end_utc)
        clamped = False
        if e < s:
            s, e = e, s
            clamped = True
        max_delta = timedelta(hours=self.config.max_range_hours)
        if (e - s) > max_delta:
            s = e - max_delta
            clamped = True
        eff_step = max(int(step_seconds), self.config.min_step_seconds)
        if eff_step != step_seconds:
            clamped = True
        total_sec = max((e - s).total_seconds(), 1.0)
        if total_sec / eff_step > self.config.max_points_per_series:
            eff_step = max(eff_step, int(total_sec // self.config.max_points_per_series) + 1)
            clamped = True
        if clamped:
            self.clamped_requests += 1
        return s, e, eff_step, clamped

    def status(self, now_utc: Optional[datetime] = None) -> Dict[str, Any]:
        if now_utc is not None:
            self._prune(now_utc)
        used = len(self._query_log)
        return {
            "queries_in_window": used,
            "max_queries_per_window": self.config.max_queries_per_window,
            "remaining_queries": max(self.config.max_queries_per_window - used, 0),
            "window_seconds": self.config.window_seconds,
            "clamped_requests": self.clamped_requests,
            "rejected_requests": self.rejected_requests,
            "limits": {
                "max_series": self.config.max_series,
                "max_points_per_series": self.config.max_points_per_series,
                "max_log_lines": self.config.max_log_lines,
                "max_traces": self.config.max_traces,
                "max_spans_per_query": self.config.max_spans_per_query,
                "max_range_hours": self.config.max_range_hours,
                "min_step_seconds": self.config.min_step_seconds,
            },
        }


# ---------------------------------------------------------------------------
# 6. Unified Pipeline Health Evaluator
# ---------------------------------------------------------------------------


def evaluate_telemetry_pipeline_health(
    *,
    metrics: Sequence[MetricSeriesRecord],
    exemplars: Sequence[ExemplarRecord],
    spans: Sequence[TraceSpanRecord],
    logs: Sequence[LogRecord],
    context: Optional[Dict[str, Any]] = None,
    exemplar_storage_enabled: Optional[bool] = None,
    outage_tracker: Optional[CollectorOutageTracker] = None,
    budget_guard: Optional[QueryBudgetGuard] = None,
    now_utc: Optional[datetime] = None,
) -> PipelineHealthReport:
    """Run all R7 telemetry pipeline fault detectors and compute labeled degraded mode."""
    faults: List[TelemetryFault] = []

    if outage_tracker is not None:
        outage_fault = outage_tracker.current_fault(now_utc)
        if outage_fault is not None:
            faults.append(outage_fault)

    for detector_fault in (
        detect_broken_traceparent(spans),
        detect_split_tail_sampling(spans),
        detect_dropped_exemplars(metrics, exemplars, exemplar_storage_enabled=exemplar_storage_enabled),
        detect_missing_stats(metrics, context=context),
        detect_blind_spot(metrics, spans, logs),
    ):
        if detector_fault is not None:
            faults.append(detector_fault)

    labels = tuple(f"DEGRADED:{f.code.value}" for f in faults)
    degraded = len(faults) > 0
    return PipelineHealthReport(
        degraded=degraded,
        mode="DEGRADED" if degraded else "NORMAL",
        degradation_labels=labels,
        faults=tuple(faults),
        collector_up=outage_tracker.collector_up if outage_tracker else True,
        collector_outage_seconds=outage_tracker.last_outage_duration_seconds if outage_tracker else None,
        dedup_stats=outage_tracker.dedup_stats() if outage_tracker else {
            "ingested_total": 0,
            "duplicates_suppressed": 0,
            "caught_up_after_outage": 0,
        },
        query_budget=budget_guard.status(now_utc) if budget_guard else {},
    )

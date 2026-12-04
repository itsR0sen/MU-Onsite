"""
Pure Domain R9 Multi-Signal Correlation Engine & Evidence Graph (Part II, R9).

Zero framework, HTTP, database, LLM, or adapter imports.

Correlates across all 7 signals:
  1. Metrics (instant/range series & Envoy/Istio counters)
  2. Logs (structured/unstructured + reporter/flags)
  3. Traces (spans + parent/child topology)
  4. Request IDs (request_id / x-request-id / REQ-NNNNN)
  5. Exemplars (metric -> trace_id / span_id / request_id)
  6. Normalized labels (service.name, source.service, destination.service, http.response.status_code)
  7. Change events (Git, GitOps, Kubernetes audit, feature flags)

Guarantees:
  - Every claim references persisted evidence IDs AND the exact query or source location used.
  - Failed cross-signal joins are emitted as explicit EvidenceGap records (never silently dropped).
  - Orphan CLIENT spans and missing downstream SERVER spans are explicitly treated as evidence
    (of broken propagation / caller-side rejection / unsampled spans), NEVER as proof of service failure.
  - Produces a structured EvidenceGraph containing SUPPORTS, CONTRADICTS, CORRELATES_WITH, and GAP_IN edges.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from chabagan.domain.models import (
    ChangeEventRecord,
    ExemplarRecord,
    LogRecord,
    MetricSeriesRecord,
    TraceSpanRecord,
)
from chabagan.domain.telemetry_diagnostics import (
    correlate_telemetry,
    normalize_metric_labels,
    normalize_service_identifier,
)


class EvidenceGapCode(str, Enum):
    FAILED_EXEMPLAR_TO_TRACE_JOIN = "FAILED_EXEMPLAR_TO_TRACE_JOIN"
    FAILED_TRACE_TO_LOG_JOIN = "FAILED_TRACE_TO_LOG_JOIN"
    FAILED_LOG_TO_TRACE_JOIN = "FAILED_LOG_TO_TRACE_JOIN"
    FAILED_REQUEST_ID_JOIN = "FAILED_REQUEST_ID_JOIN"
    ORPHAN_CLIENT_SPAN = "ORPHAN_CLIENT_SPAN"
    MISSING_DOWNSTREAM_SERVER_SPAN = "MISSING_DOWNSTREAM_SERVER_SPAN"
    NO_CORRELATED_CHANGE_EVENT = "NO_CORRELATED_CHANGE_EVENT"
    TELEMETRY_BLIND_SPOT = "TELEMETRY_BLIND_SPOT"


class EdgeRelation(str, Enum):
    SUPPORTS = "SUPPORTS"
    CONTRADICTS = "CONTRADICTS"
    CORRELATES_WITH = "CORRELATES_WITH"
    GAP_IN = "GAP_IN"


@dataclass(frozen=True)
class EvidenceProvenance:
    """Grounded citation linking a claim to a persisted evidence ID and exact query/source location."""

    evidence_id: str
    kind: str  # metric | log | trace | exemplar | request_observation | change_event
    query_or_source: str
    persisted_dedup_key: Optional[str] = None
    normalized_labels: Dict[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not self.evidence_id or not self.evidence_id.strip():
            raise ValueError("EvidenceProvenance requires a non-empty persisted evidence_id.")
        if not self.query_or_source or not self.query_or_source.strip():
            raise ValueError("EvidenceProvenance requires a non-empty query_or_source location.")

    def to_dict(self) -> Dict[str, Any]:
        return {
            "evidence_id": self.evidence_id,
            "kind": self.kind,
            "query_or_source": self.query_or_source,
            "persisted_dedup_key": self.persisted_dedup_key,
            "normalized_labels": dict(self.normalized_labels),
        }


@dataclass(frozen=True)
class EvidenceGap:
    """Explicit record of a failed cross-signal join or incomplete span topology."""

    gap_id: str
    code: EvidenceGapCode
    summary: str
    affected_evidence_ids: Tuple[str, ...]
    query_or_source: str
    proves_service_failure: bool = False
    interpretation: str = ""
    details: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "gap_id": self.gap_id,
            "code": self.code.value,
            "summary": self.summary,
            "affected_evidence_ids": list(self.affected_evidence_ids),
            "query_or_source": self.query_or_source,
            "proves_service_failure": self.proves_service_failure,
            "interpretation": self.interpretation,
            "details": dict(self.details),
        }


@dataclass(frozen=True)
class SpanTopologyAssessment:
    """Assessment of orphan CLIENT spans and missing downstream SERVER spans (evidence, not proof)."""

    trace_id: str
    span_id: str
    evidence_id: str
    condition: str  # orphan_client_span | missing_downstream_server_span
    caller_service: str
    target_service: Optional[str]
    proves_service_failure: bool
    interpretation: str
    competing_explanations: Tuple[str, ...]
    query_or_source: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "trace_id": self.trace_id,
            "span_id": self.span_id,
            "evidence_id": self.evidence_id,
            "condition": self.condition,
            "caller_service": self.caller_service,
            "target_service": self.target_service,
            "proves_service_failure": self.proves_service_failure,
            "interpretation": self.interpretation,
            "competing_explanations": list(self.competing_explanations),
            "query_or_source": self.query_or_source,
        }


@dataclass(frozen=True)
class CorrelatedClaim:
    """A correlation claim grounded strictly in persisted evidence IDs and query/source provenance."""

    claim_id: str
    hypothesis_key: str
    statement: str
    status: str  # SUPPORTED | CONTRADICTED | INCONCLUSIVE
    supporting_evidence: Tuple[EvidenceProvenance, ...]
    contradicting_evidence: Tuple[EvidenceProvenance, ...] = field(default_factory=tuple)
    evidence_gap_ids: Tuple[str, ...] = field(default_factory=tuple)
    notes: str = ""

    def __post_init__(self) -> None:
        if not self.supporting_evidence and not self.contradicting_evidence:
            raise ValueError(
                f"CorrelatedClaim '{self.claim_id}' must reference at least one persisted evidence record."
            )

    @property
    def evidence_ids(self) -> Tuple[str, ...]:
        seen: List[str] = []
        for p in self.supporting_evidence + self.contradicting_evidence:
            if p.evidence_id not in seen:
                seen.append(p.evidence_id)
        return tuple(seen)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "claim_id": self.claim_id,
            "hypothesis_key": self.hypothesis_key,
            "statement": self.statement,
            "status": self.status,
            "evidence_ids": list(self.evidence_ids),
            "supporting_evidence": [p.to_dict() for p in self.supporting_evidence],
            "contradicting_evidence": [p.to_dict() for p in self.contradicting_evidence],
            "evidence_gap_ids": list(self.evidence_gap_ids),
            "notes": self.notes,
        }


@dataclass(frozen=True)
class EvidenceGraphNode:
    id: str
    node_type: str  # claim | metric | log | trace | exemplar | request | change_event | gap
    label: str
    service: Optional[str] = None
    persisted_id: Optional[str] = None
    query_or_source: str = ""
    attributes: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "node_type": self.node_type,
            "label": self.label,
            "service": self.service,
            "persisted_id": self.persisted_id,
            "query_or_source": self.query_or_source,
            "attributes": dict(self.attributes),
        }


@dataclass(frozen=True)
class EvidenceGraphEdge:
    source_id: str
    target_id: str
    relation: EdgeRelation
    rationale: str
    query_or_source: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return {
            "source_id": self.source_id,
            "target_id": self.target_id,
            "relation": self.relation.value,
            "rationale": self.rationale,
            "query_or_source": self.query_or_source,
        }


@dataclass(frozen=True)
class EvidenceGraph:
    nodes: Tuple[EvidenceGraphNode, ...]
    edges: Tuple[EvidenceGraphEdge, ...]

    def supporting_edges_for(self, claim_id: str) -> List[EvidenceGraphEdge]:
        return [e for e in self.edges if e.target_id == claim_id and e.relation == EdgeRelation.SUPPORTS]

    def contradicting_edges_for(self, claim_id: str) -> List[EvidenceGraphEdge]:
        return [e for e in self.edges if e.target_id == claim_id and e.relation == EdgeRelation.CONTRADICTS]

    def gap_edges_for(self, claim_id: str) -> List[EvidenceGraphEdge]:
        return [e for e in self.edges if e.target_id == claim_id and e.relation == EdgeRelation.GAP_IN]

    def to_mermaid(self) -> str:
        lines = ["flowchart LR"]
        for n in self.nodes:
            safe_id = n.id.replace("-", "_").replace(":", "_").replace(".", "_")
            safe_lbl = n.label.replace('"', "'")
            lines.append(f'    {safe_id}["{n.node_type.upper()}: {safe_lbl}"]')
        for e in self.edges:
            s_id = e.source_id.replace("-", "_").replace(":", "_").replace(".", "_")
            t_id = e.target_id.replace("-", "_").replace(":", "_").replace(".", "_")
            arrow = "-.->" if e.relation in (EdgeRelation.CONTRADICTS, EdgeRelation.GAP_IN) else "-->"
            lines.append(f"    {s_id} {arrow}|{e.relation.value}| {t_id}")
        return "\n".join(lines)

    def to_dict(self) -> Dict[str, Any]:
        counts = {rel.value: 0 for rel in EdgeRelation}
        for e in self.edges:
            counts[e.relation.value] += 1
        return {
            "summary": {
                "node_count": len(self.nodes),
                "edge_count": len(self.edges),
                "supports_count": counts[EdgeRelation.SUPPORTS.value],
                "contradicts_count": counts[EdgeRelation.CONTRADICTS.value],
                "correlates_count": counts[EdgeRelation.CORRELATES_WITH.value],
                "gap_count": counts[EdgeRelation.GAP_IN.value],
            },
            "nodes": [n.to_dict() for n in self.nodes],
            "edges": [e.to_dict() for e in self.edges],
            "mermaid": self.to_mermaid(),
        }


@dataclass(frozen=True)
class R9CorrelationReport:
    source_location: str
    claims: Tuple[CorrelatedClaim, ...]
    evidence_gaps: Tuple[EvidenceGap, ...]
    span_topology_assessments: Tuple[SpanTopologyAssessment, ...]
    normalized_label_correlations: Tuple[Dict[str, Any], ...]
    change_correlations: Tuple[Dict[str, Any], ...]
    signal_joins: Tuple[Dict[str, Any], ...]
    evidence_graph: EvidenceGraph

    def to_dict(self) -> Dict[str, Any]:
        return {
            "source_location": self.source_location,
            "claims": [c.to_dict() for c in self.claims],
            "evidence_gaps": [g.to_dict() for g in self.evidence_gaps],
            "span_topology_assessments": [a.to_dict() for a in self.span_topology_assessments],
            "normalized_label_correlations": list(self.normalized_label_correlations),
            "change_correlations": list(self.change_correlations),
            "signal_joins": list(self.signal_joins),
            "evidence_graph": self.evidence_graph.to_dict(),
        }


# ---------------------------------------------------------------------------
# Internal Helpers
# ---------------------------------------------------------------------------


def _span_kind_norm(kind: str) -> str:
    s = str(kind).upper().strip()
    if s in ("2", "SERVER", "SPAN_KIND_SERVER"):
        return "SERVER"
    if s in ("3", "CLIENT", "SPAN_KIND_CLIENT"):
        return "CLIENT"
    if s in ("1", "INTERNAL", "SPAN_KIND_INTERNAL"):
        return "INTERNAL"
    return s or "UNSPECIFIED"


def _span_is_error(sp: TraceSpanRecord) -> bool:
    sc = str(sp.status_code).upper()
    if sc in ("ERROR", "2", "STATUS_CODE_ERROR"):
        return True
    code = sp.attributes.get("http.response.status_code", sp.attributes.get("http.status_code"))
    try:
        return code is not None and int(code) >= 500
    except (TypeError, ValueError):
        return False


def _metric_has_activity(m: MetricSeriesRecord) -> bool:
    if m.points:
        vals = [p for p in m.points if p is not None]
        if not vals:
            return False
        if m.series_type == "gauge":
            return max(vals) > 0
        # Cumulative counter delta (safe across resets)
        delta = 0.0
        prev = vals[0]
        for cur in vals[1:]:
            delta += (cur - prev) if cur >= prev else cur
            prev = cur
        return delta > 0 or (len(vals) == 1 and vals[0] > 0)
    return m.value > 0


def _promql_for_metric(m: MetricSeriesRecord) -> str:
    lbls = ",".join(
        f'{k}="{v}"'
        for k, v in sorted(m.labels.items())
        if not k.startswith(("service.", "destination.", "source.", "http."))
    )
    return f"{m.name}{{{lbls}}}" if lbls else m.name


def _logql_for_log(lg: LogRecord) -> str:
    base = f'{{service_name="{lg.service}"}}'
    if lg.trace_id:
        return f'{base} | trace_id="{lg.trace_id}"'
    if lg.request_id:
        return f'{base} |= "{lg.request_id}"'
    return base


def _traceql_for_span(sp: TraceSpanRecord) -> str:
    if sp.trace_id:
        return f'{{trace:id="{sp.trace_id}" && resource.service.name="{sp.service}"}}'
    return f'{{resource.service.name="{sp.service}" && status=error}}'


def _provenance(
    evidence_id: str,
    kind: str,
    query: str,
    source_location: str,
    persisted_id_map: Dict[str, str],
    normalized_labels: Optional[Dict[str, str]] = None,
) -> EvidenceProvenance:
    return EvidenceProvenance(
        evidence_id=evidence_id,
        kind=kind,
        query_or_source=f"{query} | source:{source_location}#{evidence_id}",
        persisted_dedup_key=persisted_id_map.get(evidence_id),
        normalized_labels=dict(normalized_labels or {}),
    )


# ---------------------------------------------------------------------------
# Main R9 Correlation & Evidence Graph Builder
# ---------------------------------------------------------------------------


def build_r9_correlation_report(
    *,
    metrics: Sequence[MetricSeriesRecord],
    exemplars: Sequence[ExemplarRecord],
    spans: Sequence[TraceSpanRecord],
    logs: Sequence[LogRecord],
    changes: Sequence[ChangeEventRecord],
    request_observations: Optional[Dict[str, Any]] = None,
    context: Optional[Dict[str, Any]] = None,
    source_location: str = "fixture:unknown",
    persisted_id_map: Optional[Dict[str, str]] = None,
) -> R9CorrelationReport:
    """
    Correlate metrics, logs, traces, request IDs, exemplars, normalized labels, and change events
    into grounded claims, explicit failed-join gaps, span topology assessments, and an EvidenceGraph.
    """
    pid_map = dict(persisted_id_map or {})
    nodes: Dict[str, EvidenceGraphNode] = {}
    edges: List[EvidenceGraphEdge] = []

    def add_node(node: EvidenceGraphNode) -> None:
        if node.id not in nodes:
            nodes[node.id] = node

    # Index records with normalized labels
    norm_metrics: List[Tuple[MetricSeriesRecord, Dict[str, str]]] = [
        (m, normalize_metric_labels(m.labels)) for m in metrics
    ]
    spans_by_trace: Dict[str, List[TraceSpanRecord]] = {}
    spans_by_req: Dict[str, List[TraceSpanRecord]] = {}
    for sp in spans:
        if sp.trace_id:
            spans_by_trace.setdefault(sp.trace_id, []).append(sp)
        if sp.request_id:
            spans_by_req.setdefault(sp.request_id, []).append(sp)

    logs_by_trace: Dict[str, List[LogRecord]] = {}
    logs_by_req: Dict[str, List[LogRecord]] = {}
    for lg in logs:
        if lg.trace_id:
            logs_by_trace.setdefault(lg.trace_id, []).append(lg)
        if lg.request_id:
            logs_by_req.setdefault(lg.request_id, []).append(lg)

    # 1. Cross-signal exemplar / trace_id / request_id joins
    signal_joins = correlate_telemetry(
        metrics=metrics,
        exemplars=exemplars,
        spans=spans,
        logs=logs,
        request_observations=request_observations,
    )

    # Register exemplar nodes & CORRELATES_WITH edges
    for idx, ex in enumerate(exemplars, start=1):
        ex_id = f"EXM-{idx:03d}"
        q = f'promql:query_exemplars({ex.metric_name}) | source:{source_location}#{ex_id}'
        add_node(
            EvidenceGraphNode(
                id=ex_id,
                node_type="exemplar",
                label=f"{ex.metric_name}={ex.value} (trace={ex.trace_id or 'none'})",
                service=ex.labels.get("service") or ex.labels.get("destination_service"),
                persisted_id=pid_map.get(ex_id, ex_id),
                query_or_source=q,
                attributes={"trace_id": ex.trace_id, "span_id": ex.span_id, "request_id": ex.request_id},
            )
        )
        if ex.trace_id and ex.trace_id in spans_by_trace:
            for sp in spans_by_trace[ex.trace_id]:
                edges.append(
                    EvidenceGraphEdge(
                        source_id=ex_id,
                        target_id=sp.id,
                        relation=EdgeRelation.CORRELATES_WITH,
                        rationale=f"Joined exemplar to trace span via trace_id={ex.trace_id}.",
                        query_or_source=q,
                    )
                )

    # Register trace -> log & request_id CORRELATES_WITH edges
    for sp in spans:
        sp_prov = _provenance(sp.id, "trace", f"traceql:{_traceql_for_span(sp)}", source_location, pid_map, sp.attributes)
        add_node(
            EvidenceGraphNode(
                id=sp.id,
                node_type="trace",
                label=f"{sp.service} {_span_kind_norm(sp.span_kind)} ({sp.status_code})",
                service=sp.service,
                persisted_id=pid_map.get(sp.id, sp.id),
                query_or_source=sp_prov.query_or_source,
                attributes={"trace_id": sp.trace_id, "span_id": sp.span_id, "parent_span_id": sp.parent_span_id, "request_id": sp.request_id},
            )
        )
    for lg in logs:
        lg_prov = _provenance(lg.id, "log", f"logql:{_logql_for_log(lg)}", source_location, pid_map, lg.attributes)
        add_node(
            EvidenceGraphNode(
                id=lg.id,
                node_type="log",
                label=f"{lg.service} [{lg.level.upper()}] {lg.message[:42]}",
                service=lg.service,
                persisted_id=pid_map.get(lg.id, lg.id),
                query_or_source=lg_prov.query_or_source,
                attributes={"trace_id": lg.trace_id, "request_id": lg.request_id, "reporter": lg.attributes.get("reporter")},
            )
        )
        if lg.trace_id and lg.trace_id in spans_by_trace:
            first_sp = spans_by_trace[lg.trace_id][0]
            edges.append(
                EvidenceGraphEdge(
                    source_id=lg.id,
                    target_id=first_sp.id,
                    relation=EdgeRelation.CORRELATES_WITH,
                    rationale=f"Joined log to trace via trace_id={lg.trace_id}.",
                    query_or_source=lg_prov.query_or_source,
                )
            )
        elif lg.request_id and lg.request_id in spans_by_req:
            first_sp = spans_by_req[lg.request_id][0]
            edges.append(
                EvidenceGraphEdge(
                    source_id=lg.id,
                    target_id=first_sp.id,
                    relation=EdgeRelation.CORRELATES_WITH,
                    rationale=f"Joined log to trace via request_id={lg.request_id}.",
                    query_or_source=lg_prov.query_or_source,
                )
            )

    # 2. Detect explicit failed joins & Span Topology Assessments (orphan CLIENT / missing SERVER spans)
    gaps: List[EvidenceGap] = []
    span_assessments: List[SpanTopologyAssessment] = []
    gap_seq = 0

    def next_gap_id() -> str:
        nonlocal gap_seq
        gap_seq += 1
        return f"GAP-{gap_seq:03d}"

    # 2a. Failed exemplar -> trace join (or missing exemplars altogether)
    unmatched_exemplars = [
        f"EXM-{idx:03d}"
        for idx, ex in enumerate(exemplars, start=1)
        if not ex.trace_id or ex.trace_id not in spans_by_trace
    ]
    if unmatched_exemplars:
        gaps.append(
            EvidenceGap(
                gap_id=next_gap_id(),
                code=EvidenceGapCode.FAILED_EXEMPLAR_TO_TRACE_JOIN,
                summary=f"{len(unmatched_exemplars)} exemplar(s) could not be joined to any persisted trace span.",
                affected_evidence_ids=tuple(unmatched_exemplars),
                query_or_source=f"promql:query_exemplars(*) | source:{source_location}",
                proves_service_failure=False,
                interpretation="Exemplar trace_id missing from trace store (tail-sampled out, split sampler, or retention mismatch).",
            )
        )
    elif not exemplars and any(_metric_has_activity(m) for m, _ in norm_metrics):
        err_m_ids = tuple(m.id for m, nl in norm_metrics if nl.get("http.response.status_code", "").startswith("5") or "overflow" in m.name)[:6]
        if err_m_ids:
            gaps.append(
                EvidenceGap(
                    gap_id=next_gap_id(),
                    code=EvidenceGapCode.FAILED_EXEMPLAR_TO_TRACE_JOIN,
                    summary="No exemplars available to join error/latency metrics directly to traces; fell back to normalized labels and trace_id/request_id joins.",
                    affected_evidence_ids=err_m_ids,
                    query_or_source=f"promql:query_exemplars(*) | source:{source_location}",
                    proves_service_failure=False,
                    interpretation="Exemplar storage disabled or absent in source; metric-to-trace linkage is label-based rather than exemplar-based.",
                )
            )

    # 2b. Failed trace -> log join & orphan CLIENT / missing SERVER span topology
    for tid, tlist in sorted(spans_by_trace.items()):
        err_spans = [s for s in tlist if _span_is_error(s)]
        if err_spans and tid not in logs_by_trace:
            # Check if joined via request_id instead
            req_matched = any(s.request_id and s.request_id in logs_by_req for s in err_spans)
            if not req_matched:
                gaps.append(
                    EvidenceGap(
                        gap_id=next_gap_id(),
                        code=EvidenceGapCode.FAILED_TRACE_TO_LOG_JOIN,
                        summary=f"Error trace '{tid}' has no matching log lines by trace_id or request_id.",
                        affected_evidence_ids=tuple(s.id for s in err_spans),
                        query_or_source=f'logql:{{service_name=~".+"}} | trace_id="{tid}" | source:{source_location}',
                        proves_service_failure=False,
                        interpretation="Log pipeline may be sampled, delayed, or missing trace_id injection.",
                    )
                )

        # Span topology: orphan CLIENT spans & missing downstream SERVER spans
        children_by_parent: Dict[str, List[TraceSpanRecord]] = {}
        for s in tlist:
            if s.parent_span_id:
                children_by_parent.setdefault(s.parent_span_id, []).append(s)

        for s in tlist:
            kind = _span_kind_norm(s.span_kind)
            dest = s.attributes.get("destination.service") or normalize_service_identifier(
                s.attributes.get("server.address") or s.attributes.get("upstream_cluster")
            )
            q_src = f"traceql:{_traceql_for_span(s)} | source:{source_location}#{s.id}"

            # Orphan CLIENT span (no parent_span_id)
            if kind == "CLIENT" and not (s.parent_span_id or "").strip():
                assess = SpanTopologyAssessment(
                    trace_id=tid,
                    span_id=s.span_id,
                    evidence_id=s.id,
                    condition="orphan_client_span",
                    caller_service=s.service,
                    target_service=dest,
                    proves_service_failure=False,
                    interpretation=(
                        f"Orphan CLIENT span {s.id} ({s.service} -> {dest or 'unknown'}) lacks parent_span_id; "
                        "this is evidence of broken traceparent propagation or split tail sampling, NOT proof of downstream service failure."
                    ),
                    competing_explanations=(
                        "Broken W3C traceparent propagation in caller or proxy",
                        "Split tail sampling dropped the parent SERVER span",
                    ),
                    query_or_source=q_src,
                )
                span_assessments.append(assess)
                gaps.append(
                    EvidenceGap(
                        gap_id=next_gap_id(),
                        code=EvidenceGapCode.ORPHAN_CLIENT_SPAN,
                        summary=assess.interpretation,
                        affected_evidence_ids=(s.id,),
                        query_or_source=q_src,
                        proves_service_failure=False,
                        interpretation=assess.interpretation,
                        details={"trace_id": tid, "span_id": s.span_id, "target_service": dest},
                    )
                )

            # CLIENT error span with NO child downstream SERVER span
            if kind == "CLIENT" and _span_is_error(s):
                child_servers = [
                    ch for ch in children_by_parent.get(s.span_id, [])
                    if _span_kind_norm(ch.span_kind) == "SERVER"
                ]
                if not child_servers:
                    flags = s.attributes.get("response_flags")
                    assess = SpanTopologyAssessment(
                        trace_id=tid,
                        span_id=s.span_id,
                        evidence_id=s.id,
                        condition="missing_downstream_server_span",
                        caller_service=s.service,
                        target_service=dest,
                        proves_service_failure=False,
                        interpretation=(
                            f"CLIENT error span {s.id} ({s.service} -> {dest or 'unknown'}, response_flags={flags or 'none'}) "
                            "has no child downstream SERVER span; this is evidence the call failed before reaching downstream "
                            "or the downstream span was dropped—NOT proof that the downstream service itself failed."
                        ),
                        competing_explanations=(
                            "Caller-side Envoy circuit breaker / overflow (UO) rejected request before upstream delivery",
                            "Downstream SERVER span dropped by split tail sampling or Collector outage",
                            "Network/TLS connection failure before downstream server instrumentation",
                        ),
                        query_or_source=q_src,
                    )
                    span_assessments.append(assess)
                    gaps.append(
                        EvidenceGap(
                            gap_id=next_gap_id(),
                            code=EvidenceGapCode.MISSING_DOWNSTREAM_SERVER_SPAN,
                            summary=assess.interpretation,
                            affected_evidence_ids=(s.id,),
                            query_or_source=q_src,
                            proves_service_failure=False,
                            interpretation=assess.interpretation,
                            details={"trace_id": tid, "span_id": s.span_id, "target_service": dest, "response_flags": flags},
                        )
                    )

    # 2c. Failed log -> trace join
    for lg in logs:
        if lg.level.upper() in ("ERROR", "WARN"):
            if lg.trace_id and lg.trace_id not in spans_by_trace:
                gaps.append(
                    EvidenceGap(
                        gap_id=next_gap_id(),
                        code=EvidenceGapCode.FAILED_LOG_TO_TRACE_JOIN,
                        summary=f"Log '{lg.id}' references trace_id='{lg.trace_id}' which has no matching trace spans.",
                        affected_evidence_ids=(lg.id,),
                        query_or_source=f"traceql:{{trace:id=\"{lg.trace_id}\"}} | source:{source_location}#{lg.id}",
                        proves_service_failure=False,
                        interpretation="Referenced trace was not persisted or was dropped by sampling/Collector outage.",
                    )
                )
            elif not lg.trace_id and not (lg.request_id and lg.request_id in spans_by_req):
                gaps.append(
                    EvidenceGap(
                        gap_id=next_gap_id(),
                        code=EvidenceGapCode.FAILED_LOG_TO_TRACE_JOIN,
                        summary=f"Log '{lg.id}' ({lg.service}) has no trace_id and no trace match by request_id.",
                        affected_evidence_ids=(lg.id,),
                        query_or_source=f"logql:{_logql_for_log(lg)} | source:{source_location}#{lg.id}",
                        proves_service_failure=False,
                        interpretation="Log lacks trace context; correlate using normalized service labels and timestamp window.",
                    )
                )

    # 2d. Failed request_id joins (request_id present in logs/spans but absent on the other side)
    all_req_ids = sorted(set(logs_by_req.keys()) | set(spans_by_req.keys()))
    for rid in all_req_ids:
        in_logs = rid in logs_by_req
        in_spans = rid in spans_by_req
        if in_logs != in_spans:
            aff = tuple(lg.id for lg in logs_by_req.get(rid, [])) + tuple(sp.id for sp in spans_by_req.get(rid, []))
            missing_side = "trace spans" if in_logs else "logs"
            gaps.append(
                EvidenceGap(
                    gap_id=next_gap_id(),
                    code=EvidenceGapCode.FAILED_REQUEST_ID_JOIN,
                    summary=f"request_id='{rid}' present in {'logs' if in_logs else 'traces'} but not joined in {missing_side}.",
                    affected_evidence_ids=aff,
                    query_or_source=f'request_id="{rid}" | source:{source_location}',
                    proves_service_failure=False,
                    interpretation=f"Cross-signal join on request_id='{rid}' failed on {missing_side}.",
                )
            )

    # 2e. Telemetry blind spot (error metrics with zero logs and zero spans)
    active_err_metrics = [
        (m, nl)
        for m, nl in norm_metrics
        if _metric_has_activity(m)
        and (
            nl.get("http.response.status_code", "").startswith("5")
            or nl.get("response_flags") in ("UO", "UH", "RL")
            or "overflow" in m.name
            or "ejections" in m.name
            or "errors_total" in m.name
        )
    ]
    if active_err_metrics and not spans and not logs:
        gaps.append(
            EvidenceGap(
                gap_id=next_gap_id(),
                code=EvidenceGapCode.TELEMETRY_BLIND_SPOT,
                summary="Metrics report active failures while both trace and log pipelines returned zero records.",
                affected_evidence_ids=tuple(m.id for m, _ in active_err_metrics[:6]),
                query_or_source=f"promql:active_error_metrics | source:{source_location}",
                proves_service_failure=False,
                interpretation="Blind spot prevents tracing call path; do not attribute without log/trace confirmation.",
            )
        )

    # 3. Normalized label correlations (group metrics, spans, logs, and change events by canonical service/edge)
    service_buckets: Dict[str, Dict[str, List[str]]] = {}

    def _bucket(svc: str) -> Dict[str, List[str]]:
        return service_buckets.setdefault(svc, {"metrics": [], "logs": [], "traces": [], "changes": []})

    for m, nl in norm_metrics:
        m_prov = _provenance(m.id, "metric", f"promql:{_promql_for_metric(m)}", source_location, pid_map, nl)
        add_node(
            EvidenceGraphNode(
                id=m.id,
                node_type="metric",
                label=f"{m.name}={m.value:g} ({nl.get('destination.service') or nl.get('service.name') or 'mesh'})",
                service=nl.get("destination.service") or nl.get("service.name"),
                persisted_id=pid_map.get(m.id, m.id),
                query_or_source=m_prov.query_or_source,
                attributes={"active": _metric_has_activity(m), **nl},
            )
        )
        for svc_key in (nl.get("destination.service"), nl.get("service.name"), nl.get("source.service")):
            if svc_key and m.id not in _bucket(svc_key)["metrics"]:
                _bucket(svc_key)["metrics"].append(m.id)

    for sp in spans:
        for svc_key in (sp.service, sp.attributes.get("destination.service")):
            if svc_key and sp.id not in _bucket(str(svc_key))["traces"]:
                _bucket(str(svc_key))["traces"].append(sp.id)

    for lg in logs:
        for svc_key in (lg.service, lg.attributes.get("destination.service")):
            if svc_key and lg.id not in _bucket(str(svc_key))["logs"]:
                _bucket(str(svc_key))["logs"].append(lg.id)

    # 4. Correlate change events with affected normalized downstream target services & active overflow/error signals
    affected_dest_services: Set[str] = set()
    for m, nl in active_err_metrics:
        if nl.get("destination.service") and (
            nl.get("reporter") == "source"
            or "overflow" in m.name
            or "ejections" in m.name
            or nl.get("response_flags") in ("UO", "UH", "RL")
        ):
            affected_dest_services.add(nl["destination.service"])
    for sp in spans:
        if _span_is_error(sp) and _span_kind_norm(sp.span_kind) == "CLIENT" and sp.attributes.get("destination.service"):
            affected_dest_services.add(str(sp.attributes["destination.service"]))
    for lg in logs:
        if lg.level.upper() in ("ERROR", "WARN") and lg.attributes.get("destination.service"):
            affected_dest_services.add(str(lg.attributes["destination.service"]))
    # Fallback when no caller-side edge exists (e.g. direct destination 5xx only)
    if not affected_dest_services:
        for m, nl in active_err_metrics:
            if nl.get("destination.service"):
                affected_dest_services.add(nl["destination.service"])

    change_correlations: List[Dict[str, Any]] = []
    correlated_changes: List[ChangeEventRecord] = []
    unrelated_changes: List[ChangeEventRecord] = []

    for ch in changes:
        ch_target = normalize_service_identifier(ch.object_name) or ch.object_name
        if ch_target:
            _bucket(ch_target)["changes"].append(ch.id)
        src_loc = f"change:{ch.source}:{ch.repository or ch.path or ch.object_name}@{ch.commit_sha or ch.committed_at}"
        ch_prov = _provenance(ch.id, "change_event", src_loc, source_location, pid_map, {"target.service": ch_target or ""})
        add_node(
            EvidenceGraphNode(
                id=ch.id,
                node_type="change_event",
                label=f"{ch.source}:{ch.object_kind}/{ch.object_name} {ch.field or ch.message[:28]}",
                service=ch_target,
                persisted_id=pid_map.get(ch.id, ch.id),
                query_or_source=ch_prov.query_or_source,
                attributes={
                    "source": ch.source,
                    "committed_at": ch.committed_at,
                    "field": ch.field,
                    "previous_value": ch.previous_value,
                    "current_value": ch.current_value,
                },
            )
        )
        matches_service = bool(ch_target and ch_target in affected_dest_services)
        is_mesh_pool_or_outlier = any(
            tok in (ch.field or "").lower()
            for tok in ("connectionpool", "maxconnections", "maxpendingrequests", "http2maxrequests", "outlierdetection", "ratelimit")
        )
        # Check if specific field is contradicted by zero counter activity (e.g. http2 variant maxConnections red herring!)
        field_low = (ch.field or "").lower()
        contradicted_by_zero_counter = False
        if "maxconnections" in field_low:
            cx_ov = [m for m, _ in norm_metrics if m.name == "envoy_cluster_upstream_cx_overflow"]
            rq_act_ov = [m for m, _ in norm_metrics if m.name == "envoy_cluster_upstream_rq_active_overflow"]
            if cx_ov and not any(_metric_has_activity(m) for m in cx_ov) and any(_metric_has_activity(m) for m in rq_act_ov):
                contradicted_by_zero_counter = True

        status_lbl = "CONTRADICTED" if contradicted_by_zero_counter else ("CORRELATED" if (matches_service and (is_mesh_pool_or_outlier or ch.source in ("git", "k8s_audit", "feature_flag"))) else "UNRELATED")
        if status_lbl == "CORRELATED":
            correlated_changes.append(ch)
        else:
            unrelated_changes.append(ch)

        change_correlations.append({
            "change_id": ch.id,
            "source": ch.source,
            "normalized_target": ch_target,
            "field": ch.field,
            "status": status_lbl,
            "query_or_source": ch_prov.query_or_source,
        })

    if active_err_metrics and not correlated_changes:
        gaps.append(
            EvidenceGap(
                gap_id=next_gap_id(),
                code=EvidenceGapCode.NO_CORRELATED_CHANGE_EVENT,
                summary="Active failure metrics could not be correlated to any matching change event on the affected service/edge.",
                affected_evidence_ids=tuple(m.id for m, _ in active_err_metrics[:5]),
                query_or_source=f"changes:all | source:{source_location}",
                proves_service_failure=False,
                interpretation="Cause may lie outside Git/mesh change streams (e.g., external database saturation, traffic spike, or unlogged change).",
            )
        )

    # Register Gap nodes
    for g in gaps:
        add_node(
            EvidenceGraphNode(
                id=g.gap_id,
                node_type="gap",
                label=f"{g.code.value}: {g.summary[:48]}",
                persisted_id=g.gap_id,
                query_or_source=g.query_or_source,
                attributes={"proves_service_failure": g.proves_service_failure},
            )
        )

    # 5. Build Grounded Claims & Supporting/Contradicting Evidence Graph Edges
    claims: List[CorrelatedClaim] = []

    # Claim 1: Caller-side Envoy circuit-breaker / overflow or outlier rejection on affected edge
    source_overflow_metrics = [
        (m, nl)
        for m, nl in active_err_metrics
        if nl.get("reporter") == "source" or "overflow" in m.name or "ejections" in m.name
    ]
    source_overflow_logs = [
        lg
        for lg in logs
        if lg.attributes.get("response_flags") in ("UO", "UH", "RL")
        or "overflow" in lg.message.lower()
        or "no healthy upstream" in lg.message.lower()
    ]
    source_overflow_spans = [
        sp
        for sp in spans
        if _span_is_error(sp) and sp.attributes.get("response_flags") in ("UO", "UH", "RL")
    ]

    if source_overflow_metrics or source_overflow_logs or source_overflow_spans:
        sup: List[EvidenceProvenance] = []
        con: List[EvidenceProvenance] = []
        for m, nl in source_overflow_metrics:
            sup.append(_provenance(m.id, "metric", f"promql:{_promql_for_metric(m)}", source_location, pid_map, nl))
        for lg in source_overflow_logs:
            sup.append(_provenance(lg.id, "log", f"logql:{_logql_for_log(lg)}", source_location, pid_map, lg.attributes))
        for sp in source_overflow_spans:
            sup.append(_provenance(sp.id, "trace", f"traceql:{_traceql_for_span(sp)}", source_location, pid_map, sp.attributes))
        for ch in correlated_changes:
            src_loc = f"change:{ch.source}:{ch.repository or ch.path or ch.object_name}@{ch.commit_sha or ch.committed_at}"
            sup.append(_provenance(ch.id, "change_event", src_loc, source_location, pid_map, {"target.service": ch.object_name}))

        # Any zero-activity overflow counter on the same edge acts as discriminating/contradicting evidence against its specific limit
        for m, nl in norm_metrics:
            if "overflow" in m.name and not _metric_has_activity(m):
                con.append(_provenance(m.id, "metric", f"promql:{_promql_for_metric(m)}", source_location, pid_map, nl))

        rel_gaps = tuple(
            g.gap_id
            for g in gaps
            if g.code
            in (
                EvidenceGapCode.ORPHAN_CLIENT_SPAN,
                EvidenceGapCode.MISSING_DOWNSTREAM_SERVER_SPAN,
                EvidenceGapCode.FAILED_EXEMPLAR_TO_TRACE_JOIN,
                EvidenceGapCode.TELEMETRY_BLIND_SPOT,
                EvidenceGapCode.NO_CORRELATED_CHANGE_EVENT,
            )
        )
        c1 = CorrelatedClaim(
            claim_id="CLM-001",
            hypothesis_key="caller_side_mesh_rejection",
            statement=(
                f"Caller-side mesh/Envoy rejection detected on edge toward {', '.join(sorted(affected_dest_services)) or 'upstream'} "
                "supported by source-side overflow/flag telemetry."
            ),
            status="INCONCLUSIVE" if any(g.code == EvidenceGapCode.TELEMETRY_BLIND_SPOT for g in gaps) else "SUPPORTED",
            supporting_evidence=tuple(sup),
            contradicting_evidence=tuple(con),
            evidence_gap_ids=rel_gaps,
            notes="Correlated via normalized service labels, trace_id/request_id joins, and change events.",
        )
        claims.append(c1)

    # Claim 2: Downstream service failure hypothesis — explicitly test SUPPORTING vs CONTRADICTING evidence!
    # Crucially: missing downstream SERVER spans and orphan CLIENT spans do NOT prove downstream service failure.
    dest_5xx_metrics = [
        (m, nl)
        for m, nl in norm_metrics
        if nl.get("reporter") == "destination"
        and nl.get("destination.service") in affected_dest_services
        and nl.get("http.response.status_code", "").startswith("5")
    ]
    dest_healthy_logs = [
        lg
        for lg in logs
        if lg.service in affected_dest_services
        and (lg.level.upper() == "INFO" or '"status":200' in lg.message or lg.attributes.get("reporter") == "destination")
    ]
    dest_server_err_spans = [
        sp
        for sp in spans
        if sp.service in affected_dest_services and _span_kind_norm(sp.span_kind) == "SERVER" and _span_is_error(sp)
    ]
    dest_server_ok_spans = [
        sp
        for sp in spans
        if sp.service in affected_dest_services and _span_kind_norm(sp.span_kind) == "SERVER" and not _span_is_error(sp)
    ]

    if affected_dest_services and (dest_5xx_metrics or dest_healthy_logs or dest_server_err_spans or dest_server_ok_spans):
        ds_sup: List[EvidenceProvenance] = []
        ds_con: List[EvidenceProvenance] = []
        for m, nl in dest_5xx_metrics:
            prov = _provenance(m.id, "metric", f"promql:{_promql_for_metric(m)}", source_location, pid_map, nl)
            if _metric_has_activity(m):
                ds_sup.append(prov)
            else:
                ds_con.append(prov)  # 0 destination 5xx CONTRADICTS downstream server failure!
        for sp in dest_server_err_spans:
            ds_sup.append(_provenance(sp.id, "trace", f"traceql:{_traceql_for_span(sp)}", source_location, pid_map, sp.attributes))
        for sp in dest_server_ok_spans:
            ds_con.append(_provenance(sp.id, "trace", f"traceql:{_traceql_for_span(sp)}", source_location, pid_map, sp.attributes))
        for lg in dest_healthy_logs:
            ds_con.append(_provenance(lg.id, "log", f"logql:{_logql_for_log(lg)}", source_location, pid_map, lg.attributes))

        ds_gaps = tuple(
            g.gap_id
            for g in gaps
            if g.code in (EvidenceGapCode.MISSING_DOWNSTREAM_SERVER_SPAN, EvidenceGapCode.ORPHAN_CLIENT_SPAN)
        )
        ds_status = "SUPPORTED" if (ds_sup and not ds_con) else ("CONTRADICTED" if (ds_con and not ds_sup) else "INCONCLUSIVE")
        c2 = CorrelatedClaim(
            claim_id=f"CLM-{len(claims) + 1:03d}",
            hypothesis_key="downstream_service_failure",
            statement=(
                f"Hypothesis: downstream service ({', '.join(sorted(affected_dest_services))}) itself is failing."
            ),
            status=ds_status,
            supporting_evidence=tuple(ds_sup),
            contradicting_evidence=tuple(ds_con),
            evidence_gap_ids=ds_gaps,
            notes=(
                "Missing downstream SERVER spans and orphan CLIENT spans are recorded as evidence gaps, "
                "NOT proof of downstream failure; destination metrics/logs/spans evaluate the hypothesis directly."
            ),
        )
        claims.append(c2)

    # Claim 3: Change-event attribution / ruled-out red-herring changes (e.g. http2 maxConnections vs http2MaxRequests)
    for cc in change_correlations:
        if cc["status"] == "CONTRADICTED":
            ch_obj = next(c for c in changes if c.id == cc["change_id"])
            zero_cx = [
                _provenance(m.id, "metric", f"promql:{_promql_for_metric(m)}", source_location, pid_map, nl)
                for m, nl in norm_metrics
                if m.name == "envoy_cluster_upstream_cx_overflow" and not _metric_has_activity(m)
            ]
            if zero_cx:
                c_ch = CorrelatedClaim(
                    claim_id=f"CLM-{len(claims) + 1:03d}",
                    hypothesis_key=f"change_candidate:{ch_obj.id}",
                    statement=f"Candidate change {ch_obj.id} ({ch_obj.field}) caused the incident.",
                    status="CONTRADICTED",
                    supporting_evidence=(
                        _provenance(ch_obj.id, "change_event", cc["query_or_source"], source_location, pid_map),
                    ),
                    contradicting_evidence=tuple(zero_cx),
                    notes="Contradicted by zero envoy_cluster_upstream_cx_overflow while upstream_rq_active_overflow fired.",
                )
                claims.append(c_ch)

    # Fallback grounded observation claim if no specific failure claim was triggered
    if not claims and (norm_metrics or logs or spans):
        ev_list: List[EvidenceProvenance] = []
        if norm_metrics:
            m0, nl0 = norm_metrics[0]
            ev_list.append(_provenance(m0.id, "metric", f"promql:{_promql_for_metric(m0)}", source_location, pid_map, nl0))
        elif logs:
            ev_list.append(_provenance(logs[0].id, "log", f"logql:{_logql_for_log(logs[0])}", source_location, pid_map, logs[0].attributes))
        elif spans:
            ev_list.append(_provenance(spans[0].id, "trace", f"traceql:{_traceql_for_span(spans[0])}", source_location, pid_map, spans[0].attributes))
        claims.append(
            CorrelatedClaim(
                claim_id="CLM-001",
                hypothesis_key="observed_baseline",
                statement="Telemetry observations ingested with no corroborated mesh failure claim.",
                status="INCONCLUSIVE",
                supporting_evidence=tuple(ev_list),
                evidence_gap_ids=tuple(g.gap_id for g in gaps),
            )
        )

    # Wire Claim nodes + SUPPORTS / CONTRADICTS / GAP_IN edges into the EvidenceGraph
    for cl in claims:
        add_node(
            EvidenceGraphNode(
                id=cl.claim_id,
                node_type="claim",
                label=f"[{cl.status}] {cl.hypothesis_key}",
                persisted_id=cl.claim_id,
                query_or_source=source_location,
                attributes={"statement": cl.statement, "status": cl.status},
            )
        )
        for p in cl.supporting_evidence:
            edges.append(
                EvidenceGraphEdge(
                    source_id=p.evidence_id,
                    target_id=cl.claim_id,
                    relation=EdgeRelation.SUPPORTS,
                    rationale=f"{p.kind} '{p.evidence_id}' supports {cl.hypothesis_key}.",
                    query_or_source=p.query_or_source,
                )
            )
        for p in cl.contradicting_evidence:
            edges.append(
                EvidenceGraphEdge(
                    source_id=p.evidence_id,
                    target_id=cl.claim_id,
                    relation=EdgeRelation.CONTRADICTS,
                    rationale=f"{p.kind} '{p.evidence_id}' contradicts {cl.hypothesis_key}.",
                    query_or_source=p.query_or_source,
                )
            )
        for gid in cl.evidence_gap_ids:
            edges.append(
                EvidenceGraphEdge(
                    source_id=gid,
                    target_id=cl.claim_id,
                    relation=EdgeRelation.GAP_IN,
                    rationale=f"Evidence gap '{gid}' affects confidence in {cl.hypothesis_key}.",
                    query_or_source=source_location,
                )
            )

    norm_label_corrs = [
        {"normalized_service": svc, **counts}
        for svc, counts in sorted(service_buckets.items())
    ]

    graph = EvidenceGraph(nodes=tuple(nodes.values()), edges=tuple(edges))
    return R9CorrelationReport(
        source_location=source_location,
        claims=tuple(claims),
        evidence_gaps=tuple(gaps),
        span_topology_assessments=tuple(span_assessments),
        normalized_label_correlations=tuple(norm_label_corrs),
        change_correlations=tuple(change_correlations),
        signal_joins=tuple(j.to_dict() for j in signal_joins),
        evidence_graph=graph,
    )

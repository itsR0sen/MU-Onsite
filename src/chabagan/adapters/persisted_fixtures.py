"""
Hexagonal Port Adapters backed by the persisted immutable SqliteObservationStore.
Satisfies MetricsQuery, LogQuery, TraceQuery, ChangeEvent, and Reasoning ports
without re-reading raw JSON files after import.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional

from chabagan.adapters.observation_store import SqliteObservationStore
from chabagan.domain.models import (
    ChangeEventRecord,
    ExemplarRecord,
    LogRecord,
    MetricSeriesRecord,
    ReasoningOutput,
    TraceSpanRecord,
)
from chabagan.domain.telemetry_diagnostics import (
    normalize_log_fields,
    normalize_metric_labels,
    normalize_service_identifier,
    normalize_span_attributes,
)


def _source_key_for(scenario_id: str, corrected: bool) -> str:
    sid = scenario_id.strip().upper()
    if sid in ("A", "B", "C", "D", "E", "F", "G", "H"):
        return f"{'corrected' if corrected else 'part1'}:{sid}"
    if sid == "R":
        return "agentic:R"
    return f"advanced:{sid}"


class PersistedFixtureMetricsAdapter:
    """Implements MetricsQuery port from persisted immutable observations."""

    def __init__(self, store: SqliteObservationStore) -> None:
        self.store = store

    def query_metrics(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        promql: Optional[str] = None,
    ) -> List[MetricSeriesRecord]:
        sk = _source_key_for(scenario_id, corrected)
        rows = self.store.query_observations(sk, "metric_series")
        if rows:
            return [
                MetricSeriesRecord(
                    id=r["payload"]["id"],
                    name=r["payload"]["name"],
                    labels=normalize_metric_labels(dict(r["payload"].get("labels", {}))),
                    window_start=r["payload"].get("window_start", ""),
                    window_end=r["payload"].get("window_end", ""),
                    value=float(r["payload"]["value"]),
                )
                for r in rows
            ]
        # Advanced 72h counters
        c_rows = self.store.query_observations(sk, "counter_series")
        src = self.store.get_source(sk)
        out: List[MetricSeriesRecord] = []
        for r in c_rows:
            p = r["payload"]
            pts = p.get("values", [])
            last_val = next((float(v) for v in reversed(pts) if v is not None), 0.0)
            out.append(
                MetricSeriesRecord(
                    id=r["record_id"],
                    name=p["name"],
                    labels=normalize_metric_labels(dict(p.get("labels", {}))),
                    window_start=src.window_start_utc or "" if src else "",
                    window_end=src.window_end_utc or "" if src else "",
                    value=last_val,
                    series_type=p.get("type", "counter"),
                    points=pts,
                )
            )
        return out

    def query_exemplars(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        promql: Optional[str] = None,
    ) -> List[ExemplarRecord]:
        sk = _source_key_for(scenario_id, corrected)
        rows = self.store.query_observations(sk, "exemplar")
        return [
            ExemplarRecord(
                metric_name=r["payload"].get("metric_name", ""),
                labels=dict(r["payload"].get("labels", {})),
                value=float(r["payload"].get("value", 0.0)),
                timestamp_utc=r["timestamp_utc"] or r["payload"].get("timestamp_utc", ""),
                trace_id=r["payload"].get("trace_id"),
                span_id=r["payload"].get("span_id"),
                request_id=r["payload"].get("request_id"),
            )
            for r in rows
        ]

    def get_persisted_id_map(self, scenario_id: str, *, corrected: bool = False) -> Dict[str, str]:
        """Return {record_id: dedup_key} and source_key for persisted evidence provenance."""
        sk = _source_key_for(scenario_id, corrected)
        out: Dict[str, str] = {}
        for kind in ("metric_series", "counter_series", "log_line", "trace_span", "change_event", "exemplar", "request_observation"):
            for r in self.store.query_observations(sk, kind):
                out[r["record_id"]] = r["dedup_key"]
        return out

    def query_request_observations(self, scenario_id: str, *, corrected: bool = False) -> Dict[str, Any]:
        sk = _source_key_for(scenario_id, corrected)
        rows = self.store.query_observations(sk, "request_observation")
        cols = ["timestamp", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected", "latency_ms"]
        return {
            "columns": cols,
            "rows": [
                [
                    r["payload"].get("original_timestamp"),
                    r["payload"].get("route"),
                    r["payload"].get("service"),
                    r["payload"].get("outcome"),
                    r["payload"].get("attempt_number"),
                    r["payload"].get("is_canary"),
                    r["payload"].get("mesh_rejected"),
                    r["payload"].get("latency_ms"),
                ]
                for r in rows
            ],
            "records": [r["payload"] for r in rows],
        }


class PersistedFixtureLogAdapter:
    """Implements LogQuery port from persisted immutable observations."""

    def __init__(self, store: SqliteObservationStore) -> None:
        self.store = store

    def query_logs(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        logql: Optional[str] = None,
    ) -> List[LogRecord]:
        sk = _source_key_for(scenario_id, corrected)
        rows = self.store.query_observations(sk, "log_line")
        out: List[LogRecord] = []
        for r in rows:
            p = r["payload"]
            if "logRecord" in p:
                rec = p["logRecord"]
                raw_attrs: Dict[str, Any] = {}
                for a in rec.get("attributes", []):
                    vo = a.get("value", {})
                    raw_attrs[a["key"]] = vo.get("stringValue", vo.get("intValue", vo.get("boolValue")))
                body = str(rec.get("body", {}).get("stringValue", ""))
                svc, attrs, tid, rid = normalize_log_fields(
                    p.get("service", r["entity_service"]),
                    raw_attrs,
                    body,
                    trace_id=rec.get("traceId"),
                )
                out.append(
                    LogRecord(
                        id=r["record_id"],
                        timestamp=r["timestamp_utc"] or "",
                        service=svc,
                        level=str(rec.get("severityText", "INFO")),
                        message=body,
                        trace_id=tid,
                        attributes=attrs,
                        request_id=rid,
                    )
                )
            else:
                raw_attrs = dict(p.get("attributes", {}))
                for extra_k in ("response_flags", "upstream_cluster", "reporter", "request_id", "status", "code"):
                    if p.get(extra_k) is not None and extra_k not in raw_attrs:
                        raw_attrs[extra_k] = p[extra_k]
                if raw_attrs.get("upstream_cluster") and "destination.service" not in raw_attrs:
                    nd = normalize_service_identifier(raw_attrs["upstream_cluster"])
                    if nd:
                        raw_attrs["destination.service"] = nd
                svc, attrs, tid, rid = normalize_log_fields(
                    p.get("service", r["entity_service"]),
                    raw_attrs,
                    str(p.get("message", "")),
                    trace_id=p.get("trace_id"),
                    request_id=p.get("request_id"),
                )
                out.append(
                    LogRecord(
                        id=p["id"],
                        timestamp=r["timestamp_utc"] or p.get("timestamp", ""),
                        service=svc,
                        level=str(p.get("level", "INFO")),
                        message=str(p.get("message", "")),
                        trace_id=tid,
                        attributes=attrs,
                        request_id=rid,
                    )
                )
        return out


class PersistedFixtureTraceAdapter:
    """Implements TraceQuery port from persisted immutable observations (ACL normalises legacy http.status_code)."""

    def __init__(self, store: SqliteObservationStore) -> None:
        self.store = store

    def query_traces(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        traceql: Optional[str] = None,
    ) -> List[TraceSpanRecord]:
        sk = _source_key_for(scenario_id, corrected)
        rows = self.store.query_observations(sk, "trace_span")
        out: List[TraceSpanRecord] = []
        for r in rows:
            p = r["payload"]
            if "span" in p:
                sp = p["span"]
                raw_attrs: Dict[str, Any] = {}
                for a in sp.get("attributes", []):
                    vo = a.get("value", {})
                    raw_attrs[a["key"]] = vo.get("stringValue", vo.get("intValue", vo.get("boolValue")))
                attrs, rid = normalize_span_attributes(raw_attrs)
                parent_id = sp.get("parentSpanId") or None
                out.append(
                    TraceSpanRecord(
                        id=r["record_id"],
                        trace_id=sp.get("traceId", ""),
                        span_id=sp.get("spanId", ""),
                        parent_span_id=parent_id,
                        service=p.get("service", r["entity_service"]),
                        span_kind=str(sp.get("kind", "")),
                        status_code=str(sp.get("status", {}).get("code", "OK")),
                        attributes=attrs,
                        request_id=rid,
                    )
                )
            else:
                attrs, rid = normalize_span_attributes(dict(p.get("attributes", {})))
                out.append(
                    TraceSpanRecord(
                        id=p["id"],
                        trace_id=p["trace_id"],
                        span_id=p["span_id"],
                        parent_span_id=p.get("parent_span_id") or None,
                        service=p["service"],
                        span_kind=p["span_kind"],
                        status_code=str(p["status_code"]),
                        attributes=attrs,
                        request_id=p.get("request_id") or rid,
                    )
                )
        return out

    def get_trace(
        self,
        trace_id: str,
        *,
        scenario_id: str = "I",
        corrected: bool = False,
    ) -> List[TraceSpanRecord]:
        return [sp for sp in self.query_traces(scenario_id, corrected=corrected) if sp.trace_id == trace_id]


class PersistedFixtureChangeEventAdapter:
    """Implements ChangeEvent port from persisted immutable observations."""

    def __init__(self, store: SqliteObservationStore) -> None:
        self.store = store

    def list_changes(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        sources: Optional[List[str]] = None,
    ) -> List[ChangeEventRecord]:
        sk = _source_key_for(scenario_id, corrected)
        rows = self.store.query_observations(sk, "change_event")
        out: List[ChangeEventRecord] = []
        for r in rows:
            p = r["payload"]
            src = p.get("source", "git")
            if sources and src not in sources:
                continue
            raw_obj_name = p.get("object_name") or p.get("resource") or p.get("flag")
            if raw_obj_name and "/" in str(raw_obj_name):
                prefix, leaf = str(raw_obj_name).split("/", 1)
                raw_obj_name = normalize_service_identifier(leaf) or leaf
            else:
                prefix = ""
            if not raw_obj_name and p.get("path"):
                raw_obj_name = normalize_service_identifier(p.get("path"))
            if not raw_obj_name and p.get("image"):
                raw_obj_name = str(p["image"]).split(":", 1)[0]
            obj_kind = p.get("object_kind") or p.get("kind")
            if not obj_kind:
                path_low = str(p.get("path", "")).lower()
                pref_low = prefix.lower()
                if "destinationrule" in path_low or pref_low == "destinationrule":
                    obj_kind = "DestinationRule"
                elif "virtualservice" in path_low or pref_low == "virtualservice":
                    obj_kind = "VirtualService"
                elif pref_low == "configmap":
                    obj_kind = "ConfigMap"
                elif p.get("flag"):
                    obj_kind = "FeatureFlag"
                elif p.get("image") or src == "gitops":
                    obj_kind = "Deployment"
                else:
                    obj_kind = "Config"
            cur_val = p.get("current_value", p.get("current", p.get("value", "")))
            prev_val = p.get("previous_value", p.get("previous", ""))
            out.append(
                ChangeEventRecord(
                    id=r["record_id"],
                    source=src,
                    committed_at=p.get("committed_at") or p.get("at") or r["original_timestamp"] or "",
                    object_kind=obj_kind,
                    object_name=raw_obj_name or r["entity_service"],
                    field=p.get("field") or "",
                    previous_value="" if prev_val is None else str(prev_val),
                    current_value="" if cur_val is None else str(cur_val),
                    author=p.get("author") or p.get("actor") or p.get("user") or "",
                    message=p.get("message") or p.get("note") or "",
                    commit_sha=p.get("commit_sha") or p.get("sha"),
                    repository=p.get("repository") or p.get("repo"),
                    path=p.get("path"),
                    is_emergency=bool(p.get("is_emergency", False)),
                    merged_by=p.get("merged_by"),
                    change_record_id=p.get("change_record"),
                    metadata=p,
                )
            )
        return out

    def get_scenario_context(self, scenario_id: str, *, corrected: bool = False) -> Dict[str, Any]:
        if scenario_id == "__index__":
            return {
                "scenarios": [
                    {"id": s.scenario_id, "title": s.metadata.get("title", s.scenario_id), "source_key": s.source_key}
                    for s in self.store.list_sources()
                ]
            }
        sk = _source_key_for(scenario_id, corrected)
        src = self.store.get_source(sk)
        return dict(src.metadata.get("context", {})) if src else {}


class PersistedFaultReasoningAdapter:
    """Implements Reasoning port by replaying persisted Scenario R entries (agentic:R)."""

    def __init__(self, store: SqliteObservationStore, source_key: str = "agentic:R") -> None:
        self.store = store
        self.source_key = source_key
        self._cursor = 0

    def reason(self, context_bundle: Dict[str, Any]) -> ReasoningOutput:
        rows = self.store.query_observations(self.source_key, "agentic_fault")
        if not rows:
            return ReasoningOutput("persisted-fault", "", None, "No Scenario R faults imported.", available=False)
        entry = rows[self._cursor % len(rows)]["payload"]
        self._cursor += 1
        return ReasoningOutput(
            adapter_name=f"persisted-fault:{entry['id']}:{entry['fault']}",
            raw_text=entry["raw"],
            parsed=None,
            narrative=f"Replayed persisted fault {entry['id']} ({entry['fault']}).",
            unresolved_items=[f"Expected guardrail: {entry['expected_guardrail']}"],
            available=True,
        )

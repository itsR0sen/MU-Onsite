"""
Telemetry & ChangeEvent adapters (Fixture adapters + Live local Prometheus/Loki/Tempo adapters).
Swappable by configuration only (Section 19).

Features:
  - Semantic-convention and resource normalization (http.status_code -> http.response.status_code,
    Service_Name -> service.name, request_id extraction)
  - Exemplar queries (Prometheus /api/v1/query_exemplars + fixture exemplars)
  - Trace/request ID joins and full Tempo trace span fetch (/api/traces/{trace_id})
  - OpenTelemetry Collector health checks, 90s outage tracking, labeled degraded fallback,
    and catch-up deduplication without double-counting
  - Hard query-volume bounding via QueryBudgetGuard
"""
from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import httpx

from chabagan.domain.models import (
    ChangeEventRecord,
    ExemplarRecord,
    LogRecord,
    MetricSeriesRecord,
    TraceSpanRecord,
)
from chabagan.domain.ports import Clock
from chabagan.domain.telemetry_diagnostics import (
    CollectorOutageTracker,
    QueryBudgetGuard,
    normalize_log_fields,
    normalize_metric_labels,
    normalize_service_identifier,
    normalize_span_attributes,
)
from chabagan.domain.time_utils import format_utc


def _utc_now(clock: Optional[Clock]) -> datetime:
    return clock.now_utc() if clock is not None else datetime.now(timezone.utc)


def _load_fixture_file(
    fixtures_dir: Path,
    scenario_id: str,
    corrected: bool = False,
    variant: Optional[str] = None,
) -> Dict[str, Any]:
    raw = (variant or scenario_id).strip()
    if raw.lower().startswith("variant:"):
        vname = raw.split(":", 1)[1].strip()
        path = fixtures_dir / "advanced" / "variants" / f"{vname}.json"
    elif variant is not None:
        path = fixtures_dir / "advanced" / "variants" / f"{raw}.json"
    else:
        sid = raw.upper()
        if sid in ("A", "B", "C", "D", "E", "F", "G", "H"):
            folder = fixtures_dir / "corrected" if corrected else fixtures_dir
            path = folder / f"scenario-{sid}.compact.json"
        else:
            cand_adv = fixtures_dir / "advanced" / f"scenario-{sid}.json"
            cand_var = fixtures_dir / "advanced" / "variants" / f"{raw}.json"
            path = cand_adv if cand_adv.exists() else cand_var
    if not path.exists():
        raise FileNotFoundError(f"Fixture not found: {path}")
    return json.loads(path.read_text(encoding="utf-8"))


def _parse_otlp_resource_spans(otlp_traces: Dict[str, Any]) -> List[TraceSpanRecord]:
    out: List[TraceSpanRecord] = []
    idx = 1
    for rs in otlp_traces.get("resourceSpans", []):
        svc = "unknown"
        for attr in rs.get("resource", {}).get("attributes", []):
            if attr.get("key") in ("service.name", "Service_Name"):
                svc = attr.get("value", {}).get("stringValue", "unknown")
        for ss in rs.get("scopeSpans", []):
            for sp in ss.get("spans", []):
                raw_attrs: Dict[str, Any] = {}
                for a in sp.get("attributes", []):
                    val_obj = a.get("value", {})
                    if "stringValue" in val_obj:
                        val = val_obj["stringValue"]
                    elif "intValue" in val_obj:
                        val = val_obj["intValue"]
                    elif "doubleValue" in val_obj:
                        val = val_obj["doubleValue"]
                    elif "boolValue" in val_obj:
                        val = val_obj["boolValue"]
                    else:
                        val = None
                    raw_attrs[a["key"]] = val
                norm_attrs, req_id = normalize_span_attributes(raw_attrs)
                parent_id = sp.get("parentSpanId")
                if parent_id == "":
                    parent_id = None
                out.append(
                    TraceSpanRecord(
                        id=f"OTLP-SPN-{idx:03d}",
                        trace_id=sp.get("traceId", ""),
                        span_id=sp.get("spanId", ""),
                        parent_span_id=parent_id,
                        service=svc,
                        span_kind=str(sp.get("kind", "")),
                        status_code=str(sp.get("status", {}).get("code", "OK")),
                        attributes=norm_attrs,
                        request_id=req_id,
                    )
                )
                idx += 1
    return out


# ---------------------------------------------------------------------------
# Fixture Adapters (Zero External Dependencies)
# ---------------------------------------------------------------------------


class FixtureMetricsQueryAdapter:
    def __init__(
        self,
        fixtures_dir: Path,
        *,
        budget_guard: Optional[QueryBudgetGuard] = None,
        clock: Optional[Clock] = None,
    ) -> None:
        self.fixtures_dir = fixtures_dir
        self.budget_guard = budget_guard
        self.clock = clock
        self.exemplar_storage_enabled: Optional[bool] = None

    def query_metrics(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        promql: Optional[str] = None,
        variant: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> List[MetricSeriesRecord]:
        if self.budget_guard is not None:
            self.budget_guard.consume("fixture_metrics", promql or scenario_id, _utc_now(self.clock))
            eff_limit, _ = self.budget_guard.clamp_limit("metrics", limit)
        else:
            eff_limit = limit or 1000

        data = _load_fixture_file(self.fixtures_dir, scenario_id, corrected=corrected, variant=variant)
        if "metric_series" in data:
            records = [
                MetricSeriesRecord(
                    id=m["id"],
                    name=m["name"],
                    labels=normalize_metric_labels(dict(m.get("labels", {}))),
                    window_start=m["window_start"],
                    window_end=m["window_end"],
                    value=float(m["value"]),
                )
                for m in data["metric_series"]
            ]
            return records[:eff_limit]

        # Part II 72h counters format
        out: List[MetricSeriesRecord] = []
        win = data.get("window", {})
        for idx, c in enumerate(data.get("counters", []), start=1):
            pts = c.get("values", [])
            last_val = next((float(v) for v in reversed(pts) if v is not None), 0.0)
            out.append(
                MetricSeriesRecord(
                    id=c.get("id", f"CNT-{idx:03d}"),
                    name=c["name"],
                    labels=normalize_metric_labels(dict(c.get("labels", {}))),
                    window_start=win.get("start", ""),
                    window_end=win.get("end", ""),
                    value=last_val,
                    series_type=c.get("type", "counter"),
                    points=pts,
                )
            )
        return out[:eff_limit]

    def query_exemplars(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        promql: Optional[str] = None,
        variant: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> List[ExemplarRecord]:
        if self.budget_guard is not None:
            self.budget_guard.consume("fixture_exemplars", promql or scenario_id, _utc_now(self.clock))
            eff_limit, _ = self.budget_guard.clamp_limit("metrics", limit)
        else:
            eff_limit = limit or 100

        data = _load_fixture_file(self.fixtures_dir, scenario_id, corrected=corrected, variant=variant)
        out: List[ExemplarRecord] = []
        for ex in data.get("exemplars", []):
            out.append(
                ExemplarRecord(
                    metric_name=ex.get("metric_name", promql or "istio_request_duration_milliseconds_bucket"),
                    labels=dict(ex.get("labels", {})),
                    value=float(ex.get("value", 0.0)),
                    timestamp_utc=str(ex.get("timestamp_utc", ex.get("timestamp", ""))),
                    trace_id=ex.get("trace_id"),
                    span_id=ex.get("span_id"),
                    request_id=ex.get("request_id"),
                )
            )
        return out[:eff_limit]

    def query_request_observations(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        variant: Optional[str] = None,
    ) -> Dict[str, Any]:
        data = _load_fixture_file(self.fixtures_dir, scenario_id, corrected=corrected, variant=variant)
        return data.get("request_observations", {"columns": [], "rows": []})


class FixtureLogQueryAdapter:
    def __init__(
        self,
        fixtures_dir: Path,
        *,
        budget_guard: Optional[QueryBudgetGuard] = None,
        clock: Optional[Clock] = None,
    ) -> None:
        self.fixtures_dir = fixtures_dir
        self.budget_guard = budget_guard
        self.clock = clock

    def query_logs(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        logql: Optional[str] = None,
        trace_id: Optional[str] = None,
        request_id: Optional[str] = None,
        variant: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> List[LogRecord]:
        if self.budget_guard is not None:
            self.budget_guard.consume("fixture_logs", logql or scenario_id, _utc_now(self.clock))
            eff_limit, _ = self.budget_guard.clamp_limit("logs", limit)
        else:
            eff_limit = limit or 500

        data = _load_fixture_file(self.fixtures_dir, scenario_id, corrected=corrected, variant=variant)
        out: List[LogRecord] = []
        if "log_lines" in data:
            for l in data["log_lines"]:
                raw_attrs = dict(l.get("attributes", {}))
                for extra_k in ("response_flags", "upstream_cluster", "reporter", "request_id", "status", "code"):
                    if l.get(extra_k) is not None and extra_k not in raw_attrs:
                        raw_attrs[extra_k] = l[extra_k]
                if raw_attrs.get("upstream_cluster") and "destination.service" not in raw_attrs:
                    norm_dest = normalize_service_identifier(raw_attrs["upstream_cluster"])
                    if norm_dest:
                        raw_attrs["destination.service"] = norm_dest
                svc, attrs, tid, rid = normalize_log_fields(
                    l.get("service", "unknown"),
                    raw_attrs,
                    l.get("message", ""),
                    trace_id=l.get("trace_id"),
                    request_id=l.get("request_id"),
                )
                out.append(
                    LogRecord(
                        id=l["id"],
                        timestamp=l["timestamp"],
                        service=svc,
                        level=l["level"],
                        message=l["message"],
                        trace_id=tid,
                        attributes=attrs,
                        request_id=rid,
                    )
                )
        else:
            idx = 1
            for rl in data.get("otlp", {}).get("logs", {}).get("resourceLogs", []):
                res_svc = "unknown"
                for attr in rl.get("resource", {}).get("attributes", []):
                    if attr.get("key") in ("service.name", "Service_Name"):
                        res_svc = attr.get("value", {}).get("stringValue", "unknown")
                for sl in rl.get("scopeLogs", []):
                    for rec in sl.get("logRecords", []):
                        body = rec.get("body", {}).get("stringValue", "")
                        raw_attrs: Dict[str, Any] = {}
                        for a in rec.get("attributes", []):
                            vo = a.get("value", {})
                            raw_attrs[a["key"]] = vo.get("stringValue", vo.get("intValue", vo.get("boolValue")))
                        svc, attrs, tid, rid = normalize_log_fields(
                            res_svc,
                            raw_attrs,
                            body,
                            trace_id=rec.get("traceId"),
                        )
                        out.append(
                            LogRecord(
                                id=f"OTLP-LOG-{idx:03d}",
                                timestamp=str(rec.get("timeUnixNano", "")),
                                service=svc,
                                level=str(rec.get("severityText", "INFO")),
                                message=body,
                                trace_id=tid,
                                attributes=attrs,
                                request_id=rid,
                            )
                        )
                        idx += 1

        if trace_id:
            out = [r for r in out if r.trace_id == trace_id]
        if request_id:
            out = [r for r in out if r.request_id == request_id]
        return out[:eff_limit]


class FixtureTraceQueryAdapter:
    def __init__(
        self,
        fixtures_dir: Path,
        *,
        budget_guard: Optional[QueryBudgetGuard] = None,
        clock: Optional[Clock] = None,
    ) -> None:
        self.fixtures_dir = fixtures_dir
        self.budget_guard = budget_guard
        self.clock = clock

    def query_traces(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        traceql: Optional[str] = None,
        trace_id: Optional[str] = None,
        request_id: Optional[str] = None,
        variant: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> List[TraceSpanRecord]:
        if self.budget_guard is not None:
            self.budget_guard.consume("fixture_traces", traceql or scenario_id, _utc_now(self.clock))
            eff_limit, _ = self.budget_guard.clamp_limit("spans", limit)
        else:
            eff_limit = limit or 1000

        data = _load_fixture_file(self.fixtures_dir, scenario_id, corrected=corrected, variant=variant)
        if "trace_spans" in data:
            out: List[TraceSpanRecord] = []
            for s in data["trace_spans"]:
                norm_attrs, req_id = normalize_span_attributes(dict(s.get("attributes", {})))
                parent_id = s.get("parent_span_id") or None
                out.append(
                    TraceSpanRecord(
                        id=s["id"],
                        trace_id=s["trace_id"],
                        span_id=s["span_id"],
                        parent_span_id=parent_id,
                        service=s["service"],
                        span_kind=s["span_kind"],
                        status_code=str(s["status_code"]),
                        attributes=norm_attrs,
                        request_id=s.get("request_id") or req_id,
                    )
                )
        else:
            out = _parse_otlp_resource_spans(data.get("otlp", {}).get("traces", {}))

        if trace_id:
            out = [sp for sp in out if sp.trace_id == trace_id]
        if request_id:
            out = [sp for sp in out if sp.request_id == request_id]
        return out[:eff_limit]

    def get_trace(
        self,
        trace_id: str,
        *,
        scenario_id: str = "I",
        corrected: bool = False,
        variant: Optional[str] = None,
    ) -> List[TraceSpanRecord]:
        return self.query_traces(scenario_id, corrected=corrected, trace_id=trace_id, variant=variant)


class FixtureChangeEventAdapter:
    def __init__(self, fixtures_dir: Path) -> None:
        self.fixtures_dir = fixtures_dir

    def list_changes(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        sources: Optional[List[str]] = None,
        variant: Optional[str] = None,
    ) -> List[ChangeEventRecord]:
        data = _load_fixture_file(self.fixtures_dir, scenario_id, corrected=corrected, variant=variant)
        out: List[ChangeEventRecord] = []
        if "config_revisions" in data:
            for r in data["config_revisions"]:
                out.append(
                    ChangeEventRecord(
                        id=r["id"],
                        source="git",
                        committed_at=r["committed_at"],
                        object_kind=r["object_kind"],
                        object_name=r["object_name"],
                        field=r["field"],
                        previous_value=str(r["previous_value"]),
                        current_value=str(r["current_value"]),
                        author=r.get("author", ""),
                        message=r.get("message", ""),
                        commit_sha=r.get("commit_sha"),
                        repository=r.get("repository"),
                        path=r.get("path"),
                        is_emergency=bool(r.get("is_emergency", False)),
                    )
                )
        for idx, ev in enumerate(data.get("change_events", []), start=1):
            src = ev.get("source", "git")
            if sources and src not in sources:
                continue
            raw_obj_name = ev.get("resource") or ev.get("object_name") or ev.get("flag")
            if raw_obj_name and "/" in str(raw_obj_name):
                prefix, leaf = str(raw_obj_name).split("/", 1)
                raw_obj_name = normalize_service_identifier(leaf) or leaf
            else:
                prefix = ""
            if not raw_obj_name and ev.get("path"):
                raw_obj_name = normalize_service_identifier(ev.get("path"))
            if not raw_obj_name and ev.get("image"):
                raw_obj_name = str(ev["image"]).split(":", 1)[0]
            obj_kind = ev.get("kind") or ev.get("object_kind")
            if not obj_kind:
                path_low = str(ev.get("path", "")).lower()
                pref_low = prefix.lower()
                if "destinationrule" in path_low or pref_low == "destinationrule":
                    obj_kind = "DestinationRule"
                elif "virtualservice" in path_low or pref_low == "virtualservice":
                    obj_kind = "VirtualService"
                elif pref_low == "configmap":
                    obj_kind = "ConfigMap"
                elif ev.get("flag"):
                    obj_kind = "FeatureFlag"
                elif ev.get("image") or src == "gitops":
                    obj_kind = "Deployment"
                else:
                    obj_kind = "Config"
            cur_val = ev.get("current") if ev.get("current") is not None else ev.get("value", "")
            author_val = ev.get("author") or ev.get("actor") or ev.get("user") or ""
            out.append(
                ChangeEventRecord(
                    id=ev.get("id", f"CHG-{idx:03d}"),
                    source=src,
                    committed_at=ev.get("at", ""),
                    object_kind=obj_kind,
                    object_name=raw_obj_name or "unknown",
                    field=ev.get("field") or "",
                    previous_value="" if ev.get("previous") is None else str(ev.get("previous")),
                    current_value="" if cur_val is None else str(cur_val),
                    author=author_val,
                    message=ev.get("message", ev.get("note", "")),
                    commit_sha=ev.get("sha"),
                    repository=ev.get("repo"),
                    path=ev.get("path"),
                    is_emergency=bool(ev.get("is_emergency", False)),
                    merged_by=ev.get("merged_by"),
                    change_record_id=ev.get("change_record"),
                    metadata=ev,
                )
            )
        return out

    def get_scenario_context(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        variant: Optional[str] = None,
    ) -> Dict[str, Any]:
        if scenario_id == "__index__":
            folder = self.fixtures_dir / "corrected" if corrected else self.fixtures_dir
            part1 = json.loads((folder / "index.json").read_text(encoding="utf-8")).get("scenarios", [])
            adv_idx = self.fixtures_dir / "advanced" / "index.json"
            part2 = json.loads(adv_idx.read_text(encoding="utf-8")).get("scenarios", []) if adv_idx.exists() else []
            variants_dir = self.fixtures_dir / "advanced" / "variants"
            variants: List[Dict[str, Any]] = []
            if variants_dir.exists():
                for vf in sorted(variants_dir.glob("*.json")):
                    try:
                        vdata = json.loads(vf.read_text(encoding="utf-8"))
                        title = vdata.get("title") or vdata.get("description") or vf.stem.replace("-", " ").title()
                    except Exception:
                        title = vf.stem.replace("-", " ").title()
                    variants.append(
                        {
                            "id": f"variant:{vf.stem}",
                            "title": f"Variant: {title}",
                            "file": f"advanced/variants/{vf.name}",
                        }
                    )
            return {"scenarios": part1 + part2 + variants}
        data = _load_fixture_file(self.fixtures_dir, scenario_id, corrected=corrected, variant=variant)
        return dict(data.get("context", {}))


# ---------------------------------------------------------------------------
# Live Telemetry Adapters (Free Local Stack: OTel Collector / Prometheus / Loki / Tempo)
# ---------------------------------------------------------------------------


class LivePrometheusMetricsAdapter:
    def __init__(
        self,
        base_url: str = "http://prometheus:9090",
        *,
        collector_health_url: str = "http://otel-collector:13133",
        fallback: Optional[FixtureMetricsQueryAdapter] = None,
        budget_guard: Optional[QueryBudgetGuard] = None,
        outage_tracker: Optional[CollectorOutageTracker] = None,
        clock: Optional[Clock] = None,
        http_client: Optional[httpx.Client] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.collector_health_url = collector_health_url.rstrip("/")
        self.fallback = fallback
        self.budget_guard = budget_guard or QueryBudgetGuard()
        self.outage_tracker = outage_tracker or CollectorOutageTracker()
        self.clock = clock
        self._client = http_client
        self.exemplar_storage_enabled: Optional[bool] = None

    def _get(self, url: str, params: Optional[Dict[str, Any]] = None) -> httpx.Response:
        if self._client is not None:
            return self._client.get(url, params=params, timeout=5.0)
        return httpx.get(url, params=params, timeout=5.0)

    def check_collector_health(self) -> Dict[str, Any]:
        now = _utc_now(self.clock)
        try:
            resp = self._get(self.collector_health_url)
            is_up = 200 <= resp.status_code < 300
            reason = "" if is_up else f"Collector health endpoint returned HTTP {resp.status_code}"
        except Exception as exc:
            is_up = False
            reason = f"Collector health check failed: {exc}"
        fault = self.outage_tracker.record_health(is_up=is_up, now_utc=now, reason=reason)
        return {
            "collector_up": is_up,
            "degraded": fault is not None,
            "fault": fault.to_dict() if fault else None,
        }

    def query_metrics(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        promql: Optional[str] = None,
        variant: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> List[MetricSeriesRecord]:
        now = _utc_now(self.clock)
        query = promql or 'istio_requests_total{response_code="503"}'
        self.budget_guard.consume("prometheus", query, now)
        eff_limit, _ = self.budget_guard.clamp_limit("metrics", limit)

        try:
            resp = self._get(f"{self.base_url}/api/v1/query", params={"query": query})
            resp.raise_for_status()
            results = resp.json().get("data", {}).get("result", [])[:eff_limit]
            records = [
                MetricSeriesRecord(
                    id=f"PROM-{i}",
                    name=r.get("metric", {}).get("__name__", query),
                    labels=normalize_metric_labels(dict(r.get("metric", {}))),
                    window_start=format_utc(now),
                    window_end=format_utc(now),
                    value=float(r["value"][1]),
                )
                for i, r in enumerate(results, start=1)
            ]
            self.outage_tracker.record_health(is_up=True, now_utc=now)
            self.outage_tracker.ingest_batch(metrics=records)
            return records
        except Exception as exc:
            self.outage_tracker.record_health(is_up=False, now_utc=now, reason=f"Prometheus query failed: {exc}")
            if self.fallback:
                return self.fallback.query_metrics(scenario_id, corrected=corrected, variant=variant, limit=eff_limit)
            raise

    def query_metrics_range(
        self,
        promql: str,
        *,
        start_utc: datetime,
        end_utc: datetime,
        step_seconds: int = 60,
        limit: Optional[int] = None,
    ) -> List[MetricSeriesRecord]:
        now = _utc_now(self.clock)
        self.budget_guard.consume("prometheus_range", promql, now)
        eff_limit, _ = self.budget_guard.clamp_limit("metrics", limit)
        s, e, eff_step, _ = self.budget_guard.bound_range_query(start_utc, end_utc, step_seconds)

        resp = self._get(
            f"{self.base_url}/api/v1/query_range",
            params={
                "query": promql,
                "start": format_utc(s),
                "end": format_utc(e),
                "step": f"{eff_step}s",
            },
        )
        resp.raise_for_status()
        results = resp.json().get("data", {}).get("result", [])[:eff_limit]
        out: List[MetricSeriesRecord] = []
        for i, r in enumerate(results, start=1):
            vals = r.get("values", [])
            pts = [float(v[1]) if v[1] not in (None, "NaN") else None for v in vals]
            last_v = next((p for p in reversed(pts) if p is not None), 0.0)
            out.append(
                MetricSeriesRecord(
                    id=f"PROM-RNG-{i}",
                    name=r.get("metric", {}).get("__name__", promql),
                    labels=normalize_metric_labels(dict(r.get("metric", {}))),
                    window_start=format_utc(s),
                    window_end=format_utc(e),
                    value=last_v,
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
        variant: Optional[str] = None,
        start_utc: Optional[datetime] = None,
        end_utc: Optional[datetime] = None,
        limit: Optional[int] = None,
    ) -> List[ExemplarRecord]:
        now = _utc_now(self.clock)
        query = promql or "istio_request_duration_milliseconds_bucket"
        self.budget_guard.consume("prometheus_exemplars", query, now)
        eff_limit, _ = self.budget_guard.clamp_limit("metrics", limit)

        params: Dict[str, Any] = {"query": query}
        if start_utc is not None:
            params["start"] = format_utc(start_utc)
        if end_utc is not None:
            params["end"] = format_utc(end_utc)

        try:
            resp = self._get(f"{self.base_url}/api/v1/query_exemplars", params=params)
            if resp.status_code in (404, 422, 501):
                self.exemplar_storage_enabled = False
                return []
            resp.raise_for_status()
            payload = resp.json()
            if payload.get("status") == "error" and "exemplar" in str(payload.get("error", "")).lower():
                self.exemplar_storage_enabled = False
                return []
            data = payload.get("data", [])
            out: List[ExemplarRecord] = []
            for series in data:
                s_labels = dict(series.get("seriesLabels", {}))
                m_name = s_labels.get("__name__", query)
                for ex in series.get("exemplars", []):
                    el = dict(ex.get("labels", {}))
                    ts_raw = ex.get("timestamp")
                    if isinstance(ts_raw, (int, float)):
                        ts_iso = format_utc(datetime.fromtimestamp(float(ts_raw), tz=timezone.utc))
                    else:
                        ts_iso = str(ts_raw or format_utc(now))
                    out.append(
                        ExemplarRecord(
                            metric_name=m_name,
                            labels=s_labels,
                            value=float(ex.get("value", 0.0)),
                            timestamp_utc=ts_iso,
                            trace_id=el.get("trace_id") or el.get("traceID") or el.get("traceId"),
                            span_id=el.get("span_id") or el.get("spanID") or el.get("spanId"),
                            request_id=el.get("request_id") or el.get("x-request-id"),
                        )
                    )
            self.exemplar_storage_enabled = True if out else False
            self.outage_tracker.ingest_batch(exemplars=out)
            return out[:eff_limit]
        except Exception as exc:
            self.outage_tracker.record_health(is_up=False, now_utc=now, reason=f"Prometheus exemplar query failed: {exc}")
            if self.fallback:
                return self.fallback.query_exemplars(scenario_id, corrected=corrected, variant=variant, limit=eff_limit)
            return []

    def query_request_observations(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        variant: Optional[str] = None,
    ) -> Dict[str, Any]:
        return (
            self.fallback.query_request_observations(scenario_id, corrected=corrected, variant=variant)
            if self.fallback
            else {"columns": [], "rows": []}
        )


class LiveLokiLogAdapter:
    def __init__(
        self,
        base_url: str = "http://loki:3100",
        *,
        fallback: Optional[FixtureLogQueryAdapter] = None,
        budget_guard: Optional[QueryBudgetGuard] = None,
        outage_tracker: Optional[CollectorOutageTracker] = None,
        clock: Optional[Clock] = None,
        http_client: Optional[httpx.Client] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.fallback = fallback
        self.budget_guard = budget_guard or QueryBudgetGuard()
        self.outage_tracker = outage_tracker or CollectorOutageTracker()
        self.clock = clock
        self._client = http_client

    def _get(self, url: str, params: Optional[Dict[str, Any]] = None) -> httpx.Response:
        if self._client is not None:
            return self._client.get(url, params=params, timeout=5.0)
        return httpx.get(url, params=params, timeout=5.0)

    def query_logs(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        logql: Optional[str] = None,
        trace_id: Optional[str] = None,
        request_id: Optional[str] = None,
        variant: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> List[LogRecord]:
        now = _utc_now(self.clock)
        query = logql or '{service_name=~".+"}'
        if trace_id and trace_id not in query:
            query = f'{query} | trace_id="{trace_id}"'
        if request_id and request_id not in query:
            query = f'{query} |= "{request_id}"'

        self.budget_guard.consume("loki", query, now)
        eff_limit, _ = self.budget_guard.clamp_limit("logs", limit)

        try:
            resp = self._get(f"{self.base_url}/loki/api/v1/query_range", params={"query": query, "limit": eff_limit})
            resp.raise_for_status()
            streams = resp.json().get("data", {}).get("result", [])
            records: List[LogRecord] = []
            idx = 1
            for st in streams:
                stream_meta = dict(st.get("stream", {}))
                raw_svc = stream_meta.get("service_name") or stream_meta.get("service.name") or stream_meta.get("Service_Name") or "unknown"
                level = str(stream_meta.get("severity_text") or stream_meta.get("level") or "INFO").upper()
                for entry in st.get("values", []):
                    ts = str(entry[0])
                    line = str(entry[1])
                    extra_meta = dict(entry[2]) if len(entry) > 2 and isinstance(entry[2], dict) else {}
                    merged_attrs = {**stream_meta, **extra_meta}
                    svc, attrs, tid, rid = normalize_log_fields(raw_svc, merged_attrs, line)
                    records.append(
                        LogRecord(
                            id=f"LOKI-{idx}",
                            timestamp=ts,
                            service=svc,
                            level=level,
                            message=line,
                            trace_id=tid,
                            attributes=attrs,
                            request_id=rid,
                        )
                    )
                    idx += 1
                    if len(records) >= eff_limit:
                        break
                if len(records) >= eff_limit:
                    break
            self.outage_tracker.record_health(is_up=True, now_utc=now)
            self.outage_tracker.ingest_batch(logs=records)
            return records
        except Exception as exc:
            self.outage_tracker.record_health(is_up=False, now_utc=now, reason=f"Loki query failed: {exc}")
            if self.fallback:
                return self.fallback.query_logs(
                    scenario_id,
                    corrected=corrected,
                    trace_id=trace_id,
                    request_id=request_id,
                    variant=variant,
                    limit=eff_limit,
                )
            raise


class LiveTempoTraceAdapter:
    def __init__(
        self,
        base_url: str = "http://tempo:3200",
        *,
        fallback: Optional[FixtureTraceQueryAdapter] = None,
        budget_guard: Optional[QueryBudgetGuard] = None,
        outage_tracker: Optional[CollectorOutageTracker] = None,
        clock: Optional[Clock] = None,
        http_client: Optional[httpx.Client] = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.fallback = fallback
        self.budget_guard = budget_guard or QueryBudgetGuard()
        self.outage_tracker = outage_tracker or CollectorOutageTracker()
        self.clock = clock
        self._client = http_client

    def _get(self, url: str, params: Optional[Dict[str, Any]] = None) -> httpx.Response:
        if self._client is not None:
            return self._client.get(url, params=params, timeout=5.0)
        return httpx.get(url, params=params, timeout=5.0)

    def get_trace(
        self,
        trace_id: str,
        *,
        scenario_id: str = "I",
        corrected: bool = False,
        variant: Optional[str] = None,
    ) -> List[TraceSpanRecord]:
        now = _utc_now(self.clock)
        self.budget_guard.consume("tempo_trace", f"trace:{trace_id}", now)
        try:
            resp = self._get(f"{self.base_url}/api/traces/{trace_id}")
            resp.raise_for_status()
            payload = resp.json()
            otlp_root = {"resourceSpans": payload.get("batches", payload.get("resourceSpans", []))}
            spans = _parse_otlp_resource_spans(otlp_root)
            self.outage_tracker.record_health(is_up=True, now_utc=now)
            self.outage_tracker.ingest_batch(spans=spans)
            return spans
        except Exception as exc:
            self.outage_tracker.record_health(is_up=False, now_utc=now, reason=f"Tempo get_trace failed: {exc}")
            if self.fallback:
                return self.fallback.get_trace(trace_id, scenario_id=scenario_id, corrected=corrected, variant=variant)
            raise

    def query_traces(
        self,
        scenario_id: str,
        *,
        corrected: bool = False,
        traceql: Optional[str] = None,
        trace_id: Optional[str] = None,
        request_id: Optional[str] = None,
        variant: Optional[str] = None,
        limit: Optional[int] = None,
        hydrate_spans: bool = True,
    ) -> List[TraceSpanRecord]:
        if trace_id:
            return self.get_trace(trace_id, scenario_id=scenario_id, corrected=corrected, variant=variant)

        now = _utc_now(self.clock)
        q = traceql or "{status=error}"
        if request_id and request_id not in q:
            q = f'{{span.request_id="{request_id}" || span.http.request.header.x-request-id="{request_id}"}}'

        self.budget_guard.consume("tempo_search", q, now)
        eff_traces, _ = self.budget_guard.clamp_limit("traces", limit)
        eff_spans, _ = self.budget_guard.clamp_limit("spans", None)

        try:
            resp = self._get(f"{self.base_url}/api/search", params={"q": q, "limit": eff_traces})
            resp.raise_for_status()
            traces = resp.json().get("traces", [])[:eff_traces]
            spans: List[TraceSpanRecord] = []
            for i, t in enumerate(traces, start=1):
                tid = t.get("traceID", "")
                if hydrate_spans and tid:
                    try:
                        full_spans = self.get_trace(tid, scenario_id=scenario_id, corrected=corrected, variant=variant)
                        if full_spans:
                            spans.extend(full_spans)
                            if len(spans) >= eff_spans:
                                break
                            continue
                    except Exception:
                        pass
                spans.append(
                    TraceSpanRecord(
                        id=f"TEMPO-{i}",
                        trace_id=tid,
                        span_id=tid[:8],
                        parent_span_id=None,
                        service=t.get("rootServiceName", "unknown"),
                        span_kind="SERVER",
                        status_code="ERROR",
                        attributes={"rootTraceName": t.get("rootTraceName", "")},
                    )
                )
            self.outage_tracker.record_health(is_up=True, now_utc=now)
            return spans[:eff_spans]
        except Exception as exc:
            self.outage_tracker.record_health(is_up=False, now_utc=now, reason=f"Tempo search failed: {exc}")
            if self.fallback:
                return self.fallback.query_traces(
                    scenario_id,
                    corrected=corrected,
                    trace_id=trace_id,
                    request_id=request_id,
                    variant=variant,
                    limit=eff_spans,
                )
            raise

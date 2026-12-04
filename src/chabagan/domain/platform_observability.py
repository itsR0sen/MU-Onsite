"""
Pure Domain R13 / R17 Platform Self-Instrumentation, Platform SLOs,
3 Self-Monitoring Alert Conditions, and Dependency-Aware Liveness/Readiness.

ZERO external or framework imports (enforced by tests/test_architecture.py).
"""
from __future__ import annotations

import hashlib
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

from chabagan.domain.time_utils import ensure_utc, format_asia_dhaka, format_utc

PLATFORM_STAGES: Tuple[str, ...] = (
    "collect",
    "observe",
    "correlate",
    "attribute",
    "decide",
    "remediate",
    "verify",
    "learn",
)


@dataclass(frozen=True)
class PlatformSpan:
    trace_id: str
    span_id: str
    parent_span_id: Optional[str]
    name: str
    category: str  # stage | tool_call | llm_call | worker
    status: str  # OK | ERROR
    duration_ms: float
    started_at_utc: str
    ended_at_utc: str
    attributes: Dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "trace_id": self.trace_id,
            "span_id": self.span_id,
            "parent_span_id": self.parent_span_id,
            "name": self.name,
            "category": self.category,
            "status": self.status,
            "duration_ms": round(self.duration_ms, 3),
            "started_at_utc": self.started_at_utc,
            "ended_at_utc": self.ended_at_utc,
            "attributes": dict(self.attributes),
        }


def _gen_hex_id(seed: str, length: int) -> str:
    return hashlib.sha256(seed.encode("utf-8")).hexdigest()[:length]


class PlatformTelemetryRecorder:
    """
    In-process OpenTelemetry-compatible span & metric recorder for every platform stage,
    tool call, LLM call, and worker batch. Optionally forwards every completed span
    to an adapter-layer OpenTelemetry SDK exporter sink.
    """

    def __init__(
        self,
        *,
        instance_id: str = "api-1",
        span_sink: Optional[Callable[[PlatformSpan], None]] = None,
        max_retained_spans: int = 500,
    ) -> None:
        self.instance_id = instance_id
        self.span_sink = span_sink
        self.max_retained_spans = max_retained_spans
        self._seq = 0
        self.spans: List[PlatformSpan] = []

        # Metrics registries
        self.stage_counts: Dict[Tuple[str, str], int] = {}
        self.stage_duration_ms_sum: Dict[str, float] = {}
        self.stage_duration_ms_count: Dict[str, int] = {}
        self.stage_slo_breaches: int = 0

        self.tool_counts: Dict[Tuple[str, str, str], int] = {}
        self.tool_duration_ms_sum: Dict[str, float] = {}

        self.llm_counts: Dict[Tuple[str, str, str], int] = {}
        self.llm_duration_ms_sum: Dict[str, float] = {}
        self.llm_tokens_total: Dict[str, int] = {}
        self.last_llm_ok: bool = True
        self.last_llm_failure_code: Optional[str] = None

        self.worker_batches_total: Dict[str, int] = {}
        self.worker_dispatched_total: int = 0
        self.last_worker_heartbeat_utc: Optional[datetime] = None

        self.api_requests_total: int = 0
        self.api_errors_5xx_total: int = 0
        self.controller_conflicts_total: int = 0

        # Alert state transition history
        self._alert_states: Dict[str, bool] = {}
        self.alert_history: List[Dict[str, Any]] = []

    def _emit_span(
        self,
        *,
        name: str,
        category: str,
        status: str,
        duration_ms: float,
        now_utc: datetime,
        attributes: Optional[Dict[str, Any]] = None,
        trace_id: Optional[str] = None,
        parent_span_id: Optional[str] = None,
    ) -> PlatformSpan:
        self._seq += 1
        end_dt = ensure_utc(now_utc)
        start_ts = end_dt.timestamp() - max(duration_ms, 0.0) / 1000.0
        start_dt = datetime.fromtimestamp(start_ts, tz=timezone.utc)
        tid = trace_id or _gen_hex_id(f"{self.instance_id}:{name}:{self._seq}:{end_dt.isoformat()}", 32)
        sid = _gen_hex_id(f"span:{self.instance_id}:{self._seq}:{name}", 16)
        attrs = {"service.instance.id": self.instance_id, **(attributes or {})}
        span = PlatformSpan(
            trace_id=tid,
            span_id=sid,
            parent_span_id=parent_span_id,
            name=name,
            category=category,
            status=status,
            duration_ms=max(duration_ms, 0.0),
            started_at_utc=format_utc(start_dt),
            ended_at_utc=format_utc(end_dt),
            attributes=attrs,
        )
        self.spans.append(span)
        if len(self.spans) > self.max_retained_spans:
            self.spans = self.spans[-self.max_retained_spans :]
        if self.span_sink is not None:
            try:
                self.span_sink(span)
            except Exception:
                # Telemetry export failures must never crash incident handling
                pass
        return span

    def record_stage(
        self,
        stage: str,
        *,
        outcome: str = "ok",
        duration_ms: float = 0.0,
        now_utc: Optional[datetime] = None,
        attributes: Optional[Dict[str, Any]] = None,
        trace_id: Optional[str] = None,
    ) -> PlatformSpan:
        st = stage.lower().strip()
        out = outcome.lower().strip()
        self.stage_counts[(st, out)] = self.stage_counts.get((st, out), 0) + 1
        self.stage_duration_ms_sum[st] = self.stage_duration_ms_sum.get(st, 0.0) + max(duration_ms, 0.0)
        self.stage_duration_ms_count[st] = self.stage_duration_ms_count.get(st, 0) + 1
        if duration_ms > 5000.0:
            self.stage_slo_breaches += 1
        return self._emit_span(
            name=f"chabagan.stage.{st}",
            category="stage",
            status="OK" if out in ("ok", "completed", "passed") else "ERROR",
            duration_ms=duration_ms,
            now_utc=now_utc or datetime.now(timezone.utc),
            attributes={"chabagan.stage": st, "chabagan.outcome": out, **(attributes or {})},
            trace_id=trace_id,
        )

    def record_tool_call(
        self,
        tool_name: str,
        *,
        status: str = "OK",
        guardrail_layer: Optional[str] = None,
        duration_ms: float = 0.0,
        now_utc: Optional[datetime] = None,
        attributes: Optional[Dict[str, Any]] = None,
        trace_id: Optional[str] = None,
    ) -> PlatformSpan:
        gl = guardrail_layer or "none"
        key = (tool_name, status, gl)
        self.tool_counts[key] = self.tool_counts.get(key, 0) + 1
        self.tool_duration_ms_sum[tool_name] = self.tool_duration_ms_sum.get(tool_name, 0.0) + max(duration_ms, 0.0)
        return self._emit_span(
            name=f"chabagan.tool.{tool_name}",
            category="tool_call",
            status="OK" if status == "OK" else "ERROR",
            duration_ms=duration_ms,
            now_utc=now_utc or datetime.now(timezone.utc),
            attributes={
                "chabagan.tool.name": tool_name,
                "chabagan.tool.status": status,
                "chabagan.guardrail.layer": gl,
                **(attributes or {}),
            },
            trace_id=trace_id,
        )

    def record_llm_call(
        self,
        adapter_name: str,
        *,
        status: str = "OK",
        failure_code: Optional[str] = None,
        tokens_used: int = 0,
        duration_ms: float = 0.0,
        now_utc: Optional[datetime] = None,
        attributes: Optional[Dict[str, Any]] = None,
        trace_id: Optional[str] = None,
    ) -> PlatformSpan:
        fc = failure_code or "none"
        key = (adapter_name, status, fc)
        self.llm_counts[key] = self.llm_counts.get(key, 0) + 1
        self.llm_duration_ms_sum[adapter_name] = self.llm_duration_ms_sum.get(adapter_name, 0.0) + max(duration_ms, 0.0)
        self.llm_tokens_total[adapter_name] = self.llm_tokens_total.get(adapter_name, 0) + max(int(tokens_used), 0)
        self.last_llm_ok = status == "OK"
        self.last_llm_failure_code = None if status == "OK" else fc
        return self._emit_span(
            name=f"chabagan.llm.{adapter_name}",
            category="llm_call",
            status="OK" if status == "OK" else "ERROR",
            duration_ms=duration_ms,
            now_utc=now_utc or datetime.now(timezone.utc),
            attributes={
                "gen_ai.system": adapter_name,
                "gen_ai.usage.total_tokens": int(tokens_used),
                "chabagan.llm.status": status,
                "chabagan.llm.failure_code": fc,
                **(attributes or {}),
            },
            trace_id=trace_id,
        )

    def record_worker_poll(
        self,
        *,
        dispatched_count: int,
        status: str = "OK",
        duration_ms: float = 0.0,
        now_utc: Optional[datetime] = None,
    ) -> PlatformSpan:
        dt = ensure_utc(now_utc or datetime.now(timezone.utc))
        self.worker_batches_total[status] = self.worker_batches_total.get(status, 0) + 1
        self.worker_dispatched_total += max(int(dispatched_count), 0)
        if status == "OK":
            self.last_worker_heartbeat_utc = dt
        return self._emit_span(
            name="chabagan.worker.outbox_poll",
            category="worker",
            status="OK" if status == "OK" else "ERROR",
            duration_ms=duration_ms,
            now_utc=dt,
            attributes={"chabagan.worker.dispatched": int(dispatched_count)},
        )

    def record_controller_conflict(self) -> None:
        self.controller_conflicts_total += 1

    def record_http_request(self, status_code: int) -> None:
        self.api_requests_total += 1
        if status_code >= 500:
            self.api_errors_5xx_total += 1

    def evaluate_platform_slos(
        self,
        *,
        pending_outbox: int,
        oldest_outbox_age_seconds: float,
        collector_up: bool,
    ) -> List[Dict[str, Any]]:
        api_err_rate = (self.api_errors_5xx_total / self.api_requests_total) if self.api_requests_total > 0 else 0.0
        api_sli = round(1.0 - api_err_rate, 6)
        api_burn = round(api_err_rate / 0.001, 2)

        total_stage_runs = sum(self.stage_duration_ms_count.values())
        stage_ok = max(total_stage_runs - self.stage_slo_breaches, 0)
        lat_sli = round(stage_ok / total_stage_runs, 6) if total_stage_runs > 0 else 1.0

        outbox_sli = 1.0 if oldest_outbox_age_seconds <= 30.0 else 0.0
        tel_sli = 1.0 if collector_up else 0.0

        return [
            {
                "id": "platform-api-availability",
                "name": "Platform API Availability",
                "objective": 0.999,
                "window_days": 30,
                "measured_sli": api_sli,
                "burn_rate": api_burn,
                "compliant": api_sli >= 0.999,
                "details": f"{self.api_errors_5xx_total} 5xx / {self.api_requests_total} requests",
            },
            {
                "id": "platform-pipeline-latency",
                "name": "Incident Pipeline Stage Latency (<= 5000ms)",
                "objective": 0.99,
                "window_days": 30,
                "measured_sli": lat_sli,
                "burn_rate": round((1.0 - lat_sli) / 0.01, 2),
                "compliant": lat_sli >= 0.99,
                "details": f"{stage_ok}/{total_stage_runs} stage executions within 5000ms",
            },
            {
                "id": "platform-outbox-delivery",
                "name": "Transactional Outbox Delivery Timeliness (<= 30s)",
                "objective": 0.999,
                "window_days": 30,
                "measured_sli": outbox_sli,
                "burn_rate": 0.0 if outbox_sli == 1.0 else 100.0,
                "compliant": oldest_outbox_age_seconds <= 30.0,
                "details": f"pending={pending_outbox}, oldest_age_s={round(oldest_outbox_age_seconds, 1)}",
            },
            {
                "id": "platform-telemetry-freshness",
                "name": "Telemetry Collector Availability",
                "objective": 0.995,
                "window_days": 30,
                "measured_sli": tel_sli,
                "burn_rate": 0.0 if collector_up else 200.0,
                "compliant": collector_up,
                "details": "collector_up=true" if collector_up else "collector_up=false (degraded mode active)",
            },
        ]

    def evaluate_self_monitoring_alerts(
        self,
        *,
        incidents: List[Dict[str, Any]],
        worker_running: bool,
        pending_outbox: int,
        oldest_outbox_age_seconds: float,
        collector_up: bool,
        collector_outage_seconds: float,
        now_utc: datetime,
    ) -> Dict[str, Any]:
        now = ensure_utc(now_utc)
        open_incs = [i for i in incidents if i.get("status") != "RESOLVED"]

        # Required Condition 1: Edge/Platform SLO Page Burn Threshold Exceeded
        burning_ids: List[str] = []
        for inc in open_incs:
            burn = float(inc.get("r1", {}).get("burn_rate", 0.0))
            tier1 = ((inc.get("slo_summary") or {}).get("burn_rate") or {}).get("tiers") or []
            tier1_firing = bool(tier1 and tier1[0].get("firing"))
            if tier1_firing or burn >= 14.4:
                burning_ids.append(str(inc.get("id")))
        a1_firing = len(burning_ids) > 0 or (
            self.api_requests_total >= 10 and (self.api_errors_5xx_total / self.api_requests_total) >= 0.0144
        )

        # Required Condition 2: Worker Stall or Outbox Queue Age > 30s
        heartbeat_stale = False
        if self.last_worker_heartbeat_utc is not None:
            heartbeat_stale = (now - self.last_worker_heartbeat_utc).total_seconds() > 30.0
        a2_firing = (not worker_running) or heartbeat_stale or (pending_outbox > 0 and oldest_outbox_age_seconds > 30.0)

        # Required Condition 3: Self-Healing GitOps Controller Revert Conflict
        conflict_ids = [
            str(inc.get("id"))
            for inc in open_incs
            if inc.get("self_heal_active")
            or any(
                e.get("event_type") == "action_refused" and "self_heal" in str(e.get("note", "")).lower()
                for e in inc.get("history", [])
            )
        ]
        a3_firing = len(conflict_ids) > 0 or self.controller_conflicts_total > 0

        # Additional operational self-monitoring signals (Collector outage & LLM failure)
        collector_alert_firing = (not collector_up) or collector_outage_seconds >= 30.0
        llm_alert_firing = not self.last_llm_ok

        alerts = [
            {
                "id": "SLO_PAGE_BURN_ALERT",
                "required_condition": 1,
                "name": "Edge or Platform SLO Page Burn Exceeded",
                "severity": "critical",
                "condition": "Edge Tier-1 burn rate >= 14.4x OR platform API 5xx burn >= 14.4x",
                "observation_window": "1h long / 5m short",
                "recovery_condition": "Incident verified & closed or burn rate drops below 14.4x",
                "status": "FIRING" if a1_firing else "CLEARED",
                "evidence": f"Burning open incidents: {', '.join(burning_ids)}" if burning_ids else "No active Tier-1 burn breaches",
            },
            {
                "id": "WORKER_STALL_OR_QUEUE_AGE_ALERT",
                "required_condition": 2,
                "name": "Outbox/Remediation Worker Stall or Queue Age > 30s",
                "severity": "critical",
                "condition": "Worker stopped/heartbeat stale > 30s OR transactional_outbox pending age > 30s",
                "observation_window": "30s rolling check",
                "recovery_condition": "Worker running with fresh heartbeat AND oldest pending outbox <= 30s",
                "status": "FIRING" if a2_firing else "CLEARED",
                "evidence": f"worker_running={worker_running}, heartbeat_stale={heartbeat_stale}, pending_outbox={pending_outbox}, oldest_age_s={round(oldest_outbox_age_seconds, 1)}",
            },
            {
                "id": "CONTROLLER_REVERT_CONFLICT_ALERT",
                "required_condition": 3,
                "name": "Self-Healing GitOps Controller Contention / Revert Conflict",
                "severity": "warning",
                "condition": "Self-healing GitOps controller owns target mesh object and blocks out-of-band remediation",
                "observation_window": "Immediate on safety-guard evaluation",
                "recovery_condition": "Conflict escalated and resolved via GitOps revert PR",
                "status": "FIRING" if a3_firing else "CLEARED",
                "evidence": f"Contending incidents: {', '.join(conflict_ids)} (refusals={self.controller_conflicts_total})" if a3_firing else "No active controller conflicts",
            },
            {
                "id": "COLLECTOR_OUTAGE_ALERT",
                "required_condition": None,
                "name": "OTel Collector Outage / Telemetry Degraded Mode",
                "severity": "warning",
                "condition": "OTel Collector unreachable or outage duration >= 30s",
                "observation_window": "30s scrape window",
                "recovery_condition": "Collector healthy and deduplicated catch-up completed",
                "status": "FIRING" if collector_alert_firing else "CLEARED",
                "evidence": f"collector_up={collector_up}, outage_seconds={round(collector_outage_seconds, 1)}",
            },
            {
                "id": "LLM_PROCESSING_FAILURE_ALERT",
                "required_condition": None,
                "name": "Reasoning / LLM Processing Failure (Fail-Safe to NEEDS_REVIEW)",
                "severity": "warning",
                "condition": "Last Reasoning/LLM call failed validation, timed out, or errored",
                "observation_window": "Per-call",
                "recovery_condition": "Subsequent schema-valid reasoning completion",
                "status": "FIRING" if llm_alert_firing else "CLEARED",
                "evidence": f"last_llm_ok={self.last_llm_ok}, failure_code={self.last_llm_failure_code}",
            },
        ]

        now_bst = format_asia_dhaka(now)
        for a in alerts:
            aid = a["id"]
            is_now = a["status"] == "FIRING"
            was = self._alert_states.get(aid, False)
            if is_now != was:
                self._alert_states[aid] = is_now
                self.alert_history.append(
                    {
                        "alert_id": aid,
                        "transition": "FIRED" if is_now else "CLEARED",
                        "timestamp_utc": format_utc(now),
                        "timestamp_bst": now_bst,
                        "evidence": a["evidence"],
                    }
                )
        return {"alerts": alerts, "alert_history": list(self.alert_history)}

    def render_prometheus_text(
        self,
        *,
        db_up: bool,
        collector_up: bool,
        worker_up: bool,
        pending_outbox: int,
        oldest_outbox_age_seconds: float,
        alerts: List[Dict[str, Any]],
    ) -> str:
        lines: List[str] = [
            "# HELP chabagan_stage_executions_total Total executions of each CHA-BAGAN platform stage.",
            "# TYPE chabagan_stage_executions_total counter",
        ]
        for (stage, outcome), val in sorted(self.stage_counts.items()):
            lines.append(
                f'chabagan_stage_executions_total{{instance="{self.instance_id}",stage="{stage}",outcome="{outcome}"}} {val}'
            )

        lines.extend([
            "# HELP chabagan_stage_duration_ms_sum Cumulative duration in ms per platform stage.",
            "# TYPE chabagan_stage_duration_ms_sum counter",
        ])
        for stage, total_ms in sorted(self.stage_duration_ms_sum.items()):
            lines.append(f'chabagan_stage_duration_ms_sum{{instance="{self.instance_id}",stage="{stage}"}} {total_ms:.3f}')

        lines.extend([
            "# HELP chabagan_tool_calls_total Total bounded agent tool invocations by tool, status, and guardrail layer.",
            "# TYPE chabagan_tool_calls_total counter",
        ])
        for (tool, status, gl), val in sorted(self.tool_counts.items()):
            lines.append(
                f'chabagan_tool_calls_total{{instance="{self.instance_id}",tool="{tool}",status="{status}",guardrail_layer="{gl}"}} {val}'
            )

        lines.extend([
            "# HELP chabagan_llm_calls_total Total reasoning/LLM calls by adapter, status, and failure code.",
            "# TYPE chabagan_llm_calls_total counter",
        ])
        for (adapter, status, fc), val in sorted(self.llm_counts.items()):
            lines.append(
                f'chabagan_llm_calls_total{{instance="{self.instance_id}",adapter="{adapter}",status="{status}",failure_code="{fc}"}} {val}'
            )

        lines.extend([
            "# HELP chabagan_llm_tokens_total Total tokens consumed by reasoning adapters.",
            "# TYPE chabagan_llm_tokens_total counter",
        ])
        for adapter, toks in sorted(self.llm_tokens_total.items()):
            lines.append(f'chabagan_llm_tokens_total{{instance="{self.instance_id}",adapter="{adapter}"}} {toks}')

        lines.extend([
            "# HELP chabagan_dependency_up Dependency reachability gauge (1=up, 0=down).",
            "# TYPE chabagan_dependency_up gauge",
            f'chabagan_dependency_up{{instance="{self.instance_id}",dependency="database"}} {1 if db_up else 0}',
            f'chabagan_dependency_up{{instance="{self.instance_id}",dependency="otel_collector"}} {1 if collector_up else 0}',
            f'chabagan_dependency_up{{instance="{self.instance_id}",dependency="worker"}} {1 if worker_up else 0}',
            f'chabagan_dependency_up{{instance="{self.instance_id}",dependency="reasoning_llm"}} {1 if self.last_llm_ok else 0}',
            "# HELP chabagan_outbox_pending_count Pending transactional outbox messages.",
            "# TYPE chabagan_outbox_pending_count gauge",
            f'chabagan_outbox_pending_count{{instance="{self.instance_id}"}} {pending_outbox}',
            "# HELP chabagan_outbox_oldest_age_seconds Age in seconds of oldest pending outbox message.",
            "# TYPE chabagan_outbox_oldest_age_seconds gauge",
            f'chabagan_outbox_oldest_age_seconds{{instance="{self.instance_id}"}} {oldest_outbox_age_seconds:.2f}',
            "# HELP chabagan_controller_conflicts_total Total GitOps self-healing controller conflicts encountered.",
            "# TYPE chabagan_controller_conflicts_total counter",
            f'chabagan_controller_conflicts_total{{instance="{self.instance_id}"}} {self.controller_conflicts_total}',
            "# HELP chabagan_self_monitoring_alert_firing Active self-monitoring alerts (1=FIRING, 0=CLEARED).",
            "# TYPE chabagan_self_monitoring_alert_firing gauge",
        ])
        for a in alerts:
            firing = 1 if a["status"] == "FIRING" else 0
            lines.append(
                f'chabagan_self_monitoring_alert_firing{{instance="{self.instance_id}",alert_id="{a["id"]}"}} {firing}'
            )
        return "\n".join(lines) + "\n"

    def snapshot(self) -> Dict[str, Any]:
        return {
            "instance_id": self.instance_id,
            "stages_recorded": {f"{s}:{o}": v for (s, o), v in sorted(self.stage_counts.items())},
            "stage_avg_ms": {
                s: round(self.stage_duration_ms_sum[s] / max(self.stage_duration_ms_count[s], 1), 3)
                for s in sorted(self.stage_duration_ms_sum.keys())
            },
            "tool_calls": {f"{t}:{st}:{gl}": v for (t, st, gl), v in sorted(self.tool_counts.items())},
            "llm_calls": {f"{ad}:{st}:{fc}": v for (ad, st, fc), v in sorted(self.llm_counts.items())},
            "llm_tokens_total": dict(self.llm_tokens_total),
            "worker_dispatched_total": self.worker_dispatched_total,
            "total_spans_recorded": len(self.spans),
            "recent_spans": [s.to_dict() for s in self.spans[-25:]],
        }


def evaluate_liveness(*, instance_id: str, now_utc: datetime) -> Dict[str, Any]:
    now = ensure_utc(now_utc)
    return {
        "alive": True,
        "status": "ALIVE",
        "instance_id": instance_id,
        "timestamp_utc": format_utc(now),
        "timestamp_bst": format_asia_dhaka(now),
    }


def evaluate_readiness(
    *,
    instance_id: str,
    db_ok: bool,
    collector_ok: bool,
    collector_outage_seconds: float,
    worker_ok: bool,
    pending_outbox: int,
    oldest_outbox_age_seconds: float,
    llm_ok: bool,
    kill_switch: bool,
    now_utc: datetime,
) -> Dict[str, Any]:
    now = ensure_utc(now_utc)
    ready = bool(db_ok)
    degraded = db_ok and (not collector_ok or not worker_ok or not llm_ok)
    status = "NOT_READY" if not db_ok else ("DEGRADED" if degraded else "READY")
    return {
        "ready": ready,
        "status": status,
        "fail_closed": not db_ok,
        "instance_id": instance_id,
        "kill_switch": kill_switch,
        "timestamp_utc": format_utc(now),
        "timestamp_bst": format_asia_dhaka(now),
        "dependencies": {
            "database": {
                "critical": True,
                "status": "UP" if db_ok else "DOWN",
                "detail": "Shared PostgreSQL/AuditStore reachable" if db_ok else "State store unreachable — fail-closed (HTTP 503)",
            },
            "otel_collector": {
                "critical": False,
                "status": "UP" if collector_ok else "DEGRADED",
                "detail": "OTel Collector reachable" if collector_ok else f"Collector outage ({round(collector_outage_seconds, 1)}s) — labeled degraded mode",
            },
            "worker": {
                "critical": False,
                "status": "UP" if worker_ok else "DEGRADED",
                "detail": f"Worker healthy (pending_outbox={pending_outbox}, oldest_age_s={round(oldest_outbox_age_seconds, 1)})"
                if worker_ok
                else f"Worker stalled or outbox backlog aged ({round(oldest_outbox_age_seconds, 1)}s)",
            },
            "reasoning_llm": {
                "critical": False,
                "status": "UP" if llm_ok else "DEGRADED",
                "detail": "Reasoning adapter healthy" if llm_ok else "Reasoning/LLM degraded — observations preserved, routing to NEEDS_REVIEW",
            },
        },
    }


def monotonic_ms() -> float:
    return time.perf_counter() * 1000.0

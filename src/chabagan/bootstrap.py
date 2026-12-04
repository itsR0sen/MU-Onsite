"""Composition Root (Config-driven Dependency Injection & Live Adapter Swap — Section 19)."""
from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Dict, Optional

from chabagan.adapters.clock import SystemClock
from chabagan.adapters.notification import InMemoryNotificationAdapter
from chabagan.adapters.otel_instrumentation import build_otel_span_sink
from chabagan.adapters.persistence import HAS_SQLALCHEMY, InMemoryAuditStore
from chabagan.adapters.reasoning import (
    DeterministicRulesReasoningAdapter,
    FaultReasoningAdapter,
    LLMReasoningAdapter,
)
from chabagan.adapters.remediation import (
    GitPullRequestRemediationAdapter,
    SimulatedClusterRemediationAdapter,
)
from chabagan.adapters.telemetry import (
    FixtureChangeEventAdapter,
    FixtureLogQueryAdapter,
    FixtureMetricsQueryAdapter,
    FixtureTraceQueryAdapter,
    LiveLokiLogAdapter,
    LivePrometheusMetricsAdapter,
    LiveTempoTraceAdapter,
)
from chabagan.domain.platform_observability import PlatformTelemetryRecorder
from chabagan.domain.ports import IncidentCommand
from chabagan.domain.services import IncidentCommandService
from chabagan.domain.telemetry_diagnostics import CollectorOutageTracker, QueryBudgetConfig, QueryBudgetGuard


def build_incident_command(
    root_dir: Optional[Path] = None,
    *,
    telemetry_adapter: Optional[str] = None,
    reasoning_adapter: Optional[str] = None,
    remediation_adapter: Optional[str] = None,
    database_url: Optional[str] = None,
    instance_id: Optional[str] = None,
) -> IncidentCommand:
    """
    Assemble Hexagonal application from configuration/environment variables.
    Allows live adapter swap by configuration only (no code edits):
      - TELEMETRY_ADAPTER: fixture | live
      - REASONING_ADAPTER: rules | llm | fault
      - REMEDIATION_ADAPTER: simulated | git_pr
      - DATABASE_URL: postgresql+psycopg://... (defaults to InMemory if unset)
    """
    base = root_dir or Path(__file__).resolve().parent.parent.parent
    fixtures_dir = base / "fixtures"
    cfg_path = base / "config" / "platform_config.json"
    config: Dict[str, Any] = json.loads(cfg_path.read_text(encoding="utf-8")) if cfg_path.exists() else {}

    tel_mode = (telemetry_adapter or os.getenv("TELEMETRY_ADAPTER", "fixture")).lower()
    rsn_mode = (reasoning_adapter or os.getenv("REASONING_ADAPTER", "rules")).lower()
    rem_mode = (remediation_adapter or os.getenv("REMEDIATION_ADAPTER", "git_pr")).lower()
    db_url = database_url or os.getenv("DATABASE_URL", "")

    clock = SystemClock()
    budget_guard = QueryBudgetGuard(
        QueryBudgetConfig(
            max_queries_per_window=int(os.getenv("TELEMETRY_MAX_QUERIES_PER_WINDOW", "60")),
            max_log_lines=int(os.getenv("TELEMETRY_MAX_LOG_LINES", "200")),
            max_traces=int(os.getenv("TELEMETRY_MAX_TRACES", "50")),
        )
    )
    outage_tracker = CollectorOutageTracker()

    fx_metrics = FixtureMetricsQueryAdapter(fixtures_dir, budget_guard=budget_guard, clock=clock)
    fx_logs = FixtureLogQueryAdapter(fixtures_dir, budget_guard=budget_guard, clock=clock)
    fx_traces = FixtureTraceQueryAdapter(fixtures_dir, budget_guard=budget_guard, clock=clock)
    changes = FixtureChangeEventAdapter(fixtures_dir)

    if tel_mode == "live":
        metrics = LivePrometheusMetricsAdapter(
            os.getenv("PROMETHEUS_URL", "http://prometheus:9090"),
            collector_health_url=os.getenv("OTEL_COLLECTOR_HEALTH_URL", "http://otel-collector:13133"),
            fallback=fx_metrics,
            budget_guard=budget_guard,
            outage_tracker=outage_tracker,
            clock=clock,
        )
        logs = LiveLokiLogAdapter(
            os.getenv("LOKI_URL", "http://loki:3100"),
            fallback=fx_logs,
            budget_guard=budget_guard,
            outage_tracker=outage_tracker,
            clock=clock,
        )
        traces = LiveTempoTraceAdapter(
            os.getenv("TEMPO_URL", "http://tempo:3200"),
            fallback=fx_traces,
            budget_guard=budget_guard,
            outage_tracker=outage_tracker,
            clock=clock,
        )
    else:
        metrics, logs, traces = fx_metrics, fx_logs, fx_traces

    if rsn_mode == "fault":
        reasoning = FaultReasoningAdapter(fixtures_dir / "agentic" / "llm-faults.json")
    elif rsn_mode == "llm":
        reasoning = LLMReasoningAdapter()
    else:
        reasoning = DeterministicRulesReasoningAdapter()

    if rem_mode == "simulated":
        remediation = SimulatedClusterRemediationAdapter()
    else:
        remediation = GitPullRequestRemediationAdapter()

    if db_url and HAS_SQLALCHEMY:
        from chabagan.adapters.persistence import SqlAlchemyAuditStore

        store = SqlAlchemyAuditStore(db_url)
        store.create_tables()
    else:
        store = InMemoryAuditStore()

    inst_id = instance_id or os.getenv("INSTANCE_ID", "api-1")
    span_sink = build_otel_span_sink(instance_id=inst_id)
    telemetry_recorder = PlatformTelemetryRecorder(instance_id=inst_id, span_sink=span_sink)

    return IncidentCommandService(
        metrics=metrics,
        logs=logs,
        traces=traces,
        changes=changes,
        remediation=remediation,
        reasoning=reasoning,
        notification=InMemoryNotificationAdapter(),
        audit_store=store,
        clock=clock,
        config=config,
        outage_tracker=outage_tracker,
        budget_guard=budget_guard,
        telemetry_recorder=telemetry_recorder,
        instance_id=inst_id,
    )

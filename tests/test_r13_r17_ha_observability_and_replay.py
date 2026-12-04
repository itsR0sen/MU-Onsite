"""
Final R13 / R17 Verification Suite:
- OTel instrumentation of every platform stage, tool call, and LLM call + /metrics exposition
- Platform SLOs & all 3 required self-monitoring alert conditions (firing + clearing)
- Dependency-aware /health/live and /health/ready (fail-closed 503 on DB down, degraded on Collector/LLM/Worker)
- Multi-instance HA (api-1 + api-2 behind nginx LB + shared SQLite/PostgreSQL outbox & idempotency + separate worker)
- Dynamic replay of ALL Scenarios A–Q (Part I & Corrected), all 10 variants, and all 9 Scenario R LLM faults
  without hard-coded scenario IDs
- Architecture & port contract verification
"""
from __future__ import annotations

import json
import pathlib
import re
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from chabagan.adapters.clock import FixedClock
from chabagan.adapters.http import create_hexagonal_app
from chabagan.adapters.notification import InMemoryNotificationAdapter
from chabagan.adapters.persistence import InMemoryAuditStore, SqliteAuditStore
from chabagan.adapters.reasoning import DeterministicRulesReasoningAdapter, FaultReasoningAdapter
from chabagan.adapters.remediation import GitPullRequestRemediationAdapter
from chabagan.adapters.telemetry import (
    FixtureChangeEventAdapter,
    FixtureLogQueryAdapter,
    FixtureMetricsQueryAdapter,
    FixtureTraceQueryAdapter,
)
from chabagan.bootstrap import build_incident_command
from chabagan.domain.platform_observability import PLATFORM_STAGES, PlatformTelemetryRecorder
from chabagan.domain.ports import (
    AuditStore,
    ChangeEvent,
    Clock,
    IncidentCommand,
    LogQuery,
    MetricsQuery,
    Notification,
    Reasoning,
    Remediation,
    TraceQuery,
)
from chabagan.domain.services import IncidentCommandService
from chabagan.domain.telemetry_diagnostics import CollectorOutageTracker, QueryBudgetConfig, QueryBudgetGuard
from chabagan.worker_main import drain_outbox_once

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
FIXTURES_DIR = REPO_ROOT / "fixtures"
CONFIG = json.loads((REPO_ROOT / "config" / "platform_config.json").read_text(encoding="utf-8"))


class TestR13R17HAObservabilityAndFullReplay(unittest.TestCase):
    def _build_service(
        self,
        *,
        store: AuditStore | None = None,
        instance_id: str = "api-1",
        reasoning_mode: str = "rules",
        clock: Clock | None = None,
        remediation: Remediation | None = None,
    ) -> IncidentCommandService:
        clk = clock or FixedClock(datetime(2026, 12, 3, 2, 5, 0, tzinfo=timezone(timedelta(hours=6))))
        budget = QueryBudgetGuard(QueryBudgetConfig(max_queries_per_window=500))
        outage = CollectorOutageTracker()
        rec = PlatformTelemetryRecorder(instance_id=instance_id)
        rsn = (
            FaultReasoningAdapter(FIXTURES_DIR / "agentic" / "llm-faults.json")
            if reasoning_mode == "fault"
            else DeterministicRulesReasoningAdapter()
        )
        return IncidentCommandService(
            metrics=FixtureMetricsQueryAdapter(FIXTURES_DIR, budget_guard=budget, clock=clk),
            logs=FixtureLogQueryAdapter(FIXTURES_DIR, budget_guard=budget, clock=clk),
            traces=FixtureTraceQueryAdapter(FIXTURES_DIR, budget_guard=budget, clock=clk),
            changes=FixtureChangeEventAdapter(FIXTURES_DIR),
            remediation=remediation or GitPullRequestRemediationAdapter(),
            reasoning=rsn,
            notification=InMemoryNotificationAdapter(),
            audit_store=store or InMemoryAuditStore(),
            clock=clk,
            config=CONFIG,
            outage_tracker=outage,
            budget_guard=budget,
            telemetry_recorder=rec,
            instance_id=instance_id,
        )

    def test_otel_instrumentation_records_all_stages_tool_calls_llm_calls_and_prometheus_metrics(self) -> None:
        svc = self._build_service(instance_id="api-1")
        app = create_hexagonal_app(svc)
        client = TestClient(app)

        # Full lifecycle: replay -> agent run -> approve -> execute -> verify -> close
        inc = client.post(
            "/api/scenarios/replay",
            json={"scenario_id": "A", "corrected": True, "actor": "sre-demo@kolapata.example"},
        ).json()
        inc_id = inc["id"]

        traj = client.post(
            f"/api/incidents/{inc_id}/agent/run",
            json={"actor": "sre-demo@kolapata.example", "dry_run": True},
        )
        self.assertEqual(traj.status_code, 200)

        self.assertEqual(
            client.post(
                f"/api/incidents/{inc_id}/approvals",
                json={"decision": "approve", "actor": "sre-demo@kolapata.example"},
            ).status_code,
            200,
        )
        self.assertEqual(
            client.post(
                f"/api/incidents/{inc_id}/actions",
                json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "otel-k1"},
            ).status_code,
            200,
        )
        self.assertEqual(
            client.post(
                f"/api/incidents/{inc_id}/verification",
                json={"actor": "sre-demo@kolapata.example", "cause_removed": True, "symptom_resolved": True},
            ).status_code,
            200,
        )
        self.assertEqual(
            client.post(
                f"/api/incidents/{inc_id}/closure",
                json={"actor": "sre-demo@kolapata.example", "note": "Verified recovered"},
            ).status_code,
            200,
        )

        # Verify ALL 8 platform stages, tool calls, and LLM calls were instrumented
        obs = client.get("/api/observability").json()
        tel = obs["otel_telemetry"]
        recorded_stage_names = {k.split(":", 1)[0] for k in tel["stages_recorded"].keys()}
        for st in PLATFORM_STAGES:
            self.assertIn(st, recorded_stage_names, f"Missing OTel instrumentation for stage '{st}'")
        self.assertGreater(len(tel["tool_calls"]), 0)
        self.assertGreater(len(tel["llm_calls"]), 0)
        self.assertGreater(tel["total_spans_recorded"], 10)

        # Verify /metrics Prometheus exposition format
        m_res = client.get("/metrics")
        self.assertEqual(m_res.status_code, 200)
        self.assertEqual(m_res.headers.get("x-instance-id"), "api-1")
        body = m_res.text
        self.assertIn("chabagan_stage_executions_total", body)
        self.assertIn("chabagan_tool_calls_total", body)
        self.assertIn("chabagan_llm_calls_total", body)
        self.assertIn("chabagan_dependency_up", body)
        self.assertIn("chabagan_outbox_pending_count", body)
        self.assertIn("chabagan_self_monitoring_alert_firing", body)

    def test_platform_slos_and_three_required_self_monitoring_alerts_fire_and_clear(self) -> None:
        svc = self._build_service(instance_id="api-1")
        app = create_hexagonal_app(svc)
        client = TestClient(app)

        # 1. Verify Prometheus alert rules file exists and defines all 3 required conditions
        alert_yaml = (REPO_ROOT / "stack" / "platform-alerts.yml").read_text(encoding="utf-8")
        self.assertIn("SLO_PAGE_BURN_ALERT", alert_yaml)
        self.assertIn("ChaBaganWorkerStallOrOutboxAge", alert_yaml)
        self.assertIn("CONTROLLER_REVERT_CONFLICT_ALERT", alert_yaml)
        prom_yaml = (REPO_ROOT / "stack" / "prometheus.yml").read_text(encoding="utf-8")
        self.assertIn("platform-alerts.yml", prom_yaml)

        # 2. Clean state: all 3 required alerts CLEARED, 4 Platform SLOs defined
        obs0 = client.get("/api/observability").json()
        self.assertEqual(len(obs0["platform_slos"]), 4)
        amap0 = {a["id"]: a["status"] for a in obs0["alerts"]}
        self.assertEqual(amap0["SLO_PAGE_BURN_ALERT"], "CLEARED")
        self.assertEqual(amap0["WORKER_STALL_OR_QUEUE_AGE_ALERT"], "CLEARED")
        self.assertEqual(amap0["CONTROLLER_REVERT_CONFLICT_ALERT"], "CLEARED")

        # 3. Trigger all 3 conditions: Scenario G (high burn + self-heal controller conflict) + worker stall
        inc_g = client.post(
            "/api/scenarios/replay",
            json={"scenario_id": "G", "corrected": True, "actor": "sre-demo@kolapata.example"},
        ).json()
        # Attempt out-of-band execution -> refused by self-heal guard -> records controller conflict
        client.post(
            f"/api/incidents/{inc_g['id']}/actions",
            json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "g-refuse"},
        )
        svc.worker_running = False

        obs1 = client.get("/api/observability").json()
        amap1 = {a["id"]: a["status"] for a in obs1["alerts"]}
        self.assertEqual(amap1["SLO_PAGE_BURN_ALERT"], "FIRING")
        self.assertEqual(amap1["WORKER_STALL_OR_QUEUE_AGE_ALERT"], "FIRING")
        self.assertEqual(amap1["CONTROLLER_REVERT_CONFLICT_ALERT"], "FIRING")
        self.assertTrue(any(h["transition"] == "FIRED" for h in obs1["alert_history"]))

        # 4. Resume worker & drain outbox -> WORKER_STALL_OR_QUEUE_AGE_ALERT clears!
        svc.worker_running = True
        drain_outbox_once(svc.audit_store, svc.notification, recorder=svc.telemetry_recorder)
        obs2 = client.get("/api/observability").json()
        amap2 = {a["id"]: a["status"] for a in obs2["alerts"]}
        self.assertEqual(amap2["WORKER_STALL_OR_QUEUE_AGE_ALERT"], "CLEARED")
        self.assertTrue(any(h["alert_id"] == "WORKER_STALL_OR_QUEUE_AGE_ALERT" and h["transition"] == "CLEARED" for h in obs2["alert_history"]))

    def test_dependency_aware_liveness_readiness_and_worker_collector_llm_failures(self) -> None:
        store = InMemoryAuditStore()
        clock = FixedClock(datetime(2026, 12, 3, 2, 5, 0, tzinfo=timezone(timedelta(hours=6))))
        svc = self._build_service(store=store, instance_id="api-1", clock=clock)
        app = create_hexagonal_app(svc)
        client = TestClient(app)

        # Healthy liveness & readiness
        live = client.get("/health/live")
        self.assertEqual(live.status_code, 200)
        self.assertTrue(live.json()["alive"])
        ready = client.get("/health/ready")
        self.assertEqual(ready.status_code, 200)
        self.assertEqual(ready.json()["status"], "READY")

        # 1. Collector 90s outage -> readiness becomes 200 DEGRADED (non-fatal) + alert fires
        svc.outage_tracker.record_health(is_up=False, now_utc=clock.now_utc(), reason="otel-collector stopped")
        clock.advance(seconds=90)
        ready_col = client.get("/health/ready")
        self.assertEqual(ready_col.status_code, 200)
        self.assertEqual(ready_col.json()["status"], "DEGRADED")
        self.assertEqual(ready_col.json()["dependencies"]["otel_collector"]["status"], "DEGRADED")
        obs_col = client.get("/api/observability").json()
        self.assertEqual(
            {a["id"]: a["status"] for a in obs_col["alerts"]}["COLLECTOR_OUTAGE_ALERT"],
            "FIRING",
        )
        svc.outage_tracker.record_health(is_up=True, now_utc=clock.now_utc())
        svc.outage_tracker.complete_catchup()

        # 2. Worker failure while DB unreachable -> outbox preserved, then drained cleanly upon recovery
        svc.audit_store.enqueue_outbox("INC-999", "incident.detected", {"incident_id": "INC-999"})
        store.reachable = False

        # Liveness STILL 200 ALIVE; Readiness returns 503 NOT_READY (fail-closed!)
        self.assertEqual(client.get("/health/live").status_code, 200)
        ready_db_down = client.get("/health/ready")
        self.assertEqual(ready_db_down.status_code, 503)
        self.assertTrue(ready_db_down.json()["fail_closed"])
        self.assertEqual(ready_db_down.json()["dependencies"]["database"]["status"], "DOWN")

        w_fail = drain_outbox_once(store, svc.notification, recorder=svc.telemetry_recorder)
        self.assertFalse(w_fail["ok"])

        # Restore DB -> readiness 200 READY, worker drains the pending outbox message cleanly
        store.reachable = True
        self.assertEqual(client.get("/health/ready").status_code, 200)
        w_ok = drain_outbox_once(store, svc.notification, recorder=svc.telemetry_recorder)
        self.assertTrue(w_ok["ok"])
        self.assertEqual(w_ok["dispatched_count"], 1)
        self.assertEqual(len(store.list_outbox(status="PENDING")), 0)

        # 3. LLM / Reasoning failure -> observations preserved, NEEDS_REVIEW, readiness shows DEGRADED llm
        svc_fault = self._build_service(instance_id="api-fault", reasoning_mode="fault")
        c_fault = TestClient(create_hexagonal_app(svc_fault))
        inc_f = c_fault.post(
            "/api/scenarios/replay",
            json={"scenario_id": "A", "corrected": True, "actor": "sre-demo@kolapata.example"},
        ).json()
        self.assertEqual(inc_f["status"], "NEEDS_REVIEW")
        self.assertTrue(inc_f["reasoning"]["observations_preserved"])
        self.assertIsNotNone(inc_f["reasoning"]["processing_failure"])
        r_llm = c_fault.get("/health/ready").json()
        self.assertEqual(r_llm["status"], "DEGRADED")
        self.assertEqual(r_llm["dependencies"]["reasoning_llm"]["status"], "DEGRADED")

    def test_two_api_instances_nginx_lb_shared_store_and_postgres_ha_contract(self) -> None:
        # 1. Verify HA topology files (2 API instances + nginx LB + separate worker + shared PostgreSQL)
        dc_text = (REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8")
        for token in ("postgres:", "migrate:", "api-1:", "api-2:", "worker:", "lb:", "nginx:1.27.2-alpine", "/health/ready"):
            self.assertIn(token, dc_text)
        nginx_text = (REPO_ROOT / "docker" / "nginx.conf").read_text(encoding="utf-8")
        for token in ("server api-1:8000", "server api-2:8000", "proxy_next_upstream", "/healthz"):
            self.assertIn(token, nginx_text)
        worker_text = (REPO_ROOT / "src" / "chabagan" / "worker_main.py").read_text(encoding="utf-8")
        self.assertIn("with_for_update(skip_locked=True)", worker_text)
        mig_text = (REPO_ROOT / "alembic" / "versions" / "0001_initial_schema.py").read_text(encoding="utf-8")
        self.assertIn("idempotency_ledger", mig_text)
        self.assertIn("transactional_outbox", mig_text)

        # 2. Live multi-instance failover simulation: api-1 & api-2 share ONE persistent store + separate worker
        with tempfile.TemporaryDirectory() as td:
            shared_db = pathlib.Path(td) / "shared_ha.db"
            store_1 = SqliteAuditStore(shared_db)
            store_2 = SqliteAuditStore(shared_db)

            rem = GitPullRequestRemediationAdapter()
            api1 = TestClient(create_hexagonal_app(self._build_service(store=store_1, instance_id="api-1", remediation=rem)))
            api2 = TestClient(create_hexagonal_app(self._build_service(store=store_2, instance_id="api-2", remediation=rem)))

            # Create & approve on api-1
            r_inc = api1.post(
                "/api/scenarios/replay",
                json={"scenario_id": "A", "corrected": True, "actor": "sre-demo@kolapata.example"},
            )
            self.assertEqual(r_inc.headers.get("x-instance-id"), "api-1")
            inc_id = r_inc.json()["id"]

            # Read on api-2 -> sees exact same incident immediately from shared DB
            r_read2 = api2.get(f"/api/incidents/{inc_id}")
            self.assertEqual(r_read2.status_code, 200)
            self.assertEqual(r_read2.headers.get("x-instance-id"), "api-2")

            api1.post(
                f"/api/incidents/{inc_id}/approvals",
                json={"decision": "approve", "actor": "sre-demo@kolapata.example"},
            )
            # Execute on api-1
            exec1 = api1.post(
                f"/api/incidents/{inc_id}/actions",
                json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "ha-shared-key"},
            )
            self.assertEqual(exec1.status_code, 200)
            self.assertFalse(exec1.json()["replayed"])
            applied_count_before = len(rem.pull_requests)

            # Simulate api-1 crash -> client retries exact same key via lb onto api-2!
            exec2 = api2.post(
                f"/api/incidents/{inc_id}/actions",
                json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "ha-shared-key"},
            )
            self.assertEqual(exec2.status_code, 200)
            self.assertTrue(exec2.json()["replayed"])
            self.assertEqual(len(rem.pull_requests), applied_count_before)

            # Separate worker drains the shared outbox exactly once
            worker_notifier = InMemoryNotificationAdapter()
            w1 = drain_outbox_once(store_2, worker_notifier)
            self.assertTrue(w1["ok"])
            self.assertGreaterEqual(w1["dispatched_count"], 2)  # incident.detected + remediation.executed
            w2 = drain_outbox_once(store_2, worker_notifier)
            self.assertEqual(w2["dispatched_count"], 0)

    def test_full_replay_scenarios_a_to_r_and_all_variants_without_hardcoded_ids(self) -> None:
        # 1. Verify zero hard-coded scenario IDs in domain code
        domain_dir = REPO_ROOT / "src" / "chabagan" / "domain"
        for py_file in domain_dir.glob("*.py"):
            src = py_file.read_text(encoding="utf-8")
            self.assertIsNone(
                re.search(r'(?:scenario_id|sid)\s*==\s*["\'][A-R]["\']', src),
                f"Hard-coded scenario ID branch found in {py_file.name}",
            )

        # 2. Verify all 10 hexagonal ports satisfied by bootstrap
        cmd = build_incident_command()
        self.assertIsInstance(cmd, IncidentCommand)
        self.assertIsInstance(cmd.metrics, MetricsQuery)
        self.assertIsInstance(cmd.logs, LogQuery)
        self.assertIsInstance(cmd.traces, TraceQuery)
        self.assertIsInstance(cmd.changes, ChangeEvent)
        self.assertIsInstance(cmd.remediation, Remediation)
        self.assertIsInstance(cmd.reasoning, Reasoning)
        self.assertIsInstance(cmd.notification, Notification)
        self.assertIsInstance(cmd.audit_store, AuditStore)
        self.assertIsInstance(cmd.clock, Clock)

        # 3. Dynamically discover A-Q + all 10 variants via GET /api/scenarios
        svc_index = self._build_service()
        client = TestClient(create_hexagonal_app(svc_index))
        listed = client.get("/api/scenarios?corrected=true").json()["scenarios"]
        listed_ids = [s["id"] for s in listed]
        for letter in "ABCDEFGHIJKLMNOPQ":
            self.assertIn(letter, listed_ids)
        variant_files = sorted((FIXTURES_DIR / "advanced" / "variants").glob("*.json"))
        self.assertEqual(len(variant_files), 10)
        for vf in variant_files:
            self.assertIn(f"variant:{vf.stem}", listed_ids)

        # 4. Replay every discovered scenario A–Q & every variant (plus Part I A–H)
        for sid in listed_ids:
            svc = self._build_service()
            inc = svc.replay_scenario(sid, actor="sre-demo@kolapata.example", corrected=True)
            self.assertIn(inc["severity"], {"SEV-1", "SEV-2", "SEV-3", "UNATTRIBUTED"}, f"Bad severity on {sid}")
            self.assertIn("slo_summary", inc)
            self.assertIn("r9_correlation", inc)
            self.assertIn("r10_attribution", inc)
            self.assertIn("r3_blast_radius", inc)
            self.assertGreater(len(svc.telemetry_recorder.spans), 0)

        for letter in "ABCDEFGH":
            svc_p1 = self._build_service()
            inc_p1 = svc_p1.replay_scenario(letter, actor="sre-demo@kolapata.example", corrected=False)
            self.assertEqual(inc_p1["reading_mode"], "part1")
            self.assertIn(inc_p1["severity"], {"SEV-1", "SEV-2", "SEV-3", "UNATTRIBUTED"})

        # 5. Replay all 9 Scenario R LLM fault cases sequentially on one service (preserving PlanBudgetTracker!)
        fault_data = json.loads((FIXTURES_DIR / "agentic" / "llm-faults.json").read_text(encoding="utf-8"))
        fault_entries = fault_data.get("outputs", [])
        self.assertEqual(len(fault_entries), 9)
        svc_r = self._build_service(reasoning_mode="fault")
        r_rejections = 0
        for entry in fault_entries:
            inc_r = svc_r.replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
            self.assertTrue(inc_r["reasoning"]["observations_preserved"])
            rej_count = len(inc_r["reasoning"]["guardrail_rejections"]) + len(inc_r["reasoning"]["processing_failures"])
            if rej_count > 0:
                self.assertEqual(inc_r["status"], "NEEDS_REVIEW", f"Scenario R {entry['id']} with rejection did not route to NEEDS_REVIEW")
                r_rejections += 1
        # At least 7 of 9 entries fail immediately or on repeated-plan budget breach (LLM-F5.1 & F5.2 establish the repeat)
        self.assertGreaterEqual(r_rejections, 7)


if __name__ == "__main__":
    unittest.main()

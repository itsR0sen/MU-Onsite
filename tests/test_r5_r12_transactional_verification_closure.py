"""
Tests for R5/R12 Transactional Action State, Shared Idempotency, Transactional Outbox,
R8-Backed Separate Cause/Symptom Verification with Hold Period, Metastable Retry Storm
Detection, Held Load-Shedding Without Loops, and Human-Only Closure with Budget Accounting.
"""
from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from fastapi.testclient import TestClient

from chabagan.adapters.clock import FixedClock
from chabagan.adapters.http import create_hexagonal_app
from chabagan.adapters.notification import InMemoryNotificationAdapter
from chabagan.adapters.persistence import SqliteAuditStore
from chabagan.adapters.reasoning import DeterministicRulesReasoningAdapter
from chabagan.adapters.remediation import GitPullRequestRemediationAdapter
from chabagan.adapters.telemetry import (
    FixtureChangeEventAdapter,
    FixtureLogQueryAdapter,
    FixtureMetricsQueryAdapter,
    FixtureTraceQueryAdapter,
)
from chabagan.bootstrap import build_incident_command
from chabagan.domain.services import IncidentCommandService
from chabagan.domain.slo_engine import SLOEngineConfig
from chabagan.domain.verification_engine import verify_recovery_with_r8


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "fixtures"
CONFIG = json.loads((ROOT / "config" / "platform_config.json").read_text(encoding="utf-8"))


class TestR5R12TransactionalVerificationClosure(unittest.TestCase):
    def _make_shared_instance(self, store: SqliteAuditStore, clock: FixedClock, rem: GitPullRequestRemediationAdapter, notif: InMemoryNotificationAdapter) -> IncidentCommandService:
        return IncidentCommandService(
            metrics=FixtureMetricsQueryAdapter(FIXTURES),
            logs=FixtureLogQueryAdapter(FIXTURES),
            traces=FixtureTraceQueryAdapter(FIXTURES),
            changes=FixtureChangeEventAdapter(FIXTURES),
            remediation=rem,
            reasoning=DeterministicRulesReasoningAdapter(),
            notification=notif,
            audit_store=store,
            clock=clock,
            config=CONFIG,
        )

    def test_shared_idempotency_transactional_outbox_and_zero_second_side_effect_across_two_instances(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "shared_audit.db"
            clock = FixedClock(datetime(2026, 12, 3, 2, 5, 0, tzinfo=timezone.utc))
            rem1 = GitPullRequestRemediationAdapter()
            rem2 = GitPullRequestRemediationAdapter()
            notif = InMemoryNotificationAdapter()

            # Two separate API instances sharing one SQLite WAL store
            api1 = self._make_shared_instance(SqliteAuditStore(db_path), clock, rem1, notif)
            api2 = self._make_shared_instance(SqliteAuditStore(db_path), clock, rem2, notif)

            inc = api1.replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
            inc_id = inc["id"]
            api1.approve_or_reject(inc_id, decision="approve", actor="sre-demo@kolapata.example")

            # Instance 1 executes action -> atomically commits state + idempotency + event + outbox
            r1 = api1.execute_remediation(inc_id, action_id="ACT-1", actor="sre-demo@kolapata.example", idempotency_key="shared-idem-1")
            self.assertFalse(r1["replayed"])
            self.assertEqual(len(rem1.pull_requests), 1)
            outbox_after_1 = api1.list_outbox(aggregate_id=inc_id, status="PENDING")
            exec_msgs = [m for m in outbox_after_1["messages"] if m["topic"] == "remediation.executed"]
            self.assertEqual(len(exec_msgs), 1)

            # Instance 2 replays the EXACT same idempotency_key -> original outcome, action_replayed, ZERO 2nd side effect!
            r2 = api2.execute_remediation(inc_id, action_id="ACT-1", actor="sre-demo@kolapata.example", idempotency_key="shared-idem-1")
            self.assertTrue(r2["replayed"])
            self.assertEqual(r2["result"], r1["result"])
            self.assertEqual(len(rem2.pull_requests), 0)
            self.assertEqual(len(rem1.pull_requests), 1)
            self.assertIn("action_replayed", [e["event_type"] for e in r2["incident"]["history"]])
            # Still exactly 1 remediation.executed outbox message (no duplicate notification enqueued!)
            exec_msgs_after_2 = [m for m in api2.list_outbox(aggregate_id=inc_id)["messages"] if m["topic"] == "remediation.executed"]
            self.assertEqual(len(exec_msgs_after_2), 1)

            # Dispatch transactional outbox -> delivers once, marks DISPATCHED, 2nd dispatch sends 0!
            d1 = api2.dispatch_outbox()
            self.assertGreaterEqual(d1["dispatched_count"], 2)  # incident.detected + remediation.executed
            self.assertEqual(len(notif.sent), d1["dispatched_count"])
            d2 = api2.dispatch_outbox()
            self.assertEqual(d2["dispatched_count"], 0)

    def test_r8_separate_cause_and_symptom_verification_hold_period_and_scenario_m_metastable_storm(self) -> None:
        fx_m = FixtureMetricsQueryAdapter(FIXTURES)
        fx_c = FixtureChangeEventAdapter(FIXTURES)
        slo_cfg = SLOEngineConfig.from_dict(CONFIG, service_id="payments-api")
        now = datetime(2026, 12, 3, 2, 5, 0, tzinfo=timezone.utc)

        # Scenario M (Metastable retry storm):
        # Original UO/overflow cause was reverted & synced (flat tail delta = 0 -> cause_removed=True),
        # while destination 503s keep climbing (~330/min -> symptom_resolved=False)!
        ass_m = verify_recovery_with_r8(
            metrics=fx_m.query_metrics("M"),
            changes=fx_c.list_changes("M"),
            slo_config=slo_cfg,
            actor="sre-demo@kolapata.example",
            now_utc=now,
            hold_period_seconds=300,
            observed_hold_seconds=300,
        )
        self.assertTrue(ass_m.cause_removed)
        self.assertFalse(ass_m.symptom_resolved)
        self.assertFalse(ass_m.recovered)
        self.assertTrue(ass_m.metastable_storm.detected)
        self.assertTrue(ass_m.metastable_storm.revert_already_synced)
        self.assertEqual(ass_m.metastable_storm.recommended_action, "held_load_shedding")
        self.assertIsNotNone(ass_m.r8_evaluation)

        # Hold period enforcement: even if cause+symptom are clean, observed_hold < hold_period fails verification!
        ass_short_hold = verify_recovery_with_r8(
            metrics=[],
            changes=[],
            slo_config=slo_cfg,
            actor="sre-demo@kolapata.example",
            now_utc=now,
            hold_period_seconds=300,
            observed_hold_seconds=90,
            cause_override=True,
            symptom_override=True,
        )
        self.assertTrue(ass_short_hold.cause_removed)
        self.assertFalse(ass_short_hold.hold_period_satisfied)
        self.assertFalse(ass_short_hold.symptom_resolved)
        self.assertFalse(ass_short_hold.recovered)

    def test_held_load_shedding_without_loops_and_human_only_closure_with_budget_accounting(self) -> None:
        cmd = build_incident_command(root_dir=ROOT)
        client = TestClient(create_hexagonal_app(command=cmd))

        # Replay Scenario M -> approve -> execute -> R8 verification detects metastable storm -> returns to PLANNING
        inc = client.post("/scenarios/replay", json={"scenario_id": "M", "actor": "sre-demo@kolapata.example"}).json()
        inc_id = inc["id"]
        self.assertEqual(
            client.post(f"/incidents/{inc_id}/approvals", json={"decision": "approve", "actor": "sre-demo@kolapata.example"}).status_code,
            200,
        )
        self.assertEqual(
            client.post(
                f"/incidents/{inc_id}/actions",
                json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "m-act-1"},
            ).status_code,
            200,
        )
        r_ver_m = client.post(
            f"/incidents/{inc_id}/verification",
            json={
                "actor": "sre-demo@kolapata.example",
                "use_r8_evaluator": True,
                "hold_period_seconds": 300,
                "observed_hold_seconds": 300,
            },
        )
        self.assertEqual(r_ver_m.status_code, 200, r_ver_m.text)
        body_m = r_ver_m.json()
        self.assertEqual(body_m["status"], "PLANNING")
        self.assertFalse(body_m["verified"])
        self.assertTrue(body_m["verification"]["cause_removed"])
        self.assertFalse(body_m["verification"]["symptom_resolved"])
        self.assertTrue(body_m["verification"]["metastable_storm"]["detected"])
        self.assertIn("metastable_storm_detected", [e["event_type"] for e in body_m["history"]])

        # Apply held load-shedding step (attempt 1 of 1)
        r_shed1 = client.post(
            f"/incidents/{inc_id}/load-shed",
            json={"actor": "sre-demo@kolapata.example", "idempotency_key": "m-shed-1", "shed_pct": 30, "hold_seconds": 120},
        )
        self.assertEqual(r_shed1.status_code, 200, r_shed1.text)
        self.assertFalse(r_shed1.json()["replayed"])
        self.assertEqual(r_shed1.json()["incident"]["status"], "VERIFYING")

        # Idempotent replay of same load-shedding key -> replayed=True, no loop!
        r_shed_rep = client.post(
            f"/incidents/{inc_id}/load-shed",
            json={"actor": "sre-demo@kolapata.example", "idempotency_key": "m-shed-1", "shed_pct": 30, "hold_seconds": 120},
        )
        self.assertEqual(r_shed_rep.status_code, 200)
        self.assertTrue(r_shed_rep.json()["replayed"])

        # Premature verification (observed 60s < 300s hold) -> refused from closing!
        r_ver_short = client.post(
            f"/incidents/{inc_id}/verification",
            json={
                "actor": "sre-demo@kolapata.example",
                "cause_removed": True,
                "symptom_resolved": True,
                "hold_period_seconds": 300,
                "observed_hold_seconds": 60,
            },
        )
        self.assertEqual(r_ver_short.status_code, 200)
        self.assertFalse(r_ver_short.json()["verified"])
        r_close_premature = client.post(f"/incidents/{inc_id}/closure", json={"actor": "sre-demo@kolapata.example"})
        self.assertEqual(r_close_premature.status_code, 409)
        self.assertEqual(r_close_premature.json()["error"], "VERIFICATION_REQUIRED")

        # Attempting a SECOND load-shedding step with a new key -> 409 LOOP_PREVENTED & escalated!
        r_shed2 = client.post(
            f"/incidents/{inc_id}/load-shed",
            json={"actor": "sre-demo@kolapata.example", "idempotency_key": "m-shed-2", "shed_pct": 30, "hold_seconds": 120},
        )
        self.assertEqual(r_shed2.status_code, 409, r_shed2.text)
        self.assertEqual(r_shed2.json()["error"], "LOOP_PREVENTED")

        # Now test clean human-only closure with error budget accounting on Scenario A
        inc_a = client.post("/scenarios/replay", json={"scenario_id": "A", "actor": "sre-demo@kolapata.example", "corrected": True}).json()
        aid = inc_a["id"]
        client.post(f"/incidents/{aid}/approvals", json={"decision": "approve", "actor": "sre-demo@kolapata.example"})
        client.post(f"/incidents/{aid}/actions", json={"action_id": "ACT-1", "actor": "sre-demo@kolapata.example", "idempotency_key": "a-close-1"})
        client.post(
            f"/incidents/{aid}/verification",
            json={
                "actor": "sre-demo@kolapata.example",
                "cause_removed": True,
                "symptom_resolved": True,
                "hold_period_seconds": 300,
                "observed_hold_seconds": 300,
            },
        )

        # Bot actor CANNOT close incident -> 403 HUMAN_CLOSURE_REQUIRED!
        r_bot_close = client.post(
            f"/incidents/{aid}/closure",
            json={"actor": "cha-bagan-ops-bot@kolapata.example", "note": "auto-close"},
        )
        self.assertEqual(r_bot_close.status_code, 403, r_bot_close.text)
        self.assertEqual(r_bot_close.json()["error"], "HUMAN_CLOSURE_REQUIRED")

        # Named human actor closes cleanly & stores error budget consumed + recovery details + outbox notification
        r_human_close = client.post(
            f"/incidents/{aid}/closure",
            json={"actor": "sre-demo@kolapata.example", "note": "Verified clean after 5m hold."},
        )
        self.assertEqual(r_human_close.status_code, 200, r_human_close.text)
        closed = r_human_close.json()
        self.assertEqual(closed["status"], "RESOLVED")
        crec = closed["closure_record"]
        self.assertEqual(crec["closed_by"], "sre-demo@kolapata.example")
        self.assertGreater(crec["error_budget_consumed_pct"], 0.0)
        self.assertLess(crec["error_budget_remaining_pct"], 100.0)
        self.assertIn("a-close-1", crec["recovery_details"]["executed_idempotency_keys"])
        self.assertEqual(client.get("/outbox", params={"aggregate_id": aid}).status_code, 200)
        self.assertEqual(client.post("/outbox/dispatch").status_code, 200)


if __name__ == "__main__":
    unittest.main()

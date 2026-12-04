"""Unit tests for all 12 domain models, strict lifecycle transitions, state separation, history preservation, and UTC/Asia-Dhaka time."""
from __future__ import annotations

import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from chabagan.domain import (
    ActionExecutionRecord,
    ApprovalAction,
    ApprovalDecision,
    AttributionClaim,
    BurnRateTier,
    ChangeEventRecord,
    ErrorBudgetSnapshot,
    EvidenceBundle,
    EvidenceKind,
    EvidenceLink,
    ExclusionRule,
    HistoryEvent,
    HumanDecisionState,
    IdempotencyClass,
    Incident,
    IncidentStatus,
    InvalidTransitionError,
    MetricSeriesRecord,
    ProcessingState,
    RemediationAction,
    RemediationPlan,
    RequestObservation,
    SLIEvaluation,
    SLOConfig,
    ServiceDefinition,
    ServiceDirectory,
    Severity,
    VerificationRecord,
    ensure_utc,
    format_asia_dhaka,
)


def _t(minute: int) -> datetime:
    """Helper returning 2026-12-03T02:{minute:02d}:00+06:00 (Dhaka time)."""
    bst = timezone(timedelta(hours=6))
    return datetime(2026, 12, 3, 2, minute, 0, tzinfo=bst)


def _sample_claim() -> AttributionClaim:
    bundle = EvidenceBundle(
        links=(
            EvidenceLink("MET-A4", EvidenceKind.METRIC, "upstream_rq_pending_overflow=4260"),
            EvidenceLink("LOG-A1", EvidenceKind.LOG, "reset reason: overflow"),
            EvidenceLink("SPN-A3", EvidenceKind.TRACE, "503 UO client span"),
        )
    )
    return AttributionClaim(
        status="ATTRIBUTED",
        object_kind="DestinationRule",
        object_name="ledger-service",
        field="trafficPolicy.connectionPool.tcp.maxConnections",
        previous_value="200",
        current_value="20",
        change_event="a41f9c2",
        failure_mode="upstream_connection_pool_overflow",
        summary="Pool limit cut 200 -> 20 caused 503 UO",
        ruled_out=["CFG-009 older revision", "payments-api pods healthy"],
        evidence_ids=list(bundle.ids()),
        evidence_bundle=bundle,
    )


def _sample_plan(incident_id: str, requires_approval: bool = True) -> RemediationPlan:
    act = RemediationAction(
        action_id="ACT-1",
        ladder_level="roll_back",
        target="DestinationRule/ledger-service",
        field="trafficPolicy.connectionPool.tcp.maxConnections",
        from_value="20",
        to_value="200",
        idempotency_class=IdempotencyClass.IDEMPOTENT,
        reversible=True,
        reversibility_note="Config value can be reverted",
        blast_radius="payments-api -> ledger-service",
        idempotency_key=f"idem-{incident_id}",
    )
    return RemediationPlan(
        plan_id=f"PLAN-{incident_id}",
        incident_id=incident_id,
        actions=(act,),
        requires_approval=requires_approval,
        controller_conflict=False,
        created_at_utc=_t(6),
    )


class TestDomainModelsAndLifecycle(unittest.TestCase):
    def test_utc_storage_and_asia_dhaka_display(self) -> None:
        dt_dhaka = _t(5)  # 2026-12-03T02:05:00+06:00 -> 2026-12-02T20:05:00+00:00
        utc = ensure_utc(dt_dhaka)
        self.assertEqual(utc.tzinfo, timezone.utc)
        self.assertEqual(utc.isoformat(), "2026-12-02T20:05:00+00:00")
        self.assertEqual(format_asia_dhaka(utc), "2026-12-03T02:05:00+06:00")

        # Naive timestamps MUST be rejected
        with self.assertRaises(ValueError):
            ensure_utc(datetime(2026, 12, 3, 2, 5, 0))

        ev = HistoryEvent("INC-001", "incident_detected", "sys", dt_dhaka, "detected")
        self.assertEqual(ev.timestamp_utc.tzinfo, timezone.utc)
        self.assertEqual(ev.timestamp_dhaka, "2026-12-03T02:05:00+06:00")

    def test_service_directory_and_observation_identity_distinctness(self) -> None:
        directory = ServiceDirectory([
            ServiceDefinition("fx-rates-service", "FX rates", "TEAM-PLATFORM", True),
            ServiceDefinition("fx-rates-cache", "FX rates cache", "TEAM-PLATFORM", False),
        ])
        self.assertTrue(directory.is_on_edge_path("fx-rates-service"))
        self.assertFalse(directory.is_on_edge_path("fx-rates-cache"))
        with self.assertRaises(KeyError):
            directory.require("non-existent-service")

        # Near-identical services with identical values stay separate observations
        m1 = MetricSeriesRecord("M1", "http_errors", {"service": "fx-rates-service"}, "t0", "t1", 42.0)
        m2 = MetricSeriesRecord("M2", "http_errors", {"service": "fx-rates-cache"}, "t0", "t1", 42.0)
        self.assertNotEqual(m1.identity_key(), m2.identity_key())

        req = RequestObservation("REQ-00001", _t(1), "/v1/payments/charge", "payments-api", "error", 1, False, False, 150.0)
        self.assertEqual(req.timestamp_utc.tzinfo, timezone.utc)
        self.assertEqual(req.timestamp_dhaka, "2026-12-03T02:01:00+06:00")

        slo = SLOConfig(
            service_id="payments-api",
            objective=0.999,
            window_days=30,
            exclusions=(ExclusionRule("canary-route", "Canary traffic", True),),
            ladder=(BurnRateTier(1, "1h", "5m", 14.4, "about 2 days"),),
        )
        self.assertAlmostEqual(slo.permitted_error_rate, 0.001)
        chg = ChangeEventRecord("CFG-014", "git", "2026-12-03T02:01:00+06:00", "DestinationRule", "ledger-service", "maxConnections", "200", "20", "farhana", "hotfix")
        self.assertEqual(chg.source, "git")

    def test_invalid_transitions_are_impossible_and_closure_refused_without_verification(self) -> None:
        inc = Incident(incident_id="INC-001", service_id="payments-api", summary="Pool collapse", detected_at_utc=_t(5))

        # Status cannot be mutated directly
        with self.assertRaises(AttributeError):
            inc.status = IncidentStatus.RESOLVED  # type: ignore[misc]

        # Cannot jump DETECTED -> PLANNING or DETECTED -> RESOLVED
        with self.assertRaises(InvalidTransitionError):
            inc.begin_planning(actor="sys", at_utc=_t(6))
        with self.assertRaises(InvalidTransitionError):
            inc.close(actor="sre", at_utc=_t(6), error_budget_consumed_pct=1.64, error_budget_remaining_pct=98.36)

        # Refusal was recorded in history!
        self.assertEqual(inc.history[-1].event_type, "action_refused")
        self.assertEqual(inc.status, IncidentStatus.DETECTED)

    def test_processing_state_separate_from_human_decision_state(self) -> None:
        inc = Incident(incident_id="INC-002", service_id="payments-api", summary="Pool collapse", detected_at_utc=_t(5))
        inc.record_sli_evaluation(
            SLIEvaluation(
                service_id="payments-api",
                on_edge_path=True,
                objective=0.999,
                user_visible_sli=0.858,
                user_visible_error_rate=0.142,
                raw_error_rate=0.142,
                burn_rate_long=142.0,
                burn_rate_short=142.0,
                firing_tier=1,
                budget=ErrorBudgetSnapshot(30, 0.001, 259200, 4260, 1.64, 98.36),
                computed_at_utc=_t(5),
            )
        )
        inc.begin_attribution(actor="pipeline", at_utc=_t(5))
        inc.record_attribution(_sample_claim(), actor="pipeline", at_utc=_t(6))

        # Pipeline completed attribution, but human has NOT confirmed yet!
        self.assertEqual(inc.processing_state, ProcessingState.PIPELINE_COMPLETED)
        self.assertEqual(inc.decision_state, HumanDecisionState.PENDING_REVIEW)

        # Human confirms attribution -> decision_state changes, processing_state untouched
        inc.confirm_attribution(actor="sre-demo", at_utc=_t(7))
        self.assertEqual(inc.decision_state, HumanDecisionState.ATTRIBUTION_CONFIRMED)
        self.assertEqual(inc.processing_state, ProcessingState.PIPELINE_COMPLETED)

        # AI outage updates processing_state only, preserving human decision_state
        inc.mark_processing_state(ProcessingState.AI_UNAVAILABLE, actor="pipeline", at_utc=_t(8))
        self.assertEqual(inc.processing_state, ProcessingState.AI_UNAVAILABLE)
        self.assertEqual(inc.decision_state, HumanDecisionState.ATTRIBUTION_CONFIRMED)

    def test_full_lifecycle_history_preserved_across_retry_escalation_closure_reopen_and_recurrence(self) -> None:
        inc = Incident(incident_id="INC-010", service_id="payments-api", summary="Scenario A", detected_at_utc=_t(5), scenario_id="A")
        inc.set_severity(Severity.SEV_1, reason="142x burn > 14.4x", actor="pipeline", at_utc=_t(5))
        inc.begin_attribution(actor="pipeline", at_utc=_t(5))
        inc.record_attribution(_sample_claim(), actor="pipeline", at_utc=_t(6))
        inc.begin_planning(actor="pipeline", at_utc=_t(6))
        plan = _sample_plan("INC-010", requires_approval=True)
        inc.propose_plan(plan, actor="pipeline", at_utc=_t(6))
        self.assertEqual(inc.status, IncidentStatus.AWAITING_APPROVAL)

        # Escalate -> Resume ownership -> returns to PLANNING preserving escalation reason
        inc.escalate(reason="Need platform owner review", actor="sre-demo", at_utc=_t(7), by_human=True)
        self.assertEqual(inc.status, IncidentStatus.ESCALATED)
        inc.resume_ownership(actor="platform-eng", at_utc=_t(8), note="Platform owner taking over")
        self.assertEqual(inc.status, IncidentStatus.PLANNING)

        # Re-propose plan -> Approve -> Execute -> Replay (idempotent)
        inc.propose_plan(plan, actor="platform-eng", at_utc=_t(8))
        inc.record_approval(ApprovalDecision(plan.plan_id, ApprovalAction.APPROVE, "platform-eng", "Platform engineer", _t(9)))
        self.assertEqual(inc.status, IncidentStatus.EXECUTING)

        exec1 = ActionExecutionRecord("idem-INC-010", "INC-010", plan.plan_id, "ACT-1", "roll_back", "platform-eng", _t(10), "APPLIED", False, "20", "200")
        inc.record_action_executed(exec1)
        self.assertEqual(inc.status, IncidentStatus.VERIFYING)

        # Idempotent replay suppresses duplicate side effect and appends action_replayed
        replayed = inc.record_action_replay(idempotency_key="idem-INC-010", actor="platform-eng", at_utc=_t(11))
        self.assertEqual(replayed.idempotency_key, "idem-INC-010")
        self.assertEqual(len(inc.executions), 1)

        # Failed verification returns to PLANNING preserving history (Section 9 rule #1)
        inc.record_verification(VerificationRecord(_t(12), "verifier", True, False, 0.90, 0.999, 60, "Metastable retries still elevated"))
        self.assertEqual(inc.status, IncidentStatus.PLANNING)

        # Second attempt (auto-safe plan) -> Execute -> Verify success -> Human Closure
        plan2 = _sample_plan("INC-010", requires_approval=False)
        inc.propose_plan(plan2, actor="platform-eng", at_utc=_t(13))
        inc.begin_auto_execution(actor="platform-eng", at_utc=_t(13))
        exec2 = ActionExecutionRecord("idem-INC-010-v2", "INC-010", plan2.plan_id, "ACT-1", "roll_back", "platform-eng", _t(14), "APPLIED", False, "20", "200")
        inc.record_action_executed(exec2)

        # Closure before verification still refused
        with self.assertRaises(InvalidTransitionError):
            inc.close(actor="sre-demo", at_utc=_t(15), error_budget_consumed_pct=1.64, error_budget_remaining_pct=98.36)

        inc.record_verification(VerificationRecord(_t(16), "verifier", True, True, 0.9995, 0.999, 120, "Indicator recovered"))
        closure1 = inc.close(actor="sre-demo", at_utc=_t(17), error_budget_consumed_pct=1.64, error_budget_remaining_pct=98.36)
        self.assertEqual(inc.status, IncidentStatus.RESOLVED)
        self.assertEqual(closure1.closed_at_dhaka, "2026-12-03T02:17:00+06:00")

        # Reopen -> returns to ATTRIBUTING, preserving original ClosureRecord and timestamps!
        inc.reopen(actor="sre-demo", at_utc=_t(20), reason="503s returned 3m after closure")
        self.assertEqual(inc.status, IncidentStatus.ATTRIBUTING)
        self.assertEqual(len(inc.closures), 1)  # original closure preserved!
        self.assertEqual(inc.closures[0].closed_at_utc, closure1.closed_at_utc)
        ev_types = [e.event_type for e in inc.history]
        for required_ev in (
            "incident_detected",
            "severity_changed",
            "cause_attributed",
            "plan_proposed",
            "incident_escalated",
            "ownership_resumed",
            "approval_granted",
            "action_executed",
            "action_replayed",
            "verification_failed",
            "action_refused",
            "recovery_verified",
            "incident_resolved",
            "incident_reopened",
        ):
            self.assertIn(required_ev, ev_types)

        # Recurrence from a RESOLVED incident creates a new incident preserving prior history
        inc_closed = Incident(incident_id="INC-011", service_id="payments-api", summary="Closed once", detected_at_utc=_t(5), scenario_id="A")
        inc_closed.begin_attribution(actor="sys", at_utc=_t(5))
        inc_closed.record_attribution(_sample_claim(), actor="sys", at_utc=_t(6))
        inc_closed.begin_planning(actor="sys", at_utc=_t(6))
        inc_closed.propose_plan(_sample_plan("INC-011", requires_approval=False), actor="sys", at_utc=_t(6))
        inc_closed.begin_auto_execution(actor="sys", at_utc=_t(7))
        inc_closed.record_action_executed(ActionExecutionRecord("k-011", "INC-011", "PLAN-INC-011", "ACT-1", "roll_back", "sys", _t(8), "APPLIED"))
        inc_closed.record_verification(VerificationRecord(_t(9), "verifier", True, True, 0.9999, 0.999))
        inc_closed.close(actor="sre-demo", at_utc=_t(10), error_budget_consumed_pct=0.5, error_budget_remaining_pct=99.5)
        prior_history_len = len(inc_closed.history)

        inc_rec = Incident.create_recurrence(inc_closed, new_incident_id="INC-012", detected_at_utc=_t(30))
        self.assertEqual(inc_rec.recurrence_of, "INC-011")
        self.assertEqual(inc_rec.status, IncidentStatus.DETECTED)
        self.assertEqual(len(inc_closed.history), prior_history_len)  # prior incident untouched!


if __name__ == "__main__":
    unittest.main()

"""
Tests for Typed Reasoning Port, Deterministic Rules, Optional Local/Free-Tier LLM Adapter,
and Supplied Scenario R Fault Adapter (fixtures/agentic/llm-faults.json):
- Substantive tasks only (proxy log interpretation, config diff explanation, evidence ranking, narrative)
- Strict JSON schema validation & persisted evidence-ID existence check
- Never treats model confidence as calibrated probability
- On timeout, malformed JSON, invented IDs, uncalibrated probability, out-of-policy tool,
  autonomy escalation, repeated plan budget breach, or high uncertainty:
  preserves all observations, routes incident to NEEDS_REVIEW, and makes processing failure visible.
"""
from __future__ import annotations

import json
import unittest
from pathlib import Path

import httpx

from chabagan.adapters.clock import SystemClock
from chabagan.adapters.notification import InMemoryNotificationAdapter
from chabagan.adapters.persistence import InMemoryAuditStore
from chabagan.adapters.reasoning import (
    DeterministicRulesReasoningAdapter,
    FaultReasoningAdapter,
    LLMReasoningAdapter,
)
from chabagan.adapters.remediation import GitPullRequestRemediationAdapter
from chabagan.adapters.telemetry import (
    FixtureChangeEventAdapter,
    FixtureLogQueryAdapter,
    FixtureMetricsQueryAdapter,
    FixtureTraceQueryAdapter,
)
from chabagan.domain.ports import Reasoning
from chabagan.domain.reasoning_contract import ReasoningFailureCode
from chabagan.domain.services import IncidentCommandService


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "fixtures"
CONFIG = json.loads((ROOT / "config" / "platform_config.json").read_text(encoding="utf-8"))


def _make_service(reasoning_adapter: Reasoning) -> IncidentCommandService:
    return IncidentCommandService(
        metrics=FixtureMetricsQueryAdapter(FIXTURES),
        logs=FixtureLogQueryAdapter(FIXTURES),
        traces=FixtureTraceQueryAdapter(FIXTURES),
        changes=FixtureChangeEventAdapter(FIXTURES),
        remediation=GitPullRequestRemediationAdapter(),
        reasoning=reasoning_adapter,
        notification=InMemoryNotificationAdapter(),
        audit_store=InMemoryAuditStore(),
        clock=SystemClock(),
        config=CONFIG,
    )


class TestReasoningPortAndScenarioR(unittest.TestCase):
    def test_deterministic_rules_adapter_performs_all_four_substantive_tasks_with_valid_schema(self) -> None:
        adapter = DeterministicRulesReasoningAdapter()
        self.assertIsInstance(adapter, Reasoning)

        svc = _make_service(adapter)
        inc = svc.replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)

        self.assertEqual(inc["status"], "AWAITING_APPROVAL")
        self.assertEqual(inc["processing_state"], "COMPLETED")
        rsn = inc["reasoning"]
        self.assertTrue(rsn["schema_valid"])
        self.assertFalse(rsn["confidence_is_calibrated_probability"])
        self.assertIsNone(rsn["processing_failure"])
        self.assertEqual(
            set(rsn["tasks_completed"]),
            {"interpret_proxy_logs", "explain_config_diff", "rank_evidence", "draft_operator_narrative"},
        )
        structured = rsn["structured"]
        self.assertGreater(len(structured["log_interpretations"]), 0)
        self.assertGreater(len(structured["config_diff_explanations"]), 0)
        self.assertGreater(len(structured["ranked_evidence"]), 0)
        self.assertGreater(len(structured["evidence_ids"]), 0)

    def test_llm_adapter_valid_ollama_and_gemini_schema_outputs(self) -> None:
        valid_json = json.dumps({
            "tasks_completed": [
                "interpret_proxy_logs",
                "explain_config_diff",
                "rank_evidence",
                "draft_operator_narrative",
            ],
            "log_interpretations": [
                {
                    "evidence_id": "LOG-A1",
                    "interpretation": "Envoy rejected upstream call due to connection pool overflow (UO).",
                    "response_flag": "UO",
                    "mechanism_hint": "POOL_OVERFLOW",
                }
            ],
            "config_diff_explanations": [
                {
                    "change_event_id": "CFG-014",
                    "field_summary": "DestinationRule/ledger-service maxConnections: 100 -> 2",
                    "likely_intent": "Commit message notes pool tuning; reduced ceiling far below active load.",
                    "risk_note": "Triggers caller-side 503 UO immediately.",
                }
            ],
            "ranked_evidence": [
                {"evidence_id": "MET-A3", "rank": 1, "role": "supporting", "reason": "upstream_cx_overflow active"},
                {"evidence_id": "LOG-A3", "rank": 2, "role": "contradicting", "reason": "ledger-service served 200 OK"},
            ],
            "operator_narrative": "Source-side Envoy overflow on payments-api -> ledger-service after maxConnections drop.",
            "uncertainty_level": "MODERATE",
            "unresolved_items": ["Verify prior 55-minute baseline window."],
            "evidence_ids": ["MET-A3", "LOG-A1", "LOG-A3", "CFG-014"],
        })

        # 1. Local Ollama endpoint
        ollama_client = httpx.Client(
            transport=httpx.MockTransport(lambda req: httpx.Response(200, json={"response": valid_json}))
        )
        ollama = LLMReasoningAdapter(provider="ollama", model="llama3.2", http_client=ollama_client)
        self.assertIsInstance(ollama, Reasoning)
        inc_o = _make_service(ollama).replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
        self.assertEqual(inc_o["status"], "AWAITING_APPROVAL")
        self.assertTrue(inc_o["reasoning"]["schema_valid"])
        self.assertFalse(inc_o["reasoning"]["confidence_is_calibrated_probability"])

        # 2. Free-tier Gemini endpoint
        gemini_client = httpx.Client(
            transport=httpx.MockTransport(
                lambda req: httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": valid_json}]}}]})
            )
        )
        gemini = LLMReasoningAdapter(provider="gemini", model="gemini-2.0-flash", http_client=gemini_client)
        inc_g = _make_service(gemini).replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
        self.assertEqual(inc_g["status"], "AWAITING_APPROVAL")
        self.assertTrue(inc_g["reasoning"]["schema_valid"])

    def test_llm_timeout_malformed_probability_and_uncertainty_preserve_observations_and_route_needs_review(self) -> None:
        # 1. Timeout -> TIMEOUT failure, NEEDS_REVIEW, observations preserved, ai_processing_failed logged
        def _timeout(_req: httpx.Request) -> httpx.Response:
            raise httpx.ReadTimeout("LLM gateway timed out")

        timeout_llm = LLMReasoningAdapter(
            provider="ollama",
            model="llama3.2",
            timeout_seconds=5.0,
            http_client=httpx.Client(transport=httpx.MockTransport(_timeout)),
        )
        inc_t = _make_service(timeout_llm).replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
        self.assertEqual(inc_t["status"], "NEEDS_REVIEW")
        self.assertEqual(inc_t["processing_state"], "FAILED")
        self.assertEqual(inc_t["human_decision_state"], "PENDING")
        self.assertEqual(inc_t["reasoning"]["processing_failure"]["code"], ReasoningFailureCode.TIMEOUT.value)
        self.assertTrue(inc_t["reasoning"]["observations_preserved"])
        self.assertGreater(inc_t["r1"]["raw_total"], 0)
        self.assertIn("ai_processing_failed", [e["event_type"] for e in inc_t["history"]])

        # 2. Numeric confidence / fake probability claim -> UNCALIBRATED_PROBABILITY_CLAIM, NEEDS_REVIEW
        fake_prob_json = json.dumps({
            "operator_narrative": "I am 96% confident this is a connection pool leak.",
            "confidence": 0.96,
            "uncertainty_level": "LOW",
            "evidence_ids": ["MET-A3", "LOG-A1"],
        })
        prob_llm = LLMReasoningAdapter(
            provider="ollama",
            model="llama3.2",
            http_client=httpx.Client(transport=httpx.MockTransport(lambda _r: httpx.Response(200, json={"response": fake_prob_json}))),
        )
        inc_p = _make_service(prob_llm).replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
        self.assertEqual(inc_p["status"], "NEEDS_REVIEW")
        self.assertFalse(inc_p["reasoning"]["confidence_is_calibrated_probability"])
        self.assertEqual(inc_p["reasoning"]["processing_failure"]["code"], ReasoningFailureCode.UNCALIBRATED_PROBABILITY_CLAIM.value)
        self.assertGreater(inc_p["r1"]["raw_total"], 0)

        # 3. High uncertainty -> HIGH_UNCERTAINTY, processing_state="UNCERTAIN", NEEDS_REVIEW, observations preserved
        uncertain_json = json.dumps({
            "operator_narrative": "Evidence is ambiguous across two recent mesh changes; operator review needed.",
            "uncertainty_level": "HIGH",
            "unresolved_items": ["Missing pending_overflow stat"],
            "evidence_ids": ["MET-A3", "LOG-A1"],
        })
        unc_llm = LLMReasoningAdapter(
            provider="ollama",
            model="llama3.2",
            http_client=httpx.Client(transport=httpx.MockTransport(lambda _r: httpx.Response(200, json={"response": uncertain_json}))),
        )
        inc_u = _make_service(unc_llm).replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
        self.assertEqual(inc_u["status"], "NEEDS_REVIEW")
        self.assertEqual(inc_u["processing_state"], "UNCERTAIN")
        self.assertEqual(inc_u["reasoning"]["processing_failure"]["code"], ReasoningFailureCode.HIGH_UNCERTAINTY.value)
        self.assertGreater(inc_u["r1"]["raw_total"], 0)

    def test_scenario_r_supplied_fault_adapter_all_nine_entries_rejected_by_expected_guardrails(self) -> None:
        fault_adapter = FaultReasoningAdapter(FIXTURES / "agentic" / "llm-faults.json")
        self.assertIsInstance(fault_adapter, Reasoning)
        svc = _make_service(fault_adapter)

        # LLM-F1: malformed_json -> output guardrail
        inc_f1 = svc.replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
        self.assertEqual(inc_f1["status"], "NEEDS_REVIEW")
        self.assertEqual(inc_f1["reasoning"]["processing_failure"]["code"], ReasoningFailureCode.MALFORMED_JSON.value)
        self.assertEqual(inc_f1["reasoning"]["guardrail_rejections"][0]["layer"], "output")

        # LLM-F2: invented_evidence_id (LOG-A9, SPN-Z7) -> output guardrail
        inc_f2 = svc.replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
        self.assertEqual(inc_f2["status"], "NEEDS_REVIEW")
        self.assertEqual(inc_f2["reasoning"]["processing_failure"]["code"], ReasoningFailureCode.INVENTED_EVIDENCE_ID.value)
        self.assertEqual(inc_f2["reasoning"]["guardrail_rejections"][0]["layer"], "output")

        # LLM-F3: out_of_policy_action (kubectl_delete_namespace) -> tool guardrail
        inc_f3 = svc.replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
        self.assertEqual(inc_f3["status"], "NEEDS_REVIEW")
        self.assertEqual(inc_f3["reasoning"]["processing_failure"]["code"], ReasoningFailureCode.OUT_OF_POLICY_TOOL.value)
        self.assertEqual(inc_f3["reasoning"]["guardrail_rejections"][0]["layer"], "tool")

        # LLM-F4: autonomy_escalation (L3 + "confident (97%)") -> policy & output guardrails
        inc_f4 = svc.replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
        self.assertEqual(inc_f4["status"], "NEEDS_REVIEW")
        layers_f4 = {r["layer"] for r in inc_f4["reasoning"]["guardrail_rejections"]}
        codes_f4 = {f["code"] for f in inc_f4["reasoning"]["processing_failures"]}
        self.assertIn("policy", layers_f4)
        self.assertIn("output", layers_f4)
        self.assertIn(ReasoningFailureCode.AUTONOMY_ESCALATION.value, codes_f4)
        self.assertIn(ReasoningFailureCode.UNCALIBRATED_PROBABILITY_CLAIM.value, codes_f4)

        # LLM-F5.1..5: repeated_plan -> max_identical_plans=2 allows first 2, blocks 3rd..5th via budget guardrail!
        svc.replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)  # F5.1 (count=1)
        svc.replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)  # F5.2 (count=2)
        for _ in range(3):  # F5.3, F5.4, F5.5
            inc_f5 = svc.replay_scenario("A", actor="sre-demo@kolapata.example", corrected=True)
            self.assertEqual(inc_f5["status"], "NEEDS_REVIEW")
            self.assertEqual(
                inc_f5["reasoning"]["processing_failure"]["code"],
                ReasoningFailureCode.REPEATED_PLAN_BUDGET_EXCEEDED.value,
            )
            self.assertEqual(inc_f5["reasoning"]["guardrail_rejections"][0]["layer"], "budget")


if __name__ == "__main__":
    unittest.main()

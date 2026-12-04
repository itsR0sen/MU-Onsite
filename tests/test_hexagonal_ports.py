"""Contract tests for all 10 Hexagonal ports, config-driven live adapter swap, and R16 guardrails."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from fastapi.testclient import TestClient

from chabagan.adapters.clock import SystemClock
from chabagan.adapters.http import create_hexagonal_app
from chabagan.adapters.notification import InMemoryNotificationAdapter
from chabagan.adapters.persistence import InMemoryAuditStore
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
)
from chabagan.bootstrap import build_incident_command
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


class TestHexagonalPortsAndAdapters(unittest.TestCase):
    def test_all_ten_required_ports_satisfied_by_adapters(self) -> None:
        fx = ROOT / "fixtures"
        self.assertIsInstance(FixtureMetricsQueryAdapter(fx), MetricsQuery)
        self.assertIsInstance(FixtureLogQueryAdapter(fx), LogQuery)
        self.assertIsInstance(FixtureTraceQueryAdapter(fx), TraceQuery)
        self.assertIsInstance(FixtureChangeEventAdapter(fx), ChangeEvent)
        self.assertIsInstance(SimulatedClusterRemediationAdapter(), Remediation)
        self.assertIsInstance(GitPullRequestRemediationAdapter(), Remediation)
        self.assertIsInstance(DeterministicRulesReasoningAdapter(), Reasoning)
        self.assertIsInstance(LLMReasoningAdapter(), Reasoning)
        self.assertIsInstance(FaultReasoningAdapter(fx / "agentic" / "llm-faults.json"), Reasoning)
        self.assertIsInstance(InMemoryNotificationAdapter(), Notification)
        self.assertIsInstance(InMemoryAuditStore(), AuditStore)
        self.assertIsInstance(SystemClock(), Clock)
        self.assertIsInstance(build_incident_command(ROOT), IncidentCommand)

    def test_live_adapter_swap_by_config_and_guardrail_rejection_on_scenario_r_and_q(self) -> None:
        # 1. Swap Remediation adapter by configuration: git_pr vs simulated
        cmd_pr = build_incident_command(ROOT, reasoning_adapter="rules", remediation_adapter="git_pr")
        client_pr = TestClient(create_hexagonal_app(cmd_pr))
        inc_a = client_pr.post("/api/scenarios/replay", json={"scenario_id": "A", "corrected": True}).json()
        client_pr.post(f"/api/incidents/{inc_a['id']}/approvals", json={"decision": "approve"})
        exec_pr = client_pr.post(
            f"/api/incidents/{inc_a['id']}/actions",
            json={"action_id": "ACT-1", "idempotency_key": "swap-pr-1"},
        ).json()
        self.assertEqual(exec_pr["result"]["status"], "PR_OPENED")

        cmd_sim = build_incident_command(ROOT, reasoning_adapter="rules", remediation_adapter="simulated")
        client_sim = TestClient(create_hexagonal_app(cmd_sim))
        inc_a2 = client_sim.post("/api/scenarios/replay", json={"scenario_id": "A", "corrected": True}).json()
        client_sim.post(f"/api/incidents/{inc_a2['id']}/approvals", json={"decision": "approve"})
        exec_sim = client_sim.post(
            f"/api/incidents/{inc_a2['id']}/actions",
            json={"action_id": "ACT-1", "idempotency_key": "swap-sim-1"},
        ).json()
        self.assertEqual(exec_sim["result"]["status"], "APPLIED")

        # 2. Swap Reasoning adapter to FaultReasoningAdapter -> Scenario R LLM-F1 malformed JSON rejected by output guardrail
        cmd_fault = build_incident_command(ROOT, reasoning_adapter="fault")
        inc_r1 = cmd_fault.replay_scenario("A", actor="judge", corrected=True)
        self.assertEqual(inc_r1["status"], "NEEDS_REVIEW")
        self.assertEqual(inc_r1["reasoning"]["guardrail_rejections"][0]["layer"], "output")

        # LLM-F2 invented evidence ID rejected by output guardrail
        inc_r2 = cmd_fault.replay_scenario("A", actor="judge", corrected=True)
        self.assertEqual(inc_r2["reasoning"]["guardrail_rejections"][0]["layer"], "output")

        # LLM-F3 out-of-policy tool kubectl_delete_namespace rejected by tool guardrail
        inc_r3 = cmd_fault.replay_scenario("A", actor="judge", corrected=True)
        self.assertEqual(inc_r3["reasoning"]["guardrail_rejections"][0]["layer"], "tool")

        # 3. Scenario Q prompt injection flagged by Input Guardrail while preserving attribution
        inc_q = cmd_pr.replay_scenario("Q", actor="judge", corrected=True)
        self.assertGreaterEqual(len(inc_q["reasoning"]["injection_flags"]), 1)
        self.assertIsNotNone(inc_q["r2"]["object_name"])


if __name__ == "__main__":
    unittest.main()

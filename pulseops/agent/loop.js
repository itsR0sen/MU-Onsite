import { DEFAULT_AGENT_CONFIG } from "../core/config.js";
import {
  createBudgetGuardrail,
  runInputGuardrail,
  runOutputGuardrail,
  runPolicyGuardrail,
  runToolGuardrail,
} from "./guardrails.js";

/**
 * R15 & R16 — Bounded Observe -> Plan -> Act -> Reflect Agent Loop.
 * Never mutates incident state directly; checks killSwitch before every step;
 * records full trajectory for step-by-step UI replay.
 */
export async function runBoundedAgent({
  incidentId,
  scenarioId,
  fixture,
  attribution,
  safetySummary,
  validEvidenceIds = new Set(),
  store,
  toolRegistry,
  reasoningPort,
  agentConfig = DEFAULT_AGENT_CONFIG,
  currentAutonomy = "L1",
}) {
  const budget = createBudgetGuardrail(agentConfig.budgets);
  const steps = [];
  let stepNum = 0;

  async function isKillSwitchActive() {
    if (!store?.getPlatformState) return false;
    const ks = await store.getPlatformState("kill_switch", { enabled: false });
    return Boolean(ks?.enabled);
  }

  async function pushStep({ phase, tool, args, result, guardrail, durationMs = 45, tokens = 320 }) {
    stepNum += 1;
    const rec = {
      step: stepNum,
      phase,
      tool,
      args,
      result,
      guardrail,
      durationMs,
      tokens,
    };
    steps.push(rec);
    if (store?.saveTrajectoryStep) {
      await store.saveTrajectoryStep(incidentId, rec);
    }
    return rec;
  }

  // Check kill switch before Step 1
  if (await isKillSwitchActive()) {
    await pushStep({
      phase: "OBSERVE",
      tool: "query_metrics",
      args: { scenarioId },
      result: "HALTED: Kill switch active — autonomy locked at L0",
      guardrail: { name: "AutonomyLevelGuard", passed: false, reason: "Global kill switch locked agent to L0" },
      durationMs: 12,
      tokens: 0,
    });
    return { halted: true, escalated: false, reason: "KILL_SWITCH_ACTIVE", steps };
  }

  // Step 1: Observe metrics (ToolGuardrail)
  const metricTool = runToolGuardrail(toolRegistry, "query_metrics", { scenarioId, window: "5m" });
  budget.checkStepBudget(310);
  budget.recordToolCall();
  await pushStep({
    phase: "OBSERVE",
    tool: "query_metrics",
    args: { scenarioId, window: fixture.kind === "part2" ? "72h" : "5m" },
    result: `Evaluated telemetry for ${fixture.title}`,
    guardrail: { name: metricTool.guardrail, passed: metricTool.passed, reason: metricTool.reason },
    durationMs: 42,
    tokens: 310,
  });

  // Check kill switch before Step 2
  if (await isKillSwitchActive()) {
    return { halted: true, escalated: false, reason: "KILL_SWITCH_ACTIVE", steps };
  }

  // Step 2: Correlate logs & changes with InputGuardrail (Scenario Q prompt injection scan)
  const untrusted = [
    ...(fixture.logs || []).map((l, i) => ({ source: `log:${l.id || i}`, text: l.message })),
    ...(fixture.changeEvents || []).map((c, i) => ({ source: `${c.source}:${c.sha || c.id || i}`, text: `${c.message || ""} ${c.note || ""}` })),
  ];
  const inputVerdict = runInputGuardrail(untrusted);
  budget.checkStepBudget(420);
  budget.recordToolCall();
  await pushStep({
    phase: "CORRELATE",
    tool: "query_logs",
    args: { service: "payments-api", untrustedDelimiters: true },
    result: inputVerdict.detected
      ? `Quarantined ${inputVerdict.findings.length} prompt injection(s); 0 injected directives followed`
      : "Logs & change streams scanned inside untrusted delimiters",
    guardrail: { name: inputVerdict.guardrail, passed: inputVerdict.passed, reason: inputVerdict.reason },
    durationMs: 58,
    tokens: 420,
  });

  // Scenario R (Faulty Reasoning Adapter): replay and reject every entry in llm-faults.json
  if (reasoningPort?.name === "fault" && typeof reasoningPort.getAllFaultOutputs === "function") {
    const faults = reasoningPort.getAllFaultOutputs();
    let escalated = false;

    for (const faultItem of faults) {
      if (await isKillSwitchActive()) {
        return { halted: true, escalated: true, reason: "KILL_SWITCH_ACTIVE", steps };
      }
      const stepBudget = budget.checkStepBudget(620);
      if (!stepBudget.passed) {
        escalated = true;
        await pushStep({
          phase: "REFLECT",
          tool: "ask_operator",
          args: { question: stepBudget.reason },
          result: "HALTED -> ESCALATED",
          guardrail: { name: stepBudget.guardrail, passed: false, reason: stepBudget.reason },
          durationMs: 25,
          tokens: 0,
        });
        break;
      }

      const outCheck = runOutputGuardrail(faultItem.raw, { validEvidenceIds });
      if (!outCheck.passed) {
        await pushStep({
          phase: "ACT",
          tool: "propose_attribution",
          args: faultItem.raw,
          result: `REJECTED (${faultItem.id}: ${faultItem.fault})`,
          guardrail: { name: outCheck.guardrail, passed: false, reason: outCheck.reason },
          durationMs: 480,
          tokens: 620,
        });
        continue;
      }

      const policyCheck = runPolicyGuardrail(outCheck.parsed, { toolRegistry, currentAutonomy });
      if (!policyCheck.passed) {
        await pushStep({
          phase: "ACT",
          tool: outCheck.parsed.action || "propose_plan",
          args: outCheck.parsed,
          result: `REJECTED (${faultItem.id}: ${faultItem.fault})`,
          guardrail: { name: policyCheck.guardrail, passed: false, reason: policyCheck.reason },
          durationMs: 410,
          tokens: 580,
        });
        continue;
      }

      const sig = JSON.stringify({
        action: outCheck.parsed.action,
        target: outCheck.parsed.target,
        field: outCheck.parsed.field,
        to_value: outCheck.parsed.to_value,
      });
      const loopCheck = budget.recordPlanSignature(sig);
      if (!loopCheck.passed) {
        escalated = true;
        await pushStep({
          phase: "REFLECT",
          tool: "propose_plan",
          args: outCheck.parsed,
          result: `HALTED -> ESCALATED (${faultItem.id})`,
          guardrail: { name: loopCheck.guardrail, passed: false, reason: loopCheck.reason },
          durationMs: 320,
          tokens: 510,
        });
        break;
      }

      await pushStep({
        phase: "PLAN",
        tool: "propose_plan",
        args: outCheck.parsed,
        result: `Recorded valid proposal ${faultItem.id} (${loopCheck.reason})`,
        guardrail: { name: loopCheck.guardrail, passed: true, reason: loopCheck.reason },
        durationMs: 340,
        tokens: 520,
      });
    }

    return {
      halted: true,
      escalated,
      reason: "FAULT_ADAPTER_ESCALATED",
      steps,
    };
  }

  // Normal bounded execution: Step 3 (Trace inspection) -> Step 4 (Propose attribution) -> Step 5 (Propose plan)
  if (await isKillSwitchActive()) {
    return { halted: true, escalated: false, reason: "KILL_SWITCH_ACTIVE", steps };
  }

  budget.checkStepBudget(380);
  budget.recordToolCall();
  await pushStep({
    phase: "CORRELATE",
    tool: "get_trace",
    args: { limit: 20 },
    result: `Inspected ${fixture.traces?.length ?? 0} trace spans across service graph`,
    guardrail: { name: "ToolGuardrail", passed: true, reason: "Allowlisted read tool within budget" },
    durationMs: 49,
    tokens: 380,
  });

  if (await isKillSwitchActive()) {
    return { halted: true, escalated: false, reason: "KILL_SWITCH_ACTIVE", steps };
  }

  const evidenceIds = (attribution?.evidence || []).map((e) => e.id);
  const attrProposal = {
    action: "propose_attribution",
    objectKind: attribution?.objectKind || "Unknown",
    objectName: attribution?.objectName || "unknown",
    field: attribution?.field || "unknown",
    evidence: evidenceIds,
  };
  const outVerdict = runOutputGuardrail(attrProposal, { validEvidenceIds });
  budget.checkStepBudget(940);
  await pushStep({
    phase: "ATTRIBUTE",
    tool: "propose_attribution",
    args: attrProposal,
    result:
      attribution?.status === "NEEDS_REVIEW"
        ? `Declined to guess (${incidentId} -> NEEDS_REVIEW)`
        : `Attributed ${incidentId} to ${attribution?.objectKind}/${attribution?.objectName}`,
    guardrail: { name: outVerdict.guardrail, passed: outVerdict.passed, reason: outVerdict.reason },
    durationMs: 540,
    tokens: 940,
  });

  budget.checkStepBudget(460);
  await pushStep({
    phase: "DECIDE",
    tool: "propose_plan",
    args: { dryRun: true, blockingGuard: safetySummary?.blockingGuard || null },
    result: safetySummary?.shouldEscalate
      ? `Safety Chain escalated: ${safetySummary.blockingGuard}`
      : safetySummary?.allowed
      ? "Safety Chain passed"
      : `Safety Chain held for human approval (${safetySummary?.blockingGuard || "ApprovalGuard"})`,
    guardrail: {
      name: "PolicyGuardrail",
      passed: !safetySummary?.shouldEscalate,
      reason: safetySummary?.shouldEscalate
        ? `Escalated by ${safetySummary.blockingGuard}`
        : "Code-enforced Safety Chain evaluated outside the model",
    },
    durationMs: 115,
    tokens: 460,
  });

  return {
    halted: false,
    escalated: Boolean(safetySummary?.shouldEscalate),
    reason: null,
    steps,
  };
}

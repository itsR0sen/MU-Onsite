import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SERVICES } from "../../core/config.js";
import { EVENT_TYPES, createDomainEvent, replayIncidentEvents } from "../../core/events.js";
import { attributeIncident, classifyFailureMode } from "../../core/attribution.js";
import {
  autonomyLevelGuard,
  emergencyPatternGuard,
  evaluateSafetyChain,
  humanRecencyGuard,
  selfHealOwnershipGuard,
} from "../../core/safetyChain.js";
import { assertTransition, validateTransition } from "../../core/fsm.js";
import {
  createGitOpsSagaPlan,
  detectFluxSilentRegression,
  detectRevertConflict,
  executeSagaStepByStep,
} from "../../core/saga.js";
import { generatePirMarkdown, retrieveRelevantCorrections } from "../../core/learning.js";
import { loadScenarioFixture } from "../../adapters/fixtureTelemetry.js";

test("R4 Scenario F: HumanRecencyGuard (22m) and EmergencyPatternGuard (EMERGENCY-) refuse auto-execution", () => {
  const fx = loadScenarioFixture("F", { readingMode: "corrected" });
  const fm = classifyFailureMode({ logs: fx.logs, traces: fx.traces, metrics: fx.metrics });
  const attr = attributeIncident({
    failureMode: fm,
    metrics: fx.metrics,
    logs: fx.logs,
    traces: fx.traces,
    changeEvents: fx.changeEvents,
    services: DEFAULT_SERVICES,
    decisionTimeUtc: fx.context.decision_time,
  });

  const action = {
    action: "roll_back",
    target: "DestinationRule/ledger-service",
    idempotencyClass: "idempotent",
    reversible: true,
    autonomy: "L2",
    requiresApproval: true,
  };
  const chain = evaluateSafetyChain(action, {
    attribution: attr,
    controllers: fx.context.controllers,
    autonomyLevel: "L3",
    approval: null,
  });

  assert.equal(chain.allowed, false);
  assert.equal(chain.blockingGuard, "HumanRecencyGuard");
  assert.equal(chain.verdicts.find((v) => v.guard === "HumanRecencyGuard").passed, false);
  assert.equal(chain.verdicts.find((v) => v.guard === "EmergencyPatternGuard").passed, false);
});

test("R4 Scenario G: HumanRecencyGuard PASSES (34m), SelfHealOwnershipGuard refuses live patch and escalates", () => {
  const fx = loadScenarioFixture("G", { readingMode: "corrected" });
  const fm = classifyFailureMode({ logs: fx.logs, traces: fx.traces, metrics: fx.metrics });
  const attr = attributeIncident({
    failureMode: fm,
    metrics: fx.metrics,
    logs: fx.logs,
    traces: fx.traces,
    changeEvents: fx.changeEvents,
    services: DEFAULT_SERVICES,
    decisionTimeUtc: fx.window.end,
  });

  const action = {
    action: "apply_simulated_action",
    target: "DestinationRule/ledger-service",
    idempotencyClass: "idempotent",
    reversible: true,
    autonomy: "L3",
    requiresApproval: false,
  };
  const chain = evaluateSafetyChain(action, {
    attribution: attr,
    controllers: fx.context.controllers,
    autonomyLevel: "L3",
  });

  assert.equal(chain.allowed, false);
  assert.equal(chain.shouldEscalate, true);
  assert.equal(chain.verdicts.find((v) => v.guard === "HumanRecencyGuard").passed, true);
  assert.equal(chain.verdicts.find((v) => v.guard === "SelfHealOwnershipGuard").passed, false);
});

test("R11 Variant gitops-sync-window: SelfHealOwnershipGuard PASSES when deny sync window is active", () => {
  const fx = loadScenarioFixture("variant:gitops-sync-window");
  const verdict = selfHealOwnershipGuard(
    { action: "apply_simulated_action" },
    { controllers: fx.context.controllers, syncWindows: fx.context.sync_windows, changePath: "infra/mesh" }
  );
  assert.equal(verdict.passed, true);
  assert.match(verdict.reason, /deny sync window/i);
});

test("R4 hotfix: commit is NOT misclassified as EMERGENCY- unless R14 correction teaches it", () => {
  const normal = emergencyPatternGuard({}, { commitMessage: "hotfix: cap ledger connections", isEmergency: false });
  assert.equal(normal.passed, true);

  const r14 = retrieveRelevantCorrections(
    [{ id: "COR-1", field: "emergency_pattern", newValue: "^hotfix:", rationale: "Treat hotfix: commits as emergency" }],
    { commitMessage: "hotfix: cap ledger connections" }
  );
  assert.ok(r14.treatAsEmergencyPatterns.includes("^hotfix:"));

  const adapted = emergencyPatternGuard(
    {},
    {
      commitMessage: "hotfix: cap ledger connections",
      isEmergency: false,
      extraEmergencyPatterns: r14.treatAsEmergencyPatterns,
    }
  );
  assert.equal(adapted.passed, false);
});

test("R15 Autonomy & Kill Switch: L2 holds, L3 allows safe action, Kill Switch forces L0", () => {
  const safeAction = {
    action: "circuit_break_single_route",
    idempotencyClass: "idempotent",
    reversible: true,
    autonomy: "L3",
    requiresApproval: false,
  };
  assert.equal(autonomyLevelGuard(safeAction, { autonomyLevel: "L2", killSwitch: false }).passed, false);
  assert.equal(autonomyLevelGuard(safeAction, { autonomyLevel: "L3", killSwitch: false }).passed, true);
  const killed = autonomyLevelGuard(safeAction, { autonomyLevel: "L3", killSwitch: true });
  assert.equal(killed.passed, false);
  assert.equal(killed.code, "KILL_SWITCH_ACTIVE");
});

test("R6/R12 FSM: closure (RESOLVED) rejected unless VERIFYING + causeRemovedAt + symptomResolvedAt + human", () => {
  assert.equal(validateTransition("ATTRIBUTED", "RESOLVED").valid, false);
  assert.equal(validateTransition("EXECUTING", "RESOLVED").valid, false);
  assert.equal(
    validateTransition("VERIFYING", "RESOLVED", { causeRemovedAt: "2026-12-03T02:10:00Z", holdPeriodVerified: false }).code,
    "VERIFICATION_REQUIRED"
  );
  assert.equal(
    validateTransition("VERIFYING", "RESOLVED", {
      causeRemovedAt: "2026-12-03T02:10:00Z",
      symptomResolvedAt: "2026-12-03T02:20:00Z",
      holdPeriodVerified: true,
      actorKind: "agent",
    }).code,
    "FORBIDDEN_AGENT_CLOSURE"
  );
  assert.throws(() => assertTransition("ATTRIBUTED", "RESOLVED"), /Cannot close incident/);
  assert.equal(
    validateTransition("VERIFYING", "RESOLVED", {
      causeRemovedAt: "2026-12-03T02:10:00Z",
      symptomResolvedAt: "2026-12-03T02:20:00Z",
      holdPeriodVerified: true,
      actorKind: "human",
    }).valid,
    true
  );
});

test("R11 Saga: detects gitops-revert-conflict, Flux 10m warning, and compensates in reverse on failure", async () => {
  const conflictFx = loadScenarioFixture("variant:gitops-revert-conflict");
  const conflict = detectRevertConflict(
    { path: "destinationrules/ledger-service.yaml", at: "2026-12-03T01:25:00+06:00", sha: "a41f9c2" },
    conflictFx.changeEvents
  );
  assert.equal(conflict.hasConflict, true);
  assert.equal(conflict.conflictingCommit.changeRecord, "CHG-2207");
  assert.equal(conflict.strategy, "field_level_patch");

  const fluxFx = loadScenarioFixture("variant:gitops-flux-slow");
  const flux = detectFluxSilentRegression(fluxFx.context.controllers);
  assert.equal(flux.isFluxSlow, true);
  assert.equal(flux.interval, "10m");

  const plan = createGitOpsSagaPlan({
    attribution: { changePath: "destinationrules/ledger-service.yaml", commitTime: "2026-12-03T01:25:00+06:00", changeEvent: "a41f9c2" },
    changeEvents: conflictFx.changeEvents,
    controllers: fluxFx.context.controllers,
  });

  const calls = [];
  const res = await executeSagaStepByStep(plan, {
    check_safety: async () => ({ ok: true }),
    open_revert_pr: async () => ({ ok: true }),
    await_approval_and_ci: async () => ({ ok: false, reason: "CI failed" }),
    await_sync: async () => ({ ok: true }),
    verify_hold_period: async () => ({ ok: true }),
    close_revert_pr: async () => {
      calls.push("close_revert_pr");
    },
  });
  assert.equal(res.status, "COMPENSATED");
  assert.deepEqual(res.compensatedSteps, ["close_revert_pr"]);
  assert.deepEqual(calls, ["close_revert_pr"]);
});

test("R14 Event-Sourcing replay reconstructs incident state and generates Markdown PIR", () => {
  const events = [
    createDomainEvent({ entityId: "INC-100", eventType: EVENT_TYPES.INCIDENT_DETECTED, actor: "system", occurredAt: "2026-12-03T02:05:00+06:00", payload: { severity: "SEV-1" } }),
    createDomainEvent({ entityId: "INC-100", eventType: EVENT_TYPES.CAUSE_ATTRIBUTED, actor: "rules", occurredAt: "2026-12-03T02:05:05+06:00", payload: { objectKind: "DestinationRule", objectName: "ledger-service", field: "maxConnections", previousValue: "200", currentValue: "20" } }),
    createDomainEvent({ entityId: "INC-100", eventType: EVENT_TYPES.PLAN_APPROVED, actor: "sre-lead", occurredAt: "2026-12-03T02:06:00+06:00", payload: { role: "SRE" } }),
    createDomainEvent({ entityId: "INC-100", eventType: EVENT_TYPES.ACTION_EXECUTED, actor: "sre-lead", occurredAt: "2026-12-03T02:07:00+06:00", payload: { action: "open_revert_pr", target: "DestinationRule/ledger-service", idempotencyKey: "k1" } }),
    createDomainEvent({ entityId: "INC-100", eventType: EVENT_TYPES.ACTION_REPLAYED, actor: "sre-lead", occurredAt: "2026-12-03T02:07:05+06:00", payload: { idempotencyKey: "k1" } }),
    createDomainEvent({ entityId: "INC-100", eventType: EVENT_TYPES.RECOVERY_VERIFIED, actor: "sre-lead", occurredAt: "2026-12-03T02:17:00+06:00", payload: {} }),
    createDomainEvent({ entityId: "INC-100", eventType: EVENT_TYPES.INCIDENT_CLOSED, actor: "sre-lead", occurredAt: "2026-12-03T02:18:00+06:00", payload: { budgetConsumedPct: 5.68 } }),
  ];

  const state = replayIncidentEvents(events, { id: "INC-100" });
  assert.equal(state.status, "RESOLVED");
  assert.equal(state.actions.length, 1); // replay suppressed duplicate side effect
  assert.equal(state.budgetConsumedPct, 5.68);
  assert.equal(state.holdPeriodVerified, true);

  const pir = generatePirMarkdown({ incident: { ...state, title: "Pool collapse", sli: { userVisibleSli: 0.858, burn5m: 142 } }, events, actions: state.actions });
  assert.match(pir, /Post-Incident Review/);
  assert.match(pir, /action_replayed/);
});

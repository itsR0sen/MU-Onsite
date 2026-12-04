import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { assertPortContract, createSystemClock } from "../../ports/index.js";
import { createMemoryStore } from "../../adapters/memoryStore.js";
import { createReasoningRulesAdapter } from "../../adapters/reasoningRules.js";
import { createReasoningLlmAdapter } from "../../adapters/reasoningLlm.js";
import { createReasoningFaultAdapter } from "../../adapters/reasoningFault.js";
import { createRemediationSimAdapter } from "../../adapters/remediationSim.js";
import { createRemediationGitAdapter } from "../../adapters/remediationGit.js";
import { createNotificationAdapter } from "../../adapters/notification.js";
import { loadScenarioFixture } from "../../adapters/fixtureTelemetry.js";

test("Port contracts: every interchangeable adapter satisfies its port contract", () => {
  const store = createMemoryStore();
  const clock = createSystemClock();

  assertPortContract("AuditStore", store);
  assertPortContract("Clock", clock);
  assertPortContract("ReasoningPort", createReasoningRulesAdapter());
  assertPortContract("ReasoningPort", createReasoningLlmAdapter());
  assertPortContract("ReasoningPort", createReasoningFaultAdapter());
  assertPortContract("RemediationPort", createRemediationSimAdapter());
  assertPortContract("RemediationPort", createRemediationGitAdapter());
  assertPortContract("NotificationPort", createNotificationAdapter({ store, clock }));
});

test("ReasoningPort Circuit Breaker: unreachable LLM opens circuit, preserves input, and falls back to rules in DEGRADED mode", async () => {
  const llm = createReasoningLlmAdapter({
    provider: "ollama",
    endpoint: "http://127.0.0.1:19999",
    timeoutMs: 250,
    failureThreshold: 2,
  });
  const fx = loadScenarioFixture("A", { readingMode: "corrected" });

  assert.equal(llm.getCircuitState(), "CLOSED");

  const r1 = await llm.classifyAndExplain({
    metrics: fx.metrics,
    logs: fx.logs,
    traces: fx.traces,
    observations: fx.observations,
    changeEvents: fx.changeEvents,
    decisionTimeUtc: fx.window.end,
  });
  assert.equal(r1.degraded, true);
  assert.equal(r1.attribution.objectName, "ledger-service");
  assert.equal(llm.getCircuitState(), "CLOSED");

  const r2 = await llm.classifyAndExplain({
    metrics: fx.metrics,
    logs: fx.logs,
    traces: fx.traces,
    observations: fx.observations,
    changeEvents: fx.changeEvents,
    decisionTimeUtc: fx.window.end,
  });
  assert.equal(r2.degraded, true);
  assert.equal(llm.getCircuitState(), "OPEN");
  assert.equal(r2.attribution.field, "trafficPolicy.connectionPool.tcp.maxConnections");
});

test("RemediationPort parity: simulated cluster vs real local bare Git PR adapter + compensate()", async () => {
  const sim = createRemediationSimAdapter();
  const drySim = await sim.dryRun({ action: "roll_back", target: "DestinationRule/ledger-service", toValue: "200" });
  assert.equal(drySim.dryRun, true);
  const execSim = await sim.execute({ action: "roll_back", target: "DestinationRule/ledger-service", fromValue: "20", toValue: "200", idempotencyKey: "k-sim" });
  assert.equal(execSim.applied, true);
  const compSim = await sim.compensate({ target: "DestinationRule/ledger-service", previousValue: "20" });
  assert.equal(compSim.compensated, true);

  const bareRepoDir = `/tmp/pulseops-test-bare-${Date.now()}.git`;
  fs.rmSync(bareRepoDir, { recursive: true, force: true });
  try {
    const git = createRemediationGitAdapter({ bareRepoDir });
    const dryGit = await git.dryRun({
      incidentId: "INC-001",
      idempotencyKey: "revert-ledger",
      field: "trafficPolicy.connectionPool.tcp.maxConnections",
      toValue: "200",
    });
    assert.equal(dryGit.dryRun, true);
    assert.equal(dryGit.strategy, "field_level_patch");

    const execGit = await git.execute({
      incidentId: "INC-001",
      idempotencyKey: "revert-ledger",
      field: "trafficPolicy.connectionPool.tcp.maxConnections",
      toValue: "200",
      changePath: "destinationrules/ledger-service.yaml",
    });
    assert.equal(execGit.applied, true);
    assert.match(execGit.branch, /^revert\/INC-001/);

    const branches = execFileSync("git", ["branch"], { cwd: bareRepoDir, encoding: "utf8" });
    assert.match(branches, /revert\/INC-001-revert-ledger/);

    const compGit = await git.compensate({ branch: execGit.branch });
    assert.equal(compGit.compensated, true);
    const branchesAfter = execFileSync("git", ["branch"], { cwd: bareRepoDir, encoding: "utf8" });
    assert.doesNotMatch(branchesAfter, /revert\/INC-001-revert-ledger/);
  } finally {
    fs.rmSync(bareRepoDir, { recursive: true, force: true });
  }
});

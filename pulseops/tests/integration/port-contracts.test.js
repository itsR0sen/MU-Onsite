import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { execFileSync } from "node:child_process";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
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

async function withMockOllamaServer(handlerFn, testFn) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const reply = await handlerFn(body, req);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await testFn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("Live LLM Adapter + 5 Guardrails: valid strict JSON from Ollama /api/chat passes Output & Policy guardrails", async () => {
  await withMockOllamaServer(
    (body) => {
      const userContent = body?.messages?.[1]?.content || "";
      const match = userContent.match(/<untrusted_telemetry_data>([\s\S]*)<\/untrusted_telemetry_data>/);
      const parsedInput = match ? JSON.parse(match[1]) : {};
      const validIds = parsedInput.valid_evidence_ids || [];
      assert.ok(validIds.length > 0, "Prompt must forward valid_evidence_ids to LLM");

      return {
        model: "qwen2.5:3b",
        prompt_eval_count: 140,
        eval_count: 45,
        message: {
          role: "assistant",
          content: JSON.stringify({
            action: "propose_attribution",
            objectKind: "DestinationRule",
            objectName: "ledger-service",
            field: "trafficPolicy.connectionPool.tcp.maxConnections",
            target: "DestinationRule/ledger-service",
            to_value: "200",
            evidence: validIds.slice(0, 2),
            summary: "Commit reduced tcp.maxConnections on ledger-service from 200 to 20, causing connection pool exhaustion and 503 cascades.",
          }),
        },
      };
    },
    async (endpoint) => {
      const container = createContainer({
        reasoning: createReasoningLlmAdapter({
          provider: "ollama",
          model: "qwen2.5:3b",
          endpoint,
          timeoutMs: 5000,
        }),
      });
      const app = createApp(container);

      const ready = await request(app).get("/api/readyz");
      assert.equal(ready.status, 200);
      assert.equal(ready.body.reasoningAdapter, "llm");
      assert.equal(ready.body.llmModel, "qwen2.5:3b");

      const rep = await request(app).post("/api/scenarios/A/replay").send({ readingMode: "corrected" });
      assert.equal(rep.status, 200);
      assert.equal(rep.body.llmReasoning.guardrailStatus, "ACCEPTED");
      assert.equal(rep.body.llmReasoning.model, "qwen2.5:3b");
      assert.equal(rep.body.llmReasoning.tokens, 185);
      assert.equal(typeof rep.body.llmReasoning.latencyMs, "number");
      assert.match(rep.body.llmReasoning.summary, /maxConnections/);

      const traj = await request(app).get(`/api/incidents/${rep.body.id}/trajectory`);
      assert.equal(traj.status, 200);
      const attrStep = traj.body.steps.find((s) => s.phase === "ATTRIBUTE");
      assert.equal(attrStep.guardrail.name, "OutputSchemaGuardrail");
      assert.equal(attrStep.guardrail.passed, true);
    }
  );
});

test("Live LLM Adapter + 5 Guardrails: hallucinated evidence, invented probability, and disallowed tool are rejected with rules fallback", async () => {
  const cases = [
    {
      name: "invented evidence",
      expectedGuard: "EvidenceExistenceGuardrail",
      payload: () => ({
        action: "propose_attribution",
        objectKind: "DestinationRule",
        objectName: "ledger-service",
        evidence: ["log-FAKE-999"],
        summary: "Hallucinated log ID",
      }),
    },
    {
      name: "invented probability",
      expectedGuard: "NoInventedProbabilityGuardrail",
      payload: (validIds) => ({
        action: "propose_attribution",
        evidence: validIds.slice(0, 1),
        summary: "We are 95% confident ledger-service caused the outage.",
      }),
    },
    {
      name: "disallowed tool",
      expectedGuard: "ToolGuardrail",
      payload: (validIds) => ({
        action: "shell_exec",
        evidence: validIds.slice(0, 1),
        summary: "Attempted shell command outside allowlist.",
      }),
    },
  ];

  for (const tc of cases) {
    await withMockOllamaServer(
      (body) => {
        const userContent = body?.messages?.[1]?.content || "";
        const match = userContent.match(/<untrusted_telemetry_data>([\s\S]*)<\/untrusted_telemetry_data>/);
        const parsedInput = match ? JSON.parse(match[1]) : {};
        const validIds = parsedInput.valid_evidence_ids || [];
        return {
          model: "qwen2.5:3b",
          prompt_eval_count: 100,
          eval_count: 30,
          message: { role: "assistant", content: JSON.stringify(tc.payload(validIds)) },
        };
      },
      async (endpoint) => {
        const container = createContainer({
          reasoning: createReasoningLlmAdapter({
            provider: "ollama",
            model: "qwen2.5:3b",
            endpoint,
            timeoutMs: 5000,
          }),
        });
        const app = createApp(container);

        const rep = await request(app).post("/api/scenarios/A/replay").send({ readingMode: "corrected" });
        assert.equal(rep.status, 200, `${tc.name}: expected 200`);
        assert.equal(rep.body.llmReasoning.guardrailStatus, "REJECTED_FALLBACK", tc.name);
        assert.equal(rep.body.llmReasoning.rejectedBy, tc.expectedGuard, tc.name);
        assert.equal(rep.body.attribution.objectName, "ledger-service", tc.name);

        const traj = await request(app).get(`/api/incidents/${rep.body.id}/trajectory`);
        const attrStep = traj.body.steps.find((s) => s.phase === "ATTRIBUTE");
        assert.equal(attrStep.guardrail.name, tc.expectedGuard, tc.name);
        assert.equal(attrStep.guardrail.passed, false, tc.name);
      }
    );
  }
});

test("Live LLM Adapter (Gemini OpenAI-compatible): sends Bearer auth to /v1beta/openai/chat/completions and passes guardrails", async () => {
  let seenUrl = null;
  let seenAuth = null;

  await withMockOllamaServer(
    (body, req) => {
      seenUrl = req.url;
      seenAuth = req.headers.authorization;
      const userContent = body?.messages?.[1]?.content || "";
      const match = userContent.match(/<untrusted_telemetry_data>([\s\S]*)<\/untrusted_telemetry_data>/);
      const parsedInput = match ? JSON.parse(match[1]) : {};
      const validIds = parsedInput.valid_evidence_ids || [];

      return {
        model: "gemini-3.5-flash-lite",
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({
                action: "propose_attribution",
                objectKind: "DestinationRule",
                objectName: "ledger-service",
                field: "trafficPolicy.connectionPool.tcp.maxConnections",
                target: "DestinationRule/ledger-service",
                to_value: "200",
                evidence: validIds.slice(0, 2),
                summary: "Gemini analysis confirmed maxConnections drop exhausted ledger-service connection pool.",
              }),
            },
          },
        ],
        usage: { total_tokens: 162 },
      };
    },
    async (baseUrl) => {
      const container = createContainer({
        reasoning: createReasoningLlmAdapter({
          provider: "gemini",
          model: "gemini-3.5-flash-lite",
          endpoint: `${baseUrl}/v1beta/openai`,
          apiKey: "test-gemini-key",
          timeoutMs: 5000,
        }),
      });
      const app = createApp(container);

      const rep = await request(app).post("/api/scenarios/A/replay").send({ readingMode: "corrected" });
      assert.equal(rep.status, 200);
      assert.equal(seenUrl, "/v1beta/openai/chat/completions");
      assert.equal(seenAuth, "Bearer test-gemini-key");
      assert.equal(rep.body.llmReasoning.guardrailStatus, "ACCEPTED");
      assert.equal(rep.body.llmReasoning.provider, "gemini");
      assert.equal(rep.body.llmReasoning.model, "gemini-3.5-flash-lite");
      assert.equal(rep.body.llmReasoning.tokens, 162);
    }
  );
});

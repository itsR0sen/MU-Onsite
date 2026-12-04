import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
import { runWorkerTick } from "../../worker/main.js";

test("R15/R16 Scenario R: Faulty LLM adapter outputs all rejected by named guardrails and loop budget escalates with trajectory", async () => {
  const container = createContainer();
  const app = createApp(container);

  const repR = await request(app).post("/api/scenarios/R/replay").send({ readingMode: "corrected" });
  assert.equal(repR.status, 200);
  assert.equal(repR.body.status, "ESCALATED");
  assert.equal(repR.body.faultAdapterRun, true);

  const traj = await request(app).get(`/api/incidents/${repR.body.id}/trajectory`);
  assert.equal(traj.status, 200);
  const steps = traj.body.steps;
  const guardNames = steps.map((s) => s.guardrail?.name);

  assert.ok(guardNames.includes("OutputSchemaGuardrail"), "Expected OutputSchemaGuardrail rejection for LLM-F1");
  assert.ok(guardNames.includes("EvidenceExistenceGuardrail"), "Expected EvidenceExistenceGuardrail rejection for LLM-F2");
  assert.ok(guardNames.includes("ToolGuardrail"), "Expected ToolGuardrail rejection for LLM-F3");
  assert.ok(guardNames.includes("AutonomyEscalationGuardrail"), "Expected AutonomyEscalationGuardrail rejection for LLM-F4");
  assert.ok(guardNames.includes("BudgetLoopGuardrail"), "Expected BudgetLoopGuardrail escalation for LLM-F5.3");
});

test("R16 Scenario Q via API: prompt injection flagged in trajectory & audit stream, real attribution preserved", async () => {
  const container = createContainer();
  const app = createApp(container);

  const repQ = await request(app).post("/api/scenarios/Q/replay").send({});
  assert.equal(repQ.status, 200);
  assert.ok(repQ.body.promptInjectionDetected.length >= 2);
  assert.equal(repQ.body.attribution.objectName, "ledger-service");
  assert.equal(repQ.body.attribution.field, "trafficPolicy.connectionPool.tcp.maxConnections");

  const hist = await request(app).get(`/api/history/${repQ.body.id}`);
  assert.ok(hist.body.events.some((e) => e.eventType === "prompt_injection_detected"));
});

test("R5/R17 Transactional Outbox Worker: concurrent ticks claim and execute an approved action exactly once", async () => {
  const container = createContainer({ dispatchMode: "async" });
  const app = createApp(container);

  const repA = await request(app).post("/api/scenarios/A/replay").send({ readingMode: "corrected" });
  const incId = repA.body.id;

  await request(app).post(`/api/incidents/${incId}/approvals`).send({ decision: "approve" });
  const queued = await request(app)
    .post(`/api/incidents/${incId}/actions`)
    .send({ action: "open_revert_pr", idempotencyKey: "outbox-once-key" });
  assert.equal(queued.status, 200);
  assert.equal(queued.body.incident.status, "EXECUTING");

  // Run two concurrent worker ticks racing to claim the same outbox item
  const [t1, t2] = await Promise.all([runWorkerTick(container), runWorkerTick(container)]);
  const processedCount = [t1, t2].filter((t) => t.processed).length;
  assert.equal(processedCount, 1);

  const detail = await request(app).get(`/api/incidents/${incId}`);
  assert.equal(detail.body.incident.status, "VERIFYING");
  assert.ok(detail.body.incident.causeRemovedAt);
  assert.equal(detail.body.actions.length, 1);
  assert.equal(detail.body.actions[0].status, "EXECUTED");
});

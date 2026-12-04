import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { replayIncidentEvents } from "../../core/events.js";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";

test("REST API healthz, readyz, fail-closed READ-ONLY store outage, and 404 unknown ID discipline", async () => {
  const container = createContainer({ instanceId: "api-test-1" });
  const app = createApp(container);

  const hz = await request(app).get("/api/healthz");
  assert.equal(hz.status, 200);
  assert.equal(hz.body.ok, true);
  assert.equal(hz.body.instanceId, "api-test-1");

  const rz = await request(app).get("/api/readyz");
  assert.equal(rz.status, 200);
  assert.equal(rz.body.mode, "LIVE");

  // Unknown incident ID -> 404 (never silently substituted)
  const missing = await request(app).get("/api/incidents/INC-DOES-NOT-EXIST");
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, "NOT_FOUND");

  // Store unreachable -> 503 READ-ONLY and fail-closed on writes
  container.store.setHealthy(false);
  const rzDown = await request(app).get("/api/readyz");
  assert.equal(rzDown.status, 503);
  assert.equal(rzDown.body.mode, "READ-ONLY");

  const writeDown = await request(app).post("/api/scenarios/A/replay").send({});
  assert.equal(writeDown.status, 503);
  assert.equal(writeDown.body.error, "STORE_UNREACHABLE");
  container.store.setHealthy(true);
});

test("R5/R6 Strict 5-step validation order, idempotent 200 replay, distinct 409s, closure guard, and event-sourcing parity", async () => {
  const container = createContainer();
  const app = createApp(container);

  const replayRes = await request(app).post("/api/scenarios/A/replay").send({ readingMode: "corrected" });
  assert.equal(replayRes.status, 200);
  const incId = replayRes.body.id;

  // Step 1: Missing idempotencyKey -> 422 VALIDATION_ERROR
  const badField = await request(app)
    .post(`/api/incidents/${incId}/actions`)
    .send({ action: "open_revert_pr" });
  assert.equal(badField.status, 422);
  assert.equal(badField.body.error, "VALIDATION_ERROR");

  // Step 2: Unknown incident ID -> 404 NOT_FOUND
  const unknownId = await request(app)
    .post("/api/incidents/INC-9999/actions")
    .send({ action: "open_revert_pr", idempotency_key: "k1" });
  assert.equal(unknownId.status, 404);
  assert.equal(unknownId.body.error, "NOT_FOUND");

  // Step 4a: Role Manager cannot mutate -> 403 FORBIDDEN
  const forbidden = await request(app)
    .post(`/api/incidents/${incId}/actions`)
    .set("X-Actor-Role", "Manager")
    .send({ action: "open_revert_pr", idempotencyKey: "k1" });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error, "FORBIDDEN");

  // Step 4b: Unapproved action -> 409 APPROVAL_REQUIRED
  const unapproved = await request(app)
    .post(`/api/incidents/${incId}/actions`)
    .send({ action: "open_revert_pr", idempotencyKey: "k1" });
  assert.equal(unapproved.status, 409);
  assert.equal(unapproved.body.error, "APPROVAL_REQUIRED");

  // Premature closure -> 409 VERIFICATION_REQUIRED + logs closure_refused
  const earlyClose = await request(app).post(`/api/incidents/${incId}/closure`).send({});
  assert.equal(earlyClose.status, 409);
  assert.equal(earlyClose.body.error, "VERIFICATION_REQUIRED");

  // Approve -> Execute (snake_case) -> Replay same idempotency_key -> both return 200, 1 effect, 2 audit records
  const approve = await request(app)
    .post(`/api/incidents/${incId}/approvals`)
    .set("X-Actor-Role", "Platform Engineer")
    .send({ decision: "approve", rationale: "Verified UO overflow" });
  assert.equal(approve.status, 200);

  const exec1 = await request(app)
    .post(`/api/incidents/${incId}/actions`)
    .set("X-Actor-Role", "Platform Engineer")
    .send({ action: "open_revert_pr", target: "DestinationRule/ledger-service", idempotency_key: "revert-ledger-maxconn" });
  assert.equal(exec1.status, 200);
  assert.equal(exec1.body.replayed, false);
  assert.equal(exec1.body.incident.status, "VERIFYING");

  const exec2 = await request(app)
    .post(`/api/incidents/${incId}/actions`)
    .set("X-Actor-Role", "Platform Engineer")
    .send({ action: "open_revert_pr", target: "DestinationRule/ledger-service", idempotency_key: "revert-ledger-maxconn" });
  assert.equal(exec2.status, 200);
  assert.equal(exec2.body.replayed, true);
  assert.equal(exec2.body.action.id, exec1.body.action.id);

  // Verify recovery & human closure
  const ver = await request(app).post(`/api/incidents/${incId}/verification`).send({ recovered: true });
  assert.equal(ver.status, 200);
  assert.ok(ver.body.symptomResolvedAt);

  const closed = await request(app).post(`/api/incidents/${incId}/closure`).send({ rationale: "Hold period green" });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.status, "RESOLVED");
  assert.ok(closed.body.budgetConsumedPct > 0);

  // Event Sourcing check: replay events matches final projection & logs both action_executed and action_replayed
  const hist = await request(app).get(`/api/history/${incId}`);
  const evTypes = hist.body.events.map((e) => e.eventType);
  assert.ok(evTypes.includes("closure_refused"));
  assert.ok(evTypes.includes("action_executed"));
  assert.ok(evTypes.includes("action_replayed"));
  assert.ok(evTypes.includes("incident_closed"));

  const replayed = replayIncidentEvents(hist.body.events, { id: incId });
  assert.equal(replayed.status, "RESOLVED");
  assert.equal(replayed.actions.length, 1);
  assert.equal(replayed.budgetConsumedPct, closed.body.budgetConsumedPct);
});

test("R1/R4/R8/R14 API flows: live SLO recompute, OpenSLO export, F/G 409 conflicts, R14 correction, and Kill Switch", async () => {
  const container = createContainer();
  const app = createApp(container);

  const repA = await request(app).post("/api/scenarios/A/replay").send({ readingMode: "corrected" });
  assert.equal(repA.body.sli.burn5m, 142);
  assert.equal(typeof repA.body.sli.budgetRemainingPct, "number");
  assert.ok(repA.body.sli.budgetRemainingPct > 0 && repA.body.sli.budgetRemainingPct <= 100);
  assert.equal(repA.body.safetyChain.find((g) => g.guard === "ApprovalGuard")?.passed, false);

  // Setting L3 autonomy allows protective circuit_break_single_route to execute
  const prevAutonomy = repA.body.autonomyLevel;
  const setL3 = await request(app).patch(`/api/incidents/${repA.body.id}`).send({ autonomyLevel: "L3" });
  assert.equal(setL3.status, 200);
  const cbExec = await request(app)
    .post(`/api/incidents/${repA.body.id}/actions`)
    .send({ action: "circuit_break_single_route", target: "/v1/payments/charge", idempotencyKey: "k-cb-l3" });
  assert.equal(cbExec.status, 200);
  assert.equal(cbExec.body.replayed, false);

  // Approving plan flips ApprovalGuard verdict to PASS on safetyChain
  const appRes = await request(app)
    .post(`/api/incidents/${repA.body.id}/approvals`)
    .send({ decision: "approve", rationale: "Approved in regression check" });
  assert.equal(appRes.status, 200);
  assert.equal(appRes.body.safetyChain.find((g) => g.guard === "ApprovalGuard")?.passed, true);

  // Live SLO recompute (99.9% -> 99.0%) without re-ingest
  const patchSlo = await request(app).patch("/api/slo").send({ objective: 0.99 });
  assert.equal(patchSlo.status, 200);
  const afterA = await request(app).get(`/api/incidents/${repA.body.id}`);
  assert.equal(afterA.body.incident.sli.burn5m, 14.2);

  const expProm = await request(app).get("/api/slo/export?format=prometheus");
  assert.equal(expProm.status, 200);
  assert.match(expProm.text, /payments-apiTier1BurnRateHigh/);

  // Scenario F -> 409 RECENT_HUMAN_CHANGE when unapproved roll_back attempted
  const repF = await request(app).post("/api/scenarios/F/replay").send({ readingMode: "corrected" });
  const actF = await request(app)
    .post(`/api/incidents/${repF.body.id}/actions`)
    .send({ action: "roll_back", idempotencyKey: "k-f" });
  assert.equal(actF.status, 409);
  assert.equal(actF.body.error, "RECENT_HUMAN_CHANGE");

  // Scenario G -> 409 SELF_HEAL_CONFLICT
  const repG = await request(app).post("/api/scenarios/G/replay").send({ readingMode: "corrected" });
  const actG = await request(app)
    .post(`/api/incidents/${repG.body.id}/actions`)
    .send({ action: "roll_back", idempotencyKey: "k-g" });
  assert.equal(actG.status, 409);
  assert.equal(actG.body.error, "SELF_HEAL_CONFLICT");

  // R14 operator correction + PIR generation + Kill Switch
  const corRes = await request(app)
    .post(`/api/incidents/${repA.body.id}/attribution`)
    .send({
      isCorrection: true,
      object_kind: "DestinationRule",
      object_name: "ledger-service",
      field: "trafficPolicy.connectionPool.tcp.maxConnections",
      previous_value: "200",
      current_value: "20",
      rationale: "Treat hotfix: commits on ledger-service as emergency hold",
    });
  assert.equal(corRes.status, 200);

  const pirRes = await request(app).get(`/api/incidents/${repA.body.id}/pir`);
  assert.equal(pirRes.status, 200);
  assert.match(pirRes.body.markdown, /Post-Incident Review/);

  const ksRes = await request(app).post("/api/agent/kill-switch").send({ enabled: true, actor: "SRE", reason: "Drill" });
  assert.equal(ksRes.status, 200);
  assert.equal(ksRes.body.killSwitch, true);

  const lockedA = await request(app).get(`/api/incidents/${repA.body.id}`);
  assert.equal(lockedA.body.incident.autonomyLevel, "L0");
  assert.equal(lockedA.body.incident.safetyChain.find((g) => g.guard === "AutonomyLevelGuard")?.passed, false);

  const ksClear = await request(app).post("/api/agent/kill-switch").send({ enabled: false, actor: "SRE", reason: "Resume" });
  assert.equal(ksClear.status, 200);
  assert.equal(ksClear.body.killSwitch, false);

  const unlockedA = await request(app).get(`/api/incidents/${repA.body.id}`);
  assert.equal(unlockedA.body.incident.autonomyLevel, "L3");
  assert.equal(unlockedA.body.incident.safetyChain.find((g) => g.guard === "AutonomyLevelGuard")?.passed, true);
  assert.ok(prevAutonomy);
});

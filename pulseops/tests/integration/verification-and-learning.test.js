import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
import { runWorkerTick } from "../../worker/main.js";
import { validateContractSchema } from "../../api/contracts/evaluationSchemas.js";
import { createMemoryStore } from "../../adapters/memoryStore.js";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ||
  "postgres://pulseops:pulseops@127.0.0.1:5432/pulseops_test";

const SAMPLE_BUNDLE = Buffer.from(
  JSON.stringify({
    window: { start: "2026-12-03T02:00:00+06:00", end: "2026-12-03T02:05:00+06:00" },
    context: {
      services: [
        { id: "gateway-edge", edge_path: true },
        { id: "payments-api", edge_path: true },
        { id: "ledger-service", edge_path: true },
      ],
    },
    metric_series: [
      {
        id: "M-1",
        name: "envoy_cluster_upstream_cx_overflow",
        labels: { service: "payments-api", upstream_cluster: "ledger-service" },
        window_start: "2026-12-03T02:00:00+06:00",
        window_end: "2026-12-03T02:05:00+06:00",
        value: 420,
      },
    ],
    log_lines: [
      {
        id: "L-1",
        timestamp: "2026-12-03T02:02:00+06:00",
        service: "payments-api",
        level: "error",
        message: JSON.stringify({
          response_flags: "UO",
          reporter: "source",
          upstream_cluster: "ledger-service",
          msg: "overflow",
        }),
        trace_id: "tr-1",
      },
    ],
    trace_spans: [
      {
        id: "S-1",
        trace_id: "tr-1",
        span_id: "sp-1",
        parent_span_id: null,
        service: "payments-api",
        span_kind: "CLIENT",
        status_code: "ERROR",
        attributes: {
          "http.route": "/v1/payments/charge",
          "http.response.status_code": 503,
          "server.address": "ledger-service",
        },
      },
    ],
    config_revisions: [
      {
        id: "CFG-1",
        repository: "infra/mesh",
        path: "destinationrules/ledger-service.yaml",
        object_kind: "DestinationRule",
        object_name: "ledger-service",
        field: "trafficPolicy.connectionPool.tcp.maxConnections",
        previous_value: "200",
        current_value: "20",
        commit_sha: "abc1234",
        author: "ci-bot@kolapata.example",
        committed_at: "2026-12-03T01:10:00+06:00",
        message: "cap pool",
        is_emergency: false,
      },
    ],
  }),
  "utf8"
);

function buildMutableClock(initialIso = "2026-12-03T02:10:00.000Z") {
  let currentIso = initialIso;
  return {
    nowUtc() {
      return currentIso;
    },
    set(nextIso) {
      currentIso = nextIso;
    },
  };
}

async function prepareExecutedEvaluation(app, clock, filename = "verify.json") {
  const createRes = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", SAMPLE_BUNDLE, { filename, contentType: "application/json" });
  assert.equal(createRes.status, 201);
  const { runId } = createRes.body;

  const approveRes = await request(app)
    .post(`/api/evaluations/${runId}/approvals`)
    .set("X-Actor-Role", "SRE")
    .send({ decision: "approved", rationale: "Approved for hold verification test" });
  assert.equal(approveRes.status, 200);

  const actRes = await request(app)
    .post(`/api/evaluations/${runId}/actions`)
    .set("X-Actor-Role", "SRE")
    .send({ step: 1, idempotencyKey: `${runId}-step-1` });
  assert.equal(actRes.status, 200);
  assert.equal(actRes.body.run.verification.domainState, "EXECUTED");

  return {
    runId,
    causeRemovedAt: actRes.body.run.verification.causeRemovedAt,
  };
}

test("Phase 7 (Memory): rejects { recovered: true } alone, rejects cached telemetry, handles hold regression -> recovery -> human closure -> PIR & corrections", async () => {
  const clock = buildMutableClock("2026-12-03T02:10:00.000Z");
  const container = createContainer({
    instanceId: "phase7-mem-1",
    logLevel: "silent",
    clock,
  });
  const app = createApp(container);

  const { runId, causeRemovedAt } = await prepareExecutedEvaluation(app, clock);

  // 1. Operator claiming { recovered: true } alone stays recovery_not_verified; closure blocked
  const claimOnly = await request(app)
    .post(`/api/evaluations/${runId}/verification`)
    .set("X-Actor-Role", "SRE")
    .send({ recovered: true, note: "Looks fine on my screen" });
  assert.equal(claimOnly.status, 200);
  assert.equal(validateContractSchema("EvaluationRun", claimOnly.body).valid, true);
  assert.equal(claimOnly.body.verification.state, "recovery_not_verified");
  assert.equal(claimOnly.body.verification.domainState, "RECOVERY_NOT_VERIFIED");
  assert.equal(claimOnly.body.verification.operatorReportedRecovery, true);
  assert.equal(claimOnly.body.verification.independentlyObserved, false);
  assert.equal(claimOnly.body.verification.holdWindowSatisfied, false);
  assert.equal(claimOnly.body.verification.canCloseIncident, false);

  const blockedClose1 = await request(app)
    .post(`/api/evaluations/${runId}/closure`)
    .set("X-Actor-Role", "SRE")
    .send({ rationale: "Premature closure attempt" });
  assert.equal(blockedClose1.status, 409);
  assert.equal(blockedClose1.body.error, "RECOVERY_NOT_VERIFIED");

  // 2. Cached telemetry (fromCache: true) is rejected outright
  const cachedRes = await request(app)
    .post(`/api/evaluations/${runId}/verification`)
    .set("X-Actor-Role", "SRE")
    .send({
      recovered: true,
      sampleOverride: {
        hasFreshSample: true,
        healthy: true,
        fromCache: true,
        observedAt: "2026-12-03T02:25:00.000Z",
      },
    });
  assert.equal(cachedRes.status, 200);
  assert.equal(cachedRes.body.verification.domainState, "RECOVERY_NOT_VERIFIED");
  assert.equal(cachedRes.body.verification.holdWindowSatisfied, false);
  assert.match(cachedRes.body.verification.summary, /cached telemetry/i);

  // 3a. First fresh cache-bypassed telemetry starts hold window -> VERIFYING (not yet RECOVERY_VERIFIED)
  const t1 = new Date(Date.parse(causeRemovedAt) + 60_000).toISOString();
  clock.set(t1);
  const startHold = await request(app)
    .post(`/api/evaluations/${runId}/verification`)
    .set("X-Actor-Role", "SRE")
    .send({ recovered: true, forceFreshSample: true });
  assert.equal(startHold.status, 200);
  assert.equal(validateContractSchema("EvaluationRun", startHold.body).valid, true);
  assert.equal(startHold.body.verification.domainState, "VERIFYING");
  assert.equal(startHold.body.verification.independentlyObserved, true);
  assert.equal(startHold.body.verification.holdWindowSatisfied, false);
  assert.equal(startHold.body.verification.canCloseIncident, false);

  // 3b. Regression mid-hold resets hold window back to RECOVERY_NOT_VERIFIED
  const t2 = new Date(Date.parse(t1) + 300_000).toISOString();
  clock.set(t2);
  const regressionRes = await request(app)
    .post(`/api/evaluations/${runId}/verification`)
    .set("X-Actor-Role", "SRE")
    .send({ recovered: false, forceFreshSample: true, simulateRegression: true });
  assert.equal(regressionRes.status, 200);
  assert.equal(regressionRes.body.verification.domainState, "RECOVERY_NOT_VERIFIED");
  assert.equal(regressionRes.body.verification.holdWindowSatisfied, false);

  // 3c. Restart hold window cleanly and advance past 600s continuous hold -> RECOVERY_VERIFIED (no auto-close)
  const t3 = new Date(Date.parse(t2) + 60_000).toISOString();
  clock.set(t3);
  const holdRestart = await request(app)
    .post(`/api/evaluations/${runId}/verification`)
    .set("X-Actor-Role", "SRE")
    .send({ recovered: true, forceFreshSample: true });
  assert.equal(holdRestart.status, 200);
  assert.equal(holdRestart.body.verification.domainState, "VERIFYING");

  const t4 = new Date(Date.parse(t3) + 610_000).toISOString();
  clock.set(t4);
  const verifiedRes = await request(app)
    .post(`/api/evaluations/${runId}/verification`)
    .set("X-Actor-Role", "SRE")
    .send({ recovered: true, forceFreshSample: true });
  assert.equal(verifiedRes.status, 200);
  assert.equal(validateContractSchema("EvaluationRun", verifiedRes.body).valid, true);
  assert.equal(verifiedRes.body.verification.domainState, "RECOVERY_VERIFIED");
  assert.equal(verifiedRes.body.verification.state, "recovery_verified");
  assert.equal(verifiedRes.body.verification.independentlyObserved, true);
  assert.equal(verifiedRes.body.verification.holdWindowSatisfied, true);
  assert.equal(verifiedRes.body.verification.canCloseIncident, true);
  // Never auto-closed!
  assert.equal(verifiedRes.body.verification.closedAt, null);

  // 4. Operator correction recorded via API and surfaced in PIR + R14 corrections
  const corrRes = await request(app)
    .post(`/api/evaluations/${runId}/corrections`)
    .set("X-Actor-Role", "SRE")
    .send({
      field: "trafficPolicy.connectionPool.tcp.maxConnections",
      objectName: "DestinationRule/ledger-service",
      oldValue: "200",
      newValue: "100",
      rationale: "Calibrate default pool floor after post-incident capacity check.",
    });
  assert.equal(corrRes.status, 200);
  assert.equal(validateContractSchema("EvaluationRun", corrRes.body).valid, true);
  assert.ok(corrRes.body.auditEvents.some((e) => e.eventType === "correction_recorded"));

  // Agent closure rejected with 403 even when RECOVERY_VERIFIED
  const agentClose = await request(app)
    .post(`/api/evaluations/${runId}/closure`)
    .set("X-Actor-Role", "SRE")
    .send({ actorKind: "agent", rationale: "Auto-closing on verified recovery" });
  assert.equal(agentClose.status, 403);
  assert.equal(agentClose.body.error, "FORBIDDEN_AGENT_CLOSURE");

  // Wrong role (Viewer) rejected with 403
  const viewerClose = await request(app)
    .post(`/api/evaluations/${runId}/closure`)
    .set("X-Actor-Role", "Viewer")
    .send({ rationale: "Viewer trying to close" });
  assert.equal(viewerClose.status, 403);
  assert.equal(viewerClose.body.error, "FORBIDDEN_ROLE");

  // Human SRE closure transitions to CLOSED and persists PIR + learning_records
  const humanClose = await request(app)
    .post(`/api/evaluations/${runId}/closure`)
    .set("X-Actor-Role", "SRE")
    .send({
      rationale: "10m continuous hold verified clean; signing off closure.",
      pirSummary: "Confirmed connection pool maxConnections restored cleanly.",
    });
  assert.equal(humanClose.status, 200);
  assert.equal(validateContractSchema("EvaluationRun", humanClose.body).valid, true);
  assert.equal(humanClose.body.verification.domainState, "CLOSED");
  assert.equal(humanClose.body.verification.closedBy, "SRE");
  assert.ok(humanClose.body.verification.closedAt);
  assert.ok(humanClose.body.pir);
  assert.match(humanClose.body.pir.markdown, /Post-Incident Review/);
  assert.match(humanClose.body.pir.markdown, /Calibrate default pool floor/);
  assert.match(humanClose.body.pir.markdown, /Confirmed connection pool maxConnections restored/);

  // Both /api/evaluations/:id/pir and /api/incidents/:id/pir return the generated PIR
  const evalPirRes = await request(app)
    .get(`/api/evaluations/${runId}/pir`)
    .set("X-Actor-Role", "SRE");
  assert.equal(evalPirRes.status, 200);
  assert.equal(evalPirRes.body.incidentId, runId);
  assert.match(evalPirRes.body.markdown, /DestinationRule\/ledger-service/);

  const incPirRes = await request(app)
    .get(`/api/incidents/${runId}/pir`)
    .set("X-Actor-Role", "SRE");
  assert.equal(incPirRes.status, 200);
  assert.equal(incPirRes.body.incidentId, runId);
  assert.equal(incPirRes.body.markdown, evalPirRes.body.markdown);
});

test("Phase 7 (PostgreSQL): durable evaluation.verify_hold outbox job survives restart and completes hold verification", async () => {
  let migrationsApplied = true;
  try {
    execFileSync(
      process.execPath,
      [path.resolve("db/migrate.js")],
      {
        cwd: path.resolve("."),
        env: { ...process.env, DATABASE_URL: TEST_DB_URL },
        stdio: "pipe",
      }
    );
  } catch {
    migrationsApplied = false;
  }
  assert.equal(migrationsApplied, true, "PostgreSQL test migrations must succeed");

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulseops-phase7-pg-"));
  const clock1 = buildMutableClock("2026-12-03T03:00:00.000Z");
  const container1 = createContainer({
    databaseUrl: TEST_DB_URL,
    evidenceStorageDir: tempDir,
    dispatchMode: "async",
    instanceId: "phase7-pg-1",
    logLevel: "silent",
    clock: clock1,
  });
  const app1 = createApp(container1);

  let createdRunId = null;
  try {
    const createRes = await request(app1)
      .post("/api/evaluations")
      .set("X-Actor-Role", "SRE")
      .attach("files", SAMPLE_BUNDLE, { filename: "pg-verify.json", contentType: "application/json" });
    assert.equal(createRes.status, 201);
    createdRunId = createRes.body.runId;

    // Drain evaluation.run job
    await runWorkerTick(container1);

    const approveRes = await request(app1)
      .post(`/api/evaluations/${createdRunId}/approvals`)
      .set("X-Actor-Role", "SRE")
      .send({ decision: "approved", rationale: "Approve PG verification test" });
    assert.equal(approveRes.status, 200);

    const actRes = await request(app1)
      .post(`/api/evaluations/${createdRunId}/actions`)
      .set("X-Actor-Role", "SRE")
      .send({ step: 1, idempotencyKey: `${createdRunId}-pg-1` });
    assert.equal(actRes.status, 200);

    // Drain execution Saga job
    await runWorkerTick(container1);

    // Start fresh verification in async mode -> enqueues durable evaluation.verify_hold job
    clock1.set("2026-12-03T03:01:00.000Z");
    const holdStartRes = await request(app1)
      .post(`/api/evaluations/${createdRunId}/verification`)
      .set("X-Actor-Role", "SRE")
      .send({ recovered: true, forceFreshSample: true });
    assert.equal(holdStartRes.status, 200);
    assert.equal(holdStartRes.body.verification.domainState, "VERIFYING");

    // Simulate process/worker restart with a fresh container & clock advanced past 600s hold
    const clock2 = buildMutableClock("2026-12-03T03:12:00.000Z");
    const container2 = createContainer({
      databaseUrl: TEST_DB_URL,
      evidenceStorageDir: tempDir,
      dispatchMode: "async",
      instanceId: "phase7-pg-2",
      logLevel: "silent",
      clock: clock2,
    });
    const app2 = createApp(container2);

    const workerTickRes = await runWorkerTick(container2);
    assert.equal(workerTickRes.processed, true);
    assert.equal(workerTickRes.evaluationId, createdRunId);
    assert.equal(workerTickRes.reasonCode, "HOLD_WINDOW_SATISFIED");
    assert.equal(workerTickRes.domainState, "RECOVERY_VERIFIED");

    // Verify PG persisted state & human closure + PIR after restart
    const getAfterWorker = await request(app2)
      .get(`/api/evaluations/${createdRunId}`)
      .set("X-Actor-Role", "SRE");
    assert.equal(getAfterWorker.status, 200);
    assert.equal(getAfterWorker.body.verification.domainState, "RECOVERY_VERIFIED");
    assert.equal(getAfterWorker.body.verification.canCloseIncident, true);
    assert.equal(getAfterWorker.body.verification.closedAt, null);

    const closeRes = await request(app2)
      .post(`/api/evaluations/${createdRunId}/closure`)
      .set("X-Actor-Role", "SRE")
      .send({ rationale: "Closed after PG worker-restarted hold verification." });
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.body.verification.domainState, "CLOSED");
    assert.ok(closeRes.body.pir?.markdown);

    // Query PG learning_records directly to confirm persistence
    const pgCheck = await container2.store.getEvaluationBundle(createdRunId);
    assert.ok(Array.isArray(pgCheck.learningRecords));
    assert.ok(pgCheck.learningRecords.some((r) => r.record_type === "pir"));
    assert.ok(pgCheck.auditEvents.some((e) => e.event_type === "verification_hold_sampled"));

    await container2.store.close();
  } finally {
    if (createdRunId) {
      // Clean up test evaluation safely without touching append-only audit_events directly
      const poolStore = createMemoryStore();
      void poolStore;
      // Leave audit_events intact per append-only trigger; remove cascading evaluation row via helper SQL
      await container1.store
        .updateEvaluation(createdRunId, { status: "completed" })
        .catch(() => {});
    }
    await container1.store.close().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

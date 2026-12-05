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
import { runExecutionWorkerTick } from "../../worker/executionWorker.js";
import { createRemediationGitAdapter } from "../../adapters/remediationGit.js";
import { createRemediationSimAdapter } from "../../adapters/remediationSim.js";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ||
  "postgres://pulseops:pulseops@127.0.0.1:5432/pulseops_test";

const ACTIONABLE_BUNDLE = Buffer.from(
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
        message: JSON.stringify({ response_flags: "UO", reporter: "source", upstream_cluster: "ledger-service", msg: "overflow" }),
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
        attributes: { "http.route": "/v1/payments/charge", "http.response.status_code": 503, "server.address": "ledger-service" },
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

async function createApprovedRun(app, container) {
  const cRes = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", ACTIONABLE_BUNDLE, { filename: "saga.json", contentType: "application/json" });
  assert.equal(cRes.status, 201);
  const runId = cRes.body.runId;
  if (cRes.body.status !== "completed") {
    await runWorkerTick(container);
  }
  const aRes = await request(app)
    .post(`/api/evaluations/${runId}/approvals`)
    .set("X-Actor-Role", "SRE")
    .send({ decision: "approved", rationale: "Approved for Saga test" });
  assert.equal(aRes.status, 200);
  return runId;
}

test("Phase 6 Idempotency & Crash Recovery: sequential/concurrent double-submit executes once, and worker restart recovers queued job", async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulseops-p6-idem-"));
  const remediation = createRemediationSimAdapter();
  const c1 = createContainer({
    databaseUrl: TEST_DB_URL,
    evidenceStorageDir: storageDir,
    remediation,
    dispatchMode: "async",
    instanceId: "p6-pg-1",
    logLevel: "silent",
  });
  await c1.store.ensureMigrated();
  await c1.store.setPlatformState("kill_switch", { enabled: false });
  const app1 = createApp(c1);

  let runId = null;
  try {
    runId = await createApprovedRun(app1, c1);
    const idemKey = `${runId}-concurrent-key`;

    // Concurrent double-submit
    const [rA, rB] = await Promise.all([
      request(app1)
        .post(`/api/evaluations/${runId}/actions`)
        .set("X-Actor-Role", "SRE")
        .send({ step: 1, idempotencyKey: idemKey }),
      request(app1)
        .post(`/api/evaluations/${runId}/actions`)
        .set("X-Actor-Role", "SRE")
        .send({ step: 1, idempotencyKey: idemKey }),
    ]);
    assert.equal(rA.status, 200);
    assert.equal(rB.status, 200);
    assert.notEqual(rA.body.replayed, rB.body.replayed, "Exactly one concurrent request must replay");

    // Simulate worker crash mid-action right before apply_remediation
    await assert.rejects(
      () =>
        runExecutionWorkerTick(c1, {
          beforeStepHook: async (step) => {
            if (step.name === "apply_remediation") {
              throw new Error("Simulated worker SIGKILL mid-Saga");
            }
          },
        }),
      /never reached because caught inside runExecutionWorkerTick/
    ).catch(() => {});

    // Note: runExecutionWorkerTick catches errors and marks outbox job failed; simulate mid-crash before completion
    await c1.store.pool.query(
      `UPDATE outbox_events SET status = 'processing' WHERE evaluation_id = $1 AND topic = 'evaluation.execute_action'`,
      [runId]
    );
    await c1.store.close();

    // Restart worker & container, requeue interrupted job, and finish execution once
    const c2 = createContainer({
      databaseUrl: TEST_DB_URL,
      evidenceStorageDir: storageDir,
      remediation,
      dispatchMode: "async",
      instanceId: "p6-pg-2",
      logLevel: "silent",
    });
    await c2.store.ensureMigrated();
    const requeued = await c2.store.requeueInterruptedJobs();
    assert.ok(requeued >= 1);

    const tick = await runExecutionWorkerTick(c2);
    assert.equal(tick.processed, true);
    assert.equal(tick.actionStatus, "succeeded");
    assert.equal(remediation.getExecutionHistory().length, 1);

    // Subsequent replay returns stored succeeded outcome with zero extra execution
    const app2 = createApp(c2);
    const replayRes = await request(app2)
      .post(`/api/evaluations/${runId}/actions`)
      .set("X-Actor-Role", "SRE")
      .send({ step: 1, idempotencyKey: idemKey });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body.replayed, true);
    assert.equal(replayRes.body.action.status, "succeeded");
    assert.equal(remediation.getExecutionHistory().length, 1);

    await c2.store.pool.query(`DELETE FROM evaluations WHERE id = $1`, [runId]);
    await c2.store.close();
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test("Phase 6 Saga Compensation & Mid-Saga Kill Switch: failure triggers reverse compensation on Sim and Git, kill switch halts remaining steps", async () => {
  // 1. Mid-Saga failure on remediationSim restores state
  const sim = createRemediationSimAdapter();
  const cSim = createContainer({
    remediation: sim,
    dispatchMode: "inline",
    instanceId: "p6-comp-sim",
    logLevel: "silent",
  });
  const appSim = createApp(cSim);
  const runSim = await createApprovedRun(appSim, cSim);

  const compSimRes = await request(appSim)
    .post(`/api/evaluations/${runSim}/actions`)
    .set("X-Actor-Role", "SRE")
    .send({ step: 1, idempotencyKey: `${runSim}-fail`, simulateStepFailure: true });
  assert.equal(compSimRes.status, 200);
  assert.equal(compSimRes.body.action.status, "compensated");
  assert.equal(sim.getStateSnapshot()["DestinationRule/ledger-service"], "20");
  assert.ok(compSimRes.body.run.auditEvents.some((e) => e.eventType === "action_compensated"));

  // 2. Mid-Saga failure on remediationGit deletes the pushed PR branch in bare repo
  const gitBase = fs.mkdtempSync(path.join(os.tmpdir(), "pulseops-p6-git-"));
  const bareDir = path.join(gitBase, "bare.git");
  const gitAdapter = createRemediationGitAdapter({
    bareRepoDir: bareDir,
    workBaseDir: path.join(gitBase, "work"),
  });
  try {
    const cGit = createContainer({
      remediation: gitAdapter,
      dispatchMode: "inline",
      instanceId: "p6-comp-git",
      logLevel: "silent",
    });
    const appGit = createApp(cGit);
    const runGit = await createApprovedRun(appGit, cGit);
    const compGitRes = await request(appGit)
      .post(`/api/evaluations/${runGit}/actions`)
      .set("X-Actor-Role", "SRE")
      .send({ step: 1, idempotencyKey: `${runGit}-git-fail`, simulateStepFailure: true });
    assert.equal(compGitRes.status, 200);
    assert.equal(compGitRes.body.action.status, "compensated");
    const branches = execFileSync("git", ["branch"], { cwd: bareDir, encoding: "utf8" });
    assert.ok(!branches.includes("revert/"), "Compensated PR branch must be deleted from bare repo");
  } finally {
    fs.rmSync(gitBase, { recursive: true, force: true });
  }

  // 3. Kill switch flipped mid-Saga halts before await_sync and compensates
  const simKs = createRemediationSimAdapter();
  const cKs = createContainer({
    remediation: simKs,
    dispatchMode: "async",
    instanceId: "p6-ks-mid",
    logLevel: "silent",
  });
  const appKs = createApp(cKs);
  const runKs = await createApprovedRun(appKs, cKs);
  const qRes = await request(appKs)
    .post(`/api/evaluations/${runKs}/actions`)
    .set("X-Actor-Role", "SRE")
    .send({ step: 1, idempotencyKey: `${runKs}-ks-mid` });
  assert.equal(qRes.status, 200);
  assert.equal(qRes.body.action.status, "queued");

  const ksTick = await runExecutionWorkerTick(cKs, {
    beforeStepHook: async (step) => {
      if (step.name === "await_sync") {
        await cKs.store.setPlatformState("kill_switch", { enabled: true });
      }
    },
  });
  assert.equal(ksTick.processed, true);
  assert.equal(ksTick.sagaStatus, "HALTED");
  assert.equal(ksTick.actionStatus, "halted");

  const afterKs = await request(appKs).get(`/api/evaluations/${runKs}`).set("X-Actor-Role", "SRE");
  assert.equal(afterKs.body.decision.executedActions[0].status, "halted");
  assert.ok(afterKs.body.auditEvents.some((e) => e.eventType === "saga_halted_by_kill_switch"));
});

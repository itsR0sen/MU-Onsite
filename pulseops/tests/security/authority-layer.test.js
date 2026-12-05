import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
import { runWorkerTick } from "../../worker/main.js";
import { assertEvaluationTransition } from "../../core/fsm.js";
import { executeSagaStepByStep } from "../../core/saga.js";
import { evaluateEvaluationSafetyChain } from "../../core/safetyChain.js";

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

test("Phase 3 Security: unapproved execution, wrong/spoofed role, illegal FSM transitions, and agent closure are all rejected", async () => {
  const container = createContainer({ instanceId: "sec-auth-1", logLevel: "silent" });
  const app = createApp(container);

  const createRes = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", SAMPLE_BUNDLE, { filename: "auth.json", contentType: "application/json" });
  assert.equal(createRes.status, 201);
  const { runId } = createRes.body;

  // 1. Direct execution before approval is refused with 409 APPROVAL_REQUIRED
  const unapprovedAct = await request(app)
    .post(`/api/evaluations/${runId}/actions`)
    .set("X-Actor-Role", "SRE")
    .send({ step: 1, idempotencyKey: `${runId}-unapproved` });
  assert.equal(unapprovedAct.status, 409);
  assert.equal(unapprovedAct.body.error, "APPROVAL_REQUIRED");

  // 2. Wrong role (Manager) & role spoofing rejected with 403 FORBIDDEN_ROLE
  const mgrApprove = await request(app)
    .post(`/api/evaluations/${runId}/approvals`)
    .set("X-Actor-Role", "Manager")
    .send({ decision: "approved", rationale: "Attempt by Manager" });
  assert.equal(mgrApprove.status, 403);
  assert.equal(mgrApprove.body.error, "FORBIDDEN_ROLE");

  const spoofApprove = await request(app)
    .post(`/api/evaluations/${runId}/approvals`)
    .set("X-Actor-Role", "Manager")
    .send({ decision: "approved", role: "SRE" });
  assert.equal(spoofApprove.status, 403);
  assert.equal(spoofApprove.body.error, "FORBIDDEN_ROLE");

  const badRole = await request(app)
    .post(`/api/evaluations/${runId}/actions`)
    .set("X-Actor-Role", "RootAdmin")
    .send({ step: 1, idempotencyKey: `${runId}-badrole` });
  assert.equal(badRole.status, 403);
  assert.equal(badRole.body.error, "FORBIDDEN_ROLE");

  // 3. Illegal FSM transitions throw structured 409/403 errors
  assert.throws(
    () => assertEvaluationTransition("PROPOSED", "EXECUTED", { approvalStatus: "pending" }),
    (err) => err.code === "APPROVAL_REQUIRED" && err.status === 409
  );
  assert.throws(
    () => assertEvaluationTransition("PROPOSED", "CLOSED", { actorKind: "human" }),
    (err) => err.code === "RECOVERY_NOT_VERIFIED" && err.status === 409
  );
  assert.throws(
    () =>
      assertEvaluationTransition("RECOVERY_VERIFIED", "CLOSED", {
        actorKind: "agent",
        independentlyObserved: true,
        holdWindowSatisfied: true,
        causeRemovedAt: "2026-12-03T02:00:00Z",
        symptomResolvedAt: "2026-12-03T02:10:00Z",
      }),
    (err) => err.code === "FORBIDDEN_AGENT_CLOSURE" && err.status === 403
  );

  // Premature closure via HTTP is rejected
  const prematureClose = await request(app)
    .post(`/api/evaluations/${runId}/closure`)
    .set("X-Actor-Role", "SRE")
    .send({ rationale: "Trying to skip verification" });
  assert.equal(prematureClose.status, 409);
  assert.equal(prematureClose.body.error, "RECOVERY_NOT_VERIFIED");
});

test("Phase 3 Security: Kill Switch blocks at all 4 boundaries and policy autonomy overrides any external claim", async () => {
  const container = createContainer({
    instanceId: "sec-ks-4b",
    dispatchMode: "async",
    logLevel: "silent",
  });
  const app = createApp(container);

  // Policy computes autonomy strictly (never from LLM)
  const normalChain = evaluateEvaluationSafetyChain({ killSwitchActive: false });
  assert.equal(normalChain.autonomyLevel, "L1");
  const ksChain = evaluateEvaluationSafetyChain({ killSwitchActive: true });
  assert.equal(ksChain.autonomyLevel, "L0");
  assert.equal(ksChain.actionable, false);

  // Boundary 1a: API refuses new evaluation when kill switch is ON
  await request(app)
    .post("/api/agent/kill-switch")
    .set("X-Actor-Role", "SRE")
    .send({ enabled: true, reason: "Boundary 1 API check" });

  const blockedCreate = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", SAMPLE_BUNDLE, { filename: "ks1.json", contentType: "application/json" });
  assert.equal(blockedCreate.status, 409);
  assert.equal(blockedCreate.body.error, "KILL_SWITCH_ACTIVE");

  // Disable kill switch to queue an evaluation, then re-enable before worker runs (Boundary 1b)
  await request(app)
    .post("/api/agent/kill-switch")
    .set("X-Actor-Role", "SRE")
    .send({ enabled: false, reason: "Reset" });

  const queuedRes = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", SAMPLE_BUNDLE, { filename: "ks1b.json", contentType: "application/json" });
  assert.equal(queuedRes.status, 201);
  const eval1 = queuedRes.body.runId;

  await request(app)
    .post("/api/agent/kill-switch")
    .set("X-Actor-Role", "SRE")
    .send({ enabled: true, reason: "Boundary 1b worker check" });

  const b1Tick = await runWorkerTick(container);
  assert.equal(b1Tick.halted, true);
  assert.equal(b1Tick.reason, "KILL_SWITCH_ACTIVE");

  // Boundary 2: evaluation mid-run reaches `decide` with kill switch active -> L0, actionable=false
  await request(app)
    .post("/api/agent/kill-switch")
    .set("X-Actor-Role", "SRE")
    .send({ enabled: false, reason: "Allow collect" });
  const eval2Res = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", SAMPLE_BUNDLE, { filename: "ks2.json", contentType: "application/json" });
  const eval2 = eval2Res.body.runId;

  const partial = await runWorkerTick(container, { stopAfterStage: "attribute" });
  assert.equal(partial.interruptedAfterStage, "attribute");
  await container.store.requeueInterruptedJobs();

  await request(app)
    .post("/api/agent/kill-switch")
    .set("X-Actor-Role", "SRE")
    .send({ enabled: true, reason: "Boundary 2 decide check" });

  const b2Tick = await runWorkerTick(container, { allowUnderKillSwitch: true });
  assert.equal(b2Tick.processed, true);
  const eval2Detail = await request(app).get(`/api/evaluations/${eval2}`).set("X-Actor-Role", "SRE");
  assert.equal(eval2Detail.body.decision.autonomyLevel, "L0");
  assert.equal(eval2Detail.body.decision.actionable, false);
  assert.ok(eval2Detail.body.safetyChecks.some((c) => c.guard === "KillSwitchGuard" && c.status === "blocked"));

  // Boundary 3: approved evaluation cannot execute action when kill switch is active
  await request(app)
    .post("/api/agent/kill-switch")
    .set("X-Actor-Role", "SRE")
    .send({ enabled: false, reason: "Allow approval" });
  const eval3Res = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", SAMPLE_BUNDLE, { filename: "ks3.json", contentType: "application/json" });
  const eval3 = eval3Res.body.runId;
  await runWorkerTick(container);

  const approvedRes = await request(app)
    .post(`/api/evaluations/${eval3}/approvals`)
    .set("X-Actor-Role", "SRE")
    .send({ decision: "approved", rationale: "Approved before kill switch" });
  assert.equal(approvedRes.status, 200);

  await request(app)
    .post("/api/agent/kill-switch")
    .set("X-Actor-Role", "SRE")
    .send({ enabled: true, reason: "Boundary 3 execution check" });

  const b3Exec = await request(app)
    .post(`/api/evaluations/${eval3}/actions`)
    .set("X-Actor-Role", "SRE")
    .send({ step: 1, idempotencyKey: `${eval3}-b3` });
  assert.equal(b3Exec.status, 409);
  assert.equal(b3Exec.body.error, "KILL_SWITCH_ACTIVE");

  // Boundary 4: kill switch flipped mid-Saga halts before next step and compensates
  let killFlipped = false;
  const compensated = [];
  const sagaRes = await executeSagaStepByStep(
    {
      steps: [
        { name: "open_revert_pr", compensateName: "close_revert_pr" },
        { name: "await_sync", compensateName: "restore_previous_revision" },
      ],
    },
    {
      open_revert_pr: async () => {
        killFlipped = true;
        return { ok: true };
      },
      await_sync: async () => {
        throw new Error("Should never execute step 2 when kill switch is flipped");
      },
      close_revert_pr: async () => {
        compensated.push("close_revert_pr");
      },
    },
    {
      shouldHaltBeforeStep: async () => (killFlipped ? "KILL_SWITCH_ACTIVE" : false),
    }
  );
  assert.equal(sagaRes.status, "HALTED");
  assert.equal(sagaRes.haltedAtStep, "await_sync");
  assert.deepEqual(compensated, ["close_revert_pr"]);
});

test("Phase 3 PostgreSQL Security: audit_events is append-only at DB level and fail-closed approval rolls back on audit write failure", async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulseops-sec-pg-"));
  const container = createContainer({
    databaseUrl: TEST_DB_URL,
    evidenceStorageDir: storageDir,
    dispatchMode: "inline",
    instanceId: "sec-pg-1",
    logLevel: "silent",
  });
  await container.store.ensureMigrated();
  const app = createApp(container);

  let runId = null;
  try {
    await container.store.setPlatformState("kill_switch", { enabled: false });
    const createRes = await request(app)
      .post("/api/evaluations")
      .set("X-Actor-Role", "SRE")
      .attach("files", SAMPLE_BUNDLE, { filename: "pg-sec.json", contentType: "application/json" });
    assert.equal(createRes.status, 201);
    runId = createRes.body.runId;

    // 1. DB-level append-only check on audit_events
    await assert.rejects(
      () =>
        container.store.pool.query(
          `UPDATE audit_events SET event_type = 'tampered' WHERE evaluation_id = $1`,
          [runId]
        ),
      /audit_events is append-only/
    );
    await assert.rejects(
      () =>
        container.store.pool.query(`DELETE FROM audit_events WHERE evaluation_id = $1`, [runId]),
      /audit_events is append-only/
    );

    // 2. Fail-closed persistence: failure writing audit_event rolls back approval & verification
    await assert.rejects(
      () =>
        container.evaluationService.submitApproval(
          runId,
          {
            decision: "approved",
            rationale: "Should roll back",
            beforeAuditHook: async () => {
              throw new Error("Simulated audit persistence outage");
            },
          },
          "SRE"
        ),
      /Simulated audit persistence outage/
    );

    const afterRollback = await request(app).get(`/api/evaluations/${runId}`).set("X-Actor-Role", "SRE");
    assert.equal(afterRollback.body.decision.approval.status, "pending");
    assert.equal(afterRollback.body.verification.domainState, "PROPOSED");
    const appRows = await container.store.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM approvals WHERE evaluation_id = $1`,
      [runId]
    );
    assert.equal(appRows.rows[0].cnt, 0);
  } finally {
    if (runId) {
      await container.store.pool.query(`DELETE FROM evaluations WHERE id = $1`, [runId]);
    }
    await container.store.close();
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
import { runWorkerTick } from "../../worker/main.js";
import { STAGE_ORDER, validateContractSchema } from "../../api/contracts/evaluationSchemas.js";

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
        trace_id: "tr-p9-e2e",
      },
    ],
    trace_spans: [
      {
        id: "S-1",
        trace_id: "tr-p9-e2e",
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
        commit_sha: "e2e1234",
        author: "ci-bot@kolapata.example",
        committed_at: "2026-12-03T01:10:00+06:00",
        message: "cap pool",
        is_emergency: false,
      },
    ],
  }),
  "utf8"
);

function buildMutableClock(initialIso = "2026-12-03T04:00:00.000Z") {
  let current = initialIso;
  return {
    nowUtc() {
      return current;
    },
    set(nextIso) {
      current = nextIso;
    },
  };
}

async function prepareIsolatedSchema(schemaName = "p9_e2e") {
  const adminPool = new pg.Pool({ connectionString: TEST_DB_URL });
  try {
    await adminPool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await adminPool.query(`CREATE SCHEMA ${schemaName}`);
  } finally {
    await adminPool.end();
  }
  const url = new URL(TEST_DB_URL);
  url.searchParams.set("options", `-csearch_path=${schemaName}`);
  return url.toString();
}

test("Phase 9 E2E (PostgreSQL): UI contract lifecycle with 20x progress burst, 5x duplicate action race, hold verification, human closure & PIR", async () => {
  const isolatedDbUrl = await prepareIsolatedSchema("p9_e2e_lifecycle");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulseops-p9-e2e-"));
  const clock = buildMutableClock("2026-12-03T04:00:00.000Z");
  const container = createContainer({
    databaseUrl: isolatedDbUrl,
    evidenceStorageDir: tempDir,
    dispatchMode: "async",
    instanceId: "p9-e2e-api",
    logLevel: "silent",
    clock,
  });
  await container.store.ensureMigrated();
  const app = createApp(container);

  try {
    // 1. Upload multipart bundle
    const createRes = await request(app)
      .post("/api/evaluations")
      .set("X-Actor-Role", "SRE")
      .attach("files", SAMPLE_BUNDLE, { filename: "e2e-bundle.json", contentType: "application/json" });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.isMock, false);
    const { runId } = createRes.body;

    // 2. Concurrent /progress polling burst (simulating 350ms UI pollers while worker executes)
    const workerPromise = (async () => {
      // Process until our created evaluation reaches completed
      for (let i = 0; i < 20; i += 1) {
        const res = await runWorkerTick(container);
        const snap = await container.store.getEvaluationProgressBundle(runId);
        if (snap?.evaluation?.status === "completed") break;
        if (!res.processed) break;
      }
    })();

    const pollBurst = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app).get(`/api/evaluations/${runId}/progress`).set("X-Actor-Role", "SRE")
      )
    );
    await workerPromise;

    for (const p of pollBurst) {
      assert.equal(p.status, 200);
      assert.equal(validateContractSchema("ProgressSnapshot", p.body).valid, true);
      assert.equal(p.body.isMock, false);
    }

    // 3. Final ProgressSnapshot & EvaluationRun schema validation
    const finalProg = await request(app)
      .get(`/api/evaluations/${runId}/progress`)
      .set("X-Actor-Role", "SRE");
    assert.equal(finalProg.status, 200);
    assert.equal(finalProg.body.status, "completed");
    assert.deepEqual(
      finalProg.body.stages.map((s) => s.id),
      STAGE_ORDER
    );

    const runRes = await request(app)
      .get(`/api/evaluations/${runId}`)
      .set("X-Actor-Role", "SRE");
    assert.equal(runRes.status, 200);
    assert.equal(validateContractSchema("EvaluationRun", runRes.body).valid, true);
    assert.equal(runRes.body.isMock, false);

    // 4. Approve remediation
    const approveRes = await request(app)
      .post(`/api/evaluations/${runId}/approvals`)
      .set("X-Actor-Role", "SRE")
      .send({ decision: "approved", rationale: "Full E2E approval" });
    assert.equal(approveRes.status, 200);

    // 5. Fire 5 concurrent duplicate execution requests with identical idempotencyKey
    const idemKey = `${runId}-concurrent-exec`;
    const execBurst = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post(`/api/evaluations/${runId}/actions`)
          .set("X-Actor-Role", "SRE")
          .send({ step: 1, idempotencyKey: idemKey })
      )
    );
    for (const r of execBurst) {
      assert.equal(r.status, 200);
      assert.equal(validateContractSchema("ExecuteActionResponse", r.body).valid, true);
      assert.equal(r.body.isMock, false);
    }
    const freshCount = execBurst.filter((r) => r.body.replayed === false).length;
    assert.equal(freshCount, 1, "Exactly 1 request may enqueue a fresh execution");

    // Drain Saga worker ticks
    for (let i = 0; i < 10; i += 1) {
      const w = await runWorkerTick(container);
      const b = await container.store.getEvaluationBundle(runId);
      if (b?.verification?.domain_state === "EXECUTED") break;
      if (!w.processed) break;
    }
    const postExecBundle = await container.store.getEvaluationBundle(runId);
    assert.equal(postExecBundle.decision.executedActions.length, 1);

    // 6. Cache-bypassed hold verification across 600s + human closure + correction + PIR
    clock.set("2026-12-03T04:01:00.000Z");
    const vStart = await request(app)
      .post(`/api/evaluations/${runId}/verification`)
      .set("X-Actor-Role", "SRE")
      .send({ recovered: true, forceFreshSample: true });
    assert.equal(vStart.status, 200);
    assert.equal(vStart.body.verification.domainState, "VERIFYING");

    clock.set("2026-12-03T04:12:00.000Z");
    const vDone = await request(app)
      .post(`/api/evaluations/${runId}/verification`)
      .set("X-Actor-Role", "SRE")
      .send({ recovered: true, forceFreshSample: true });
    assert.equal(vDone.status, 200);
    assert.equal(vDone.body.verification.domainState, "RECOVERY_VERIFIED");

    const corrRes = await request(app)
      .post(`/api/evaluations/${runId}/corrections`)
      .set("X-Actor-Role", "SRE")
      .send({
        field: "maxConnections",
        objectName: "DestinationRule/ledger-service",
        oldValue: "20",
        newValue: "200",
        rationale: "Validated steady-state floor post E2E hold.",
      });
    assert.equal(corrRes.status, 200);

    const closeRes = await request(app)
      .post(`/api/evaluations/${runId}/closure`)
      .set("X-Actor-Role", "SRE")
      .send({ rationale: "Full Phase 9 PG E2E human closure." });
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.body.verification.domainState, "CLOSED");
    assert.ok(closeRes.body.pir?.markdown);

    const pirRes = await request(app)
      .get(`/api/evaluations/${runId}/pir`)
      .set("X-Actor-Role", "SRE");
    assert.equal(pirRes.status, 200);
    assert.match(pirRes.body.markdown, /Validated steady-state floor/);
  } finally {
    await container.store.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Phase 9 Concurrency (PostgreSQL): 6 concurrent workers claim 6 queued evaluations once via FOR UPDATE SKIP LOCKED", async () => {
  const isolatedDbUrl = await prepareIsolatedSchema("p9_e2e_workers");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulseops-p9-workers-"));
  const adminContainer = createContainer({
    databaseUrl: isolatedDbUrl,
    evidenceStorageDir: tempDir,
    dispatchMode: "async",
    instanceId: "p9-admin",
    logLevel: "silent",
  });
  await adminContainer.store.ensureMigrated();
  const app = createApp(adminContainer);

  const workerContainers = Array.from({ length: 6 }, (_, idx) =>
    createContainer({
      databaseUrl: isolatedDbUrl,
      evidenceStorageDir: tempDir,
      dispatchMode: "async",
      instanceId: `p9-worker-${idx + 1}`,
      logLevel: "silent",
    })
  );

  try {
    // Queue 6 new evaluations atomically in isolated schema
    const runIds = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await request(app)
        .post("/api/evaluations")
        .set("X-Actor-Role", "SRE")
        .attach("files", SAMPLE_BUNDLE, {
          filename: `worker-race-${i + 1}.json`,
          contentType: "application/json",
        });
      assert.equal(res.status, 201);
      runIds.push(res.body.runId);
    }

    // Fire 6 independent workers concurrently against PostgreSQL SKIP LOCKED
    const results = await Promise.all(workerContainers.map((wc) => runWorkerTick(wc)));
    const processedIds = results.filter((r) => r.processed).map((r) => r.evaluationId);

    assert.equal(processedIds.length, 6, "All 6 workers should each claim exactly 1 distinct job");
    assert.equal(new Set(processedIds).size, 6, "No two workers may claim the same evaluation job");
    assert.deepEqual(new Set(processedIds), new Set(runIds));

    for (const id of runIds) {
      const bundle = await adminContainer.store.getEvaluationBundle(id);
      assert.equal(bundle.evaluation.status, "completed");
      assert.equal(
        bundle.stages.every((s) => s.status === "done"),
        true
      );
      const completedEvents = bundle.auditEvents.filter(
        (e) => e.event_type === "evaluation_completed"
      );
      assert.equal(completedEvents.length, 1, `Evaluation ${id} must complete exactly once`);
    }
  } finally {
    await Promise.all(workerContainers.map((wc) => wc.store.close().catch(() => {})));
    await adminContainer.store.close().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
import { runWorkerTick } from "../../worker/main.js";
import {
  STAGE_ORDER,
  validateContractSchema,
} from "../../api/contracts/evaluationSchemas.js";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ||
  "postgres://pulseops:pulseops@127.0.0.1:5432/pulseops_test";

async function cleanupEval(store, evalId) {
  if (!evalId || store.kind !== "postgres") return;
  await store.pool.query(`DELETE FROM audit_events WHERE evaluation_id = $1`, [evalId]);
  await store.pool.query(`DELETE FROM evaluations WHERE id = $1`, [evalId]);
}

test("Phase 2 Walking Skeleton: multipart upload -> PostgreSQL -> async worker -> 8 stages -> results & raw storage", async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulseops-ws-1-"));
  const container = createContainer({
    databaseUrl: TEST_DB_URL,
    evidenceStorageDir: storageDir,
    dispatchMode: "async",
    instanceId: "ws-test-1",
    logLevel: "silent",
  });
  await container.store.ensureMigrated();
  const app = createApp(container);

  const samplePayload = JSON.stringify({
    window: { start: "2026-12-03T02:00:00+06:00", end: "2026-12-03T02:05:00+06:00" },
    metric_series: [{ id: "MET-1", name: "http_requests_total", labels: {}, value: 120 }],
  });
  let createdRunId = null;

  try {
    const createRes = await request(app)
      .post("/api/evaluations")
      .set("X-Actor-Role", "SRE")
      .field("profileKey", "live")
      .attach("files", Buffer.from(samplePayload, "utf8"), {
        filename: "bundle.json",
        contentType: "application/json",
      });

    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.status, "running");
    assert.equal(createRes.body.isMock, false);
    createdRunId = createRes.body.runId;

    // Initial progress before worker tick shows all 8 stages pending
    const preProg = await request(app)
      .get(`/api/evaluations/${createdRunId}/progress`)
      .set("X-Actor-Role", "SRE");
    assert.equal(preProg.status, 200);
    assert.equal(preProg.body.status, "running");
    assert.equal(preProg.body.completedStages, 0);
    assert.deepEqual(
      preProg.body.stages.map((s) => s.id),
      [...STAGE_ORDER]
    );

    // Drain async outbox worker
    let processedThisRun = false;
    for (let i = 0; i < 10; i += 1) {
      const tick = await runWorkerTick(container);
      if (tick.evaluationId === createdRunId && tick.processed) {
        processedThisRun = true;
        break;
      }
      if (!tick.processed) break;
    }
    assert.equal(processedThisRun, true, "Expected worker to process the uploaded evaluation job");

    const postProg = await request(app)
      .get(`/api/evaluations/${createdRunId}/progress`)
      .set("X-Actor-Role", "SRE");
    assert.equal(postProg.status, 200);
    assert.equal(postProg.body.status, "completed");
    assert.equal(postProg.body.completedStages, 8);
    assert.equal(validateContractSchema("ProgressSnapshot", postProg.body).valid, true);

    const detailRes = await request(app)
      .get(`/api/evaluations/${createdRunId}`)
      .set("X-Actor-Role", "SRE");
    assert.equal(detailRes.status, 200);
    assert.equal(validateContractSchema("EvaluationRun", detailRes.body).valid, true);
    assert.equal(detailRes.body.isMock, false);
    assert.ok(detailRes.body.evidence.length >= 1);
    assert.ok(detailRes.body.findings.length >= 1);
    assert.ok(detailRes.body.hypotheses.length >= 1);

    // Verify raw artifact untouched on disk via EvidenceStorage
    const bundle = await container.store.getEvaluationBundle(createdRunId);
    const storedBuf = await container.evidenceStorage.getArtifact(bundle.submittedFiles[0].storage_ref);
    assert.equal(storedBuf.toString("utf8"), samplePayload);

    // Verify list endpoint contains the persisted run
    const listRes = await request(app).get("/api/evaluations").set("X-Actor-Role", "SRE");
    assert.equal(listRes.status, 200);
    assert.ok(listRes.body.some((item) => item.id === createdRunId && item.isMock === false));
  } finally {
    await cleanupEval(container.store, createdRunId);
    await container.store.close();
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test("Phase 2 Restart Survival: evaluation resumes cleanly after server and worker restart mid-run", async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulseops-ws-2-"));
  const c1 = createContainer({
    databaseUrl: TEST_DB_URL,
    evidenceStorageDir: storageDir,
    dispatchMode: "async",
    instanceId: "ws-restart-1",
    logLevel: "silent",
  });
  await c1.store.ensureMigrated();
  const app1 = createApp(c1);

  let runId = null;
  try {
    const createRes = await request(app1)
      .post("/api/evaluations")
      .set("X-Actor-Role", "SRE")
      .attach("files", Buffer.from('{"window":{"start":"2026-12-03T02:00:00Z","end":"2026-12-03T02:05:00Z"}}'), {
        filename: "restart.json",
        contentType: "application/json",
      });
    assert.equal(createRes.status, 201);
    runId = createRes.body.runId;

    // Simulate worker crash right after completing the 'correlate' stage
    const partial = await runWorkerTick(c1, { stopAfterStage: "correlate" });
    assert.equal(partial.interruptedAfterStage, "correlate");

    const midProg = await request(app1)
      .get(`/api/evaluations/${runId}/progress`)
      .set("X-Actor-Role", "SRE");
    assert.equal(midProg.body.status, "running");
    assert.equal(midProg.body.completedStages, 3);
    const correlateFinishedAt = midProg.body.stages[2].finishedAt;
    assert.ok(correlateFinishedAt);

    // Shut down instance 1 completely
    await c1.store.close();

    // Boot fresh container + app against same PostgreSQL database & storage dir
    const c2 = createContainer({
      databaseUrl: TEST_DB_URL,
      evidenceStorageDir: storageDir,
      dispatchMode: "async",
      instanceId: "ws-restart-2",
      logLevel: "silent",
    });
    await c2.store.ensureMigrated();
    const requeued = await c2.store.requeueInterruptedJobs();
    assert.ok(requeued >= 1);

    const app2 = createApp(c2);
    const resumed = await runWorkerTick(c2);
    assert.equal(resumed.processed, true);
    assert.equal(resumed.evaluationId, runId);

    const finalProg = await request(app2)
      .get(`/api/evaluations/${runId}/progress`)
      .set("X-Actor-Role", "SRE");
    assert.equal(finalProg.status, 200);
    assert.equal(finalProg.body.status, "completed");
    assert.equal(finalProg.body.completedStages, 8);
    // Stage 3 ('correlate') was preserved rather than overwritten
    assert.equal(finalProg.body.stages[2].finishedAt, correlateFinishedAt);

    await cleanupEval(c2.store, runId);
    await c2.store.close();
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

test("Phase 2 Transaction Rollback: failure before outbox insert leaves zero orphan rows", async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "pulseops-ws-3-"));
  const container = createContainer({
    databaseUrl: TEST_DB_URL,
    evidenceStorageDir: storageDir,
    dispatchMode: "async",
    instanceId: "ws-rollback",
    logLevel: "silent",
  });
  await container.store.ensureMigrated();

  try {
    const beforeCount = await container.store.pool.query(`SELECT COUNT(*)::int AS cnt FROM evaluations`);
    await assert.rejects(
      () =>
        container.evaluationService.createEvaluation({
          files: [
            {
              originalName: "rollback.json",
              extension: ".json",
              mimeType: "application/json",
              sizeBytes: 20,
              buffer: Buffer.from('{"ok":true}', "utf8"),
            },
          ],
          profileKey: "live",
          actor: "SRE",
          beforeOutboxHook: async () => {
            throw new Error("Simulated DB failure before outbox insert");
          },
        }),
      /Simulated DB failure before outbox insert/
    );
    const afterCount = await container.store.pool.query(`SELECT COUNT(*)::int AS cnt FROM evaluations`);
    assert.equal(afterCount.rows[0].cnt, beforeCount.rows[0].cnt);
  } finally {
    await container.store.close();
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

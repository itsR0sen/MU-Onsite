import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
import { createMemoryStore } from "../../adapters/memoryStore.js";
import {
  STAGE_ORDER,
  validateContractSchema,
} from "../../api/contracts/evaluationSchemas.js";
import { serializeEvaluationRun } from "../../api/serializers/evaluationSerializer.js";
import { isUtcIsoString, toUtcIso } from "../../api/serializers/timestamps.js";

function assertValidSchema(schemaName, payload) {
  const verdict = validateContractSchema(schemaName, payload);
  assert.equal(
    verdict.valid,
    true,
    `Schema ${schemaName} failed validation: ${verdict.errors.join("; ")}`
  );
}

test("Phase 1 Serializer: converts +06:00 timestamps to UTC ISO-8601 and enforces 8 ordered stages with isMock: false", () => {
  assert.equal(toUtcIso("2026-12-03T02:00:00+06:00"), "2026-12-02T20:00:00.000Z");

  const serialized = serializeEvaluationRun({
    evaluation: {
      id: "EVAL-SER-1",
      title: "Serializer test",
      profile_key: "live",
      severity: "SEV-2",
      status: "completed",
      created_at: "2026-12-03T02:00:00+06:00",
      completed_at: "2026-12-03T02:05:00+06:00",
    },
    stages: [{ stage_id: "collect", status: "done", started_at: "2026-12-03T02:00:00+06:00" }],
    verification: {
      domain_state: "PROPOSED",
      summary: "Completed lifecycle is not proof of recovery.",
      hold_window_label: "10m continuous hold",
      can_close_incident: false,
      prerequisites: ["Human approval"],
    },
  });

  assertValidSchema("EvaluationRun", serialized);
  assert.equal(serialized.isMock, false);
  assert.equal(isUtcIsoString(serialized.createdAt), true);
  assert.deepEqual(
    serialized.stages.map((s) => s.id),
    [...STAGE_ORDER]
  );
  // Contract rule: `completed` lifecycle status is NOT proof of recovery
  assert.equal(serialized.status, "completed");
  assert.equal(serialized.verification.state, "proposed");
});

test("Phase 1 Contract Groups A-D: multipart validate, create, list, progress, detail, approval, action, and verification match AJV schemas", async () => {
  const container = createContainer({ instanceId: "contract-suite", logLevel: "silent" });
  const app = createApp(container);

  const sampleBundle = Buffer.from(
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

  // 1. POST /api/evidence/validate (multipart)
  const valRes = await request(app)
    .post("/api/evidence/validate")
    .set("X-Actor-Role", "SRE")
    .attach("files", sampleBundle, { filename: "scenario.json", contentType: "application/json" });
  assert.equal(valRes.status, 200);
  assertValidSchema("EvidenceValidationReport", valRes.body);
  assert.equal(valRes.body.isMock, false);

  // 2. POST /api/evaluations (multipart)
  const createRes = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .field("profileKey", "live")
    .attach("files", sampleBundle, { filename: "scenario.json", contentType: "application/json" });
  assert.equal(createRes.status, 201);
  assertValidSchema("CreateEvaluationResponse", createRes.body);
  assert.equal(createRes.body.isMock, false);
  const { runId } = createRes.body;

  // 3. GET /api/evaluations
  const listRes = await request(app).get("/api/evaluations").set("X-Actor-Role", "SRE");
  assert.equal(listRes.status, 200);
  assertValidSchema("EvaluationRunSummaryList", listRes.body);
  assert.equal(listRes.body[0].id, runId);
  assert.equal(listRes.body[0].isMock, false);

  // 4. GET /api/evaluations/:id/progress
  const progRes = await request(app)
    .get(`/api/evaluations/${runId}/progress`)
    .set("X-Actor-Role", "SRE");
  assert.equal(progRes.status, 200);
  assertValidSchema("ProgressSnapshot", progRes.body);
  assert.deepEqual(
    progRes.body.stages.map((s) => s.id),
    [...STAGE_ORDER]
  );

  // 5. GET /api/evaluations/:id
  const getRes = await request(app).get(`/api/evaluations/${runId}`).set("X-Actor-Role", "SRE");
  assert.equal(getRes.status, 200);
  assertValidSchema("EvaluationRun", getRes.body);
  assert.equal(getRes.body.isMock, false);
  if (getRes.body.status === "completed") {
    assert.notEqual(getRes.body.verification?.state, "recovery_verified");
  }

  // 6. POST /api/evaluations/:id/approvals (Approval never executes actions)
  const appRes = await request(app)
    .post(`/api/evaluations/${runId}/approvals`)
    .set("X-Actor-Role", "SRE")
    .send({ decision: "approved", rationale: "Contract verification approval" });
  assert.equal(appRes.status, 200);
  assertValidSchema("EvaluationRun", appRes.body);
  assert.equal(appRes.body.decision.approval.status, "approved");
  assert.equal(appRes.body.decision.executedActions.length, 0);
  assert.equal(appRes.body.verification.state, "approved");

  // 7. POST /api/evaluations/:id/actions + idempotency replay
  const actRes = await request(app)
    .post(`/api/evaluations/${runId}/actions`)
    .set("X-Actor-Role", "SRE")
    .send({ step: 1, idempotencyKey: `${runId}-idem-1` });
  assert.equal(actRes.status, 200);
  assertValidSchema("ExecuteActionResponse", actRes.body);
  assert.equal(actRes.body.replayed, false);
  assert.equal(actRes.body.isMock, false);

  const replayRes = await request(app)
    .post(`/api/evaluations/${runId}/actions`)
    .set("X-Actor-Role", "SRE")
    .send({ step: 1, idempotencyKey: `${runId}-idem-1` });
  assert.equal(replayRes.status, 200);
  assertValidSchema("ExecuteActionResponse", replayRes.body);
  assert.equal(replayRes.body.replayed, true);

  // 8. POST /api/evaluations/:id/verification (`recovered: true` is never accepted alone as proof)
  const verRes = await request(app)
    .post(`/api/evaluations/${runId}/verification`)
    .set("X-Actor-Role", "SRE")
    .send({ recovered: true, note: "Operator clicked recovered" });
  assert.equal(verRes.status, 200);
  assertValidSchema("EvaluationRun", verRes.body);
  assert.notEqual(verRes.body.verification.state, "recovery_verified");
});

test("Phase 1 Contract Group E & Error Shapes: readyz modes (LIVE/DEGRADED/READ-ONLY), platform endpoints, and structured errors", async () => {
  const store = createMemoryStore();
  const container = createContainer({ store, instanceId: "platform-contract", logLevel: "silent" });
  const app = createApp(container);

  // LIVE mode
  const liveReady = await request(app).get("/api/readyz");
  assert.equal(liveReady.status, 200);
  assertValidSchema("ReadyzResponse", liveReady.body);
  assert.equal(liveReady.body.mode, "LIVE");

  // DEGRADED mode (collector outage)
  await request(app).post("/api/meta/collector-outage").send({ active: true });
  const degReady = await request(app).get("/api/readyz");
  assert.equal(degReady.status, 200);
  assertValidSchema("ReadyzResponse", degReady.body);
  assert.equal(degReady.body.mode, "DEGRADED");
  await request(app).post("/api/meta/collector-outage").send({ active: false });

  // READ-ONLY mode (store unreachable)
  store.setHealthy(false);
  const roReady = await request(app).get("/api/readyz");
  assert.equal(roReady.status, 503);
  assertValidSchema("ReadyzResponse", roReady.body);
  assert.equal(roReady.body.mode, "READ-ONLY");
  store.setHealthy(true);

  // Services, SLO, Meta Health, Incidents, Kill Switch
  const svcRes = await request(app).get("/api/services");
  assert.equal(svcRes.status, 200);
  assertValidSchema("ServicesResponse", svcRes.body);

  const sloRes = await request(app).get("/api/slo");
  assert.equal(sloRes.status, 200);
  assert.equal(typeof sloRes.body.objective, "number");

  const metaRes = await request(app).get("/api/meta/health");
  assert.equal(metaRes.status, 200);
  assert.ok(Array.isArray(metaRes.body.instances));

  const ksRes = await request(app)
    .post("/api/agent/kill-switch")
    .set("X-Actor-Role", "SRE")
    .send({ enabled: false, reason: "Contract check" });
  assert.equal(ksRes.status, 200);
  assertValidSchema("KillSwitchResponse", ksRes.body);

  const incRes = await request(app).get("/api/incidents");
  assert.equal(incRes.status, 200);
  assert.ok(Array.isArray(incRes.body.incidents));

  // Structured Error Shapes: 404, 422, 403, 400
  const err404 = await request(app).get("/api/evaluations/EVAL-DOES-NOT-EXIST");
  assert.equal(err404.status, 404);
  assertValidSchema("ErrorResponse", err404.body);
  assert.equal(err404.body.error, "NOT_FOUND");

  const err422 = await request(app)
    .post("/api/evaluations/EVAL-101/approvals")
    .set("X-Actor-Role", "SRE")
    .send({ decision: "maybe" });
  assert.equal(err422.status, 422);
  assertValidSchema("ErrorResponse", err422.body);
  assert.equal(err422.body.error, "VALIDATION_ERROR");

  const err403 = await request(app)
    .post("/api/evaluations/EVAL-101/approvals")
    .set("X-Actor-Role", "Manager")
    .send({ decision: "approved" });
  assert.equal(err403.status, 403);
  assertValidSchema("ErrorResponse", err403.body);
  assert.equal(err403.body.error, "FORBIDDEN_ROLE");

  const errSpoof = await request(app)
    .post("/api/evaluations/EVAL-101/approvals")
    .set("X-Actor-Role", "Manager")
    .send({ decision: "approved", role: "SRE" });
  assert.equal(errSpoof.status, 403);
  assertValidSchema("ErrorResponse", errSpoof.body);

  const err400 = await request(app)
    .post("/api/evaluations/EVAL-101/approvals")
    .set("Content-Type", "application/json")
    .send("{malformed json");
  assert.equal(err400.status, 400);
  assertValidSchema("ErrorResponse", err400.body);
  assert.equal(err400.body.error, "INVALID_JSON");
});

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
import { createStructuredLogger } from "../../api/middleware/requestLogger.js";
import { runWorkerTick } from "../../worker/main.js";

function startStubServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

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

test("Phase 8: live telemetry adapters honor telemetryCache, bypassCache, traceparent propagation, and degrade safely on 500", async () => {
  let promCalls = 0;
  let lokiCalls = 0;
  let tempoCalls = 0;
  let return500 = false;
  const seenTraceparents = [];

  const promStub = await startStubServer((req, res) => {
    promCalls += 1;
    if (req.headers.traceparent) seenTraceparents.push(`prom:${req.headers.traceparent}`);
    if (return500) {
      res.statusCode = 500;
      res.end("upstream error");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        status: "success",
        data: {
          result: [
            {
              metric: { __name__: "up", service: "payments-api" },
              values: [[1700000000, "1"]],
            },
          ],
        },
      })
    );
  });

  const lokiStub = await startStubServer((req, res) => {
    lokiCalls += 1;
    if (req.headers.traceparent) seenTraceparents.push(`loki:${req.headers.traceparent}`);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        status: "success",
        data: {
          result: [
            {
              stream: { service_name: "payments-api", severity_text: "WARN" },
              values: [["1796240400000000000", '{"msg":"overflow","response_flags":"UO","trace_id":"t-1"}']],
            },
          ],
        },
      })
    );
  });

  const tempoStub = await startStubServer((req, res) => {
    tempoCalls += 1;
    if (req.headers.traceparent) seenTraceparents.push(`tempo:${req.headers.traceparent}`);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        batches: [
          {
            resource: { attributes: [{ key: "service.name", value: { stringValue: "payments-api" } }] },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: "tr-live-1",
                    spanId: "sp-live-1",
                    kind: 2,
                    status: { code: 1 },
                    attributes: [{ key: "http.response.status_code", value: { intValue: "200" } }],
                  },
                ],
              },
            ],
          },
        ],
      })
    );
  });

  try {
    const container = createContainer({
      instanceId: "phase8-live-1",
      telemetryAdapter: "live",
      prometheusUrl: promStub.url,
      lokiUrl: lokiStub.url,
      tempoUrl: tempoStub.url,
      logLevel: "silent",
    });

    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    // First read fetches live & populates telemetryCache; second hits cache; third bypasses cache
    const p1 = await container.liveTelemetry.metrics.queryRange({ query: "up", start: 100, end: 200, traceparent });
    assert.equal(p1.series.length, 1);
    assert.equal(p1.fromCache, false);
    assert.equal(promCalls, 1);

    const p2 = await container.liveTelemetry.metrics.queryRange({ query: "up", start: 100, end: 200 });
    assert.equal(p2.fromCache, true);
    assert.equal(p2.cacheMetadata.freshness, "cached");
    assert.equal(promCalls, 1);

    const p3 = await container.liveTelemetry.metrics.queryRange({ query: "up", start: 100, end: 200, bypassCache: true, traceparent });
    assert.equal(p3.fromCache, false);
    assert.equal(p3.cacheMetadata.bypassedCache, true);
    assert.equal(promCalls, 2);

    const l1 = await container.liveTelemetry.logs.queryLogs({ query: '{service_name="payments-api"}', traceparent });
    const l2 = await container.liveTelemetry.logs.queryLogs({ query: '{service_name="payments-api"}' });
    assert.equal(l1.logs.length, 1);
    assert.equal(l2.fromCache, true);
    assert.equal(lokiCalls, 1);

    const t1 = await container.liveTelemetry.traces.getTrace("tr-live-1", { traceparent });
    const t2 = await container.liveTelemetry.traces.getTrace("tr-live-1");
    assert.equal(t1.spans.length, 1);
    assert.equal(t2.fromCache, true);
    assert.equal(tempoCalls, 1);

    assert.ok(seenTraceparents.includes(`prom:${traceparent}`));
    assert.ok(seenTraceparents.includes(`loki:${traceparent}`));
    assert.ok(seenTraceparents.includes(`tempo:${traceparent}`));

    // Live verificationTelemetry also runs cache-bypassed probe against live Prometheus stub
    const verProbe = await container.verificationTelemetry.sampleRecovery("EVAL-TEST-1", { bypassCache: true });
    assert.equal(verProbe.hasFreshSample, true);
    assert.equal(verProbe.healthy, true);
    assert.equal(verProbe.fromCache, false);

    // Upstream 500 degrades gracefully without crashing
    return500 = true;
    const pErr = await container.liveTelemetry.metrics.queryRange({
      query: "up",
      start: 300,
      end: 400,
      bypassCache: true,
    });
    assert.equal(pErr.degraded, true);
    assert.deepEqual(pErr.series, []);
  } finally {
    promStub.server.close();
    lokiStub.server.close();
    tempoStub.server.close();
  }
});

test("Phase 8: W3C traceparent, OTLP stage spans, expanded OpenMetrics /metrics, and unified /api/readyz + /api/meta/health", async () => {
  const otlpPayloads = [];
  const otlpStub = await startStubServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        otlpPayloads.push({
          traceparent: req.headers.traceparent || null,
          body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
      } catch {
        // ignore
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ partialSuccess: {} }));
    });
  });

  const logEntries = [];
  const logger = createStructuredLogger({
    instanceId: "phase8-obs-1",
    level: "info",
    sink: (e) => logEntries.push(e),
  });

  try {
    const container = createContainer({
      instanceId: "phase8-obs-1",
      otlpEndpoint: otlpStub.url,
      logger,
    });
    const app = createApp(container);

    // 1. W3C traceparent preserved in response header & structured logs; malformed replaced
    const incomingTp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const tpRes = await request(app)
      .get("/api/evaluations")
      .set("X-Actor-Role", "SRE")
      .set("traceparent", incomingTp);
    assert.equal(tpRes.status, 200);
    assert.match(tpRes.headers.traceparent, /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
    assert.ok(logEntries.some((l) => l.traceId === "4bf92f3577b34da6a3ce929d0e0e4736"));

    const badTpRes = await request(app)
      .get("/api/evaluations")
      .set("X-Actor-Role", "SRE")
      .set("traceparent", "not-a-traceparent");
    assert.equal(badTpRes.status, 200);
    assert.match(badTpRes.headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

    // 2. Run evaluation -> approve -> execute -> verify -> safety block to populate Phase 8 metrics & OTLP spans
    const createRes = await request(app)
      .post("/api/evaluations")
      .set("X-Actor-Role", "SRE")
      .attach("files", SAMPLE_BUNDLE, { filename: "obs.json", contentType: "application/json" });
    assert.equal(createRes.status, 201);
    const { runId } = createRes.body;

    // Trigger safety block metric via unapproved / wrong-state or kill-switch blocked attempt
    await request(app)
      .post(`/api/evaluations/${runId}/actions`)
      .set("X-Actor-Role", "SRE")
      .send({ step: 1, idempotencyKey: `${runId}-blocked-1` });

    await request(app)
      .post(`/api/evaluations/${runId}/approvals`)
      .set("X-Actor-Role", "SRE")
      .send({ decision: "approved", rationale: "Approved for OTel check" });

    await request(app)
      .post(`/api/evaluations/${runId}/actions`)
      .set("X-Actor-Role", "SRE")
      .send({ step: 1, idempotencyKey: `${runId}-act-1` });

    await request(app)
      .post(`/api/evaluations/${runId}/verification`)
      .set("X-Actor-Role", "SRE")
      .send({ recovered: true, forceFreshSample: true });

    // Give fire-and-forget local OTLP HTTP POSTs a brief beat to settle
    await new Promise((r) => setTimeout(r, 80));

    // OTLP /v1/traces received stage spans from the 8-stage worker pipeline
    assert.ok(otlpPayloads.length >= 8, `Expected >=8 OTLP stage spans, got ${otlpPayloads.length}`);
    assert.ok(
      otlpPayloads.some((p) =>
        p.body?.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0]?.name === "pulseops.collect"
      )
    );

    // 3. Unified /api/readyz + /api/meta/health
    const rzLive = await request(app).get("/api/readyz");
    assert.equal(rzLive.status, 200);
    assert.equal(rzLive.body.mode, "LIVE");
    assert.equal(typeof rzLive.body.outboxPending, "number");
    assert.equal(typeof rzLive.body.outboxFailed, "number");

    const metaRes = await request(app).get("/api/meta/health");
    assert.equal(metaRes.status, 200);
    assert.equal(metaRes.body.evaluations.total >= 1, true);
    assert.equal(metaRes.body.telemetryCache.bypassed >= 1, true);

    // 4. Expanded OpenMetrics /metrics
    const metricsRes = await request(app).get("/metrics");
    assert.equal(metricsRes.status, 200);
    assert.match(metricsRes.text, /pulseops_evaluations_total\{instance="phase8-obs-1"\} 1/);
    assert.match(metricsRes.text, /pulseops_actions_executed_total\{instance="phase8-obs-1"\} 1/);
    assert.match(metricsRes.text, /pulseops_verifications_total\{instance="phase8-obs-1"\} 1/);
    assert.match(metricsRes.text, /pulseops_telemetry_cache_bypassed_total\{instance="phase8-obs-1"\} 1/);
    assert.match(metricsRes.text, /pulseops_outbox_failed_total\{instance="phase8-obs-1"\} 0/);

    // 5. Failed evaluation job switches /api/readyz to DEGRADED; store failure switches to READ-ONLY
    await container.store.failEvaluationJob(999999, "synthetic failure").catch(() => {});
    // Trigger failed outbox job cleanly through worker
    const evalFailRes = await request(app)
      .post("/api/evaluations")
      .set("X-Actor-Role", "SRE")
      .attach("files", SAMPLE_BUNDLE, { filename: "fail-job.json", contentType: "application/json" });
    assert.equal(evalFailRes.status, 201);
    const badJob = await container.store.createEvaluationTx({
      evaluation: {
        id: "EVAL-FAIL-JOB-CHECK",
        title: "Synthetic failed job",
        profile_key: "live",
        severity: "UNATTRIBUTED",
        status: "running",
        created_at: container.clock.nowUtc(),
        updated_at: container.clock.nowUtc(),
      },
      submittedFiles: [],
      stages: [],
      outboxEvent: {
        topic: "evaluation.run",
        payload: { evaluationId: "MISSING-EVAL-ID" },
        available_at: container.clock.nowUtc(),
        created_at: container.clock.nowUtc(),
      },
    });
    // Force missing evaluation reference inside outbox job if created cleanly, or runWorkerTick directly on missing id
    void badJob;
    await container.store.failEvaluationJob(1, "synthetic failed outbox job");
    // Ensure at least one failed job exists in evalOutboxStats if job id differed
    const statsCheck = await container.store.getEvaluationOutboxStats();
    if (statsCheck.failedCount === 0) {
      await container.store.enqueueVerificationHoldJob({
        evaluationId: "NON-EXISTENT-EVAL",
        createdAt: container.clock.nowUtc(),
      });
      await runWorkerTick(container);
    }

    const rzDegraded = await request(app).get("/api/readyz");
    assert.equal(rzDegraded.status, 200);
    assert.equal(rzDegraded.body.mode, "DEGRADED");
    assert.ok(rzDegraded.body.outboxFailed >= 1);

    container.store.setHealthy(false);
    const rzReadOnly = await request(app).get("/api/readyz");
    assert.equal(rzReadOnly.status, 503);
    assert.equal(rzReadOnly.body.mode, "READ-ONLY");
    container.store.setHealthy(true);
  } finally {
    otlpStub.server.close();
  }
});

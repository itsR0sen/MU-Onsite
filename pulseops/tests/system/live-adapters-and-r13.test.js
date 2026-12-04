import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import request from "supertest";
import { assertPortContract } from "../../ports/index.js";
import { createQueryBudget } from "../../adapters/queryBudget.js";
import { createLivePrometheusAdapter } from "../../adapters/livePrometheus.js";
import { createLiveLokiAdapter } from "../../adapters/liveLoki.js";
import { createLiveTempoAdapter } from "../../adapters/liveTempo.js";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";

function startStubServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("R7/R9 Live Prometheus/Loki/Tempo adapters: contracts, queryBudget caching, fault detection & outage catch-up deduplication", async () => {
  let promCalls = 0;
  const promStub = await startStubServer((req, res) => {
    promCalls += 1;
    res.setHeader("Content-Type", "application/json");
    if (req.url.startsWith("/api/v1/query_exemplars")) {
      res.end(JSON.stringify({ status: "success", data: [] }));
      return;
    }
    if (req.url.startsWith("/api/v1/series")) {
      res.end(JSON.stringify({ status: "success", data: [{ __name__: "istio_requests_total" }] }));
      return;
    }
    res.end(
      JSON.stringify({
        status: "success",
        data: {
          result: [
            {
              metric: { __name__: "istio_requests_total", destination_service: "ledger-service" },
              values: [
                [1000, "10"],
                [1060, "25"],
              ],
            },
          ],
        },
      })
    );
  });

  const lokiStub = await startStubServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        status: "success",
        data: {
          result: [
            {
              stream: { service_name: "payments-api", severity_text: "WARN" },
              values: [["1796240400000000000", '{"msg":"reset reason: overflow","response_flags":"UO","trace_id":"t-1"}']],
            },
          ],
        },
      })
    );
  });

  const tempoStub = await startStubServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url.startsWith("/api/search")) {
      res.end(JSON.stringify({ traces: [{ traceID: "t-split" }] }));
      return;
    }
    // Return trace with orphan CLIENT span AND missing root span (broken_traceparent + split_tail_sampler)
    res.end(
      JSON.stringify({
        batches: [
          {
            resource: { attributes: [{ key: "service.name", value: { stringValue: "payments-api" } }] },
            scopeSpans: [
              {
                spans: [
                  {
                    traceId: "t-split",
                    spanId: "sp-client",
                    parentSpanId: "missing-root",
                    kind: 3,
                    status: { code: 2 },
                    attributes: [{ key: "http.status_code", value: { intValue: "503" } }],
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
    const qb = createQueryBudget({ maxQueriesPerCycle: 10, cacheTtlMs: 10000 });
    const prom = assertPortContract("MetricsQuery", createLivePrometheusAdapter({ baseUrl: promStub.url, queryBudget: qb }));
    const loki = assertPortContract("LogQuery", createLiveLokiAdapter({ baseUrl: lokiStub.url, queryBudget: qb }));
    const tempo = assertPortContract("TraceQuery", createLiveTempoAdapter({ baseUrl: tempoStub.url, queryBudget: qb }));

    // 1. Query range + cache hit verification
    const r1 = await prom.queryRange({ query: "istio_requests_total", start: 1000, end: 1060 });
    const r2 = await prom.queryRange({ query: "istio_requests_total", start: 1000, end: 1060 });
    assert.equal(r1.series.length, 1);
    assert.equal(r2.fromCache, true);
    assert.equal(promCalls, 1);
    assert.ok(qb.getStats().cacheHitRate > 0);

    // 2. Outage catch-up deduplication (no double counting of ts 1000 & 1060)
    const freshAfterOutage = prom.deduplicateCatchUp("series-x", [
      [1000, 10],
      [1060, 25],
    ]);
    assert.equal(freshAfterOutage.length, 2);
    const replaySameWindow = prom.deduplicateCatchUp("series-x", [
      [1000, 10],
      [1060, 25],
      [1120, 40],
    ]);
    assert.deepEqual(replaySameWindow, [[1120, 40]]);

    // 3. Dropped exemplars detection
    const ex = await prom.queryExemplars({ query: "istio_requests_total", start: 1000, end: 1060 });
    assert.equal(ex.droppedExemplars, true);

    // 4. Loki LogQuery
    const logRes = await loki.queryLogs({});
    assert.equal(logRes.logs.length, 1);
    assert.equal(logRes.logs[0].response_flags, "UO");

    // 5. Tempo TraceQuery + broken_traceparent + split_tail_sampler + legacy semconv normalization
    const tr = await tempo.getTrace("t-split");
    assert.equal(tr.faults.brokenTraceparent, true);
    assert.equal(tr.faults.splitTailSampler, true);
    assert.equal(tr.spans[0].attributes["http.response.status_code"], 503);
  } finally {
    promStub.server.close();
    lokiStub.server.close();
    tempoStub.server.close();
  }
});

test("R13 Self-Observability: /metrics OpenMetrics export, collector outage DEGRADED mode, and 3 alerts fire + clear", async () => {
  const container = createContainer({ instanceId: "api-meta-1" });
  const app = createApp(container);

  // Trigger IndicatorPageBurnAlert (Scenario A) and SelfHealRevertAlert (Scenario G)
  await request(app).post("/api/scenarios/A/replay").send({});
  await request(app).post("/api/scenarios/G/replay").send({});

  // Fire & clear WorkerStallAlert via NotificationPort
  await container.notification.notify({ alertName: "WorkerStallAlert", state: "FIRING", detail: "Simulated stall" });
  await container.notification.notify({ alertName: "WorkerStallAlert", state: "CLEARED", detail: "Queue drained" });

  // Collector outage -> DEGRADED mode
  const outage = await request(app).post("/api/meta/collector-outage").send({ active: true, downSeconds: 90 });
  assert.equal(outage.status, 200);
  const rzDegraded = await request(app).get("/api/readyz");
  assert.equal(rzDegraded.body.mode, "DEGRADED");

  const meta = await request(app).get("/api/meta/health");
  assert.equal(meta.body.pipelineFaults.find((f) => f.id === "collector_outage").detected, true);
  assert.ok(meta.body.alerts.some((a) => a.name === "IndicatorPageBurnAlert"));
  assert.ok(meta.body.alerts.some((a) => a.name === "WorkerStallAlert" && a.state === "CLEARED"));
  assert.ok(meta.body.alerts.some((a) => a.name === "SelfHealRevertAlert" && a.state === "FIRING"));

  const metricsRes = await request(app).get("/metrics");
  assert.equal(metricsRes.status, 200);
  assert.match(metricsRes.text, /pulseops_requests_total\{instance="api-meta-1"\}/);
  assert.match(metricsRes.text, /pulseops_worker_heartbeat_timestamp_seconds/);
  assert.match(metricsRes.text, /pulseops_degraded_mode\{instance="api-meta-1"\} 1/);
});

test("Full Scenario Acceptance Sweep: all 18 scenarios (A-R) and all 10 Part II variants replay cleanly via REST API", async () => {
  const container = createContainer();
  const app = createApp(container);

  const scenarios = [
    "A", "B", "C", "D", "E", "F", "G", "H",
    "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R",
    "variant:latency-queueing",
    "variant:stats-missing",
    "variant:http2",
    "variant:ambient-waypoint",
    "variant:outlier-partial",
    "variant:outlier-full",
    "variant:gitops-revert-conflict",
    "variant:gitops-sync-window",
    "variant:gitops-flux-slow",
    "variant:authorship-ambiguity",
  ];

  for (const id of scenarios) {
    const res = await request(app).post(`/api/scenarios/${encodeURIComponent(id)}/replay`).send({ readingMode: "corrected" });
    assert.equal(res.status, 200, `Scenario ${id} failed with ${res.status}`);
    assert.ok(res.body.id, `Scenario ${id} missing incident id`);
    assert.ok(res.body.sli, `Scenario ${id} missing sli`);
    assert.ok(res.body.attribution, `Scenario ${id} missing attribution`);
    assert.ok(res.body.blastRadius, `Scenario ${id} missing blastRadius`);
    if (id === "P") assert.equal(res.body.status, "NEEDS_REVIEW");
    if (id === "R" || id === "G" || id === "H") assert.equal(res.body.status, "ESCALATED");
    if (id === "variant:gitops-sync-window") assert.equal(res.body.selfHealConflict, false);
    if (id === "variant:gitops-flux-slow") assert.ok(res.body.fluxWarning);
  }
});

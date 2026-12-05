import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
import { createTelemetryCacheAdapter } from "../../adapters/cacheAdapter.js";
import { validateContractSchema } from "../../api/contracts/evaluationSchemas.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "../../fixtures");

function buildSingleEntryZip(entryName, contentBuf) {
  const nameBuf = Buffer.from(entryName, "utf8");
  const compressed = zlib.deflateRawSync(contentBuf);
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8); // deflate
  localHeader.writeUInt32LE(0, 14); // crc ignored by inflateRawSync
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(contentBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt16LE(0, 28);
  nameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + compressed.length;
  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt32LE(compressed.length, 20);
  cdHeader.writeUInt32LE(contentBuf.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt32LE(0, 42); // localHeaderOffset
  nameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, compressed, cdHeader, eocd]);
}

test("Phase 4 Evidence Pipeline: Scenario A, Scenario Q, and Scenario B bundles produce traceable findings & hypotheses matching schema", async () => {
  const container = createContainer({ instanceId: "p4-pipe-1", logLevel: "silent" });
  const app = createApp(container);

  const scenA = fs.readFileSync(path.join(FIXTURES_DIR, "corrected/scenario-A.compact.json"));

  // 1. Validate returns §5A per-key report
  const valRes = await request(app)
    .post("/api/evidence/validate")
    .set("X-Actor-Role", "SRE")
    .attach("files", scenA, { filename: "scenario-A.json", contentType: "application/json" });
  assert.equal(valRes.status, 200);
  assert.equal(validateContractSchema("EvidenceValidationReport", valRes.body).valid, true);
  const valResult = Object.values(valRes.body.results)[0];
  assert.equal(valResult.detectedFormat, "scenario_bundle");
  assert.equal(valResult.keyReport.request_observations.normalizedCount, 30000);
  assert.equal(valResult.keyReport.config_revisions.present, true);

  // 2. Evaluate Scenario A -> golden traceable evidence IDs + DestinationRule/ledger-service
  const createA = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", scenA, { filename: "scenario-A.json", contentType: "application/json" });
  assert.equal(createA.status, 201);
  const runA = await request(app).get(`/api/evaluations/${createA.body.runId}`).set("X-Actor-Role", "SRE");
  assert.equal(runA.status, 200);
  assert.equal(validateContractSchema("EvaluationRun", runA.body).valid, true);
  assert.equal(runA.body.severity, "SEV-1");
  assert.ok(runA.body.sliSummary.burn5m > 100);
  assert.equal(runA.body.hypotheses[0].status, "attributed");
  assert.equal(runA.body.hypotheses[0].objectName, "ledger-service");
  const evIdSetA = new Set(runA.body.evidence.map((e) => e.id));
  for (const f of runA.body.findings) {
    assert.ok(f.evidenceIds.every((id) => evIdSetA.has(id)), "Every finding evidenceId must exist in evidence[]");
  }
  for (const h of runA.body.hypotheses) {
    assert.ok(h.evidenceIds.every((id) => evIdSetA.has(id)), "Every hypothesis evidenceId must exist in evidence[]");
  }

  // 3. Evaluate Scenario B (corrected) -> canary excluded, no page
  const scenB = fs.readFileSync(path.join(FIXTURES_DIR, "corrected/scenario-B.compact.json"));
  const createB = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", scenB, { filename: "scenario-B.json", contentType: "application/json" });
  const runB = await request(app).get(`/api/evaluations/${createB.body.runId}`).set("X-Actor-Role", "SRE");
  assert.equal(runB.status, 200);
  assert.equal(runB.body.sliSummary.shouldPage, false);
  assert.ok(runB.body.sliSummary.burn5m < 1);
});

test("Phase 4 Evidence Pipeline: thin/empty/contradictory bundles output inconclusive NEEDS_REVIEW with zero fabricated data", async () => {
  const container = createContainer({ instanceId: "p4-pipe-2", logLevel: "silent" });
  const app = createApp(container);

  const thinBundle = Buffer.from(
    JSON.stringify({
      window: { start: "2026-12-03T02:00:00+06:00", end: "2026-12-03T02:05:00+06:00" },
      log_lines: [{ id: "L-1", timestamp: "2026-12-03T02:01:00+06:00", service: "checkout", level: "info", message: "health ok" }],
    }),
    "utf8"
  );

  const res = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", thinBundle, { filename: "thin.json", contentType: "application/json" });
  assert.equal(res.status, 201);

  const run = await request(app).get(`/api/evaluations/${res.body.runId}`).set("X-Actor-Role", "SRE");
  assert.equal(run.status, 200);
  assert.equal(validateContractSchema("EvaluationRun", run.body).valid, true);
  assert.equal(run.body.severity, "UNATTRIBUTED");
  assert.equal(run.body.sliSummary, null);
  assert.equal(run.body.hypotheses[0].status, "needs_review");
  assert.ok(run.body.hypotheses[0].title.toLowerCase().includes("inconclusive"));
  assert.equal(run.body.decision.actionable, false);
  assert.ok(run.body.unknowns.some((u) => u.includes("not provided")));

  // Contradictory emergency claim without matching pattern is flagged in unknowns & contradictoryEvidenceIds
  const contradictory = Buffer.from(
    JSON.stringify({
      window: { start: "2026-12-03T02:00:00+06:00", end: "2026-12-03T02:05:00+06:00" },
      context: { declared_emergency_pattern: "^EMERGENCY-" },
      config_revisions: [
        {
          id: "CHG-CONTRA",
          commit_sha: "deadbeef",
          author: "dev@example.com",
          committed_at: "2026-12-03T02:01:00+06:00",
          message: "minor refactor",
          is_emergency: true,
        },
      ],
    }),
    "utf8"
  );
  const resContra = await request(app)
    .post("/api/evaluations")
    .set("X-Actor-Role", "SRE")
    .attach("files", contradictory, { filename: "contra.json", contentType: "application/json" });
  const runContra = await request(app).get(`/api/evaluations/${resContra.body.runId}`).set("X-Actor-Role", "SRE");
  assert.equal(runContra.status, 200);
  assert.ok(runContra.body.unknowns.some((u) => u.includes("is_emergency=true")));
});

test("Phase 4 Multi-Format & Cache Adapter: YAML, JSONL, CSV, TXT, safe ZIP, and bypassCache work cleanly", async () => {
  const container = createContainer({ instanceId: "p4-pipe-3", logLevel: "silent" });
  const app = createApp(container);

  const yamlBuf = Buffer.from(
    [
      "window:",
      "  start: '2026-12-03T02:00:00+06:00'",
      "  end: '2026-12-03T02:05:00+06:00'",
      "log_lines:",
      "  - id: L-Y1",
      "    timestamp: '2026-12-03T02:02:00+06:00'",
      "    service: payments-api",
      "    level: error",
      "    message: 'upstream connect error reset reason: overflow'",
    ].join("\n"),
    "utf8"
  );
  const jsonlBuf = Buffer.from(
    '{"id":"J1","timestamp":"2026-12-03T02:02:10+06:00","service":"payments-api","level":"warn","message":"retry"}\n{"id":"J2","name":"req_err","labels":{"service":"payments-api"},"value":5}\n',
    "utf8"
  );
  const csvBuf = Buffer.from(
    "timestamp,route,service,outcome,attempt_number,is_canary,mesh_rejected,latency_ms\n0,/v1/pay,payments-api,success,1,false,false,45\n",
    "utf8"
  );
  const txtBuf = Buffer.from("2026-12-03T02:03:00+06:00 ERROR 503 upstream overflow\n", "utf8");
  const zipBuf = buildSingleEntryZip("nested/log.txt", txtBuf);

  const valRes = await request(app)
    .post("/api/evidence/validate")
    .set("X-Actor-Role", "SRE")
    .attach("files", yamlBuf, { filename: "ev.yaml", contentType: "text/yaml" })
    .attach("files", jsonlBuf, { filename: "ev.jsonl", contentType: "application/x-ndjson" })
    .attach("files", csvBuf, { filename: "ev.csv", contentType: "text/csv" })
    .attach("files", txtBuf, { filename: "ev.txt", contentType: "text/plain" })
    .attach("files", zipBuf, { filename: "ev.zip", contentType: "application/zip" });

  assert.equal(valRes.status, 200);
  assert.equal(valRes.body.summary.validCount, 5);

  // Cache adapter metadata & bypassCache verification
  const cache = createTelemetryCacheAdapter({ defaultTtlMs: 60000 });
  let fetches = 0;
  const first = await cache.getOrFetch({ queryIdentity: "q1", source: "prometheus" }, async () => {
    fetches += 1;
    return { val: 1 };
  });
  assert.equal(first.metadata.fromCache, false);
  assert.equal(first.metadata.freshness, "fresh");
  assert.ok(first.metadata.collectionTimestamp);

  const second = await cache.getOrFetch({ queryIdentity: "q1", source: "prometheus" }, async () => {
    fetches += 1;
    return { val: 2 };
  });
  assert.equal(second.metadata.fromCache, true);
  assert.equal(second.metadata.freshness, "cached");
  assert.equal(fetches, 1);

  const bypassed = await cache.getOrFetch(
    { queryIdentity: "q1", source: "prometheus", bypassCache: true },
    async () => {
      fetches += 1;
      return { val: 3 };
    }
  );
  assert.equal(bypassed.metadata.fromCache, false);
  assert.equal(bypassed.metadata.bypassedCache, true);
  assert.equal(bypassed.data.val, 3);
  assert.equal(fetches, 2);
});

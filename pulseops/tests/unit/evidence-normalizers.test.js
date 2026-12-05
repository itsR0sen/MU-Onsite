import test from "node:test";
import assert from "node:assert/strict";
import { normalizeWindowKey } from "../../core/evidence/normalizers/window.js";
import { normalizeContextKey } from "../../core/evidence/normalizers/context.js";
import { normalizeRequestsKey } from "../../core/evidence/normalizers/requests.js";
import { normalizeMetricsKey } from "../../core/evidence/normalizers/metrics.js";
import { normalizeLogsKey } from "../../core/evidence/normalizers/logs.js";
import { normalizeTracesKey } from "../../core/evidence/normalizers/traces.js";
import { normalizeChangesKey } from "../../core/evidence/normalizers/changes.js";
import { normalizeErrataKey } from "../../core/evidence/errata.js";
import { normalizeScenarioBundle } from "../../core/evidence/normalizers/bundle.js";
import { validateAndNormalizeArtifacts } from "../../core/evidence/validate.js";

test("§5A Window & Request Observations: zips columns, rejects mismatched rows with index, derives REQ-00001, converts +06:00 to UTC", () => {
  const win = normalizeWindowKey(
    { start: "2026-12-03T02:00:00+06:00", end: "2026-12-03T02:05:00+06:00", requests_per_second: 100 },
    { evaluationId: "EV-1", sourceFileId: "F-1" }
  );
  assert.equal(win.normalizedCount, 1);
  assert.equal(win.window.startUtc, "2026-12-02T20:00:00.000Z");
  assert.equal(win.window.endUtc, "2026-12-02T20:05:00.000Z");

  // Bad window (end <= start) rejected cleanly
  const badWin = normalizeWindowKey(
    { start: "2026-12-03T02:05:00+06:00", end: "2026-12-03T02:00:00+06:00" },
    { evaluationId: "EV-1", sourceFileId: "F-1" }
  );
  assert.equal(badWin.rejectedCount, 1);

  const reqs = normalizeRequestsKey(
    {
      columns: ["timestamp", "route", "service", "outcome", "custom_col"],
      rows: [
        [0, "/v1/pay", "payments-api", "success", "alpha"],
        [15, "/v1/pay", "payments-api"], // bad row length!
        [30, "/v1/pay", "payments-api", "error", "beta"],
      ],
    },
    {
      evaluationId: "EV-1",
      sourceFileId: "F-1",
      windowStartUtc: win.window.startUtc,
      windowStartOriginal: win.window.startOriginal,
    }
  );

  assert.equal(reqs.recordCount, 3);
  assert.equal(reqs.normalizedCount, 2);
  assert.equal(reqs.rejectedCount, 1);
  assert.ok(reqs.warnings.some((w) => w.includes("row 1")));
  assert.equal(reqs.observations[0].id, "REQ-00001");
  assert.equal(reqs.observations[0].timestamp, "2026-12-02T20:00:00.000Z");
  assert.equal(reqs.observations[0].custom_col, "alpha");
  assert.equal(reqs.observations[1].id, "REQ-00003");
  assert.equal(reqs.observations[1].timestamp, "2026-12-02T20:00:30.000Z");
});

test("§5A Metrics: keeps distinct label series separate and rejects invalid window or non-numeric values", () => {
  const met = normalizeMetricsKey(
    [
      {
        id: "M1",
        name: "http_requests_total",
        labels: { service: "payments-api", rollout: "stable" },
        window_start: "2026-12-03T02:00:00+06:00",
        window_end: "2026-12-03T02:05:00+06:00",
        value: 25758,
      },
      {
        id: "M2",
        name: "http_requests_total",
        labels: { service: "payments-api", rollout: "canary" },
        window_start: "2026-12-03T02:00:00+06:00",
        window_end: "2026-12-03T02:05:00+06:00",
        value: 4242,
      },
      {
        id: "M-BAD-VAL",
        name: "bad_metric",
        labels: {},
        window_start: "2026-12-03T02:00:00+06:00",
        window_end: "2026-12-03T02:05:00+06:00",
        value: "NaN",
      },
      {
        id: "M-BAD-WIN",
        name: "bad_win",
        labels: {},
        window_start: "2026-12-03T02:05:00+06:00",
        window_end: "2026-12-03T02:00:00+06:00",
        value: 1,
      },
    ],
    { evaluationId: "EV-1", sourceFileId: "F-1" }
  );

  assert.equal(met.normalizedCount, 2);
  assert.equal(met.rejectedCount, 2);
  assert.equal(met.metrics[0].labels.rollout, "stable");
  assert.equal(met.metrics[1].labels.rollout, "canary");
});

test("§5A Logs: handles valid JSON, invalid JSON, and oversized messages without failing the file", () => {
  const huge = "x".repeat(20000);
  const res = normalizeLogsKey(
    [
      {
        id: "L1",
        timestamp: "2026-12-03T02:04:01+06:00",
        service: "payments-api",
        level: "WARN",
        message: JSON.stringify({ response_flags: "UO", msg: "overflow" }),
        trace_id: "tr-1",
      },
      {
        id: "L2",
        timestamp: "2026-12-03T02:04:02+06:00",
        service: "payments-api",
        level: "ERROR",
        message: "{broken json",
        trace_id: "tr-missing",
      },
      {
        id: "L3",
        timestamp: "2026-12-03T02:04:03+06:00",
        service: "payments-api",
        level: "INFO",
        message: huge,
      },
    ],
    { evaluationId: "EV-1", sourceFileId: "F-1" }
  );

  assert.equal(res.normalizedCount, 3);
  assert.equal(res.rejectedCount, 0);
  assert.equal(res.logs[0].parsedMessage.response_flags, "UO");
  assert.equal(res.logs[0].timestamp, "2026-12-02T20:04:01.000Z");
  assert.equal(res.logs[1].parsedMessage, null);
  assert.equal(res.logs[1].message, "{broken json");
  assert.equal(res.logs[2].messageTruncated, true);
  assert.ok(res.warnings.length >= 2);
});

test("§5A Traces: detects orphan spans, cycles, and duplicate span_ids per trace", () => {
  const res = normalizeTracesKey(
    [
      { id: "S1", trace_id: "tr-1", span_id: "root", parent_span_id: null, service: "gateway-edge", span_kind: "SERVER", status_code: "OK", attributes: {} },
      { id: "S2", trace_id: "tr-1", span_id: "orphan", parent_span_id: "nonexistent", service: "payments-api", span_kind: "CLIENT", status_code: "ERROR", attributes: {} },
      { id: "S3", trace_id: "tr-2", span_id: "a", parent_span_id: "b", service: "payments-api", span_kind: "CLIENT", status_code: "ERROR", attributes: {} },
      { id: "S4", trace_id: "tr-2", span_id: "b", parent_span_id: "a", service: "ledger-service", span_kind: "SERVER", status_code: "ERROR", attributes: {} },
      { id: "S5", trace_id: "tr-1", span_id: "root", parent_span_id: null, service: "gateway-edge", span_kind: "SERVER", status_code: "OK", attributes: {} },
    ],
    { evaluationId: "EV-1", sourceFileId: "F-1" }
  );

  assert.equal(res.normalizedCount, 4);
  assert.equal(res.rejectedCount, 1); // duplicate span_id inside tr-1
  assert.deepEqual(res.orphanSpanIds, ["orphan"]);
  assert.ok(res.cycleSpanIds.includes("a"));
  assert.ok(res.cycleSpanIds.includes("b"));
});

test("§5A Context, Changes & Errata: preserves unknown context keys, distinguishes is_emergency claim vs pattern, and respects errata policy", () => {
  const ctx = normalizeContextKey(
    {
      services: [{ id: "payments-api" }],
      declared_emergency_pattern: "^EMERGENCY-",
      custom_scenario_fact: { pool_mode: "strict", threshold: 42 },
    },
    { evaluationId: "EV-1", sourceFileId: "F-1" }
  );
  assert.equal(ctx.context.unknownKeys.custom_scenario_fact.threshold, 42);

  const chg = normalizeChangesKey(
    [
      {
        id: "CHG-1",
        commit_sha: "abc123",
        author: "alice@example.com",
        committed_at: "2026-12-03T01:55:00+06:00",
        message: "hotfix: urgent tweak",
        is_emergency: true,
        extra_section10_field: "preserved",
      },
    ],
    { evaluationId: "EV-1", sourceFileId: "F-1", declaredEmergencyPattern: "^EMERGENCY-" }
  );
  assert.equal(chg.changes[0].committed_at, "2026-12-02T19:55:00.000Z");
  assert.equal(chg.changes[0].claimedIsEmergency, true);
  assert.equal(chg.changes[0].matchesDeclaredPattern, false);
  assert.equal(chg.changes[0].extra_section10_field, "preserved");

  const errApplied = normalizeErrataKey(
    { errata: "Section 17 correction applied", reading: "Part I" },
    { evaluationId: "EV-1", sourceFileId: "F-1", errataPolicy: "apply_errata" }
  );
  assert.equal(errApplied.errataPolicyUsed, "apply_errata");
  assert.equal(errApplied.records[0].attributes.readingApplied, "corrected_section_17");

  const errOrig = normalizeErrataKey(
    { errata: "Section 17 correction applied", reading: "Part I" },
    { evaluationId: "EV-1", sourceFileId: "F-1", errataPolicy: "use_original" }
  );
  assert.equal(errOrig.errataPolicyUsed, "use_original");
  assert.equal(errOrig.records[0].attributes.readingApplied, "part1_original");
});

test("§5A Bundle Cross-Key Checks & Missing Keys: reports unmatched trace_ids, unknown services, out-of-window logs, and 'not provided' keys", () => {
  const res = normalizeScenarioBundle(
    {
      window: { start: "2026-12-03T02:00:00+06:00", end: "2026-12-03T02:05:00+06:00" },
      context: { services: [{ id: "payments-api" }] },
      log_lines: [
        {
          id: "L1",
          timestamp: "2026-12-03T02:10:00+06:00", // outside window!
          service: "mystery-service", // not in context.services!
          level: "error",
          message: "timeout",
          trace_id: "tr-unmatched",
        },
      ],
      trace_spans: [
        { id: "S1", trace_id: "tr-present", span_id: "sp-1", parent_span_id: null, service: "payments-api", span_kind: "SERVER", status_code: "OK", attributes: {} },
      ],
    },
    { evaluationId: "EV-1", sourceFileId: "F-1" }
  );

  assert.equal(res.keyReport.metric_series.status, "not provided");
  assert.equal(res.keyReport.config_revisions.status, "not provided");
  assert.deepEqual(res.unmatchedTraceIds, ["tr-unmatched"]);
  assert.ok(res.warnings.some((w) => w.includes("mystery-service")));
  assert.ok(res.warnings.some((w) => w.includes("outside evaluation window")));

  // Malformed key does not abort valid keys
  const partialReport = validateAndNormalizeArtifacts([
    {
      id: "F-1",
      originalName: "partial.json",
      extension: ".json",
      sizeBytes: 500,
      parsedObj: {
        window: { start: "2026-12-03T02:00:00+06:00", end: "2026-12-03T02:05:00+06:00" },
        metric_series: "CORRUPT_NOT_AN_ARRAY",
        log_lines: [{ id: "L1", timestamp: "2026-12-03T02:01:00+06:00", service: "payments-api", level: "info", message: "ok" }],
      },
    },
  ]);
  assert.equal(partialReport.results["F-1"].isValidForSubmit, true);
  assert.equal(partialReport.results["F-1"].status, "Warning");
  assert.equal(partialReport.results["F-1"].keyReport.log_lines.normalizedCount, 1);
  assert.equal(partialReport.results["F-1"].keyReport.metric_series.rejectedCount, 1);
});

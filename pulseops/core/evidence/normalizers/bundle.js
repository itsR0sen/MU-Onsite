import { normalizeWindowKey } from "./window.js";
import { normalizeContextKey } from "./context.js";
import { normalizeRequestsKey } from "./requests.js";
import { normalizeMetricsKey } from "./metrics.js";
import { normalizeLogsKey } from "./logs.js";
import { normalizeTracesKey } from "./traces.js";
import { normalizeChangesKey } from "./changes.js";
import { parseUtcIso } from "./envelope.js";

/**
 * Normalize a JSON/YAML scenario bundle across all 7 primary keys (plus errata
 * handled by the caller) without letting one malformed key abort the others.
 * Performs §5A cross-key referential and temporal checks as non-fatal warnings.
 */
export function normalizeScenarioBundle(
  bundleObj,
  { evaluationId = "EVAL", sourceFileId = "file-1" } = {}
) {
  const warnings = [];
  const winRes = normalizeWindowKey(bundleObj.window, { evaluationId, sourceFileId });
  warnings.push(...winRes.warnings);

  const windowStartUtc = winRes.window?.startUtc ?? null;
  const windowEndUtc = winRes.window?.endUtc ?? null;
  const windowStartOriginal = winRes.window?.startOriginal ?? null;

  const ctxRes = normalizeContextKey(bundleObj.context, {
    evaluationId,
    sourceFileId,
    windowStartUtc,
  });
  warnings.push(...ctxRes.warnings);

  const reqRes = normalizeRequestsKey(bundleObj.request_observations, {
    evaluationId,
    sourceFileId,
    windowStartUtc,
    windowStartOriginal,
  });
  warnings.push(...reqRes.warnings);

  const metRes = normalizeMetricsKey(bundleObj.metric_series, {
    evaluationId,
    sourceFileId,
    rawCounters: bundleObj.counters,
  });
  warnings.push(...metRes.warnings);

  const logRes = normalizeLogsKey(bundleObj.log_lines, {
    evaluationId,
    sourceFileId,
  });
  warnings.push(...logRes.warnings);

  const trcRes = normalizeTracesKey(bundleObj.trace_spans, {
    evaluationId,
    sourceFileId,
  });
  warnings.push(...trcRes.warnings);

  const chgInput = bundleObj.config_revisions ?? bundleObj.change_events;
  const chgRes = normalizeChangesKey(chgInput, {
    evaluationId,
    sourceFileId,
    declaredEmergencyPattern: ctxRes.context?.declared_emergency_pattern ?? null,
  });
  warnings.push(...chgRes.warnings);

  // §5A Cross-key checks (warnings only, never fail normalization)
  const crossKeyWarnings = [];

  // 1. Log trace_ids should match a trace_span trace_id when trace_spans are present
  const spanTraceIds = new Set(trcRes.traces.map((t) => t.trace_id).filter(Boolean));
  const unmatchedTraceIds = new Set();
  if (logRes.logs.length > 0 && trcRes.traces.length > 0) {
    for (const l of logRes.logs) {
      if (l.trace_id && !spanTraceIds.has(l.trace_id)) {
        unmatchedTraceIds.add(l.trace_id);
      }
    }
    if (unmatchedTraceIds.size > 0) {
      crossKeyWarnings.push(
        `Unmatched log trace_id(s) not present in trace_spans: ${[...unmatchedTraceIds].join(", ")}`
      );
    }
  }

  // 2. Services named in logs, spans, and metrics should appear in context.services
  if (ctxRes.knownServices.size > 0) {
    const unknownServices = new Set();
    for (const l of logRes.logs) {
      if (l.service && !ctxRes.knownServices.has(l.service)) unknownServices.add(l.service);
    }
    for (const t of trcRes.traces) {
      if (t.service && !ctxRes.knownServices.has(t.service)) unknownServices.add(t.service);
    }
    for (const m of metRes.metrics) {
      const svc = m.labels?.service || m.labels?.destination_service;
      if (svc && !ctxRes.knownServices.has(svc)) unknownServices.add(svc);
    }
    if (unknownServices.size > 0) {
      crossKeyWarnings.push(
        `Service(s) not listed in context.services: ${[...unknownServices].join(", ")}`
      );
    }
  }

  // 3. Temporal check against window.start .. window.end
  if (windowStartUtc && windowEndUtc) {
    const startMs = Date.parse(windowStartUtc);
    const endMs = Date.parse(windowEndUtc);
    let outOfWindowLogs = 0;
    for (const l of logRes.logs) {
      const utc = parseUtcIso(l.timestamp);
      if (utc) {
        const ms = Date.parse(utc);
        if (ms < startMs || ms > endMs) outOfWindowLogs += 1;
      }
    }
    if (outOfWindowLogs > 0) {
      crossKeyWarnings.push(`${outOfWindowLogs} log record(s) fall outside evaluation window.`);
    }
  }

  warnings.push(...crossKeyWarnings);

  const keyReport = {
    window: {
      present: winRes.present,
      status: winRes.present ? "present" : "not provided",
      recordCount: winRes.recordCount,
      normalizedCount: winRes.normalizedCount,
      rejectedCount: winRes.rejectedCount,
      warnings: winRes.warnings,
    },
    context: {
      present: ctxRes.present,
      status: ctxRes.present ? "present" : "not provided",
      recordCount: ctxRes.recordCount,
      normalizedCount: ctxRes.normalizedCount,
      rejectedCount: ctxRes.rejectedCount,
      warnings: ctxRes.warnings,
    },
    request_observations: {
      present: reqRes.present,
      status: reqRes.present ? "present" : "not provided",
      recordCount: reqRes.recordCount,
      normalizedCount: reqRes.normalizedCount,
      rejectedCount: reqRes.rejectedCount,
      warnings: reqRes.warnings,
    },
    metric_series: {
      present: metRes.present,
      status: metRes.present ? "present" : "not provided",
      recordCount: metRes.recordCount,
      normalizedCount: metRes.normalizedCount,
      rejectedCount: metRes.rejectedCount,
      warnings: metRes.warnings,
    },
    log_lines: {
      present: logRes.present,
      status: logRes.present ? "present" : "not provided",
      recordCount: logRes.recordCount,
      normalizedCount: logRes.normalizedCount,
      rejectedCount: logRes.rejectedCount,
      warnings: logRes.warnings,
    },
    trace_spans: {
      present: trcRes.present,
      status: trcRes.present ? "present" : "not provided",
      recordCount: trcRes.recordCount,
      normalizedCount: trcRes.normalizedCount,
      rejectedCount: trcRes.rejectedCount,
      warnings: trcRes.warnings,
    },
    config_revisions: {
      present: chgRes.present,
      status: chgRes.present ? "present" : "not provided",
      recordCount: chgRes.recordCount,
      normalizedCount: chgRes.normalizedCount,
      rejectedCount: chgRes.rejectedCount,
      warnings: chgRes.warnings,
    },
  };

  const envelopes = [
    ...winRes.records,
    ...ctxRes.records,
    ...reqRes.records,
    ...metRes.records,
    ...logRes.records,
    ...trcRes.records,
    ...chgRes.records,
  ];

  return {
    window: winRes.window,
    context: ctxRes.context,
    observations: reqRes.observations,
    metrics: metRes.metrics,
    counters: metRes.counters,
    logs: logRes.logs,
    traces: trcRes.traces,
    orphanSpanIds: trcRes.orphanSpanIds,
    cycleSpanIds: trcRes.cycleSpanIds,
    traceTrees: trcRes.traceTrees,
    changes: chgRes.changes,
    unmatchedTraceIds: [...unmatchedTraceIds],
    keyReport,
    envelopes,
    warnings,
  };
}

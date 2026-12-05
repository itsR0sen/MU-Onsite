import { createEvidenceEnvelope, parseUtcIso } from "./envelope.js";

/**
 * Normalize `trace_spans`: validate per-trace `span_id` uniqueness, build
 * parent/child trees, and detect orphan spans and parent-child cycles.
 */
export function normalizeTracesKey(rawTraces, { evaluationId, sourceFileId } = {}) {
  const warnings = [];
  if (rawTraces === undefined || rawTraces === null) {
    return {
      present: false,
      recordCount: 0,
      normalizedCount: 0,
      rejectedCount: 0,
      warnings,
      traces: [],
      orphanSpanIds: [],
      cycleSpanIds: [],
      traceTrees: {},
      records: [],
    };
  }

  if (!Array.isArray(rawTraces)) {
    return {
      present: true,
      recordCount: 1,
      normalizedCount: 0,
      rejectedCount: 1,
      warnings: ["trace_spans must be an array."],
      traces: [],
      orphanSpanIds: [],
      cycleSpanIds: [],
      traceTrees: {},
      records: [],
    };
  }

  const traces = [];
  const records = [];
  const seenIds = new Set();
  const spansByTrace = new Map();
  let rejectedCount = 0;

  for (let i = 0; i < rawTraces.length; i += 1) {
    const sp = rawTraces[i];
    if (!sp || typeof sp !== "object" || !sp.trace_id || !sp.span_id) {
      rejectedCount += 1;
      warnings.push(`trace_spans[${i}] missing trace_id or span_id; rejected.`);
      continue;
    }

    const id = String(sp.id || `SPN-${String(i + 1).padStart(4, "0")}`);
    if (seenIds.has(id)) {
      warnings.push(`Duplicate trace_spans id "${id}" at index ${i}; kept first.`);
      continue;
    }
    seenIds.add(id);

    const traceId = String(sp.trace_id);
    const spanId = String(sp.span_id);
    if (!spansByTrace.has(traceId)) spansByTrace.set(traceId, new Map());
    const traceMap = spansByTrace.get(traceId);
    if (traceMap.has(spanId)) {
      rejectedCount += 1;
      warnings.push(`Duplicate span_id "${spanId}" inside trace "${traceId}"; rejected duplicate.`);
      continue;
    }

    const tsOrig = sp.start_time ?? sp.timestamp ?? null;
    const tsUtc = parseUtcIso(tsOrig);
    const norm = {
      ...sp,
      id,
      trace_id: traceId,
      span_id: spanId,
      parent_span_id: sp.parent_span_id ? String(sp.parent_span_id) : null,
      service: sp.service ? String(sp.service) : null,
      span_kind: String(sp.span_kind || "INTERNAL"),
      status_code: String(sp.status_code || "OK"),
      attributes: sp.attributes && typeof sp.attributes === "object" ? { ...sp.attributes } : {},
      timestamp: tsUtc,
    };

    traceMap.set(spanId, norm);
    traces.push(norm);
    records.push(
      createEvidenceEnvelope({
        evidenceId: `${evaluationId}-${id}`,
        evaluationId,
        sourceFileId,
        sourcePath: `/trace_spans/${i}`,
        kind: "trace_span",
        timestamp: tsUtc,
        originalTimestamp: tsOrig,
        service: norm.service,
        attributes: norm,
        raw: sp,
      })
    );
  }

  // Build parent/child trees and detect orphan spans and cycles per trace
  const orphanSpanIds = [];
  const cycleSpanIds = [];
  const traceTrees = {};

  for (const [traceId, spanMap] of spansByTrace.entries()) {
    const childrenByParent = {};
    const roots = [];

    for (const sp of spanMap.values()) {
      if (!sp.parent_span_id) {
        roots.push(sp.span_id);
      } else if (!spanMap.has(sp.parent_span_id)) {
        orphanSpanIds.push(sp.span_id);
        roots.push(sp.span_id);
        warnings.push(
          `Orphan span "${sp.span_id}" in trace "${traceId}": parent_span_id "${sp.parent_span_id}" not found.`
        );
      } else {
        if (!childrenByParent[sp.parent_span_id]) childrenByParent[sp.parent_span_id] = [];
        childrenByParent[sp.parent_span_id].push(sp.span_id);
      }

      // Cycle detection walking upward via parent_span_id
      const visited = new Set([sp.span_id]);
      let curParent = sp.parent_span_id;
      while (curParent && spanMap.has(curParent)) {
        if (visited.has(curParent)) {
          cycleSpanIds.push(sp.span_id);
          warnings.push(`Cycle detected in trace "${traceId}" involving span "${sp.span_id}".`);
          break;
        }
        visited.add(curParent);
        curParent = spanMap.get(curParent)?.parent_span_id || null;
      }
    }

    traceTrees[traceId] = { roots, childrenByParent };
  }

  return {
    present: true,
    recordCount: rawTraces.length,
    normalizedCount: traces.length,
    rejectedCount,
    warnings,
    traces,
    orphanSpanIds,
    cycleSpanIds,
    traceTrees,
    records,
  };
}

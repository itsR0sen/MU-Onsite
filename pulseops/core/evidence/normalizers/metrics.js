import { createEvidenceEnvelope, parseUtcIso } from "./envelope.js";

/**
 * Normalize `metric_series` (and 72h `counters`) preserving distinct label sets.
 */
export function normalizeMetricsKey(rawMetrics, { evaluationId, sourceFileId, rawCounters = null } = {}) {
  const warnings = [];
  const hasMetrics = rawMetrics !== undefined && rawMetrics !== null;
  const hasCounters = Array.isArray(rawCounters) && rawCounters.length > 0;

  if (!hasMetrics && !hasCounters) {
    return {
      present: false,
      recordCount: 0,
      normalizedCount: 0,
      rejectedCount: 0,
      warnings,
      metrics: [],
      counters: [],
      records: [],
    };
  }

  const metrics = [];
  const records = [];
  const seenIds = new Set();
  let rejectedCount = 0;
  let totalCount = 0;

  if (hasMetrics) {
    if (!Array.isArray(rawMetrics)) {
      rejectedCount += 1;
      totalCount += 1;
      warnings.push("metric_series must be an array.");
    } else {
      totalCount += rawMetrics.length;
      for (let i = 0; i < rawMetrics.length; i += 1) {
        const m = rawMetrics[i];
        if (!m || typeof m !== "object" || !m.name) {
          rejectedCount += 1;
          warnings.push(`metric_series[${i}] missing required metric name; rejected.`);
          continue;
        }
        const id = String(m.id || `MET-${String(i + 1).padStart(4, "0")}`);
        if (seenIds.has(id)) {
          warnings.push(`Duplicate metric_series id "${id}" at index ${i}; kept first.`);
          continue;
        }
        seenIds.add(id);

        const wsOrig = m.window_start ?? null;
        const weOrig = m.window_end ?? null;
        const wsUtc = parseUtcIso(wsOrig);
        const weUtc = parseUtcIso(weOrig);
        if (wsUtc && weUtc && Date.parse(wsUtc) > Date.parse(weUtc)) {
          rejectedCount += 1;
          warnings.push(`metric_series[${i}] (${id}) has window_start > window_end; rejected.`);
          continue;
        }

        if (typeof m.value !== "number" || !Number.isFinite(m.value)) {
          rejectedCount += 1;
          warnings.push(`metric_series[${i}] (${id}) has non-numeric value; rejected.`);
          continue;
        }

        const labels = m.labels && typeof m.labels === "object" && !Array.isArray(m.labels) ? m.labels : {};
        const norm = {
          ...m,
          id,
          name: String(m.name),
          labels,
          window_start: wsUtc || wsOrig,
          window_end: weUtc || weOrig,
          value: m.value,
        };
        metrics.push(norm);
        records.push(
          createEvidenceEnvelope({
            evidenceId: `${evaluationId}-${id}`,
            evaluationId,
            sourceFileId,
            sourcePath: `/metric_series/${i}`,
            kind: "metric",
            timestamp: weUtc || wsUtc,
            originalTimestamp: weOrig || wsOrig,
            service: labels.service || labels.destination_service || null,
            attributes: norm,
            raw: m,
          })
        );
      }
    }
  }

  const counters = hasCounters ? rawCounters : [];
  if (hasCounters) {
    totalCount += counters.length;
    counters.forEach((c, idx) => {
      const id = String(c.id || `CNT-${String(idx + 1).padStart(4, "0")}`);
      records.push(
        createEvidenceEnvelope({
          evidenceId: `${evaluationId}-${id}`,
          evaluationId,
          sourceFileId,
          sourcePath: `/counters/${idx}`,
          kind: "metric",
          timestamp: null,
          originalTimestamp: null,
          service: c.labels?.service || null,
          attributes: {
            id,
            name: c.name || "counter_series",
            labels: c.labels || {},
            pointCount: Array.isArray(c.values) ? c.values.length : 0,
          },
          raw: { id, name: c.name, labels: c.labels },
        })
      );
    });
  }

  return {
    present: true,
    recordCount: totalCount,
    normalizedCount: metrics.length + counters.length,
    rejectedCount,
    warnings,
    metrics,
    counters,
    records,
  };
}

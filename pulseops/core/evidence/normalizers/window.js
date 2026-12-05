import { createEvidenceEnvelope, parseUtcIso } from "./envelope.js";

/**
 * Normalize `window` metadata (`start`, `end`, `requests_per_second`, etc.).
 */
export function normalizeWindowKey(rawWindow, { evaluationId, sourceFileId } = {}) {
  const warnings = [];
  if (rawWindow === undefined || rawWindow === null) {
    return {
      present: false,
      recordCount: 0,
      normalizedCount: 0,
      rejectedCount: 0,
      warnings,
      window: null,
      records: [],
    };
  }

  if (typeof rawWindow !== "object" || Array.isArray(rawWindow)) {
    return {
      present: true,
      recordCount: 1,
      normalizedCount: 0,
      rejectedCount: 1,
      warnings: ["window must be an object with start and end timestamps."],
      window: null,
      records: [],
    };
  }

  const startOriginal = rawWindow.start ?? null;
  const endOriginal = rawWindow.end ?? null;
  const startUtc = parseUtcIso(startOriginal);
  const endUtc = parseUtcIso(endOriginal);

  if (!startUtc || !endUtc) {
    warnings.push("window.start or window.end is missing or unparseable.");
    return {
      present: true,
      recordCount: 1,
      normalizedCount: 0,
      rejectedCount: 1,
      warnings,
      window: null,
      records: [],
    };
  }

  if (Date.parse(endUtc) <= Date.parse(startUtc)) {
    warnings.push(`window.end (${endOriginal}) must be strictly after window.start (${startOriginal}).`);
    return {
      present: true,
      recordCount: 1,
      normalizedCount: 0,
      rejectedCount: 1,
      warnings,
      window: null,
      records: [],
    };
  }

  const normalizedWindow = {
    startUtc,
    endUtc,
    startOriginal: String(startOriginal),
    endOriginal: String(endOriginal),
    requestsPerSecond:
      typeof rawWindow.requests_per_second === "number" ? rawWindow.requests_per_second : null,
    stepSeconds: typeof rawWindow.step_seconds === "number" ? rawWindow.step_seconds : null,
    points: typeof rawWindow.points === "number" ? rawWindow.points : null,
  };

  const env = createEvidenceEnvelope({
    evidenceId: `${evaluationId}-EV-WIN-01`,
    evaluationId,
    sourceFileId,
    sourcePath: "/window",
    kind: "context",
    timestamp: startUtc,
    originalTimestamp: startOriginal,
    service: null,
    attributes: normalizedWindow,
    raw: rawWindow,
  });

  return {
    present: true,
    recordCount: 1,
    normalizedCount: 1,
    rejectedCount: 0,
    warnings,
    window: normalizedWindow,
    records: [env],
  };
}

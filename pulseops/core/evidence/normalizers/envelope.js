export const NORMALIZER_VERSION = "1.0.0";

export const DEFAULT_LIMITS = Object.freeze({
  maxRecordsPerKey: 100000,
  maxLogMessageBytes: 16384,
  maxJsonDepth: 32,
});

/**
 * Parse a timestamp into UTC ISO-8601, preserving null/empty safely.
 */
export function parseUtcIso(ts) {
  if (ts === null || ts === undefined || ts === "") return null;
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

/**
 * Create a canonical §5A Normalized Evidence Envelope record.
 */
export function createEvidenceEnvelope({
  evidenceId,
  evaluationId = "EVAL",
  sourceFileId = null,
  sourcePath = "",
  kind,
  timestamp = null,
  originalTimestamp = null,
  service = null,
  attributes = {},
  raw = null,
}) {
  return {
    evidenceId: String(evidenceId),
    evaluationId: String(evaluationId),
    sourceFileId: sourceFileId ? String(sourceFileId) : null,
    sourcePath: String(sourcePath || ""),
    kind: String(kind),
    timestamp: timestamp ? parseUtcIso(timestamp) : null,
    originalTimestamp:
      originalTimestamp !== undefined && originalTimestamp !== null
        ? String(originalTimestamp)
        : null,
    service: service ? String(service) : null,
    attributes: attributes && typeof attributes === "object" ? attributes : {},
    raw: raw ?? null,
  };
}

export function mapKindToUiCategory(kind) {
  switch (kind) {
    case "metric":
    case "request":
    case "erratum":
      return "metrics";
    case "trace_span":
      return "traces";
    case "change":
      return "changes";
    case "log":
    case "context":
    default:
      return "logs";
  }
}

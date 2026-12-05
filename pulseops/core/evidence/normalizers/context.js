import { createEvidenceEnvelope } from "./envelope.js";

const KNOWN_CONTEXT_KEYS = new Set([
  "services",
  "edge_path",
  "declared_emergency_pattern",
  "active_canary_routes",
  "controllers",
  "sync_windows",
  "pods",
  "retry_policy",
  "remediation_attempt",
]);

/**
 * Normalize `context` while preserving all unknown scenario fact keys verbatim.
 */
export function normalizeContextKey(rawContext, { evaluationId, sourceFileId, windowStartUtc = null } = {}) {
  const warnings = [];
  if (rawContext === undefined || rawContext === null) {
    return {
      present: false,
      recordCount: 0,
      normalizedCount: 0,
      rejectedCount: 0,
      warnings,
      context: {},
      knownServices: new Set(),
      records: [],
    };
  }

  if (typeof rawContext !== "object" || Array.isArray(rawContext)) {
    return {
      present: true,
      recordCount: 1,
      normalizedCount: 0,
      rejectedCount: 1,
      warnings: ["context must be a plain object."],
      context: {},
      knownServices: new Set(),
      records: [],
    };
  }

  const unknownKeys = {};
  for (const [k, v] of Object.entries(rawContext)) {
    if (!KNOWN_CONTEXT_KEYS.has(k)) {
      unknownKeys[k] = v;
    }
  }

  const services = Array.isArray(rawContext.services) ? rawContext.services : [];
  const knownServices = new Set(
    services
      .map((s) => (typeof s === "string" ? s : s?.id || s?.name))
      .filter(Boolean)
  );

  const normalizedContext = {
    ...rawContext,
    services,
    edge_path: Array.isArray(rawContext.edge_path) ? rawContext.edge_path : [],
    declared_emergency_pattern: rawContext.declared_emergency_pattern ?? null,
    active_canary_routes: rawContext.active_canary_routes ?? [],
    controllers: rawContext.controllers ?? [],
    pods: rawContext.pods ?? {},
    retry_policy: rawContext.retry_policy ?? null,
    remediation_attempt: rawContext.remediation_attempt ?? null,
    unknownKeys,
  };

  const env = createEvidenceEnvelope({
    evidenceId: `${evaluationId}-EV-CTX-01`,
    evaluationId,
    sourceFileId,
    sourcePath: "/context",
    kind: "context",
    timestamp: windowStartUtc,
    originalTimestamp: null,
    service: null,
    attributes: normalizedContext,
    raw: rawContext,
  });

  return {
    present: true,
    recordCount: 1,
    normalizedCount: 1,
    rejectedCount: 0,
    warnings,
    context: normalizedContext,
    knownServices,
    records: [env],
  };
}

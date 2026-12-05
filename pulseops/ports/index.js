/**
 * Hexagonal Port Contracts (9 Driven Ports + 1 Driving Port).
 * Concrete adapters in `adapters/` must satisfy these contracts and
 * are verified at startup / test time via `assertPortContract`.
 */

// Required method signatures for every driven and driving hexagonal port
export const PORT_METHODS = Object.freeze({
  MetricsQuery: ["queryRange", "listSeries"],
  LogQuery: ["queryLogs"],
  TraceQuery: ["getTrace", "searchTraces"],
  ChangeEventPort: ["listChanges"],
  ReasoningPort: ["classifyAndExplain"],
  RemediationPort: ["dryRun", "execute", "compensate"],
  NotificationPort: ["notify"],
  AuditStore: ["appendEvent", "getHistory"],
  EvidenceStorage: ["putArtifact", "getArtifact", "deleteArtifacts"],
  Clock: ["nowUtc"],
  IncidentCommand: [
    "replayScenario",
    "getIncident",
    "listIncidents",
    "submitAttribution",
    "approvePlan",
    "executeAction",
    "verifyRecovery",
    "closeIncident",
  ],
  EvaluationCommand: [
    "createEvaluation",
    "listEvaluations",
    "getEvaluation",
    "getEvaluationProgress",
    "validateEvidence",
    "submitApproval",
    "executeAction",
    "verifyRecovery",
    "closeEvaluation",
  ],
});

/**
 * Validate that a concrete adapter implements every method of a named port.
 * @param {keyof typeof PORT_METHODS} portName
 * @param {object} adapter
 * @returns {object}
 */
export function assertPortContract(portName, adapter) {
  const required = PORT_METHODS[portName];
  if (!required) {
    throw new Error(`Unknown port contract: ${portName}`);
  }
  if (!adapter || typeof adapter !== "object") {
    throw new Error(`Adapter for ${portName} must be an object`);
  }
  for (const method of required) {
    if (typeof adapter[method] !== "function") {
      throw new Error(`Adapter missing required method ${portName}.${method}()`);
    }
  }
  return adapter;
}

/**
 * Deterministic replay clock pinned to a UTC ISO-8601 timestamp.
 * @param {string} isoTimestamp
 */
export function createReplayClock(isoTimestamp) {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid replay clock timestamp: ${isoTimestamp}`);
  }
  const fixedUtc = parsed.toISOString();
  return {
    nowUtc() {
      return fixedUtc;
    },
  };
}

/**
 * Live system clock always emitting UTC ISO-8601 strings.
 */
export function createSystemClock() {
  return {
    nowUtc() {
      return new Date().toISOString();
    },
  };
}


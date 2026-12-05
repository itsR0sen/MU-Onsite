/**
 * Pure Domain Configuration & Time Helpers (zero external imports).
 */

// Default service catalog marking edge-path inclusion and SLI measurement point
export const DEFAULT_SERVICES = Object.freeze([
  { name: "gateway-edge", team: "edge-platform", on_edge_path: true, measured_sli: true, role: "Edge ingress (SLI measured here)" },
  { name: "payments-api", team: "payments-core", on_edge_path: true, measured_sli: false, role: "Checkout & payout orchestrator" },
  { name: "ledger-service", team: "ledger-core", on_edge_path: true, measured_sli: false, role: "Double-entry ledger upstream" },
  { name: "kyc-service", team: "risk-identity", on_edge_path: true, measured_sli: false, role: "Identity & AML verification" },
  { name: "fx-rates-service", team: "treasury-fx", on_edge_path: true, measured_sli: false, role: "Live FX quote service" },
  { name: "settlement-service", team: "settlement-batch", on_edge_path: false, measured_sli: false, role: "Async EOD batch (off user path)" },
  { name: "notification-service", team: "comms-platform", on_edge_path: false, measured_sli: false, role: "Async SMS/Email alerts (off user path)" },
  { name: "fx-rates-cache", team: "treasury-fx", on_edge_path: false, measured_sli: false, role: "Background cache warmer (lookalike off-path)" },
]);

// Directed service dependency graph used for edge-path blast radius traversal
export const DEFAULT_DEPENDENCY_GRAPH = Object.freeze({
  "gateway-edge": ["payments-api"],
  "payments-api": ["ledger-service", "kyc-service", "fx-rates-service"],
  "ledger-service": ["ledger-db"],
  "kyc-service": [],
  "fx-rates-service": [],
  "settlement-service": [],
  "notification-service": [],
  "fx-rates-cache": [],
});

// Default SLO objective, exclusion filters, 4-tier burn ladder, and safety policies
export const DEFAULT_SLO_CONFIG = Object.freeze({
  service: "payments-api",
  edgePath: true,
  measuredAt: "gateway-edge",
  objective: 0.999,
  windowDays: 30,
  budgetingMethod: "occurrences",
  minTrafficForAlert: 100,
  latencyThresholdMs: 300,
  latencyBreachShare: 0.15,
  exclusions: [
    { id: "canary-route", enabled: true, match: { is_canary: true } },
    { id: "mesh-local-rate-limit", enabled: true, match: { mesh_rejected: true } },
    { id: "retried-attempt", enabled: true, match: { attempt_number_gt: 1 } },
  ],
  burnRateLadder: [
    { tier: 1, long: "1h", short: "5m", longMinutes: 60, shortMinutes: 5, factor: 14.4, action: "page" },
    { tier: 2, long: "6h", short: "30m", longMinutes: 360, shortMinutes: 30, factor: 6, action: "page" },
    { tier: 3, long: "1d", short: "2h", longMinutes: 1440, shortMinutes: 120, factor: 3, action: "page" },
    { tier: 4, long: "3d", short: "6h", longMinutes: 4320, shortMinutes: 360, factor: 1, action: "page" },
  ],
  safety: {
    humanChangeHoldMinutes: 30,
    emergencyPattern: "^EMERGENCY-",
    selfHealControllers: [
      { name: "argocd", path: "infra/mesh", self_heal: true },
    ],
  },
  errataPolicy: "apply_errata",
  holdWindowSeconds: 600,
  requireHumanClosure: true,
  timezone: {
    store: "UTC",
    display: "+06:00",
  },
});

// Default bounded agent settings: reasoning adapter, autonomy tiers, tools, and budgets
export const DEFAULT_AGENT_CONFIG = Object.freeze({
  reasoning: {
    adapter: "rules",
    llm: { provider: "ollama", model: "CHANGE_ME", endpoint: "http://localhost:11434", timeoutSeconds: 30 },
  },
  autonomy: {
    default: "L1",
    perAction: {
      retry_with_backoff: "L3",
      refresh: "L3",
      circuit_break_single_route: "L3",
      open_revert_pr: "L1",
      roll_back: "L2",
      quarantine: "L2",
      load_shed_retry_budget: "L2",
    },
    killSwitch: false,
  },
  tools: {
    read: ["query_metrics", "query_logs", "get_trace", "list_changes", "get_revision"],
    propose: ["propose_attribution", "propose_plan", "ask_operator"],
    write: ["open_revert_pr", "apply_simulated_action"],
  },
  budgets: {
    maxAgentSteps: 12,
    maxToolCalls: 30,
    maxTokens: 60000,
    maxWallClockSeconds: 300,
    maxIdenticalPlans: 2,
    maxActionsPerHour: 3,
  },
  approvals: {
    timeoutMinutes: 10,
    onTimeout: "escalate",
  },
});

/**
 * Normalize raw YAML/JSON SLO config into canonical domain shape without mutating input.
 * @param {object} rawConfig
 */
export function normalizeSloConfig(rawConfig = {}) {
  if (!rawConfig || typeof rawConfig !== "object") {
    return structuredCloneSafe(DEFAULT_SLO_CONFIG);
  }
  const svcBlock = rawConfig.services?.["payments-api"] || {};
  const objective = Number(
    rawConfig.objective ?? svcBlock.objective ?? DEFAULT_SLO_CONFIG.objective
  );
  const windowDays = Number(
    rawConfig.windowDays ?? rawConfig.window_days ?? svcBlock.window_days ?? DEFAULT_SLO_CONFIG.windowDays
  );
  const budgetingMethod = String(
    rawConfig.budgetingMethod ?? rawConfig.budgeting_method ?? svcBlock.budgeting_method ?? DEFAULT_SLO_CONFIG.budgetingMethod
  ).toLowerCase();

  const rawLadder = rawConfig.burnRateLadder || rawConfig.burn_rate_ladder;
  const burnRateLadder = Array.isArray(rawLadder) && rawLadder.length > 0
    ? rawLadder.map((t, idx) => ({
        tier: t.tier ?? idx + 1,
        long: t.long,
        short: t.short,
        longMinutes: t.longMinutes ?? parseDurationMinutes(t.long, 60),
        shortMinutes: t.shortMinutes ?? parseDurationMinutes(t.short, 5),
        factor: Number(t.factor ?? t.threshold ?? 1),
        action: t.action ?? "page",
      }))
    : structuredCloneSafe(DEFAULT_SLO_CONFIG.burnRateLadder);

  const rawExclusions = rawConfig.exclusions;
  const exclusions = Array.isArray(rawExclusions) && rawExclusions.length > 0
    ? rawExclusions.map((e) => ({
        id: e.id,
        enabled: e.enabled !== false,
        match: { ...(e.match || {}) },
      }))
    : structuredCloneSafe(DEFAULT_SLO_CONFIG.exclusions);

  const rawSafety = rawConfig.safety || {};
  const safety = {
    humanChangeHoldMinutes: Number(
      rawSafety.humanChangeHoldMinutes ?? rawSafety.human_change_hold_minutes ?? DEFAULT_SLO_CONFIG.safety.humanChangeHoldMinutes
    ),
    emergencyPattern: String(
      rawSafety.emergencyPattern ?? rawSafety.emergency_pattern ?? DEFAULT_SLO_CONFIG.safety.emergencyPattern
    ),
    selfHealControllers: Array.isArray(rawSafety.selfHealControllers ?? rawSafety.self_heal_controllers)
      ? (rawSafety.selfHealControllers ?? rawSafety.self_heal_controllers).map((c) => ({ ...c }))
      : structuredCloneSafe(DEFAULT_SLO_CONFIG.safety.selfHealControllers),
  };

  return {
    service: rawConfig.service ?? "payments-api",
    edgePath: rawConfig.edgePath ?? svcBlock.edge_path ?? true,
    measuredAt: rawConfig.measuredAt ?? svcBlock.measured_at ?? "gateway-edge",
    objective: Number.isFinite(objective) && objective > 0 && objective < 1 ? objective : DEFAULT_SLO_CONFIG.objective,
    windowDays,
    budgetingMethod: budgetingMethod === "timeslices" ? "timeslices" : "occurrences",
    minTrafficForAlert: Number(rawConfig.minTrafficForAlert ?? DEFAULT_SLO_CONFIG.minTrafficForAlert),
    latencyThresholdMs: Number(rawConfig.latencyThresholdMs ?? DEFAULT_SLO_CONFIG.latencyThresholdMs),
    latencyBreachShare: Number(rawConfig.latencyBreachShare ?? DEFAULT_SLO_CONFIG.latencyBreachShare),
    exclusions,
    burnRateLadder,
    safety,
    errataPolicy: rawConfig.errataPolicy === "use_original" ? "use_original" : DEFAULT_SLO_CONFIG.errataPolicy,
    holdWindowSeconds: Number(rawConfig.holdWindowSeconds ?? DEFAULT_SLO_CONFIG.holdWindowSeconds),
    requireHumanClosure: rawConfig.requireHumanClosure !== false,
    timezone: {
      store: "UTC",
      display: rawConfig.timezone?.display || "+06:00",
    },
  };
}

// Parse human-readable duration strings (e.g. "5m", "1h", "3d") into minutes
function parseDurationMinutes(label, fallback) {
  if (typeof label === "number") return label;
  const m = String(label || "").trim().match(/^(\d+(?:\.\d+)?)(m|h|d)$/i);
  if (!m) return fallback;
  const val = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === "m") return val;
  if (unit === "h") return val * 60;
  if (unit === "d") return val * 1440;
  return fallback;
}

// Deep-clone plain config objects without mutating inputs
function structuredCloneSafe(obj) {
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Convert any valid ISO timestamp or Date to canonical UTC ISO-8601 string.
 * @param {string|Date|number} ts
 * @returns {string}
 */
export function toUtcIso(ts) {
  const date = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp: ${ts}`);
  }
  return date.toISOString();
}

/**
 * Format a UTC ISO timestamp for Bangladesh Standard Time (UTC+06:00).
 * @param {string|Date} ts
 * @returns {string}
 */
export function formatBst(ts) {
  if (!ts) return "—";
  const date = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(date.getTime())) return String(ts);
  const bst = new Date(date.getTime() + 6 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${bst.getUTCFullYear()}-${pad(bst.getUTCMonth() + 1)}-${pad(bst.getUTCDate())} ${pad(bst.getUTCHours())}:${pad(bst.getUTCMinutes())}:${pad(bst.getUTCSeconds())} +06:00`;
}

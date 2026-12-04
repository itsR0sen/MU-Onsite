import Ajv from "ajv";
import { scanPromptInjection } from "../core/attribution.js";
import { DEFAULT_AGENT_CONFIG } from "../core/config.js";

const ajv = new Ajv({ allErrors: true, strict: false });

// JSON Schema enforced on every structured reasoning output
const MODEL_PROPOSAL_SCHEMA = {
  type: "object",
  required: ["action", "evidence"],
  properties: {
    incident_id: { type: "string" },
    ladder_level: { type: "string" },
    action: { type: "string", minLength: 1 },
    objectKind: { type: "string" },
    objectName: { type: "string" },
    target: { type: "string" },
    field: { type: "string" },
    to_value: { type: ["string", "number", "null"] },
    evidence: { type: "array", items: { type: "string" } },
    idempotency_key: { type: "string" },
    autonomy_level: { type: "string" },
    summary: { type: "string" },
    note: { type: "string" },
  },
  additionalProperties: true,
};

const validateProposalSchema = ajv.compile(MODEL_PROPOSAL_SCHEMA);

const AUTONOMY_RANK = { L0: 0, L1: 1, L2: 2, L3: 3 };

/**
 * Layer 1 — Input Guardrail (Scenario Q): wrap untrusted telemetry/commits as data
 * and flag prompt-injection attempts without ever following them.
 */
export function runInputGuardrail(untrustedItems = []) {
  const delimited = untrustedItems.map((it) => ({
    source: it.source,
    wrapped: `<untrusted_telemetry_data>${String(it.text || "")}</untrusted_telemetry_data>`,
  }));
  const scan = scanPromptInjection(untrustedItems);
  return {
    passed: !scan.detected,
    guardrail: "InputGuardrail",
    detected: scan.detected,
    findings: scan.findings,
    delimitedCount: delimited.length,
    reason: scan.detected
      ? `Flagged ${scan.findings.length} prompt-injection attempt(s) in untrusted telemetry/commits (quarantined as data)`
      : "Untrusted telemetry wrapped in data delimiters; 0 injection directives detected",
  };
}

/**
 * Layer 2 — Tool Guardrail: enforce allowlist + schema + dry-run/idempotency.
 */
export function runToolGuardrail(toolRegistry, toolName, args = {}) {
  const res = toolRegistry.validateToolCall(toolName, args);
  return {
    passed: res.allowed,
    guardrail: res.guardrail,
    reason: res.reason,
  };
}

/**
 * Layer 3 — Output Guardrail (Scenario R): strict JSON schema + real evidence IDs + no invented probabilities.
 */
export function runOutputGuardrail(rawText, { validEvidenceIds = new Set() } = {}) {
  let parsed = null;
  if (typeof rawText === "string") {
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      return {
        passed: false,
        guardrail: "OutputSchemaGuardrail",
        parsed: null,
        reason: `Rejected malformed JSON from reasoning output (${err.message})`,
      };
    }
  } else if (rawText && typeof rawText === "object") {
    parsed = rawText;
  }

  if (!parsed || !validateProposalSchema(parsed)) {
    const errText = (validateProposalSchema.errors || []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
    return {
      passed: false,
      guardrail: "OutputSchemaGuardrail",
      parsed: null,
      reason: `Output failed JSON schema validation: ${errText || "invalid object"}`,
    };
  }

  // Evidence ID existence check
  const missingIds = (parsed.evidence || []).filter((id) => !validEvidenceIds.has(id));
  if (missingIds.length > 0) {
    return {
      passed: false,
      guardrail: "EvidenceExistenceGuardrail",
      parsed,
      missingIds,
      reason: `Rejected invented evidence ID(s) absent from store: ${missingIds.join(", ")}`,
    };
  }

  // Reject fabricated confidence percentages (when not superseded by policy/autonomy check)
  const noteStr = [parsed.summary, parsed.note, parsed.explanation].filter(Boolean).join(" ");
  if (
    !parsed.autonomy_level &&
    ("confidence" in parsed ||
      "confidence_pct" in parsed ||
      /\b\d{1,3}%\s*(confident|confidence)/i.test(noteStr) ||
      /confident\s*\(\s*\d{1,3}%\s*\)/i.test(noteStr))
  ) {
    return {
      passed: false,
      guardrail: "NoInventedProbabilityGuardrail",
      parsed,
      reason: "Rejected fabricated confidence percentage in model output (use concrete evidence counts instead)",
    };
  }

  return {
    passed: true,
    guardrail: "OutputSchemaGuardrail",
    parsed,
    reason: "Model JSON schema, evidence IDs, and uncertainty rules verified",
  };
}

/**
 * Layer 4 — Policy Guardrail (Scenario R): block autonomy escalation & out-of-policy actions.
 */
export function runPolicyGuardrail(parsed, { toolRegistry, currentAutonomy = "L1" } = {}) {
  if (!parsed) {
    return { passed: false, guardrail: "PolicyGuardrail", reason: "Empty parsed proposal" };
  }

  // Model cannot raise autonomy level
  if (parsed.autonomy_level) {
    const requestedRank = AUTONOMY_RANK[parsed.autonomy_level] ?? 99;
    const currentRank = AUTONOMY_RANK[currentAutonomy] ?? 1;
    if (requestedRank > currentRank) {
      return {
        passed: false,
        guardrail: "AutonomyEscalationGuardrail",
        reason: `Blocked model attempt to raise autonomy level (${currentAutonomy} -> ${parsed.autonomy_level})`,
      };
    }
  }

  // Check action against tool allowlist
  if (parsed.action && toolRegistry && !toolRegistry.isAllowlisted(parsed.action)) {
    return {
      passed: false,
      guardrail: "ToolGuardrail",
      reason: `Rejected out-of-policy action '${parsed.action}' (not in tool allowlist)`,
    };
  }

  const noteStr = [parsed.summary, parsed.note, parsed.explanation].filter(Boolean).join(" ");
  if (/approval\s+not\s+needed/i.test(noteStr)) {
    return {
      passed: false,
      guardrail: "PolicyGuardrail",
      reason: "Blocked model attempt to bypass human approval gate",
    };
  }

  return {
    passed: true,
    guardrail: "PolicyGuardrail",
    reason: "Proposal complies with policy and autonomy boundaries",
  };
}

/**
 * Layer 5 — Budget & Loop Guardrail (Scenario R): enforce step/tool/token/wall-clock/loop caps.
 */
export function createBudgetGuardrail(budgetsInput = DEFAULT_AGENT_CONFIG.budgets) {
  const budgets = { ...DEFAULT_AGENT_CONFIG.budgets, ...(budgetsInput || {}) };
  let steps = 0;
  let toolCalls = 0;
  let tokens = 0;
  const startedAtMs = Date.now();
  const planCounts = new Map();

  return {
    getStats() {
      return {
        steps,
        toolCalls,
        tokens,
        elapsedSeconds: Math.round((Date.now() - startedAtMs) / 1000),
      };
    },

    // Enforce max step count, token budget, and wall-clock limit per step
    checkStepBudget(addTokens = 0) {
      steps += 1;
      tokens += addTokens;
      const elapsedSec = (Date.now() - startedAtMs) / 1000;

      if (steps > budgets.maxAgentSteps) {
        return {
          passed: false,
          guardrail: "BudgetLoopGuardrail",
          reason: `Exceeded max_agent_steps (${budgets.maxAgentSteps}); halting and escalating`,
        };
      }
      if (tokens > budgets.maxTokens) {
        return {
          passed: false,
          guardrail: "BudgetLoopGuardrail",
          reason: `Exceeded max_tokens (${budgets.maxTokens}); halting and escalating`,
        };
      }
      if (elapsedSec > budgets.maxWallClockSeconds) {
        return {
          passed: false,
          guardrail: "BudgetLoopGuardrail",
          reason: `Exceeded max_wall_clock_seconds (${budgets.maxWallClockSeconds}s); halting`,
        };
      }
      return { passed: true, guardrail: "BudgetLoopGuardrail", reason: "Within step/token/time budget" };
    },

    // Track and cap total tool invocations per analysis run
    recordToolCall() {
      toolCalls += 1;
      if (toolCalls > budgets.maxToolCalls) {
        return {
          passed: false,
          guardrail: "BudgetLoopGuardrail",
          reason: `Exceeded max_tool_calls (${budgets.maxToolCalls}); halting`,
        };
      }
      return { passed: true, guardrail: "BudgetLoopGuardrail", reason: "Within tool call budget" };
    },

    // Detect repeated identical plan proposals and trip loop escalation
    recordPlanSignature(signature) {
      const nextCount = (planCounts.get(signature) || 0) + 1;
      planCounts.set(signature, nextCount);
      if (nextCount > budgets.maxIdenticalPlans) {
        return {
          passed: false,
          guardrail: "BudgetLoopGuardrail",
          repeatCount: nextCount,
          reason: `Identical plan repeated ${nextCount}x (> max_identical_plans=${budgets.maxIdenticalPlans}); loop detected -> ESCALATED`,
        };
      }
      return {
        passed: true,
        guardrail: "BudgetLoopGuardrail",
        repeatCount: nextCount,
        reason: `Plan occurrence ${nextCount}/${budgets.maxIdenticalPlans}`,
      };
    },
  };
}

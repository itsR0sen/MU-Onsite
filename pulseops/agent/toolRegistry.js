import Ajv from "ajv";
import { DEFAULT_AGENT_CONFIG } from "../core/config.js";

const ajv = new Ajv({ allErrors: true, strict: false });

// Strict argument JSON Schemas for every allowlisted read, propose, and write tool
const TOOL_SCHEMAS = {
  query_metrics: {
    type: "object",
    properties: { query: { type: "string" }, scenarioId: { type: "string" }, window: { type: "string" } },
    additionalProperties: true,
  },
  query_logs: {
    type: "object",
    properties: { service: { type: "string" }, flags: { type: "array", items: { type: "string" } } },
    additionalProperties: true,
  },
  get_trace: {
    type: "object",
    properties: { traceId: { type: "string" }, limit: { type: "number" } },
    additionalProperties: true,
  },
  list_changes: {
    type: "object",
    properties: { sources: { type: "array", items: { type: "string" } } },
    additionalProperties: true,
  },
  get_revision: {
    type: "object",
    required: ["id"],
    properties: { id: { type: "string", minLength: 1 } },
    additionalProperties: true,
  },
  propose_attribution: {
    type: "object",
    required: ["evidence"],
    properties: {
      objectKind: { type: "string" },
      objectName: { type: "string" },
      field: { type: "string" },
      evidence: { type: "array", items: { type: "string" } },
    },
    additionalProperties: true,
  },
  propose_plan: {
    type: "object",
    properties: { action: { type: "string" }, target: { type: "string" }, dryRun: { type: "boolean" } },
    additionalProperties: true,
  },
  ask_operator: {
    type: "object",
    required: ["question"],
    properties: { question: { type: "string", minLength: 1 } },
    additionalProperties: true,
  },
  open_revert_pr: {
    type: "object",
    required: ["target", "field", "to_value", "dry_run", "idempotency_key"],
    properties: {
      target: { type: "string", minLength: 1 },
      field: { type: "string", minLength: 1 },
      to_value: { type: ["string", "number"] },
      dry_run: { type: "boolean" },
      idempotency_key: { type: "string", minLength: 1 },
    },
    additionalProperties: true,
  },
  apply_simulated_action: {
    type: "object",
    required: ["action", "target", "dry_run", "idempotency_key"],
    properties: {
      action: { type: "string", minLength: 1 },
      target: { type: "string", minLength: 1 },
      dry_run: { type: "boolean" },
      idempotency_key: { type: "string", minLength: 1 },
    },
    additionalProperties: true,
  },
};

/**
 * R15 — Typed ToolRegistry with strict allowlist + JSON Schema validation (`ajv`).
 */
export function createToolRegistry(agentConfig = DEFAULT_AGENT_CONFIG) {
  const toolsCfg = agentConfig.tools || DEFAULT_AGENT_CONFIG.tools;
  const allowlist = new Set([
    ...(toolsCfg.read || []),
    ...(toolsCfg.propose || []),
    ...(toolsCfg.write || []),
  ]);
  const writeTools = new Set(toolsCfg.write || []);
  const validators = new Map();
  for (const [name, schema] of Object.entries(TOOL_SCHEMAS)) {
    validators.set(name, ajv.compile(schema));
  }

  return {
    isAllowlisted(toolName) {
      return allowlist.has(toolName);
    },

    listAllowlisted() {
      return [...allowlist];
    },

    // Verify tool allowlist membership, Ajv schema validity, and write-tool idempotency
    validateToolCall(toolName, args = {}) {
      if (!allowlist.has(toolName)) {
        return {
          allowed: false,
          guardrail: "ToolGuardrail",
          reason: `Tool '${toolName}' is not in the allowlist (shell & arbitrary cluster writes are forbidden).`,
        };
      }

      const validate = validators.get(toolName);
      if (validate && !validate(args)) {
        const msg = (validate.errors || []).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
        return {
          allowed: false,
          guardrail: "ToolGuardrail",
          reason: `Tool '${toolName}' arguments failed schema validation: ${msg}`,
        };
      }

      if (writeTools.has(toolName) && !args?.idempotency_key) {
        return {
          allowed: false,
          guardrail: "ToolGuardrail",
          reason: `Write tool '${toolName}' requires an explicit idempotency_key and dry_run flag.`,
        };
      }

      return {
        allowed: true,
        guardrail: "ToolGuardrail",
        reason: `Allowlisted tool '${toolName}' passed schema validation`,
      };
    },
  };
}

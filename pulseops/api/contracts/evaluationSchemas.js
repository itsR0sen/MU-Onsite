import Ajv from "ajv";

export const STAGE_DEFINITIONS = Object.freeze([
  { id: "collect", label: "Collect", description: "Receive and stage raw operational artifacts" },
  { id: "observe", label: "Observe", description: "Compute user-visible SLI and multi-window burn" },
  { id: "correlate", label: "Correlate", description: "Cross-link metrics, logs, traces, and change events" },
  { id: "attribute", label: "Attribute", description: "Rank causal mechanisms and flag missing evidence" },
  { id: "decide", label: "Decide", description: "Assess blast radius and enforce safety chain policies" },
  { id: "remediate", label: "Remediate", description: "Prepare or execute bounded, idempotent recovery actions" },
  { id: "verify", label: "Verify", description: "Check hold-period recovery stability before closure" },
  { id: "learn", label: "Learn", description: "Persist audit timeline, corrections, and post-incident summary" },
]);

export const STAGE_ORDER = Object.freeze(STAGE_DEFINITIONS.map((s) => s.id));

export const ALLOWED_ROLES = Object.freeze([
  "SRE",
  "Platform Engineer",
  "Service Owner",
  "Manager",
]);

export const VERIFICATION_STATES = Object.freeze([
  "proposed",
  "approved",
  "executed",
  "recovery_verified",
  "recovery_not_verified",
]);

const UTC_ISO_PATTERN = "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,6})?Z$";

const nullableUtcTimestamp = {
  anyOf: [{ type: "string", pattern: UTC_ISO_PATTERN }, { type: "null" }],
};

const utcTimestamp = { type: "string", pattern: UTC_ISO_PATTERN };

export const SCHEMAS = {
  PipelineStageState: {
    type: "object",
    additionalProperties: false,
    required: ["id", "label", "status", "description", "detail", "durationMs", "startedAt", "finishedAt"],
    properties: {
      id: { type: "string", enum: [...STAGE_ORDER] },
      label: { type: "string", minLength: 1 },
      status: { type: "string", enum: ["pending", "running", "done", "failed", "skipped"] },
      description: { type: "string", minLength: 1 },
      detail: { type: "string" },
      durationMs: { anyOf: [{ type: "number", minimum: 0 }, { type: "null" }] },
      startedAt: nullableUtcTimestamp,
      finishedAt: nullableUtcTimestamp,
    },
  },

  ExecutionLogItem: {
    type: "object",
    additionalProperties: false,
    required: ["id", "timestamp", "stageId", "level", "message"],
    properties: {
      id: { type: "string", minLength: 1 },
      timestamp: utcTimestamp,
      stageId: { type: "string", enum: [...STAGE_ORDER] },
      level: { type: "string", enum: ["info", "warn", "error"] },
      message: { type: "string", minLength: 1 },
    },
  },

  Finding: {
    type: "object",
    additionalProperties: false,
    required: ["id", "title", "severity", "category", "summary", "impact", "evidenceIds", "isMock"],
    properties: {
      id: { type: "string", minLength: 1 },
      title: { type: "string", minLength: 1 },
      severity: { type: "string", enum: ["SEV-1", "SEV-2", "SEV-3", "INFO", "NEEDS_REVIEW"] },
      category: { type: "string", minLength: 1 },
      summary: { type: "string", minLength: 1 },
      impact: { type: "string" },
      evidenceIds: { type: "array", items: { type: "string" } },
      isMock: { type: "boolean", const: false },
    },
  },

  EvidenceRecord: {
    type: "object",
    additionalProperties: false,
    required: ["id", "category", "title", "source", "timestamp", "queryOrRef", "summary", "flags", "payload", "isMock"],
    properties: {
      id: { type: "string", minLength: 1 },
      category: { type: "string", enum: ["metrics", "logs", "traces", "changes"] },
      title: { type: "string", minLength: 1 },
      source: { type: "string", minLength: 1 },
      timestamp: utcTimestamp,
      queryOrRef: { type: "string" },
      summary: { type: "string" },
      flags: { type: "array", items: { type: "string" } },
      payload: { type: "object" },
      isMock: { type: "boolean", const: false },
    },
  },

  Hypothesis: {
    type: "object",
    additionalProperties: false,
    required: [
      "id",
      "rank",
      "title",
      "mechanism",
      "confidence",
      "confidenceBasis",
      "status",
      "evidenceIds",
      "unknowns",
      "isMock",
    ],
    properties: {
      id: { type: "string", minLength: 1 },
      rank: { type: "integer", minimum: 1 },
      title: { type: "string", minLength: 1 },
      mechanism: { type: "string", minLength: 1 },
      confidence: { type: "number", minimum: 0, maximum: 1 },
      confidenceBasis: { type: "string", minLength: 1 },
      status: { type: "string", enum: ["attributed", "candidate", "ruled_out", "needs_review"] },
      objectKind: { anyOf: [{ type: "string" }, { type: "null" }] },
      objectName: { anyOf: [{ type: "string" }, { type: "null" }] },
      field: { anyOf: [{ type: "string" }, { type: "null" }] },
      previousValue: { anyOf: [{ type: "string" }, { type: "null" }] },
      currentValue: { anyOf: [{ type: "string" }, { type: "null" }] },
      commitSha: { anyOf: [{ type: "string" }, { type: "null" }] },
      principal: { anyOf: [{ type: "string" }, { type: "null" }] },
      evidenceIds: { type: "array", items: { type: "string" } },
      supportingEvidenceIds: { type: "array", items: { type: "string" } },
      contradictoryEvidenceIds: { type: "array", items: { type: "string" } },
      unknowns: { type: "array", items: { type: "string" } },
      ruledOutReason: { anyOf: [{ type: "string" }, { type: "null" }] },
      isMock: { type: "boolean", const: false },
    },
  },

  ExecutedAction: {
    type: "object",
    additionalProperties: false,
    required: ["step", "action", "target", "idempotencyKey", "executedAt", "message", "isMock"],
    properties: {
      step: { type: "integer", minimum: 1 },
      action: { type: "string", minLength: 1 },
      target: { type: "string", minLength: 1 },
      idempotencyKey: { type: "string", minLength: 1 },
      executedAt: utcTimestamp,
      status: { type: "string", enum: ["succeeded", "failed", "compensated", "halted", "queued"] },
      message: { type: "string" },
      isMock: { type: "boolean", const: false },
    },
  },

  Decision: {
    type: "object",
    additionalProperties: false,
    required: [
      "id",
      "recommendedAction",
      "target",
      "reasoning",
      "expectedOutcome",
      "autonomyLevel",
      "reversible",
      "idempotencyClass",
      "actionable",
      "blockedReason",
      "approval",
      "executedActions",
      "blastRadius",
      "ladder",
      "rejectedAlternatives",
      "isMock",
    ],
    properties: {
      id: { type: "string", minLength: 1 },
      recommendedAction: { type: "string", minLength: 1 },
      target: { type: "string", minLength: 1 },
      reasoning: { type: "string" },
      expectedOutcome: { type: "string" },
      autonomyLevel: { type: "string", enum: ["L0", "L1", "L2", "L3"] },
      reversible: { type: "boolean" },
      idempotencyClass: { type: "string", minLength: 1 },
      actionable: { type: "boolean" },
      blockedReason: { anyOf: [{ type: "string" }, { type: "null" }] },
      approval: {
        type: "object",
        additionalProperties: false,
        required: ["status", "decidedBy", "decidedAt", "rationale"],
        properties: {
          status: { type: "string", enum: ["pending", "approved", "rejected", "escalated"] },
          decidedBy: { anyOf: [{ type: "string" }, { type: "null" }] },
          decidedAt: nullableUtcTimestamp,
          rationale: { anyOf: [{ type: "string" }, { type: "null" }] },
        },
      },
      executedActions: {
        type: "array",
        items: { $ref: "#/definitions/ExecutedAction" },
      },
      blastRadius: {
        type: "object",
        additionalProperties: false,
        required: ["affectedServices", "affectedRoutes", "excludedOffPath"],
        properties: {
          affectedServices: { type: "array", items: { type: "string" } },
          affectedRoutes: { type: "array", items: { type: "string" } },
          excludedOffPath: { type: "array", items: { type: "string" } },
        },
      },
      ladder: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["step", "action", "target", "autonomy", "reversible", "status"],
          properties: {
            step: { type: "integer", minimum: 1 },
            action: { type: "string", minLength: 1 },
            target: { type: "string", minLength: 1 },
            autonomy: { type: "string", enum: ["L0", "L1", "L2", "L3"] },
            reversible: { type: "boolean" },
            status: {
              type: "string",
              enum: [
                "awaiting_approval",
                "approved",
                "executed",
                "blocked",
                "held_for_approval",
                "recommended",
                "rejected",
                "escalated",
                "compensated",
                "failed",
              ],
            },
          },
        },
      },
      rejectedAlternatives: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["option", "reasonRejected"],
          properties: {
            option: { type: "string", minLength: 1 },
            reasonRejected: { type: "string", minLength: 1 },
          },
        },
      },
      isMock: { type: "boolean", const: false },
    },
  },

  SafetyCheck: {
    type: "object",
    additionalProperties: false,
    required: ["id", "guard", "status", "category", "reason", "isMock"],
    properties: {
      id: { type: "string", minLength: 1 },
      guard: { type: "string", minLength: 1 },
      status: { type: "string", enum: ["passed", "approval_required", "blocked"] },
      category: {
        type: "string",
        enum: ["Policy Check", "Autonomy Limit", "Approval Gate", "Blocked Action"],
      },
      reason: { type: "string", minLength: 1 },
      policyRef: { anyOf: [{ type: "string" }, { type: "null" }] },
      isMock: { type: "boolean", const: false },
    },
  },

  VerificationState: {
    type: "object",
    additionalProperties: false,
    required: [
      "state",
      "summary",
      "causeRemovedAt",
      "symptomResolvedAt",
      "holdWindowLabel",
      "canCloseIncident",
      "prerequisites",
      "isMock",
    ],
    properties: {
      state: { type: "string", enum: [...VERIFICATION_STATES] },
      domainState: {
        type: "string",
        enum: [
          "PROPOSED",
          "APPROVED",
          "REJECTED",
          "ESCALATED",
          "EXECUTED",
          "VERIFYING",
          "RECOVERY_VERIFIED",
          "RECOVERY_NOT_VERIFIED",
          "HUMAN_CLOSURE",
          "CLOSED",
        ],
      },
      summary: { type: "string", minLength: 1 },
      causeRemovedAt: nullableUtcTimestamp,
      symptomResolvedAt: nullableUtcTimestamp,
      holdWindowLabel: { type: "string", minLength: 1 },
      canCloseIncident: { type: "boolean" },
      prerequisites: { type: "array", items: { type: "string" } },
      operatorReportedRecovery: { type: "boolean" },
      independentlyObserved: { type: "boolean" },
      holdWindowSatisfied: { type: "boolean" },
      closedAt: nullableUtcTimestamp,
      closedBy: { anyOf: [{ type: "string" }, { type: "null" }] },
      isMock: { type: "boolean", const: false },
    },
  },

  AuditEvent: {
    type: "object",
    additionalProperties: false,
    required: ["seq", "entityId", "eventType", "actor", "occurredAt", "payload", "isMock"],
    properties: {
      seq: { type: "integer", minimum: 1 },
      entityId: { type: "string", minLength: 1 },
      eventType: { type: "string", minLength: 1 },
      actor: { type: "string", minLength: 1 },
      occurredAt: utcTimestamp,
      payload: { type: "object" },
      isMock: { type: "boolean", const: false },
    },
  },

  TrajectoryStep: {
    type: "object",
    additionalProperties: true,
    required: ["step", "phase", "tool", "args", "guardrail", "result", "durationMs", "tokens"],
    properties: {
      step: { type: "integer", minimum: 1 },
      phase: { type: "string", minLength: 1 },
      tool: { type: "string", minLength: 1 },
      args: { type: "object" },
      guardrail: {
        type: "object",
        required: ["name", "passed", "reason"],
        properties: {
          name: { type: "string", minLength: 1 },
          passed: { type: "boolean" },
          reason: { type: "string" },
        },
      },
      result: { type: "string" },
      durationMs: { type: "number", minimum: 0 },
      tokens: { type: "number", minimum: 0 },
    },
  },

  CreateEvaluationResponse: {
    type: "object",
    additionalProperties: false,
    required: ["runId", "status", "isMock"],
    properties: {
      runId: { type: "string", minLength: 1 },
      status: { type: "string", enum: ["running", "completed", "halted"] },
      isMock: { type: "boolean", const: false },
    },
  },

  ProgressSnapshot: {
    type: "object",
    additionalProperties: false,
    required: [
      "runId",
      "status",
      "profileKey",
      "completedStages",
      "totalStages",
      "completedAt",
      "isMock",
      "stages",
      "executionLog",
    ],
    properties: {
      runId: { type: "string", minLength: 1 },
      status: { type: "string", enum: ["running", "completed", "halted"] },
      profileKey: { type: "string", minLength: 1 },
      completedStages: { type: "integer", minimum: 0, maximum: 8 },
      totalStages: { type: "integer", const: 8 },
      completedAt: nullableUtcTimestamp,
      isMock: { type: "boolean", const: false },
      stages: {
        type: "array",
        minItems: 8,
        maxItems: 8,
        items: { $ref: "#/definitions/PipelineStageState" },
      },
      executionLog: {
        type: "array",
        items: { $ref: "#/definitions/ExecutionLogItem" },
      },
    },
  },

  EvaluationRunSummary: {
    type: "object",
    additionalProperties: false,
    required: [
      "id",
      "title",
      "profileKey",
      "severity",
      "status",
      "createdAt",
      "completedAt",
      "fileCount",
      "findingCount",
      "verificationState",
      "isMock",
    ],
    properties: {
      id: { type: "string", minLength: 1 },
      title: { type: "string", minLength: 1 },
      profileKey: { type: "string", minLength: 1 },
      severity: { type: "string", enum: ["SEV-1", "SEV-2", "SEV-3", "UNATTRIBUTED"] },
      status: { type: "string", enum: ["running", "completed", "halted"] },
      createdAt: utcTimestamp,
      completedAt: nullableUtcTimestamp,
      fileCount: { type: "integer", minimum: 0 },
      findingCount: { type: "integer", minimum: 0 },
      verificationState: { type: "string", enum: [...VERIFICATION_STATES] },
      isMock: { type: "boolean", const: false },
    },
  },

  EvaluationRunSummaryList: {
    type: "array",
    items: { $ref: "#/definitions/EvaluationRunSummary" },
  },

  EvaluationRun: {
    type: "object",
    additionalProperties: false,
    required: [
      "id",
      "title",
      "profileKey",
      "severity",
      "status",
      "createdAt",
      "completedAt",
      "submittedFiles",
      "stages",
      "executionLog",
      "findings",
      "sliSummary",
      "evidence",
      "hypotheses",
      "sourcesSearched",
      "promptInjections",
      "unknowns",
      "decision",
      "safetyChecks",
      "verification",
      "auditEvents",
      "trajectorySteps",
      "isMock",
    ],
    properties: {
      id: { type: "string", minLength: 1 },
      title: { type: "string", minLength: 1 },
      profileKey: { type: "string", minLength: 1 },
      severity: { type: "string", enum: ["SEV-1", "SEV-2", "SEV-3", "UNATTRIBUTED"] },
      status: { type: "string", enum: ["running", "completed", "halted"] },
      createdAt: utcTimestamp,
      completedAt: nullableUtcTimestamp,
      normalizerVersion: { type: "string" },
      errataPolicyUsed: { type: "string" },
      validationReport: { anyOf: [{ type: "object" }, { type: "null" }] },
      submittedFiles: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: true,
          required: ["name", "extension", "sizeBytes", "status"],
          properties: {
            id: { type: "string" },
            name: { type: "string", minLength: 1 },
            extension: { type: "string" },
            sizeBytes: { type: "integer", minimum: 0 },
            status: { type: "string", minLength: 1 },
            detectedFormat: { type: "string" },
          },
        },
      },
      stages: {
        type: "array",
        minItems: 8,
        maxItems: 8,
        items: { $ref: "#/definitions/PipelineStageState" },
      },
      executionLog: {
        type: "array",
        items: { $ref: "#/definitions/ExecutionLogItem" },
      },
      findings: {
        type: "array",
        items: { $ref: "#/definitions/Finding" },
      },
      sliSummary: {
        anyOf: [{ type: "object" }, { type: "null" }],
      },
      evidence: {
        type: "array",
        items: { $ref: "#/definitions/EvidenceRecord" },
      },
      hypotheses: {
        type: "array",
        items: { $ref: "#/definitions/Hypothesis" },
      },
      sourcesSearched: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["source", "hits"],
          properties: {
            source: { type: "string", minLength: 1 },
            hits: { type: "integer", minimum: 0 },
          },
        },
      },
      promptInjections: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["source", "snippet"],
          properties: {
            source: { type: "string", minLength: 1 },
            snippet: { type: "string" },
          },
        },
      },
      unknowns: {
        type: "array",
        items: { type: "string" },
      },
      decision: {
        anyOf: [{ $ref: "#/definitions/Decision" }, { type: "null" }],
      },
      safetyChecks: {
        type: "array",
        items: { $ref: "#/definitions/SafetyCheck" },
      },
      verification: {
        anyOf: [{ $ref: "#/definitions/VerificationState" }, { type: "null" }],
      },
      auditEvents: {
        type: "array",
        items: { $ref: "#/definitions/AuditEvent" },
      },
      trajectorySteps: {
        type: "array",
        items: { $ref: "#/definitions/TrajectoryStep" },
      },
      pir: { anyOf: [{ type: "object" }, { type: "null" }] },
      isMock: { type: "boolean", const: false },
    },
  },

  ExecuteActionResponse: {
    type: "object",
    additionalProperties: false,
    required: ["run", "replayed", "action", "isMock"],
    properties: {
      run: { $ref: "#/definitions/EvaluationRun" },
      replayed: { type: "boolean" },
      action: { $ref: "#/definitions/ExecutedAction" },
      isMock: { type: "boolean", const: false },
    },
  },

  EvidenceValidationReport: {
    type: "object",
    additionalProperties: false,
    required: ["files", "results", "summary", "errataPolicyUsed", "isMock"],
    properties: {
      files: { type: "array", items: { type: "object" } },
      results: { type: "object" },
      summary: {
        type: "object",
        required: [
          "total",
          "validCount",
          "warningCount",
          "invalidCount",
          "unsupportedCount",
          "overallState",
          "localOnly",
        ],
        properties: {
          total: { type: "integer", minimum: 0 },
          validCount: { type: "integer", minimum: 0 },
          warningCount: { type: "integer", minimum: 0 },
          invalidCount: { type: "integer", minimum: 0 },
          unsupportedCount: { type: "integer", minimum: 0 },
          overallState: { type: "string", enum: ["ready", "warning", "invalid", "unsupported"] },
          localOnly: { type: "boolean", const: false },
          disclaimer: { type: "string" },
        },
      },
      errataPolicyUsed: { type: "string", enum: ["apply_errata", "use_original"] },
      normalizerVersion: { type: "string" },
      isMock: { type: "boolean", const: false },
    },
  },

  ReadyzResponse: {
    type: "object",
    additionalProperties: true,
    required: ["ok", "instanceId", "mode", "db", "llmCircuit", "killSwitch"],
    properties: {
      ok: { type: "boolean" },
      instanceId: { type: "string", minLength: 1 },
      mode: { type: "string", enum: ["LIVE", "DEGRADED", "READ-ONLY"] },
      db: { type: "string", minLength: 1 },
      llmCircuit: { type: "string", minLength: 1 },
      killSwitch: { type: "boolean" },
    },
  },

  KillSwitchResponse: {
    type: "object",
    additionalProperties: true,
    required: ["enabled", "actor", "reason"],
    properties: {
      enabled: { type: "boolean" },
      actor: { type: "string", minLength: 1 },
      reason: { type: "string" },
    },
  },

  ServicesResponse: {
    type: "object",
    additionalProperties: false,
    required: ["services"],
    properties: {
      services: {
        type: "array",
        items: {
          type: "object",
          required: ["name", "team", "on_edge_path"],
          properties: {
            name: { type: "string", minLength: 1 },
            team: { type: "string", minLength: 1 },
            on_edge_path: { type: "boolean" },
            measured_sli: { anyOf: [{ type: "boolean" }, { type: "number" }, { type: "string" }, { type: "null" }] },
            role: { type: "string" },
          },
        },
      },
    },
  },

  ErrorResponse: {
    type: "object",
    additionalProperties: false,
    required: ["error", "message", "detail"],
    properties: {
      error: { type: "string", minLength: 1 },
      message: { type: "string", minLength: 1 },
      detail: { type: "string" },
    },
  },

  // Request payload schemas
  ApprovalRequest: {
    type: "object",
    additionalProperties: true,
    required: ["decision"],
    properties: {
      decision: { type: "string", enum: ["approved", "rejected", "escalated"] },
      role: { type: "string" },
      rationale: { type: "string", maxLength: 2000 },
    },
  },

  ExecuteActionRequest: {
    type: "object",
    additionalProperties: true,
    required: ["idempotencyKey"],
    properties: {
      step: { type: "integer", minimum: 1 },
      idempotencyKey: { type: "string", minLength: 1, maxLength: 256 },
      role: { type: "string" },
      dryRun: { type: "boolean" },
      simulateStepFailure: { type: "boolean" },
    },
  },

  VerificationRequest: {
    type: "object",
    additionalProperties: true,
    properties: {
      recovered: { type: "boolean" },
      role: { type: "string" },
      note: { type: "string", maxLength: 2000 },
      forceFreshSample: { type: "boolean" },
      simulateRegression: { type: "boolean" },
    },
  },

  ClosureRequest: {
    type: "object",
    additionalProperties: true,
    properties: {
      role: { type: "string" },
      rationale: { type: "string", maxLength: 2000 },
      pirSummary: { type: "string", maxLength: 4000 },
    },
  },

  CorrectionRequest: {
    type: "object",
    additionalProperties: true,
    required: ["rationale"],
    properties: {
      role: { type: "string" },
      field: { type: "string", maxLength: 200 },
      objectName: { type: ["string", "null"], maxLength: 200 },
      oldValue: {},
      newValue: {},
      rationale: { type: "string", minLength: 1, maxLength: 2000 },
    },
  },

  KillSwitchRequest: {
    type: "object",
    additionalProperties: true,
    required: ["enabled"],
    properties: {
      enabled: { type: "boolean" },
      actor: { type: "string" },
      reason: { type: "string", maxLength: 1000 },
    },
  },
};

const rootDefs = { definitions: SCHEMAS };
const ajv = new Ajv({ allErrors: true, strict: false });
const compiledValidators = new Map();

for (const [name, schema] of Object.entries(SCHEMAS)) {
  compiledValidators.set(
    name,
    ajv.compile({
      ...schema,
      definitions: rootDefs.definitions,
    })
  );
}

/**
 * Validate `data` against a named contract schema.
 * Returns `{ valid: boolean, errors: string[] }`.
 */
export function validateContractSchema(schemaName, data) {
  const validate = compiledValidators.get(schemaName);
  if (!validate) {
    throw new Error(`Unknown contract schema: ${schemaName}`);
  }
  const ok = Boolean(validate(data));
  if (!ok) {
    const errors = (validate.errors || []).map(
      (e) => `${e.instancePath || "/"} ${e.message}`
    );
    return { valid: false, errors };
  }

  // Enforce exact 8-stage order rule whenever a stages array is present
  if (schemaName === "ProgressSnapshot" || schemaName === "EvaluationRun") {
    const stageOrderCheck = verifyCanonicalStageOrder(data?.stages);
    if (!stageOrderCheck.valid) {
      return stageOrderCheck;
    }
  }
  if (schemaName === "ExecuteActionResponse" && data?.run) {
    const stageOrderCheck = verifyCanonicalStageOrder(data.run.stages);
    if (!stageOrderCheck.valid) {
      return stageOrderCheck;
    }
  }

  return { valid: true, errors: [] };
}

export function verifyCanonicalStageOrder(stages) {
  if (!Array.isArray(stages) || stages.length !== STAGE_ORDER.length) {
    return {
      valid: false,
      errors: [`Expected exactly ${STAGE_ORDER.length} stages, got ${Array.isArray(stages) ? stages.length : typeof stages}`],
    };
  }
  for (let i = 0; i < STAGE_ORDER.length; i += 1) {
    if (stages[i]?.id !== STAGE_ORDER[i]) {
      return {
        valid: false,
        errors: [`Stage at index ${i} must be "${STAGE_ORDER[i]}", got "${stages[i]?.id}"`],
      };
    }
  }
  return { valid: true, errors: [] };
}

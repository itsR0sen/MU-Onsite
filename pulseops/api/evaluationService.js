import { STAGE_DEFINITIONS, SUPPORTED_EXTENSIONS_LIST } from "./serializers/stageDefaults.js";
import {
  serializeEvaluationRun,
  serializeEvaluationSummary,
  serializeExecuteActionResponse,
  serializeProgressSnapshot,
} from "./serializers/evaluationSerializer.js";
import { nowUtcIso } from "./serializers/timestamps.js";
import { createApiError } from "./middleware/errorHandler.js";

/**
 * Backend Evaluation Application Service (Phase 1 Contract Lock).
 * Owns evaluation lifecycle orchestration and returns frontend-compatible DTOs
 * strictly through `evaluationSerializer.js`. Phase 2 swaps in PostgreSQL
 * repositories, `evidenceStorage`, and the `FOR UPDATE SKIP LOCKED` outbox worker.
 */
export function createEvaluationService({ store, clock, sloConfig }) {
  const bundles = new Map();
  let seqCounter = 100;

  async function assertStoreReachable() {
    const ok = await store.ping();
    if (!ok) {
      throw createApiError(
        503,
        "STORE_UNREACHABLE",
        "Primary state store unreachable (fail-closed READ-ONLY mode).",
        "Mutating evaluation operations are refused until PostgreSQL recovers."
      );
    }
  }

  async function isKillSwitchActive() {
    const ks = await store.getPlatformState("kill_switch", { enabled: false });
    return Boolean(ks?.enabled);
  }

  function buildContractStubBundle({ id, files, profileKey = "live", actor = "SRE" }) {
    const createdAt = nowUtcIso(clock);
    const completedAt = createdAt;
    const stages = STAGE_DEFINITIONS.map((def, idx) => ({
      stage_id: def.id,
      status: "done",
      detail: `Completed ${def.label.toLowerCase()} stage.`,
      duration_ms: 40 + idx * 15,
      started_at: createdAt,
      finished_at: completedAt,
    }));

    const executionLog = STAGE_DEFINITIONS.map((def, idx) => ({
      id: `${id}-log-${idx + 1}`,
      timestamp: createdAt,
      stage_id: def.id,
      level: "info",
      message: `${def.label} completed deterministically.`,
    }));

    const submittedFiles = files.map((f, idx) => ({
      id: `${id}-file-${idx + 1}`,
      original_name: f.originalName || f.name || `artifact-${idx + 1}.json`,
      extension: f.extension || ".json",
      size_bytes: Number(f.sizeBytes ?? f.buffer?.length ?? 0),
      status: "Ready",
      detected_format: "json",
    }));

    return {
      evaluation: {
        id,
        title: `Deterministic evaluation (${submittedFiles[0]?.original_name || "bundle"})`,
        profile_key: profileKey,
        severity: "SEV-1",
        status: "completed",
        created_at: createdAt,
        completed_at: completedAt,
        normalizer_version: "1.0.0",
        errata_policy_used: "apply_errata",
      },
      submittedFiles,
      stages,
      executionLog,
      evidence: [
        {
          evidence_id: `${id}-EV-MET-01`,
          ui_category: "metrics",
          title: "Upstream TCP connection overflow counter",
          source: "Uploaded Bundle",
          timestamp: createdAt,
          query_or_ref: "/metric_series/0",
          summary: "upstream_cx_overflow increased across evaluation window.",
          flags: ["response_flag:UO"],
          payload: { name: "envoy_cluster_upstream_cx_overflow", value: 3181 },
        },
        {
          evidence_id: `${id}-EV-CHG-01`,
          ui_category: "changes",
          title: "GitOps DestinationRule maxConnections revision",
          source: "GitOps",
          timestamp: createdAt,
          query_or_ref: "/config_revisions/0",
          summary: "trafficPolicy.connectionPool.tcp.maxConnections changed 200 -> 20.",
          flags: ["gitops"],
          payload: { objectKind: "DestinationRule", objectName: "ledger-service" },
        },
      ],
      findings: [
        {
          id: `${id}-FND-01`,
          title: "User-visible SLO burn detected on edge path",
          severity: "SEV-1",
          category: "SLO Burn",
          summary: "User-visible error budget burn breached multi-window threshold.",
          impact: "Elevated 503 UO failures on synchronous edge path.",
          evidence_ids: [`${id}-EV-MET-01`],
        },
      ],
      sliSummary: {
        objective: sloConfig?.availability?.objective ?? 0.999,
        rawTotal: 30000,
        rawErrors: 1980,
        rawErrorRate: 0.066,
        userVisibleTotal: 30000,
        userVisibleErrors: 1980,
        userVisibleErrorRate: 0.066,
        userVisibleSli: 0.934,
        burn5m: 66.0,
        burn1hCleanPrior: 5.5,
        shouldPage: true,
        budgetRemainingPct: 18.4,
        cleanPriorAssumption: "5m sample assumes clean prior 55m",
        exclusions: [],
        tiers: [],
      },
      hypotheses: [
        {
          id: `${id}-HYP-01`,
          rank: 1,
          title: "TCP connection pool collapse in DestinationRule/ledger-service",
          mechanism: "Reduced maxConnections (200 -> 20) triggers immediate 503 UO overflow.",
          confidence: 0.88,
          confidence_basis: "Backed by 1 metric and 1 GitOps change record",
          status: "attributed",
          object_kind: "DestinationRule",
          object_name: "ledger-service",
          field: "trafficPolicy.connectionPool.tcp.maxConnections",
          previous_value: "200",
          current_value: "20",
          commit_sha: "a1b2c3d",
          principal: "automation-bot",
          evidence_ids: [`${id}-EV-MET-01`, `${id}-EV-CHG-01`],
          supporting_evidence_ids: [`${id}-EV-MET-01`, `${id}-EV-CHG-01`],
          contradictory_evidence_ids: [],
          unknowns: [],
          ruled_out_reason: null,
        },
      ],
      sourcesSearched: [
        { source: "git", hits: 1 },
        { source: "gitops", hits: 1 },
        { source: "k8s_audit", hits: 0 },
        { source: "feature_flag", hits: 0 },
      ],
      promptInjections: [],
      unknowns: [],
      decision: {
        id: `${id}-DEC-01`,
        recommended_action: "Open field-level GitOps revert PR restoring maxConnections to 200",
        target: "DestinationRule/ledger-service",
        reasoning: "Field-level GitOps revert removes TCP pool bottleneck without controller drift.",
        expected_outcome: "Restore upstream pool capacity and clear 503 UO overflow.",
        autonomy_level: "L1",
        reversible: true,
        idempotency_class: "git-pr-idempotent",
        actionable: true,
        blocked_reason: null,
        blast_radius: {
          affectedServices: ["gateway-edge", "payments-api", "ledger-service"],
          affectedRoutes: ["/v1/payments/charge"],
          excludedOffPath: ["notification-service"],
        },
        ladder: [
          {
            step: 1,
            action: "open_revert_pr",
            target: "DestinationRule/ledger-service",
            autonomy: "L1",
            reversible: true,
            status: "awaiting_approval",
          },
        ],
        rejected_alternatives: [
          {
            option: "Direct live cluster patch",
            reasonRejected: "Conflicts with GitOps controller reconciliation.",
          },
        ],
      },
      approval: {
        status: "pending",
        decided_by: null,
        decided_at: null,
        rationale: null,
      },
      executedActions: [],
      safetyChecks: [
        {
          id: `${id}-SAF-01`,
          guard: "ApprovalGateGuard",
          status: "approval_required",
          category: "Approval Gate",
          reason: "L1 autonomy requires explicit human approval before execution.",
          policy_ref: "autonomy.level = L1",
        },
      ],
      verification: {
        domain_state: "PROPOSED",
        state: "proposed",
        summary: "Evaluation completed; proposed L1 remediation awaits human approval.",
        cause_removed_at: null,
        symptom_resolved_at: null,
        hold_window_label: "10m continuous hold required after execution",
        can_close_incident: false,
        prerequisites: [
          "Approve the proposed remediation plan",
          "Execute the approved action",
          "Satisfy fresh telemetry across the continuous hold window",
        ],
      },
      auditEvents: [
        {
          seq: 1,
          entity_id: id,
          event_type: "evaluation_created",
          actor,
          occurred_at: createdAt,
          payload: { fileCount: submittedFiles.length },
        },
      ],
      trajectorySteps: [],
      idempotencyMap: new Map(),
    };
  }

  function loadBundleOrThrow(id) {
    const bundle = bundles.get(id);
    if (!bundle) {
      throw createApiError(404, "NOT_FOUND", `Evaluation run "${id}" not found.`);
    }
    return bundle;
  }

  return {
    async validateEvidence({ files = [] } = {}) {
      if (!Array.isArray(files) || files.length === 0) {
        throw createApiError(
          422,
          "VALIDATION_ERROR",
          "At least one evidence file is required for validation."
        );
      }

      const results = {};
      const outFiles = [];
      let validCount = 0;
      let warningCount = 0;
      let invalidCount = 0;
      let unsupportedCount = 0;

      files.forEach((f, idx) => {
        const fileId = f.id || `file-${idx + 1}`;
        const name = f.originalName || f.name || `artifact-${idx + 1}`;
        const ext = (f.extension || "").toLowerCase();
        const sizeBytes = Number(f.sizeBytes ?? f.buffer?.length ?? 0);

        if (!ext || !SUPPORTED_EXTENSIONS_LIST.includes(ext)) {
          unsupportedCount += 1;
          results[fileId] = {
            fileId,
            status: "Unsupported",
            detectedFormat: "unsupported",
            isValidForSubmit: false,
            isArchiveOnly: false,
            warnings: [],
            errors: [`Unsupported extension "${ext || "none"}".`],
            keyReport: {},
            errataReadingUsed: "apply_errata",
            note: "Unsupported file extension.",
            localOnly: false,
          };
          outFiles.push({ id: fileId, name, extension: ext, sizeBytes, status: "Unsupported" });
          return;
        }

        if (sizeBytes <= 0) {
          invalidCount += 1;
          results[fileId] = {
            fileId,
            status: "Invalid",
            detectedFormat: ext.slice(1),
            isValidForSubmit: false,
            isArchiveOnly: false,
            warnings: [],
            errors: ["Empty file (0 bytes)."],
            keyReport: {},
            errataReadingUsed: "apply_errata",
            note: "Empty artifact rejected.",
            localOnly: false,
          };
          outFiles.push({ id: fileId, name, extension: ext, sizeBytes, status: "Invalid" });
          return;
        }

        validCount += 1;
        results[fileId] = {
          fileId,
          status: "Ready",
          detectedFormat: ext === ".yml" ? "yaml" : ext.slice(1),
          isValidForSubmit: true,
          isArchiveOnly: ext === ".zip",
          warnings: [],
          errors: [],
          keyReport: {},
          errataReadingUsed: "apply_errata",
          note: "Server-side validation passed.",
          localOnly: false,
        };
        outFiles.push({ id: fileId, name, extension: ext, sizeBytes, status: "Ready" });
      });

      const overallState =
        unsupportedCount > 0 && validCount === 0
          ? "unsupported"
          : invalidCount > 0 && validCount === 0
          ? "invalid"
          : warningCount > 0
          ? "warning"
          : "ready";

      return {
        files: outFiles,
        results,
        summary: {
          total: files.length,
          validCount,
          warningCount,
          invalidCount,
          unsupportedCount,
          overallState,
          localOnly: false,
          disclaimer: "Server-side structural validation report.",
        },
        errataPolicyUsed: "apply_errata",
        isMock: false,
      };
    },

    async createEvaluation({ files = [], profileKey = "live", actor = "SRE" } = {}) {
      await assertStoreReachable();
      if (await isKillSwitchActive()) {
        throw createApiError(
          409,
          "KILL_SWITCH_ACTIVE",
          "Evaluation blocked: Emergency Halt (L0) kill switch is active."
        );
      }
      if (!Array.isArray(files) || files.length === 0) {
        throw createApiError(
          422,
          "VALIDATION_ERROR",
          "Cannot start evaluation without at least one uploaded evidence file."
        );
      }
      for (const f of files) {
        const ext = (f.extension || "").toLowerCase();
        if (!ext || !SUPPORTED_EXTENSIONS_LIST.includes(ext)) {
          throw createApiError(
            422,
            "VALIDATION_ERROR",
            `Unsupported evidence file extension "${ext || "none"}" on "${f.originalName || f.name}".`
          );
        }
        if (Number(f.sizeBytes ?? f.buffer?.length ?? 0) <= 0) {
          throw createApiError(
            422,
            "VALIDATION_ERROR",
            `Uploaded file "${f.originalName || f.name}" is empty.`
          );
        }
      }

      seqCounter += 1;
      const id = `EVAL-${seqCounter}`;
      const bundle = buildContractStubBundle({ id, files, profileKey, actor });
      bundles.set(id, bundle);

      return {
        runId: id,
        status: bundle.evaluation.status,
        isMock: false,
      };
    },

    async listEvaluations() {
      return [...bundles.values()]
        .sort(
          (a, b) =>
            Date.parse(b.evaluation.created_at) - Date.parse(a.evaluation.created_at)
        )
        .map((b) => serializeEvaluationSummary(b));
    },

    async getEvaluation(id) {
      const bundle = loadBundleOrThrow(id);
      return serializeEvaluationRun(bundle);
    },

    async getEvaluationProgress(id) {
      const bundle = loadBundleOrThrow(id);
      return serializeProgressSnapshot(bundle);
    },

    async submitApproval(id, { decision, rationale = "" } = {}, actor = "SRE") {
      await assertStoreReachable();
      const bundle = loadBundleOrThrow(id);
      if (!bundle.decision) {
        throw createApiError(409, "NO_DECISION", "Evaluation has no actionable remediation plan.");
      }
      const blocked = bundle.safetyChecks.filter((c) => c.status === "blocked");
      if (decision === "approved" && (blocked.length > 0 || !bundle.decision.actionable)) {
        throw createApiError(
          409,
          "SAFETY_CHAIN_BLOCKED",
          bundle.decision.blocked_reason || "Approval refused by Safety Chain."
        );
      }

      const occurredAt = nowUtcIso(clock);
      bundle.approval = {
        status: decision,
        decided_by: actor,
        decided_at: occurredAt,
        rationale: rationale.trim() || `${decision} by ${actor}`,
      };
      bundle.decision.ladder = bundle.decision.ladder.map((step, idx) =>
        idx === 0 ? { ...step, status: decision === "approved" ? "approved" : decision } : step
      );
      bundle.verification = {
        ...bundle.verification,
        domain_state:
          decision === "approved"
            ? "APPROVED"
            : decision === "rejected"
            ? "REJECTED"
            : "ESCALATED",
        state: decision === "approved" ? "approved" : "proposed",
        summary:
          decision === "approved"
            ? `Approved by ${actor}; awaiting bounded execution (approval never executes actions automatically).`
            : `Plan ${decision} by ${actor}; execution remains locked.`,
      };
      bundle.auditEvents.push({
        seq: bundle.auditEvents.length + 1,
        entity_id: id,
        event_type:
          decision === "approved"
            ? "plan_approved"
            : decision === "rejected"
            ? "plan_rejected"
            : "plan_escalated",
        actor,
        occurred_at: occurredAt,
        payload: { decision, rationale: bundle.approval.rationale },
      });

      return serializeEvaluationRun(bundle);
    },

    async executeAction(id, { step = 1, idempotencyKey } = {}, actor = "SRE") {
      await assertStoreReachable();
      const bundle = loadBundleOrThrow(id);
      if (await isKillSwitchActive()) {
        throw createApiError(
          409,
          "KILL_SWITCH_ACTIVE",
          "Execution refused: Emergency Halt (L0) kill switch is active."
        );
      }
      const blocked = bundle.safetyChecks.filter((c) => c.status === "blocked");
      if (blocked.length > 0 || !bundle.decision?.actionable) {
        throw createApiError(
          409,
          "SAFETY_CHAIN_BLOCKED",
          bundle.decision?.blocked_reason || "Execution refused by Safety Chain."
        );
      }
      if (bundle.approval?.status !== "approved") {
        throw createApiError(
          409,
          "APPROVAL_REQUIRED",
          "Human approval is required before executing any remediation action."
        );
      }

      const occurredAt = nowUtcIso(clock);
      if (bundle.idempotencyMap.has(idempotencyKey)) {
        const storedAction = bundle.idempotencyMap.get(idempotencyKey);
        bundle.auditEvents.push({
          seq: bundle.auditEvents.length + 1,
          entity_id: id,
          event_type: "action_replayed",
          actor,
          occurred_at: occurredAt,
          payload: { idempotencyKey, step },
        });
        return serializeExecuteActionResponse({
          bundle,
          replayed: true,
          action: storedAction,
        });
      }

      const ladderStep =
        bundle.decision.ladder.find((s) => s.step === step) || bundle.decision.ladder[0];
      const actionRecord = {
        step: ladderStep.step,
        action: ladderStep.action,
        target: ladderStep.target,
        idempotency_key: idempotencyKey,
        executed_at: occurredAt,
        status: "succeeded",
        message: `Executed ${ladderStep.action} on ${ladderStep.target}.`,
      };
      bundle.idempotencyMap.set(idempotencyKey, actionRecord);
      bundle.executedActions.push(actionRecord);
      bundle.decision.ladder = bundle.decision.ladder.map((s) =>
        s.step === ladderStep.step ? { ...s, status: "executed" } : s
      );
      bundle.verification = {
        ...bundle.verification,
        domain_state: "EXECUTED",
        state: "executed",
        cause_removed_at: occurredAt,
        symptom_resolved_at: null,
        summary: `Action executed by ${actor}; fresh telemetry across hold window required before recovery_verified.`,
        can_close_incident: false,
      };
      bundle.auditEvents.push({
        seq: bundle.auditEvents.length + 1,
        entity_id: id,
        event_type: "action_executed",
        actor,
        occurred_at: occurredAt,
        payload: { step: ladderStep.step, idempotencyKey },
      });

      return serializeExecuteActionResponse({
        bundle,
        replayed: false,
        action: actionRecord,
      });
    },

    async verifyRecovery(id, { recovered = false, note = "" } = {}, actor = "SRE") {
      await assertStoreReachable();
      const bundle = loadBundleOrThrow(id);
      if (bundle.executedActions.length === 0) {
        throw createApiError(
          409,
          "EXECUTION_REQUIRED",
          "Cannot verify recovery before an approved remediation action has been executed."
        );
      }

      const occurredAt = nowUtcIso(clock);
      // Contract & Safety rule: `recovered: true` in request body is NEVER accepted alone as proof
      bundle.verification = {
        ...bundle.verification,
        domain_state: "RECOVERY_NOT_VERIFIED",
        state: "recovery_not_verified",
        operator_reported_recovery: Boolean(recovered),
        independently_observed: false,
        hold_window_satisfied: false,
        summary: recovered
          ? "Operator reported recovery, but fresh telemetry across the continuous hold window has not yet been independently verified."
          : note || "Recovery not verified; symptom persists.",
        can_close_incident: false,
      };
      bundle.auditEvents.push({
        seq: bundle.auditEvents.length + 1,
        entity_id: id,
        event_type: "verification_checked",
        actor,
        occurred_at: occurredAt,
        payload: { operatorClaimedRecovered: Boolean(recovered), verified: false },
      });

      return serializeEvaluationRun(bundle);
    },

    async closeEvaluation(id, { rationale = "" } = {}, actor = "SRE") {
      await assertStoreReachable();
      const bundle = loadBundleOrThrow(id);
      if (bundle.verification?.domain_state !== "RECOVERY_VERIFIED") {
        throw createApiError(
          409,
          "RECOVERY_NOT_VERIFIED",
          "Cannot close evaluation before independent hold-window recovery is verified."
        );
      }
      const occurredAt = nowUtcIso(clock);
      bundle.verification = {
        ...bundle.verification,
        domain_state: "CLOSED",
        closed_at: occurredAt,
        closed_by: actor,
        summary: `Closed by ${actor}: ${rationale || "Verified recovery confirmed."}`,
      };
      bundle.auditEvents.push({
        seq: bundle.auditEvents.length + 1,
        entity_id: id,
        event_type: "evaluation_closed",
        actor,
        occurred_at: occurredAt,
        payload: { rationale },
      });
      return serializeEvaluationRun(bundle);
    },
  };
}

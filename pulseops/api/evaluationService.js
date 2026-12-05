import crypto from "node:crypto";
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
 * Backend Evaluation Application Service (Phase 2 Walking Skeleton).
 * Persists all evaluation state in `store` (PostgreSQL or MemoryStore) and raw
 * uploaded evidence via `evidenceStorage`, returning frontend-compatible DTOs
 * strictly through `evaluationSerializer.js`.
 */
export function createEvaluationService({
  store,
  evidenceStorage,
  clock,
  sloConfig,
  dispatchMode = "inline",
  processOutboxTick = null,
}) {
  let seqCounter = 0;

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

  function nextEvaluationId() {
    seqCounter += 1;
    const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
    return `EVAL-${Date.now().toString(36).toUpperCase()}-${String(seqCounter).padStart(2, "0")}${suffix}`;
  }

  async function loadBundleOrThrow(id) {
    const bundle = await store.getEvaluationBundle(id);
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
      const errataPolicy = sloConfig?.errataPolicy || "apply_errata";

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
            errataReadingUsed: errataPolicy,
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
            errataReadingUsed: errataPolicy,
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
          errataReadingUsed: errataPolicy,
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
        errataPolicyUsed: errataPolicy,
        isMock: false,
      };
    },

    async createEvaluation({
      files = [],
      profileKey = "live",
      actor = "SRE",
      beforeOutboxHook = null,
    } = {}) {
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

      const id = nextEvaluationId();
      const createdAt = nowUtcIso(clock);
      const errataPolicyUsed =
        profileKey === "use_original" || profileKey === "part1"
          ? "use_original"
          : sloConfig?.errataPolicy || "apply_errata";

      const submittedFiles = [];
      try {
        for (let idx = 0; idx < files.length; idx += 1) {
          const f = files[idx];
          const fileId = `${id}-file-${idx + 1}`;
          const rawBuffer = Buffer.isBuffer(f.buffer)
            ? f.buffer
            : Buffer.from(f.buffer || "", "utf8");
          const stored = await evidenceStorage.putArtifact({
            evaluationId: id,
            fileId,
            buffer: rawBuffer,
          });
          const ext = (f.extension || "").toLowerCase();
          submittedFiles.push({
            id: fileId,
            original_name: f.originalName || f.name || `artifact-${idx + 1}${ext}`,
            extension: ext,
            mime_type: f.mimeType || "application/octet-stream",
            size_bytes: stored.sizeBytes,
            storage_ref: stored.storageRef,
            sha256: stored.sha256,
            detected_format: ext === ".yml" ? "yaml" : ext.slice(1) || "unknown",
            status: "Ready",
            validation_json: null,
            created_at: createdAt,
          });
        }

        const stages = STAGE_DEFINITIONS.map((def, idx) => ({
          stage_index: idx,
          stage_id: def.id,
          status: "pending",
          detail: "",
          duration_ms: null,
          started_at: null,
          finished_at: null,
        }));

        await store.createEvaluationTx({
          evaluation: {
            id,
            title: `Evaluation (${submittedFiles[0]?.original_name || "bundle"})`,
            profile_key: profileKey || "live",
            severity: "UNATTRIBUTED",
            status: "running",
            normalizer_version: "1.0.0",
            errata_policy_used: errataPolicyUsed,
            sli_summary: null,
            sources_searched: [],
            prompt_injections: [],
            unknowns: [],
            validation_report: null,
            decision: null,
            safetyChecks: [],
            verification: null,
            created_at: createdAt,
            completed_at: null,
            updated_at: createdAt,
          },
          submittedFiles,
          stages,
          auditEvent: {
            entity_id: id,
            event_type: "evaluation_created",
            actor,
            occurred_at: createdAt,
            payload: { fileCount: submittedFiles.length, profileKey },
          },
          outboxEvent: {
            topic: "evaluation.run",
            payload: { evaluationId: id, actor, profileKey },
            available_at: createdAt,
            created_at: createdAt,
          },
          beforeOutboxHook,
        });
      } catch (err) {
        await evidenceStorage.deleteArtifacts(id).catch(() => {});
        throw err;
      }

      if (dispatchMode === "inline" && typeof processOutboxTick === "function") {
        await processOutboxTick();
      }

      const progress = await store.getEvaluationProgressBundle(id);
      return {
        runId: id,
        status: progress?.evaluation?.status || "running",
        isMock: false,
      };
    },

    async listEvaluations() {
      const rows = await store.listEvaluationSummaries();
      return rows.map((b) => serializeEvaluationSummary(b));
    },

    async getEvaluation(id) {
      const bundle = await loadBundleOrThrow(id);
      return serializeEvaluationRun(bundle);
    },

    async getEvaluationProgress(id) {
      const progress = await store.getEvaluationProgressBundle(id);
      if (!progress) {
        throw createApiError(404, "NOT_FOUND", `Evaluation run "${id}" not found.`);
      }
      return serializeProgressSnapshot(progress);
    },

    async submitApproval(id, { decision, rationale = "" } = {}, actor = "SRE") {
      await assertStoreReachable();
      const bundle = await loadBundleOrThrow(id);
      const dec = bundle.decision;
      if (!dec) {
        throw createApiError(409, "NO_DECISION", "Evaluation has no actionable remediation plan.");
      }
      const blocked = (bundle.safetyChecks || []).filter((c) => c.status === "blocked");
      if (decision === "approved" && (blocked.length > 0 || !dec.actionable)) {
        throw createApiError(
          409,
          "SAFETY_CHAIN_BLOCKED",
          dec.blocked_reason || "Approval refused by Safety Chain."
        );
      }

      const occurredAt = nowUtcIso(clock);
      const cleanRationale = rationale.trim() || `${decision} by ${actor}`;
      const updatedDecision = {
        ...dec,
        approval: {
          status: decision,
          decided_by: actor,
          decided_at: occurredAt,
          rationale: cleanRationale,
        },
        ladder: (dec.ladder || []).map((step, idx) =>
          idx === 0 ? { ...step, status: decision === "approved" ? "approved" : decision } : step
        ),
      };

      const updatedVerification = {
        ...(bundle.verification || {}),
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

      await store.updateEvaluation(id, {
        decision: updatedDecision,
        verification: updatedVerification,
        updated_at: occurredAt,
      });

      await store.appendEvaluationAuditEvent({
        evaluationId: id,
        entityId: id,
        eventType:
          decision === "approved"
            ? "plan_approved"
            : decision === "rejected"
            ? "plan_rejected"
            : "plan_escalated",
        actor,
        occurredAt,
        payload: { decision, rationale: cleanRationale },
      });

      const refreshed = await loadBundleOrThrow(id);
      return serializeEvaluationRun(refreshed);
    },

    async executeAction(id, { step = 1, idempotencyKey } = {}, actor = "SRE") {
      await assertStoreReachable();
      const bundle = await loadBundleOrThrow(id);
      if (await isKillSwitchActive()) {
        throw createApiError(
          409,
          "KILL_SWITCH_ACTIVE",
          "Execution refused: Emergency Halt (L0) kill switch is active."
        );
      }
      const dec = bundle.decision;
      const blocked = (bundle.safetyChecks || []).filter((c) => c.status === "blocked");
      if (blocked.length > 0 || !dec?.actionable) {
        throw createApiError(
          409,
          "SAFETY_CHAIN_BLOCKED",
          dec?.blocked_reason || "Execution refused by Safety Chain."
        );
      }
      if (dec.approval?.status !== "approved") {
        throw createApiError(
          409,
          "APPROVAL_REQUIRED",
          "Human approval is required before executing any remediation action."
        );
      }

      const occurredAt = nowUtcIso(clock);
      const existingAction = (dec.executedActions || []).find(
        (a) => a.idempotency_key === idempotencyKey || a.idempotencyKey === idempotencyKey
      );
      if (existingAction) {
        await store.appendEvaluationAuditEvent({
          evaluationId: id,
          entityId: id,
          eventType: "action_replayed",
          actor,
          occurredAt,
          payload: { idempotencyKey, step },
        });
        const replayedBundle = await loadBundleOrThrow(id);
        return serializeExecuteActionResponse({
          bundle: replayedBundle,
          replayed: true,
          action: existingAction,
        });
      }

      const ladderStep = (dec.ladder || []).find((s) => s.step === step) || dec.ladder?.[0];
      if (!ladderStep) {
        throw createApiError(404, "NOT_FOUND", `Recovery step ${step} not found.`);
      }

      const actionRecord = {
        step: ladderStep.step,
        action: ladderStep.action,
        target: ladderStep.target,
        idempotency_key: idempotencyKey,
        executed_at: occurredAt,
        status: "succeeded",
        message: `Executed ${ladderStep.action} on ${ladderStep.target}.`,
      };

      const updatedDecision = {
        ...dec,
        executedActions: [...(dec.executedActions || []), actionRecord],
        ladder: (dec.ladder || []).map((s) =>
          s.step === ladderStep.step ? { ...s, status: "executed" } : s
        ),
      };

      const updatedVerification = {
        ...(bundle.verification || {}),
        domain_state: "EXECUTED",
        state: "executed",
        cause_removed_at: bundle.verification?.cause_removed_at || occurredAt,
        symptom_resolved_at: null,
        summary: `Action executed by ${actor}; fresh telemetry across hold window required before recovery_verified.`,
        can_close_incident: false,
      };

      await store.updateEvaluation(id, {
        decision: updatedDecision,
        verification: updatedVerification,
        updated_at: occurredAt,
      });

      await store.appendEvaluationAuditEvent({
        evaluationId: id,
        entityId: id,
        eventType: "action_executed",
        actor,
        occurredAt,
        payload: { step: ladderStep.step, idempotencyKey },
      });

      const refreshed = await loadBundleOrThrow(id);
      return serializeExecuteActionResponse({
        bundle: refreshed,
        replayed: false,
        action: actionRecord,
      });
    },

    async verifyRecovery(id, { recovered = false, note = "" } = {}, actor = "SRE") {
      await assertStoreReachable();
      const bundle = await loadBundleOrThrow(id);
      const executed = bundle.decision?.executedActions || [];
      if (executed.length === 0) {
        throw createApiError(
          409,
          "EXECUTION_REQUIRED",
          "Cannot verify recovery before an approved remediation action has been executed."
        );
      }

      const occurredAt = nowUtcIso(clock);
      // `recovered: true` in request body is NEVER accepted alone as proof
      const updatedVerification = {
        ...(bundle.verification || {}),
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

      await store.updateEvaluation(id, {
        verification: updatedVerification,
        updated_at: occurredAt,
      });

      await store.appendEvaluationAuditEvent({
        evaluationId: id,
        entityId: id,
        eventType: "verification_checked",
        actor,
        occurredAt,
        payload: { operatorClaimedRecovered: Boolean(recovered), verified: false },
      });

      const refreshed = await loadBundleOrThrow(id);
      return serializeEvaluationRun(refreshed);
    },

    async closeEvaluation(id, { rationale = "" } = {}, actor = "SRE") {
      await assertStoreReachable();
      const bundle = await loadBundleOrThrow(id);
      if (bundle.verification?.domain_state !== "RECOVERY_VERIFIED") {
        throw createApiError(
          409,
          "RECOVERY_NOT_VERIFIED",
          "Cannot close evaluation before independent hold-window recovery is verified."
        );
      }
      const occurredAt = nowUtcIso(clock);
      const updatedVerification = {
        ...bundle.verification,
        domain_state: "CLOSED",
        closed_at: occurredAt,
        closed_by: actor,
        summary: `Closed by ${actor}: ${rationale || "Verified recovery confirmed."}`,
      };

      await store.updateEvaluation(id, {
        verification: updatedVerification,
        updated_at: occurredAt,
      });

      await store.appendEvaluationAuditEvent({
        evaluationId: id,
        entityId: id,
        eventType: "evaluation_closed",
        actor,
        occurredAt,
        payload: { rationale },
      });

      const refreshed = await loadBundleOrThrow(id);
      return serializeEvaluationRun(refreshed);
    },
  };
}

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
import { assertEvaluationTransition } from "../core/fsm.js";
import { evaluateEvaluationSafetyChain } from "../core/safetyChain.js";
import { evaluateVerificationHold } from "../core/verificationHold.js";
import { generateEvaluationPirMarkdown } from "../core/learning.js";
import { validateAndNormalizeArtifacts } from "../core/evidence/validate.js";
import { decodeUploadedArtifacts, unpackZipBufferSafely } from "../adapters/evidenceParser.js";

const AUTHORIZING_ROLES = ["SRE", "Platform Engineer", "Service Owner"];

/**
 * Backend Evaluation Application Service (Phase 3 Authority Hardened).
 * Persists all evaluation state in `store` (PostgreSQL or MemoryStore) and raw
 * uploaded evidence via `evidenceStorage`, returning frontend-compatible DTOs
 * strictly through `evaluationSerializer.js`.
 */
export function createEvaluationService({
  store,
  evidenceStorage,
  verificationTelemetry = null,
  selfTelemetry = null,
  clock,
  sloConfig,
  agentConfig,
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
    async validateEvidence({ files = [], errataPolicy } = {}) {
      if (!Array.isArray(files) || files.length === 0) {
        throw createApiError(
          422,
          "VALIDATION_ERROR",
          "At least one evidence file is required for validation."
        );
      }
      const policy = errataPolicy || sloConfig?.errataPolicy || "apply_errata";
      const decoded = decodeUploadedArtifacts(files);
      const report = validateAndNormalizeArtifacts(decoded, {
        evaluationId: "VAL",
        errataPolicy: policy,
      });

      return {
        files: report.files,
        results: report.results,
        summary: report.summary,
        errataPolicyUsed: report.errataPolicyUsed,
        normalizerVersion: report.normalizerVersion,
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
        if (selfTelemetry?.recordSafetyBlock) selfTelemetry.recordSafetyBlock();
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
        const rawCheckBuf = Buffer.isBuffer(f.buffer)
          ? f.buffer
          : Buffer.from(f.buffer || "", "utf8");
        if (ext === ".zip") {
          try {
            unpackZipBufferSafely(rawCheckBuf);
          } catch (zipErr) {
            throw createApiError(
              422,
              "VALIDATION_ERROR",
              zipErr?.message || "Unsafe ZIP archive rejected."
            );
          }
        } else if (rawCheckBuf.includes(0)) {
          throw createApiError(
            422,
            "VALIDATION_ERROR",
            `Binary content disguised as "${ext}" is not permitted.`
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

      if (selfTelemetry?.recordEvaluation) {
        selfTelemetry.recordEvaluation();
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

    async submitApproval(
      id,
      { decision, rationale = "", beforeAuditHook = null } = {},
      actor = "SRE"
    ) {
      await assertStoreReachable();
      if (!AUTHORIZING_ROLES.includes(actor)) {
        throw createApiError(
          403,
          "FORBIDDEN_ROLE",
          `Role "${actor}" is not authorized to approve or reject plans.`
        );
      }

      const bundle = await loadBundleOrThrow(id);
      const dec = bundle.decision;
      if (!dec) {
        throw createApiError(409, "NO_DECISION", "Evaluation has no actionable remediation plan.");
      }

      const currentDomainState = bundle.verification?.domain_state || "PROPOSED";
      const targetDomainState =
        decision === "approved"
          ? "APPROVED"
          : decision === "rejected"
          ? "REJECTED"
          : "ESCALATED";

      assertEvaluationTransition(currentDomainState, targetDomainState, { actorKind: "human" });

      const ksActive = await isKillSwitchActive();
      const firstStep = dec.ladder?.[0] || {};
      const chain = evaluateEvaluationSafetyChain({
        action: {
          action: firstStep.action || "open_revert_pr",
          target: dec.target,
          idempotencyClass: "idempotent",
          reversible: dec.reversible !== false,
          autonomy: firstStep.autonomy || dec.autonomy_level || "L1",
          requiresApproval: true,
        },
        agentConfig,
        sloConfig,
        killSwitchActive: ksActive,
        insufficientEvidence: !dec.actionable && (bundle.safetyChecks || []).some((c) => c.guard === "EvidenceSufficiencyGuard" && c.status === "blocked"),
      });

      const persistedBlocked = (bundle.safetyChecks || []).some((c) => c.status === "blocked");
      if (decision === "approved" && ksActive) {
        throw createApiError(
          409,
          "KILL_SWITCH_ACTIVE",
          "Approval refused: Emergency Halt (L0) kill switch is active."
        );
      }
      if (decision === "approved" && (persistedBlocked || !dec.actionable || !chain.actionable)) {
        throw createApiError(
          409,
          "SAFETY_CHAIN_BLOCKED",
          dec.blocked_reason || chain.blockedReason || "Approval refused by Safety Chain."
        );
      }

      const occurredAt = nowUtcIso(clock);
      const cleanRationale = rationale.trim() || `${decision} by ${actor}`;
      const approvalObj = {
        status: decision,
        decided_by: actor,
        decided_at: occurredAt,
        rationale: cleanRationale,
      };
      const updatedDecision = {
        ...dec,
        autonomy_level: chain.autonomyLevel,
        approval: approvalObj,
        ladder: (dec.ladder || []).map((step, idx) =>
          idx === 0 ? { ...step, status: decision === "approved" ? "approved" : decision } : step
        ),
      };

      const updatedVerification = {
        ...(bundle.verification || {}),
        domain_state: targetDomainState,
        state: decision === "approved" ? "approved" : "proposed",
        summary:
          decision === "approved"
            ? `Approved by ${actor}; awaiting bounded execution (approval never executes actions automatically).`
            : `Plan ${decision} by ${actor}; execution remains locked.`,
        can_close_incident: false,
      };

      await store.saveApprovalTx({
        evaluationId: id,
        decisionId: dec.id,
        approval: approvalObj,
        decision: updatedDecision,
        verification: updatedVerification,
        auditEvent: {
          entity_id: id,
          event_type:
            decision === "approved"
              ? "plan_approved"
              : decision === "rejected"
              ? "plan_rejected"
              : "plan_escalated",
          actor,
          occurred_at: occurredAt,
          payload: { decision, rationale: cleanRationale, autonomyLevel: chain.autonomyLevel },
        },
        beforeAuditHook,
      });

      const refreshed = await loadBundleOrThrow(id);
      return serializeEvaluationRun(refreshed);
    },

    async executeAction(
      id,
      { step = 1, idempotencyKey, dryRun = false, simulateStepFailure = false } = {},
      actor = "SRE"
    ) {
      await assertStoreReachable();
      if (!AUTHORIZING_ROLES.includes(actor)) {
        throw createApiError(
          403,
          "FORBIDDEN_ROLE",
          `Role "${actor}" is not authorized to execute remediation actions.`
        );
      }

      const bundle = await loadBundleOrThrow(id);
      const occurredAt = nowUtcIso(clock);

      // 1. Check durable idempotency store first so legitimate retries replay cleanly
      const existingIdem =
        typeof store.getIdempotencyKeyRecord === "function"
          ? await store.getIdempotencyKeyRecord(id, idempotencyKey)
          : null;
      if (existingIdem) {
        if (existingIdem.step !== undefined && Number(existingIdem.step) !== Number(step)) {
          throw createApiError(
            409,
            "IDEMPOTENCY_KEY_CONFLICT",
            `Idempotency key "${idempotencyKey}" was already used for step ${existingIdem.step}, cannot reuse for step ${step}.`
          );
        }
        await store.appendEvaluationAuditEvent({
          evaluationId: id,
          entityId: id,
          eventType: "action_replayed",
          actor,
          occurredAt,
          payload: { idempotencyKey, step },
        });
        const replayedBundle = await loadBundleOrThrow(id);
        const storedAct =
          (replayedBundle.decision?.executedActions || []).find(
            (a) => a.idempotency_key === idempotencyKey
          ) || existingIdem.actionRecord;
        return serializeExecuteActionResponse({
          bundle: replayedBundle,
          replayed: true,
          action: storedAct,
        });
      }

      // 2. Kill switch Boundary 3: refuse immediately before executing any action/tool
      if (await isKillSwitchActive()) {
        if (selfTelemetry?.recordSafetyBlock) selfTelemetry.recordSafetyBlock();
        throw createApiError(
          409,
          "KILL_SWITCH_ACTIVE",
          "Execution refused: Emergency Halt (L0) kill switch is active."
        );
      }
      const dec = bundle.decision;
      if (!dec) {
        throw createApiError(409, "NO_DECISION", "Evaluation has no remediation decision.");
      }

      const blocked = (bundle.safetyChecks || []).filter((c) => c.status === "blocked");
      if (blocked.length > 0 || !dec.actionable) {
        if (selfTelemetry?.recordSafetyBlock) selfTelemetry.recordSafetyBlock();
        throw createApiError(
          409,
          "SAFETY_CHAIN_BLOCKED",
          dec.blocked_reason || "Execution refused by Safety Chain."
        );
      }
      if (dec.approval?.status !== "approved") {
        if (selfTelemetry?.recordSafetyBlock) selfTelemetry.recordSafetyBlock();
        throw createApiError(
          409,
          "APPROVAL_REQUIRED",
          "Human approval is required before executing any remediation action."
        );
      }

      const currentDomainState = bundle.verification?.domain_state || "PROPOSED";
      assertEvaluationTransition(currentDomainState, "EXECUTED", {
        approvalStatus: dec.approval?.status,
      });

      const ladderStep = (dec.ladder || []).find((s) => s.step === step) || dec.ladder?.[0];
      if (!ladderStep) {
        throw createApiError(404, "NOT_FOUND", `Recovery step ${step} not found.`);
      }

      const actionId = `${id}-ACT-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const actionRecord = {
        id: actionId,
        step: ladderStep.step,
        action: ladderStep.action,
        target: ladderStep.target,
        idempotency_key: idempotencyKey,
        executed_at: occurredAt,
        status: "queued",
        saga_log: [],
        outcome: null,
        message: `Queued ${ladderStep.action} on ${ladderStep.target} for Saga execution.`,
        actor,
      };

      const updatedDecision = {
        ...dec,
        ladder: (dec.ladder || []).map((s) =>
          s.step === ladderStep.step ? { ...s, status: "approved" } : s
        ),
      };

      try {
        await store.enqueueEvaluationActionTx({
          evaluationId: id,
          decisionId: dec.id,
          actionRecord,
          idempotencyRecord: {
            idempotency_key: idempotencyKey,
            step: ladderStep.step,
            response_json: actionRecord,
          },
          decision: updatedDecision,
          verification: bundle.verification,
          auditEvent: {
            entity_id: id,
            event_type: "action_queued",
            actor,
            occurred_at: occurredAt,
            payload: { actionId, step: ladderStep.step, idempotencyKey, dryRun: Boolean(dryRun) },
          },
          outboxEvent: {
            topic: "evaluation.execute_action",
            payload: {
              evaluationId: id,
              actionId,
              step: ladderStep.step,
              action: ladderStep.action,
              target: ladderStep.target,
              idempotencyKey,
              actor,
              dryRun: Boolean(dryRun),
              simulateStepFailure: Boolean(simulateStepFailure),
            },
            available_at: occurredAt,
            created_at: occurredAt,
          },
        });
      } catch (err) {
        // Concurrent duplicate submission caught cleanly by UNIQUE(evaluation_id, idempotency_key)
        if (err?.code === "23505") {
          const existing = await store.getIdempotencyKeyRecord(id, idempotencyKey);
          await store.appendEvaluationAuditEvent({
            evaluationId: id,
            entityId: id,
            eventType: "action_replayed",
            actor,
            occurredAt: nowUtcIso(clock),
            payload: { idempotencyKey, step, concurrentRace: true },
          });
          const replayedBundle = await loadBundleOrThrow(id);
          const storedAct =
            (replayedBundle.decision?.executedActions || []).find(
              (a) => a.idempotency_key === idempotencyKey
            ) || existing?.actionRecord;
          return serializeExecuteActionResponse({
            bundle: replayedBundle,
            replayed: true,
            action: storedAct,
          });
        }
        throw err;
      }

      if (dispatchMode === "inline" && typeof processOutboxTick === "function") {
        await processOutboxTick();
      }

      const refreshed = await loadBundleOrThrow(id);
      const finalAction =
        (refreshed.decision?.executedActions || []).find(
          (a) => a.id === actionId || a.idempotency_key === idempotencyKey
        ) || actionRecord;

      return serializeExecuteActionResponse({
        bundle: refreshed,
        replayed: false,
        action: finalAction,
      });
    },

    async verifyRecovery(
      id,
      {
        recovered = false,
        note = "",
        forceFreshSample = false,
        simulateRegression = false,
        observedAt = null,
        sampleOverride = null,
      } = {},
      actor = "SRE"
    ) {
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
      const currentDomainState = bundle.verification?.domain_state || "EXECUTED";
      const sample = verificationTelemetry
        ? await verificationTelemetry.sampleRecovery(id, {
            forceFreshSample,
            simulateRegression,
            observedAt,
            sampleOverride,
            bypassCache: true,
          })
        : sampleOverride || { hasFreshSample: false };

      const holdSeconds =
        bundle.verification?.hold_seconds ??
        sloConfig?.safety?.holdWindowSeconds ??
        600;

      const holdOutcome = evaluateVerificationHold({
        currentVerification: bundle.verification || {},
        sample,
        operatorReported: Boolean(recovered),
        note,
        holdSeconds,
        nowUtc: occurredAt,
      });

      const nextDomainState = holdOutcome.verification.domain_state;
      if (
        nextDomainState === "RECOVERY_VERIFIED" &&
        currentDomainState !== "VERIFYING" &&
        currentDomainState !== "RECOVERY_VERIFIED"
      ) {
        assertEvaluationTransition(currentDomainState, "VERIFYING");
        assertEvaluationTransition("VERIFYING", "RECOVERY_VERIFIED");
      } else if (!(currentDomainState === "RECOVERY_VERIFIED" && nextDomainState === "RECOVERY_VERIFIED")) {
        assertEvaluationTransition(currentDomainState, nextDomainState);
      }

      if (selfTelemetry?.recordVerification) {
        selfTelemetry.recordVerification({
          verified: nextDomainState === "RECOVERY_VERIFIED",
          bypassedCache: Boolean(sample?.metadata?.bypassedCache),
        });
      }

      await store.saveVerificationTx({
        evaluationId: id,
        verification: holdOutcome.verification,
        auditEvent: {
          entity_id: id,
          event_type: "verification_checked",
          actor,
          occurred_at: occurredAt,
          payload: {
            operatorClaimedRecovered: Boolean(recovered),
            verified: nextDomainState === "RECOVERY_VERIFIED",
            reasonCode: holdOutcome.reasonCode,
            accepted: holdOutcome.accepted,
            bypassedCache: Boolean(sample?.metadata?.bypassedCache),
          },
        },
      });

      if (
        holdOutcome.reasonCode === "HOLD_IN_PROGRESS" &&
        dispatchMode === "async" &&
        typeof store.enqueueVerificationHoldJob === "function"
      ) {
        await store.enqueueVerificationHoldJob({
          evaluationId: id,
          payload: { forceFreshSample: true, note },
          createdAt: occurredAt,
        });
      }

      const refreshed = await loadBundleOrThrow(id);
      return serializeEvaluationRun(refreshed);
    },

    async closeEvaluation(id, { rationale = "", pirSummary = "", actorKind = "human" } = {}, actor = "SRE") {
      await assertStoreReachable();
      const effectiveActorKind = actor === "agent" || actorKind === "agent" ? "agent" : "human";
      if (effectiveActorKind !== "agent" && !AUTHORIZING_ROLES.includes(actor)) {
        throw createApiError(
          403,
          "FORBIDDEN_ROLE",
          `Role "${actor}" is not authorized to close an evaluation.`
        );
      }
      const bundle = await loadBundleOrThrow(id);
      const ver = bundle.verification || {};
      const currentState = ver.domain_state || "PROPOSED";
      const fsmCtx = {
        actorKind: effectiveActorKind,
        independentlyObserved: Boolean(ver.independently_observed),
        holdWindowSatisfied: Boolean(ver.hold_window_satisfied),
        causeRemovedAt: ver.cause_removed_at,
        symptomResolvedAt: ver.symptom_resolved_at,
      };
      if (currentState !== "HUMAN_CLOSURE") {
        assertEvaluationTransition(currentState, "HUMAN_CLOSURE", fsmCtx);
      }
      assertEvaluationTransition("HUMAN_CLOSURE", "CLOSED", fsmCtx);

      const occurredAt = nowUtcIso(clock);
      const updatedVerification = {
        ...ver,
        domain_state: "CLOSED",
        closed_at: occurredAt,
        closed_by: actor,
        can_close_incident: false,
        summary: `Closed by ${actor}: ${rationale || "Verified recovery confirmed."}`,
        updated_at: occurredAt,
      };

      await store.saveVerificationTx({
        evaluationId: id,
        verification: updatedVerification,
        auditEvent: {
          entity_id: id,
          event_type: "evaluation_closed",
          actor,
          occurred_at: occurredAt,
          payload: { rationale, actorKind: effectiveActorKind },
        },
      });

      const postCloseBundle = await loadBundleOrThrow(id);
      const basePir = generateEvaluationPirMarkdown({
        evaluation: postCloseBundle.evaluation,
        findings: postCloseBundle.findings,
        hypotheses: postCloseBundle.hypotheses,
        decision: postCloseBundle.decision,
        verification: postCloseBundle.verification,
        auditEvents: postCloseBundle.auditEvents,
        learningRecords: postCloseBundle.learningRecords || [],
      });
      const pirMarkdown = String(pirSummary || "").trim()
        ? `${basePir}\n\n## Operator Summary\n${String(pirSummary).trim()}\n`
        : basePir;

      if (typeof store.saveLearningRecordTx === "function") {
        await store.saveLearningRecordTx({
          record: {
            id: `${id}-pir-${crypto.randomBytes(3).toString("hex")}`,
            evaluation_id: id,
            record_type: "pir",
            field: "closure",
            object_name: postCloseBundle.decision?.target || null,
            old_value: { domainState: currentState },
            new_value: { domainState: "CLOSED", closedBy: actor },
            rationale: rationale || "Human closure completed after hold verification.",
            pir_markdown: pirMarkdown,
            calibration: null,
            actor,
            created_at: occurredAt,
          },
          auditEvent: {
            entity_id: id,
            event_type: "pir_generated",
            actor,
            occurred_at: occurredAt,
            payload: { hasPirSummary: Boolean(String(pirSummary || "").trim()) },
          },
        });
      }

      const refreshed = await loadBundleOrThrow(id);
      return serializeEvaluationRun(refreshed);
    },

    async recordCorrection(
      id,
      { field = "hypothesis", objectName = null, oldValue = null, newValue = null, rationale = "" } = {},
      actor = "SRE"
    ) {
      await assertStoreReachable();
      if (!AUTHORIZING_ROLES.includes(actor)) {
        throw createApiError(
          403,
          "FORBIDDEN_ROLE",
          `Role "${actor}" is not authorized to record evaluation corrections.`
        );
      }
      if (!String(rationale || "").trim()) {
        throw createApiError(
          422,
          "VALIDATION_ERROR",
          "Correction rationale must not be empty.",
          "Provide a clear explanation of why the attribution or finding is being corrected."
        );
      }
      await loadBundleOrThrow(id);
      const occurredAt = nowUtcIso(clock);
      const corrId = `${id}-corr-${crypto.randomBytes(3).toString("hex")}`;

      if (typeof store.saveLearningRecordTx === "function") {
        await store.saveLearningRecordTx({
          record: {
            id: corrId,
            evaluation_id: id,
            record_type: "correction",
            field: String(field || "hypothesis"),
            object_name: objectName ? String(objectName) : null,
            old_value: oldValue ?? null,
            new_value: newValue ?? null,
            rationale: String(rationale).trim(),
            pir_markdown: null,
            calibration: null,
            actor,
            created_at: occurredAt,
          },
          auditEvent: {
            entity_id: id,
            event_type: "correction_recorded",
            actor,
            occurred_at: occurredAt,
            payload: { field, objectName, rationale: String(rationale).trim() },
          },
        });
      }

      if (typeof store.saveCorrection === "function") {
        await store.saveCorrection({
          id: corrId,
          incidentId: id,
          field: String(field || "hypothesis"),
          objectName: objectName ? String(objectName) : null,
          oldValue: oldValue ?? null,
          newValue: newValue ?? null,
          rationale: String(rationale).trim(),
          actor,
          createdAt: occurredAt,
        });
      }

      const refreshed = await loadBundleOrThrow(id);
      return serializeEvaluationRun(refreshed);
    },

    async getPir(id) {
      await assertStoreReachable();
      const bundle = await loadBundleOrThrow(id);
      if (bundle.pir) {
        return bundle.pir;
      }
      const markdown = generateEvaluationPirMarkdown({
        evaluation: bundle.evaluation,
        findings: bundle.findings,
        hypotheses: bundle.hypotheses,
        decision: bundle.decision,
        verification: bundle.verification,
        auditEvents: bundle.auditEvents,
        learningRecords: bundle.learningRecords || [],
      });
      return {
        incidentId: id,
        recordId: null,
        generatedAt: nowUtcIso(clock),
        markdown,
      };
    },
  };
}

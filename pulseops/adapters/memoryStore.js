import { createDomainEvent } from "../core/events.js";

/**
 * In-memory AuditStore + full Repository implementation (used for fast unit/integration
 * tests and when PostgreSQL is not configured). Enforces UNIQUE(incident_id, idempotency_key)
 * and fail-closed healthy simulation.
 */
export function createMemoryStore() {
  let healthy = true;
  let seqCounter = 1;
  let outboxSeq = 1;

  const events = [];
  const incidents = new Map();
  const observations = new Map();
  const counters = new Map();
  const actionsByIncident = new Map();
  const outbox = [];
  const trajectories = new Map();
  const corrections = [];
  const platformState = new Map();
  const evaluations = new Map();
  const evalOutbox = [];
  let evalOutboxSeq = 1;
  let evalAuditSeq = 1;

  // Fail-closed guard throwing 503 STORE_UNREACHABLE when store health is toggled off
  function assertHealthy() {
    if (!healthy) {
      const err = new Error("Primary state store unreachable (fail-closed READ-ONLY mode).");
      err.status = 503;
      err.code = "STORE_UNREACHABLE";
      err.detail = "Verify PostgreSQL connection before performing mutating operations.";
      throw err;
    }
  }

  return {
    kind: "memory",

    setHealthy(flag) {
      healthy = Boolean(flag);
    },

    async ping() {
      return healthy;
    },

    async appendEvent({ entityId, eventType, actor, occurredAt, payload = {} }) {
      assertHealthy();
      const ev = createDomainEvent({
        seq: seqCounter++,
        entityId,
        eventType,
        actor,
        occurredAt,
        payload,
      });
      events.push(ev);
      return ev;
    },

    async getHistory(entityId) {
      return events.filter((e) => e.entityId === entityId);
    },

    async saveIncident(inc) {
      assertHealthy();
      const copy = structuredClone(inc);
      incidents.set(inc.id, copy);
      if (!actionsByIncident.has(inc.id)) actionsByIncident.set(inc.id, []);
      return copy;
    },

    async getIncident(id) {
      const found = incidents.get(id);
      return found ? structuredClone(found) : null;
    },

    async listIncidents({ status, severity, service } = {}) {
      let list = [...incidents.values()];
      if (status) list = list.filter((i) => i.status === status);
      if (severity) list = list.filter((i) => i.severity === severity);
      if (service) {
        list = list.filter((i) => i.blastRadius?.affectedServices?.includes(service));
      }
      list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return list.map((i) => structuredClone(i));
    },

    async saveObservations(incidentId, rows = []) {
      assertHealthy();
      observations.set(incidentId, structuredClone(rows));
    },

    async getObservations(incidentId) {
      return structuredClone(observations.get(incidentId) || []);
    },

    async saveCounters(incidentId, seriesList = []) {
      assertHealthy();
      counters.set(incidentId, structuredClone(seriesList));
    },

    async getCounters(incidentId) {
      return structuredClone(counters.get(incidentId) || []);
    },

    async getActionByIdempotencyKey(incidentId, idempotencyKey) {
      const list = actionsByIncident.get(incidentId) || [];
      const found = list.find((a) => a.idempotencyKey === idempotencyKey);
      return found ? structuredClone(found) : null;
    },

    async listActions(incidentId) {
      return structuredClone(actionsByIncident.get(incidentId) || []);
    },

    // Atomically record action, enqueue outbox job, and append audit event
    async recordActionAndOutbox({ incidentId, actionRecord, outboxTopic, outboxPayload, event }) {
      assertHealthy();
      const list = actionsByIncident.get(incidentId) || [];
      if (list.some((a) => a.idempotencyKey === actionRecord.idempotencyKey)) {
        const err = new Error("Duplicate idempotency_key");
        err.code = "23505";
        throw err;
      }
      list.push(structuredClone(actionRecord));
      actionsByIncident.set(incidentId, list);

      const obRow = {
        id: outboxSeq++,
        topic: outboxTopic,
        payload: structuredClone(outboxPayload),
        status: "PENDING",
        attempts: 0,
        createdAt: new Date().toISOString(),
        processedAt: null,
      };
      outbox.push(obRow);

      let ev = null;
      if (event) {
        ev = await this.appendEvent(event);
      }
      return { action: structuredClone(actionRecord), outbox: structuredClone(obRow), event: ev };
    },

    async updateActionOutcome(incidentId, actionId, status, outcome) {
      assertHealthy();
      const list = actionsByIncident.get(incidentId) || [];
      const target = list.find((a) => a.id === actionId);
      if (target) {
        target.status = status;
        target.outcome = structuredClone(outcome);
      }
      return target ? structuredClone(target) : null;
    },

    // Claim the oldest pending outbox row for worker execution
    async claimNextOutbox() {
      if (!healthy) return null;
      const row = outbox.find((r) => r.status === "PENDING");
      if (!row) return null;
      row.status = "PROCESSING";
      row.attempts += 1;
      return structuredClone(row);
    },

    async completeOutbox(outboxId) {
      assertHealthy();
      const row = outbox.find((r) => r.id === outboxId);
      if (row) {
        row.status = "DONE";
        row.processedAt = new Date().toISOString();
      }
    },

    async failOutbox(outboxId) {
      if (!healthy) return;
      const row = outbox.find((r) => r.id === outboxId);
      if (row) {
        row.status = "FAILED";
        row.processedAt = new Date().toISOString();
      }
    },

    async getOutboxStats() {
      const pending = outbox.filter((r) => r.status === "PENDING" || r.status === "PROCESSING");
      let oldestAgeMs = 0;
      if (pending.length > 0) {
        const oldestMs = Math.min(...pending.map((r) => new Date(r.createdAt).getTime()));
        oldestAgeMs = Math.max(0, Date.now() - oldestMs);
      }
      return { pendingCount: pending.length, queueAgeMs: oldestAgeMs };
    },

    async replaceTrajectory(incidentId, steps = []) {
      assertHealthy();
      trajectories.set(incidentId, structuredClone(steps));
    },

    async saveTrajectoryStep(incidentId, step) {
      assertHealthy();
      const existing = trajectories.get(incidentId) || [];
      existing.push(structuredClone(step));
      trajectories.set(incidentId, existing);
    },

    async getTrajectory(incidentId) {
      return structuredClone(trajectories.get(incidentId) || []);
    },

    async saveCorrection(correction) {
      assertHealthy();
      corrections.unshift(structuredClone(correction));
      return correction;
    },

    async listCorrections() {
      return structuredClone(corrections);
    },

    async getPlatformState(key, fallback = null) {
      return platformState.has(key) ? structuredClone(platformState.get(key)) : fallback;
    },

    async setPlatformState(key, value) {
      assertHealthy();
      platformState.set(key, structuredClone(value));
      return value;
    },

    async ensureMigrated() {
      return [];
    },

    async createEvaluationTx({
      evaluation,
      submittedFiles = [],
      stages = [],
      auditEvent = null,
      outboxEvent = null,
      beforeOutboxHook = null,
    }) {
      assertHealthy();
      const snapshot = {
        evaluation: structuredClone(evaluation),
        submittedFiles: structuredClone(submittedFiles),
        stages: structuredClone(stages),
        executionLog: [],
        evidence: [],
        findings: [],
        hypotheses: [],
        auditEvents: auditEvent
          ? [{ seq: 1, global_seq: evalAuditSeq++, evaluation_id: evaluation.id, ...structuredClone(auditEvent) }]
          : [],
        trajectorySteps: [],
      };
      if (typeof beforeOutboxHook === "function") {
        await beforeOutboxHook(null);
      }
      let job = null;
      if (outboxEvent) {
        job = {
          id: evalOutboxSeq++,
          evaluationId: evaluation.id,
          topic: outboxEvent.topic,
          payload: structuredClone(outboxEvent.payload || {}),
          status: "pending",
          attempts: 0,
          availableAt: outboxEvent.available_at || evaluation.created_at,
          createdAt: outboxEvent.created_at || evaluation.created_at,
          claimedAt: null,
          processedAt: null,
          lastError: null,
        };
        evalOutbox.push(job);
      }
      evaluations.set(evaluation.id, snapshot);
      return { evaluationId: evaluation.id, outboxJob: structuredClone(job) };
    },

    async claimNextEvaluationJob({ topics = null, nowUtc = new Date().toISOString() } = {}) {
      if (!healthy) return null;
      const job = evalOutbox.find(
        (j) =>
          j.status === "pending" &&
          (!j.availableAt || j.availableAt <= nowUtc) &&
          (!topics || topics.length === 0 || topics.includes(j.topic))
      );
      if (!job) return null;
      job.status = "processing";
      job.claimedAt = nowUtc;
      job.attempts += 1;
      return structuredClone(job);
    },

    async requeueInterruptedJobs() {
      let count = 0;
      for (const j of evalOutbox) {
        if (j.status === "processing") {
          j.status = "pending";
          j.claimedAt = null;
          count += 1;
        }
      }
      return count;
    },

    async completeEvaluationJob(jobId, nowUtc = new Date().toISOString()) {
      assertHealthy();
      const job = evalOutbox.find((j) => j.id === jobId);
      if (job) {
        job.status = "done";
        job.processedAt = nowUtc;
      }
    },

    async failEvaluationJob(jobId, errorMessage = "", nowUtc = new Date().toISOString()) {
      if (!healthy) return;
      const job = evalOutbox.find((j) => j.id === jobId);
      if (job) {
        job.status = "failed";
        job.lastError = String(errorMessage || "Unknown error");
        job.processedAt = nowUtc;
      }
    },

    async getEvaluationOutboxStats() {
      const pending = evalOutbox.filter((j) => j.status === "pending" || j.status === "processing");
      const failed = evalOutbox.filter((j) => j.status === "failed");
      let oldestAgeMs = 0;
      if (pending.length > 0) {
        const oldestMs = Math.min(...pending.map((j) => new Date(j.createdAt).getTime()));
        oldestAgeMs = Math.max(0, Date.now() - oldestMs);
      }
      return { pendingCount: pending.length, failedCount: failed.length, queueAgeMs: oldestAgeMs };
    },

    async updateEvaluationStage(evaluationId, stageId, patch = {}) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return;
      const st = bundle.stages.find((s) => s.stage_id === stageId);
      if (!st) return;
      if (patch.status !== undefined) st.status = patch.status;
      if (patch.detail !== undefined) st.detail = patch.detail;
      if (patch.duration_ms !== undefined) st.duration_ms = patch.duration_ms;
      if (patch.started_at !== undefined) st.started_at = patch.started_at;
      if (patch.finished_at !== undefined) st.finished_at = patch.finished_at;
    },

    async appendExecutionLog(entry) {
      assertHealthy();
      const bundle = evaluations.get(entry.evaluation_id);
      if (!bundle) return;
      if (!bundle.executionLog.some((l) => l.id === entry.id)) {
        bundle.executionLog.push(structuredClone(entry));
      }
    },

    async appendEvaluationAuditEvent({
      evaluationId,
      entityId,
      eventType,
      actor,
      occurredAt,
      payload = {},
    }) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return null;
      const row = {
        seq: bundle.auditEvents.length + 1,
        global_seq: evalAuditSeq++,
        evaluation_id: evaluationId,
        entity_id: entityId || evaluationId,
        event_type: eventType,
        actor: actor || "system",
        occurred_at: occurredAt || new Date().toISOString(),
        payload: structuredClone(payload),
      };
      bundle.auditEvents.push(row);
      return structuredClone(row);
    },

    async updateEvaluation(evaluationId, patch = {}) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return;
      const e = bundle.evaluation;
      if (patch.title !== undefined) e.title = patch.title;
      if (patch.severity !== undefined) e.severity = patch.severity;
      if (patch.status !== undefined) e.status = patch.status;
      if (patch.normalizer_version !== undefined) e.normalizer_version = patch.normalizer_version;
      if (patch.errata_policy_used !== undefined) e.errata_policy_used = patch.errata_policy_used;
      if (Object.prototype.hasOwnProperty.call(patch, "sli_summary")) e.sli_summary = structuredClone(patch.sli_summary);
      if (patch.sources_searched !== undefined) e.sources_searched = structuredClone(patch.sources_searched);
      if (patch.prompt_injections !== undefined) e.prompt_injections = structuredClone(patch.prompt_injections);
      if (patch.unknowns !== undefined) e.unknowns = structuredClone(patch.unknowns);
      if (Object.prototype.hasOwnProperty.call(patch, "validation_report")) {
        e.validation_report = structuredClone(patch.validation_report);
      }
      if (Object.prototype.hasOwnProperty.call(patch, "decision")) {
        e.decision = structuredClone(patch.decision);
      }
      if (patch.safetyChecks !== undefined) {
        e.safetyChecks = structuredClone(patch.safetyChecks);
      }
      if (Object.prototype.hasOwnProperty.call(patch, "verification")) {
        e.verification = structuredClone(patch.verification);
      }
      if (patch.completed_at !== undefined) e.completed_at = patch.completed_at;
      if (patch.updated_at !== undefined) e.updated_at = patch.updated_at;
    },

    async saveStageOutputs(
      evaluationId,
      { evidence = null, findings = null, hypotheses = null, submittedFileUpdates = null, evaluationPatch = null }
    ) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return;
      if (Array.isArray(submittedFileUpdates)) {
        for (const upd of submittedFileUpdates) {
          const sf = bundle.submittedFiles.find((f) => f.id === upd.id);
          if (sf) {
            if (upd.detected_format !== undefined) sf.detected_format = upd.detected_format;
            if (upd.status !== undefined) sf.status = upd.status;
            if (upd.validation_json !== undefined) sf.validation_json = structuredClone(upd.validation_json);
          }
        }
      }
      if (Array.isArray(evidence)) bundle.evidence = structuredClone(evidence);
      if (Array.isArray(findings)) bundle.findings = structuredClone(findings);
      if (Array.isArray(hypotheses)) bundle.hypotheses = structuredClone(hypotheses);
      if (evaluationPatch) {
        await this.updateEvaluation(evaluationId, evaluationPatch);
      }
    },

    async saveApprovalTx({
      evaluationId,
      approval,
      decision,
      safetyChecks = null,
      verification,
      auditEvent,
      beforeAuditHook = null,
    }) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) throw new Error(`Evaluation ${evaluationId} not found`);
      const nextDecision = structuredClone(decision);
      nextDecision.approval = structuredClone(approval);
      const nextVerification = verification ? structuredClone(verification) : bundle.evaluation.verification;
      const nextChecks = safetyChecks ? structuredClone(safetyChecks) : bundle.evaluation.safetyChecks;
      if (typeof beforeAuditHook === "function") {
        await beforeAuditHook(null);
      }
      bundle.evaluation.decision = nextDecision;
      bundle.evaluation.verification = nextVerification;
      bundle.evaluation.safetyChecks = nextChecks;
      bundle.evaluation.updated_at = approval.decided_at || new Date().toISOString();
      if (auditEvent) {
        await this.appendEvaluationAuditEvent({
          evaluationId,
          entityId: auditEvent.entity_id || evaluationId,
          eventType: auditEvent.event_type,
          actor: auditEvent.actor,
          occurredAt: auditEvent.occurred_at,
          payload: auditEvent.payload || {},
        });
      }
    },

    async saveEvaluationTrajectorySteps(evaluationId, steps = []) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return;
      bundle.trajectorySteps = structuredClone(steps);
    },

    async getIdempotencyKeyRecord(evaluationId, idempotencyKey) {
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return null;
      const map = bundle.idempotencyKeys || (bundle.idempotencyKeys = new Map());
      const rec = map.get(idempotencyKey);
      return rec ? structuredClone(rec) : null;
    },

    async enqueueEvaluationActionTx({
      evaluationId,
      actionRecord,
      idempotencyRecord,
      decision,
      verification,
      auditEvent,
      outboxEvent,
    }) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) throw new Error(`Evaluation ${evaluationId} not found`);
      const map = bundle.idempotencyKeys || (bundle.idempotencyKeys = new Map());
      if (map.has(idempotencyRecord.idempotency_key)) {
        const err = new Error("Duplicate idempotency_key");
        err.code = "23505";
        throw err;
      }
      const nextAct = structuredClone(actionRecord);
      map.set(idempotencyRecord.idempotency_key, {
        evaluationId,
        idempotencyKey: idempotencyRecord.idempotency_key,
        step: idempotencyRecord.step,
        actionId: nextAct.id,
        responseJson: structuredClone(idempotencyRecord.response_json || nextAct),
        actionRecord: nextAct,
      });
      const nextDecision = structuredClone(decision);
      nextDecision.executedActions = [...(nextDecision.executedActions || []), nextAct];
      bundle.evaluation.decision = nextDecision;
      if (verification) bundle.evaluation.verification = structuredClone(verification);
      bundle.evaluation.updated_at = nextAct.executed_at || new Date().toISOString();

      if (auditEvent) {
        await this.appendEvaluationAuditEvent({
          evaluationId,
          entityId: auditEvent.entity_id || evaluationId,
          eventType: auditEvent.event_type,
          actor: auditEvent.actor,
          occurredAt: auditEvent.occurred_at,
          payload: auditEvent.payload || {},
        });
      }
      if (outboxEvent) {
        evalOutbox.push({
          id: evalOutboxSeq++,
          evaluationId,
          topic: outboxEvent.topic,
          payload: structuredClone(outboxEvent.payload || {}),
          status: "pending",
          attempts: 0,
          availableAt: outboxEvent.available_at || nextAct.executed_at,
          createdAt: outboxEvent.created_at || nextAct.executed_at,
          claimedAt: null,
          processedAt: null,
          lastError: null,
        });
      }
    },

    async finalizeExecutedActionTx({
      evaluationId,
      actionId,
      idempotencyKey,
      status,
      sagaLog = [],
      outcome = null,
      message = "",
      completedAt,
      decision,
      verification,
      auditEvent,
    }) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return;
      const nextDecision = structuredClone(decision || bundle.evaluation.decision);
      if (nextDecision && Array.isArray(nextDecision.executedActions)) {
        nextDecision.executedActions = nextDecision.executedActions.map((a) =>
          a.id === actionId || a.idempotency_key === idempotencyKey
            ? { ...a, status, saga_log: structuredClone(sagaLog), outcome: structuredClone(outcome), message, completed_at: completedAt }
            : a
        );
      }
      bundle.evaluation.decision = nextDecision;
      if (verification) bundle.evaluation.verification = structuredClone(verification);
      bundle.evaluation.updated_at = completedAt || new Date().toISOString();

      const map = bundle.idempotencyKeys || (bundle.idempotencyKeys = new Map());
      if (map.has(idempotencyKey)) {
        const rec = map.get(idempotencyKey);
        rec.actionRecord = {
          ...rec.actionRecord,
          status,
          saga_log: structuredClone(sagaLog),
          outcome: structuredClone(outcome),
          message,
        };
        rec.responseJson = structuredClone(rec.actionRecord);
      }
      if (auditEvent) {
        await this.appendEvaluationAuditEvent({
          evaluationId,
          entityId: auditEvent.entity_id || evaluationId,
          eventType: auditEvent.event_type,
          actor: auditEvent.actor,
          occurredAt: auditEvent.occurred_at,
          payload: auditEvent.payload || {},
        });
      }
    },

    async saveVerificationTx({ evaluationId, verification, auditEvent, beforeAuditHook = null }) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) throw new Error(`Evaluation ${evaluationId} not found`);
      const nextVerification = structuredClone(verification);
      if (typeof beforeAuditHook === "function") {
        await beforeAuditHook(null);
      }
      bundle.evaluation.verification = nextVerification;
      bundle.evaluation.updated_at = verification.closed_at || verification.updated_at || new Date().toISOString();
      if (auditEvent) {
        await this.appendEvaluationAuditEvent({
          evaluationId,
          entityId: auditEvent.entity_id || evaluationId,
          eventType: auditEvent.event_type,
          actor: auditEvent.actor,
          occurredAt: auditEvent.occurred_at,
          payload: auditEvent.payload || {},
        });
      }
    },

    async saveEvaluationTrajectorySteps(evaluationId, steps = []) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return;
      bundle.trajectorySteps = structuredClone(steps);
    },

    async getIdempotencyKeyRecord(evaluationId, idempotencyKey) {
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return null;
      const map = bundle.idempotencyKeys || (bundle.idempotencyKeys = new Map());
      const rec = map.get(idempotencyKey);
      return rec ? structuredClone(rec) : null;
    },

    async enqueueEvaluationActionTx({
      evaluationId,
      actionRecord,
      idempotencyRecord,
      decision,
      verification,
      auditEvent,
      outboxEvent,
    }) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) throw new Error(`Evaluation ${evaluationId} not found`);
      const map = bundle.idempotencyKeys || (bundle.idempotencyKeys = new Map());
      if (map.has(idempotencyRecord.idempotency_key)) {
        const err = new Error("Duplicate idempotency_key");
        err.code = "23505";
        throw err;
      }
      const nextAct = structuredClone(actionRecord);
      map.set(idempotencyRecord.idempotency_key, {
        evaluationId,
        idempotencyKey: idempotencyRecord.idempotency_key,
        step: idempotencyRecord.step,
        actionId: nextAct.id,
        responseJson: structuredClone(idempotencyRecord.response_json || nextAct),
        actionRecord: nextAct,
      });
      const nextDecision = structuredClone(decision);
      nextDecision.executedActions = [...(nextDecision.executedActions || []), nextAct];
      bundle.evaluation.decision = nextDecision;
      if (verification) bundle.evaluation.verification = structuredClone(verification);
      bundle.evaluation.updated_at = nextAct.executed_at || new Date().toISOString();

      if (auditEvent) {
        await this.appendEvaluationAuditEvent({
          evaluationId,
          entityId: auditEvent.entity_id || evaluationId,
          eventType: auditEvent.event_type,
          actor: auditEvent.actor,
          occurredAt: auditEvent.occurred_at,
          payload: auditEvent.payload || {},
        });
      }
      if (outboxEvent) {
        evalOutbox.push({
          id: evalOutboxSeq++,
          evaluationId,
          topic: outboxEvent.topic,
          payload: structuredClone(outboxEvent.payload || {}),
          status: "pending",
          attempts: 0,
          availableAt: outboxEvent.available_at || nextAct.executed_at,
          createdAt: outboxEvent.created_at || nextAct.executed_at,
          claimedAt: null,
          processedAt: null,
          lastError: null,
        });
      }
    },

    async finalizeExecutedActionTx({
      evaluationId,
      actionId,
      idempotencyKey,
      status,
      sagaLog = [],
      outcome = null,
      message = "",
      completedAt,
      decision,
      verification,
      auditEvent,
    }) {
      assertHealthy();
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return;
      const nextDecision = structuredClone(decision || bundle.evaluation.decision);
      if (nextDecision && Array.isArray(nextDecision.executedActions)) {
        nextDecision.executedActions = nextDecision.executedActions.map((a) =>
          a.id === actionId || a.idempotency_key === idempotencyKey
            ? { ...a, status, saga_log: structuredClone(sagaLog), outcome: structuredClone(outcome), message, completed_at: completedAt }
            : a
        );
      }
      bundle.evaluation.decision = nextDecision;
      if (verification) bundle.evaluation.verification = structuredClone(verification);
      bundle.evaluation.updated_at = completedAt || new Date().toISOString();

      const map = bundle.idempotencyKeys || (bundle.idempotencyKeys = new Map());
      if (map.has(idempotencyKey)) {
        const rec = map.get(idempotencyKey);
        rec.actionRecord = {
          ...rec.actionRecord,
          status,
          saga_log: structuredClone(sagaLog),
          outcome: structuredClone(outcome),
          message,
        };
        rec.responseJson = structuredClone(rec.actionRecord);
      }
      if (auditEvent) {
        await this.appendEvaluationAuditEvent({
          evaluationId,
          entityId: auditEvent.entity_id || evaluationId,
          eventType: auditEvent.event_type,
          actor: auditEvent.actor,
          occurredAt: auditEvent.occurred_at,
          payload: auditEvent.payload || {},
        });
      }
    },

    async enqueueVerificationHoldJob({ evaluationId, payload = {}, availableAt, createdAt }) {
      assertHealthy();
      const ts = createdAt || new Date().toISOString();
      const job = {
        id: evalOutboxSeq++,
        evaluationId,
        topic: "evaluation.verify_hold",
        payload: structuredClone({ evaluationId, ...payload }),
        status: "pending",
        attempts: 0,
        availableAt: availableAt || ts,
        createdAt: ts,
        claimedAt: null,
        processedAt: null,
        lastError: null,
      };
      evalOutbox.push(job);
      return structuredClone(job);
    },

    async saveLearningRecordTx({ record, auditEvent = null }) {
      assertHealthy();
      const bundle = evaluations.get(record.evaluation_id);
      if (!bundle) throw new Error(`Evaluation ${record.evaluation_id} not found`);
      const list = bundle.learningRecords || (bundle.learningRecords = []);
      list.unshift(structuredClone(record));
      if (auditEvent) {
        await this.appendEvaluationAuditEvent({
          evaluationId: record.evaluation_id,
          entityId: auditEvent.entity_id || record.evaluation_id,
          eventType: auditEvent.event_type,
          actor: auditEvent.actor,
          occurredAt: auditEvent.occurred_at,
          payload: auditEvent.payload || {},
        });
      }
    },

    async getEvaluationProgressBundle(evaluationId) {
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return null;
      return {
        evaluation: structuredClone(bundle.evaluation),
        stages: structuredClone(bundle.stages),
        executionLog: structuredClone(bundle.executionLog),
      };
    },

    async getEvaluationBundle(evaluationId) {
      const bundle = evaluations.get(evaluationId);
      if (!bundle) return null;
      return {
        evaluation: structuredClone(bundle.evaluation),
        submittedFiles: structuredClone(bundle.submittedFiles),
        stages: structuredClone(bundle.stages),
        executionLog: structuredClone(bundle.executionLog),
        evidence: structuredClone(bundle.evidence),
        findings: structuredClone(bundle.findings),
        hypotheses: structuredClone(bundle.hypotheses),
        decision: structuredClone(bundle.evaluation.decision ?? null),
        safetyChecks: structuredClone(bundle.evaluation.safetyChecks ?? []),
        verification: structuredClone(bundle.evaluation.verification ?? null),
        auditEvents: structuredClone(bundle.auditEvents),
        trajectorySteps: structuredClone(bundle.trajectorySteps || []),
        learningRecords: structuredClone(bundle.learningRecords || []),
        pir: (() => {
          const pirRec = (bundle.learningRecords || []).find((r) => r.record_type === "pir");
          return pirRec
            ? {
                incidentId: bundle.evaluation.id,
                recordId: pirRec.id,
                generatedAt: pirRec.created_at,
                markdown: pirRec.pir_markdown,
              }
            : null;
        })(),
      };
    },

    async listEvaluationSummaries() {
      return [...evaluations.values()]
        .sort((a, b) => Date.parse(b.evaluation.created_at) - Date.parse(a.evaluation.created_at))
        .map((b) => ({
          evaluation: {
            ...structuredClone(b.evaluation),
            file_count: b.submittedFiles.length,
            finding_count: b.findings.length,
          },
          verification: structuredClone(b.evaluation.verification ?? null),
        }));
    },
  };
}

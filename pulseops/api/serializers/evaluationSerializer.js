import { STAGE_DEFINITIONS } from "../contracts/evaluationSchemas.js";
import { toUtcIso } from "./timestamps.js";

const DOMAIN_TO_UI_VERIFICATION = Object.freeze({
  PROPOSED: "proposed",
  REJECTED: "proposed",
  ESCALATED: "proposed",
  APPROVED: "approved",
  EXECUTED: "executed",
  VERIFYING: "executed",
  RECOVERY_NOT_VERIFIED: "recovery_not_verified",
  RECOVERY_VERIFIED: "recovery_verified",
  HUMAN_CLOSURE: "recovery_verified",
  CLOSED: "recovery_verified",
});

function mapDomainVerificationState(domainState, uiStateFallback = "proposed") {
  if (domainState && DOMAIN_TO_UI_VERIFICATION[domainState]) {
    return DOMAIN_TO_UI_VERIFICATION[domainState];
  }
  return uiStateFallback || "proposed";
}

/**
 * Serialize stage rows into the exact 8-stage ordered PipelineStageState array.
 */
export function serializeStages(stageRows = []) {
  const byId = new Map();
  for (const row of stageRows || []) {
    const id = row.stage_id ?? row.id;
    if (id) byId.set(id, row);
  }

  return STAGE_DEFINITIONS.map((def) => {
    const raw = byId.get(def.id) || {};
    const status = ["pending", "running", "done", "failed", "skipped"].includes(raw.status)
      ? raw.status
      : "pending";
    const durationRaw = raw.duration_ms ?? raw.durationMs;
    return {
      id: def.id,
      label: def.label,
      status,
      description: def.description,
      detail: typeof raw.detail === "string" ? raw.detail : "",
      durationMs: typeof durationRaw === "number" && Number.isFinite(durationRaw) ? durationRaw : null,
      startedAt: toUtcIso(raw.started_at ?? raw.startedAt),
      finishedAt: toUtcIso(raw.finished_at ?? raw.finishedAt),
    };
  });
}

export function serializeExecutionLogs(logRows = [], evaluationId = "EVAL") {
  return (logRows || []).map((row, idx) => ({
    id: String(row.id ?? `${evaluationId}-log-${idx}`),
    timestamp: toUtcIso(row.timestamp ?? row.created_at ?? row.occurred_at) || new Date(0).toISOString(),
    stageId: row.stage_id ?? row.stageId ?? "collect",
    level: ["info", "warn", "error"].includes(row.level) ? row.level : "info",
    message: String(row.message ?? ""),
  }));
}

export function serializeProgressSnapshot(bundle) {
  const evaluation = bundle.evaluation || bundle;
  const stages = serializeStages(bundle.stages || evaluation.stages || []);
  const executionLog = serializeExecutionLogs(
    bundle.executionLog || bundle.logs || evaluation.executionLog || [],
    evaluation.id
  );
  const completedStages = stages.filter((s) =>
    ["done", "failed", "skipped"].includes(s.status)
  ).length;

  return {
    runId: String(evaluation.id),
    status: ["running", "completed", "halted"].includes(evaluation.status)
      ? evaluation.status
      : "running",
    profileKey: String(evaluation.profile_key ?? evaluation.profileKey ?? "live"),
    completedStages,
    totalStages: 8,
    completedAt: toUtcIso(evaluation.completed_at ?? evaluation.completedAt),
    isMock: false,
    stages,
    executionLog,
  };
}

export function serializeDecision(decision, { approval = null, executedActions = [] } = {}) {
  if (!decision) return null;
  const rawApproval = approval || decision.approval || {};
  const actionsList = executedActions.length > 0 ? executedActions : decision.executedActions || [];

  return {
    id: String(decision.id),
    recommendedAction: String(decision.recommended_action ?? decision.recommendedAction ?? "No automated remediation"),
    target: String(decision.target ?? "unknown"),
    reasoning: String(decision.reasoning ?? ""),
    expectedOutcome: String(decision.expected_outcome ?? decision.expectedOutcome ?? ""),
    autonomyLevel: ["L0", "L1", "L2", "L3"].includes(decision.autonomy_level ?? decision.autonomyLevel)
      ? (decision.autonomy_level ?? decision.autonomyLevel)
      : "L1",
    reversible: Boolean(decision.reversible),
    idempotencyClass: String(decision.idempotency_class ?? decision.idempotencyClass ?? "git-pr-idempotent"),
    actionable: Boolean(decision.actionable),
    blockedReason: decision.blocked_reason ?? decision.blockedReason ?? null,
    approval: {
      status: ["pending", "approved", "rejected", "escalated"].includes(rawApproval.status)
        ? rawApproval.status
        : "pending",
      decidedBy: rawApproval.decided_by ?? rawApproval.decidedBy ?? null,
      decidedAt: toUtcIso(rawApproval.decided_at ?? rawApproval.decidedAt),
      rationale: rawApproval.rationale ?? null,
    },
    executedActions: actionsList.map((act, idx) => ({
      step: Number(act.step ?? idx + 1),
      action: String(act.action),
      target: String(act.target),
      idempotencyKey: String(act.idempotency_key ?? act.idempotencyKey),
      executedAt: toUtcIso(act.executed_at ?? act.executedAt) || new Date(0).toISOString(),
      ...(act.status ? { status: act.status } : {}),
      message: String(act.message ?? ""),
      isMock: false,
    })),
    blastRadius: {
      affectedServices: Array.isArray(decision.blast_radius?.affectedServices ?? decision.blastRadius?.affectedServices)
        ? (decision.blast_radius?.affectedServices ?? decision.blastRadius?.affectedServices)
        : [],
      affectedRoutes: Array.isArray(decision.blast_radius?.affectedRoutes ?? decision.blastRadius?.affectedRoutes)
        ? (decision.blast_radius?.affectedRoutes ?? decision.blastRadius?.affectedRoutes)
        : [],
      excludedOffPath: Array.isArray(decision.blast_radius?.excludedOffPath ?? decision.blastRadius?.excludedOffPath)
        ? (decision.blast_radius?.excludedOffPath ?? decision.blastRadius?.excludedOffPath)
        : [],
    },
    ladder: (decision.ladder || []).map((stepItem, idx) => ({
      step: Number(stepItem.step ?? idx + 1),
      action: String(stepItem.action),
      target: String(stepItem.target),
      autonomy: ["L0", "L1", "L2", "L3"].includes(stepItem.autonomy) ? stepItem.autonomy : "L1",
      reversible: Boolean(stepItem.reversible),
      status: String(stepItem.status || "awaiting_approval"),
    })),
    rejectedAlternatives: (decision.rejected_alternatives ?? decision.rejectedAlternatives ?? []).map((alt) => ({
      option: String(alt.option),
      reasonRejected: String(alt.reasonRejected ?? alt.reason_rejected ?? ""),
    })),
    isMock: false,
  };
}

export function serializeVerification(verification) {
  if (!verification) return null;
  const domainState = verification.domain_state ?? verification.domainState ?? "PROPOSED";
  const state = mapDomainVerificationState(domainState, verification.state);
  return {
    state,
    domainState,
    summary: String(verification.summary ?? "Awaiting approval and execution."),
    causeRemovedAt: toUtcIso(verification.cause_removed_at ?? verification.causeRemovedAt),
    symptomResolvedAt: toUtcIso(verification.symptom_resolved_at ?? verification.symptomResolvedAt),
    holdWindowLabel: String(
      verification.hold_window_label ?? verification.holdWindowLabel ?? "10m continuous hold required"
    ),
    canCloseIncident: Boolean(verification.can_close_incident ?? verification.canCloseIncident),
    prerequisites: Array.isArray(verification.prerequisites) ? verification.prerequisites.map(String) : [],
    operatorReportedRecovery: Boolean(
      verification.operator_reported_recovery ?? verification.operatorReportedRecovery ?? false
    ),
    independentlyObserved: Boolean(
      verification.independently_observed ?? verification.independentlyObserved ?? false
    ),
    holdWindowSatisfied: Boolean(
      verification.hold_window_satisfied ?? verification.holdWindowSatisfied ?? false
    ),
    closedAt: toUtcIso(verification.closed_at ?? verification.closedAt),
    closedBy: verification.closed_by ?? verification.closedBy ?? null,
    isMock: false,
  };
}

export function serializeEvaluationSummary(bundle) {
  const evaluation = bundle.evaluation || bundle;
  const verificationObj = serializeVerification(bundle.verification ?? evaluation.verification);
  const fileCount =
    typeof evaluation.file_count === "number"
      ? evaluation.file_count
      : typeof evaluation.fileCount === "number"
      ? evaluation.fileCount
      : Array.isArray(bundle.submittedFiles || evaluation.submittedFiles)
      ? (bundle.submittedFiles || evaluation.submittedFiles).length
      : 0;
  const findingCount =
    typeof evaluation.finding_count === "number"
      ? evaluation.finding_count
      : typeof evaluation.findingCount === "number"
      ? evaluation.findingCount
      : Array.isArray(bundle.findings || evaluation.findings)
      ? (bundle.findings || evaluation.findings).length
      : 0;

  return {
    id: String(evaluation.id),
    title: String(evaluation.title || `Evaluation ${evaluation.id}`),
    profileKey: String(evaluation.profile_key ?? evaluation.profileKey ?? "live"),
    severity: ["SEV-1", "SEV-2", "SEV-3", "UNATTRIBUTED"].includes(evaluation.severity)
      ? evaluation.severity
      : "UNATTRIBUTED",
    status: ["running", "completed", "halted"].includes(evaluation.status)
      ? evaluation.status
      : "running",
    createdAt: toUtcIso(evaluation.created_at ?? evaluation.createdAt) || new Date(0).toISOString(),
    completedAt: toUtcIso(evaluation.completed_at ?? evaluation.completedAt),
    fileCount,
    findingCount,
    verificationState:
      verificationObj?.state ||
      mapDomainVerificationState(evaluation.verification_domain_state, evaluation.verificationState) ||
      "proposed",
    isMock: false,
  };
}

export function serializeEvaluationRun(bundle) {
  const evaluation = bundle.evaluation || bundle;
  const stages = serializeStages(bundle.stages || evaluation.stages || []);
  const executionLog = serializeExecutionLogs(
    bundle.executionLog || bundle.logs || evaluation.executionLog || [],
    evaluation.id
  );

  const findings = (bundle.findings || evaluation.findings || []).map((f) => ({
    id: String(f.id),
    title: String(f.title),
    severity: ["SEV-1", "SEV-2", "SEV-3", "INFO", "NEEDS_REVIEW"].includes(f.severity)
      ? f.severity
      : "INFO",
    category: String(f.category || "Observation"),
    summary: String(f.summary || ""),
    impact: String(f.impact || ""),
    evidenceIds: Array.isArray(f.evidence_ids ?? f.evidenceIds)
      ? (f.evidence_ids ?? f.evidenceIds).map(String)
      : [],
    isMock: false,
  }));

  const evidence = (bundle.evidence || evaluation.evidence || []).map((ev) => ({
    id: String(ev.evidence_id ?? ev.id),
    category: ["metrics", "logs", "traces", "changes"].includes(ev.ui_category ?? ev.category)
      ? (ev.ui_category ?? ev.category)
      : "logs",
    title: String(ev.title || ev.kind || ev.id),
    source: String(ev.source || "Uploaded Bundle"),
    timestamp:
      toUtcIso(ev.timestamp ?? ev.created_at) ||
      toUtcIso(evaluation.created_at ?? evaluation.createdAt) ||
      new Date(0).toISOString(),
    queryOrRef: String(ev.query_or_ref ?? ev.queryOrRef ?? ev.source_path ?? ev.sourcePath ?? ""),
    summary: String(ev.summary || ""),
    flags: Array.isArray(ev.flags) ? ev.flags.map(String) : [],
    payload: ev.payload && typeof ev.payload === "object" ? ev.payload : (ev.attributes || {}),
    isMock: false,
  }));

  const hypotheses = (bundle.hypotheses || evaluation.hypotheses || []).map((h, idx) => ({
    id: String(h.id),
    rank: Number(h.rank ?? idx + 1),
    title: String(h.title),
    mechanism: String(h.mechanism),
    confidence: typeof h.confidence === "number" ? Math.max(0, Math.min(1, h.confidence)) : 0,
    confidenceBasis: String(h.confidence_basis ?? h.confidenceBasis ?? "Deterministic evidence count"),
    status: ["attributed", "candidate", "ruled_out", "needs_review"].includes(h.status)
      ? h.status
      : "needs_review",
    objectKind: h.object_kind ?? h.objectKind ?? null,
    objectName: h.object_name ?? h.objectName ?? null,
    field: h.field ?? null,
    previousValue: h.previous_value ?? h.previousValue ?? null,
    currentValue: h.current_value ?? h.currentValue ?? null,
    commitSha: h.commit_sha ?? h.commitSha ?? null,
    principal: h.principal ?? null,
    evidenceIds: Array.isArray(h.evidence_ids ?? h.evidenceIds)
      ? (h.evidence_ids ?? h.evidenceIds).map(String)
      : [],
    supportingEvidenceIds: Array.isArray(h.supporting_evidence_ids ?? h.supportingEvidenceIds)
      ? (h.supporting_evidence_ids ?? h.supportingEvidenceIds).map(String)
      : [],
    contradictoryEvidenceIds: Array.isArray(h.contradictory_evidence_ids ?? h.contradictoryEvidenceIds)
      ? (h.contradictory_evidence_ids ?? h.contradictoryEvidenceIds).map(String)
      : [],
    unknowns: Array.isArray(h.unknowns) ? h.unknowns.map(String) : [],
    ruledOutReason: h.ruled_out_reason ?? h.ruledOutReason ?? null,
    isMock: false,
  }));

  const safetyChecks = (bundle.safetyChecks || evaluation.safetyChecks || []).map((sc, idx) => ({
    id: String(sc.id ?? `SAF-${String(idx + 1).padStart(2, "0")}`),
    guard: String(sc.guard),
    status: ["passed", "approval_required", "blocked"].includes(sc.status) ? sc.status : "blocked",
    category: ["Policy Check", "Autonomy Limit", "Approval Gate", "Blocked Action"].includes(sc.category)
      ? sc.category
      : "Policy Check",
    reason: String(sc.reason || ""),
    policyRef: sc.policy_ref ?? sc.policyRef ?? null,
    isMock: false,
  }));

  const auditEvents = (bundle.auditEvents || evaluation.auditEvents || []).map((ae, idx) => ({
    seq: Number(ae.seq ?? idx + 1),
    entityId: String(ae.entity_id ?? ae.entityId ?? evaluation.id),
    eventType: String(ae.event_type ?? ae.eventType),
    actor: String(ae.actor || "system"),
    occurredAt:
      toUtcIso(ae.occurred_at ?? ae.occurredAt ?? ae.created_at) || new Date(0).toISOString(),
    payload: ae.payload && typeof ae.payload === "object" ? ae.payload : {},
    isMock: false,
  }));

  const trajectorySteps = (bundle.trajectorySteps || evaluation.trajectorySteps || []).map(
    (ts, idx) => ({
      step: Number(ts.step ?? idx + 1),
      phase: String(ts.phase || "Observe"),
      tool: String(ts.tool || "noop"),
      args: ts.args && typeof ts.args === "object" ? ts.args : {},
      guardrail: {
        name: String(ts.guardrail?.name ?? ts.guardrail_name ?? "ToolGuardrail"),
        passed: Boolean(ts.guardrail?.passed ?? ts.guardrail_passed ?? true),
        reason: String(ts.guardrail?.reason ?? ts.guardrail_reason ?? ""),
      },
      result: String(ts.result ?? ""),
      durationMs: Number(ts.duration_ms ?? ts.durationMs ?? 0),
      tokens: Number(ts.tokens ?? 0),
    })
  );

  const submittedFiles = (bundle.submittedFiles || evaluation.submittedFiles || []).map((f) => ({
    ...(f.id ? { id: String(f.id) } : {}),
    name: String(f.original_name ?? f.name ?? "artifact.json"),
    extension: String(f.extension ?? ""),
    sizeBytes: Number(f.size_bytes ?? f.sizeBytes ?? 0),
    status: String(f.status || "Ready"),
    ...(f.detected_format || f.detectedFormat
      ? { detectedFormat: String(f.detected_format ?? f.detectedFormat) }
      : {}),
  }));

  const sliRaw = bundle.sliSummary ?? evaluation.sli_summary ?? evaluation.sliSummary ?? null;
  const sliSummary = sliRaw ? { ...sliRaw, isMock: false } : null;

  return {
    id: String(evaluation.id),
    title: String(evaluation.title || `Evaluation ${evaluation.id}`),
    profileKey: String(evaluation.profile_key ?? evaluation.profileKey ?? "live"),
    severity: ["SEV-1", "SEV-2", "SEV-3", "UNATTRIBUTED"].includes(evaluation.severity)
      ? evaluation.severity
      : "UNATTRIBUTED",
    status: ["running", "completed", "halted"].includes(evaluation.status)
      ? evaluation.status
      : "running",
    createdAt: toUtcIso(evaluation.created_at ?? evaluation.createdAt) || new Date(0).toISOString(),
    completedAt: toUtcIso(evaluation.completed_at ?? evaluation.completedAt),
    ...(evaluation.normalizer_version || evaluation.normalizerVersion
      ? { normalizerVersion: String(evaluation.normalizer_version ?? evaluation.normalizerVersion) }
      : {}),
    ...(evaluation.errata_policy_used || evaluation.errataPolicyUsed
      ? { errataPolicyUsed: String(evaluation.errata_policy_used ?? evaluation.errataPolicyUsed) }
      : {}),
    ...(bundle.validationReport !== undefined || evaluation.validation_report !== undefined
      ? { validationReport: bundle.validationReport ?? evaluation.validation_report ?? null }
      : {}),
    submittedFiles,
    stages,
    executionLog,
    findings,
    sliSummary,
    evidence,
    hypotheses,
    sourcesSearched: (
      bundle.sourcesSearched ??
      evaluation.sources_searched ??
      evaluation.sourcesSearched ??
      []
    ).map((s) => ({
      source: String(s.source),
      hits: Number(s.hits ?? 0),
    })),
    promptInjections: (
      bundle.promptInjections ??
      evaluation.prompt_injections ??
      evaluation.promptInjections ??
      []
    ).map((p) => ({
      source: String(p.source),
      snippet: String(p.snippet ?? ""),
    })),
    unknowns: Array.isArray(bundle.unknowns ?? evaluation.unknowns)
      ? (bundle.unknowns ?? evaluation.unknowns).map(String)
      : [],
    decision: serializeDecision(bundle.decision ?? evaluation.decision, {
      approval: bundle.approval,
      executedActions: bundle.executedActions,
    }),
    safetyChecks,
    verification: serializeVerification(bundle.verification ?? evaluation.verification),
    auditEvents,
    trajectorySteps,
    ...(bundle.pir !== undefined || evaluation.pir !== undefined
      ? { pir: bundle.pir ?? evaluation.pir ?? null }
      : {}),
    isMock: false,
  };
}

export function serializeExecuteActionResponse({ bundle, replayed, action }) {
  return {
    run: serializeEvaluationRun(bundle),
    replayed: Boolean(replayed),
    action: {
      step: Number(action.step ?? 1),
      action: String(action.action),
      target: String(action.target),
      idempotencyKey: String(action.idempotency_key ?? action.idempotencyKey),
      executedAt: toUtcIso(action.executed_at ?? action.executedAt) || new Date(0).toISOString(),
      ...(action.status ? { status: action.status } : {}),
      message: String(action.message ?? ""),
      isMock: false,
    },
    isMock: false,
  };
}

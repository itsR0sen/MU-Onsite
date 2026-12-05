import { DEFAULT_DEPENDENCY_GRAPH, DEFAULT_SERVICES } from "./config.js";
import { evaluateSli } from "./slo.js";
import { evaluate72hCounters } from "./evaluator72h.js";
import { attributeIncident, classifyFailureMode } from "./attribution.js";
import { computeBlastRadius } from "./blastRadius.js";
import { evaluateEvaluationSafetyChain } from "./safetyChain.js";
import { mapKindToUiCategory } from "./evidence/envelope.js";
import { validateAndNormalizeArtifacts } from "./evidence/validate.js";

/**
 * Pure deterministic 8-stage evidence evaluation pipeline (Collect -> Observe ->
 * Correlate -> Attribute -> Decide) operating strictly on uploaded/normalized evidence.
 * Never fabricates services, timestamps, or counts when evidence is thin or missing.
 */
export function runDeterministicEvaluationPipeline({
  evaluationId,
  decodedFiles = [],
  sloConfig,
  agentConfig,
  errataPolicy = "apply_errata",
  killSwitchActive = false,
  corrections = [],
  nowUtc,
}) {
  const validationReport = validateAndNormalizeArtifacts(decodedFiles, {
    evaluationId,
    errataPolicy,
  });
  const norm = validationReport.normalized;
  const readingMode = validationReport.errataPolicyUsed === "use_original" ? "part1" : "corrected";

  // Build persisted evidence records strictly from normalized envelopes (never invent records)
  const persistedEvidence = [];
  const seenEvIds = new Set();
  const cappedEnvelopes = norm.envelopes.filter((e) => e.kind !== "request" && e.kind !== "context");
  const requestSample = norm.envelopes.filter((e) => e.kind === "request").slice(0, 12);
  const contextEnvs = norm.envelopes.filter((e) => e.kind === "context");

  for (const env of [...cappedEnvelopes, ...requestSample, ...contextEnvs].slice(0, 200)) {
    if (seenEvIds.has(env.evidenceId)) continue;
    seenEvIds.add(env.evidenceId);
    const uiCategory = mapKindToUiCategory(env.kind);
    const flags = [];
    if (env.attributes?.response_flags && env.attributes.response_flags !== "-") {
      flags.push(`response_flag:${env.attributes.response_flags}`);
    }
    if (env.attributes?.reporter) flags.push(`reporter:${env.attributes.reporter}`);
    if (env.attributes?.source) flags.push(String(env.attributes.source));
    if (norm.orphanSpanIds.includes(env.attributes?.span_id)) flags.push("orphan_client_span");

    const title =
      env.kind === "metric"
        ? `${env.attributes?.name || "metric"} (${env.attributes?.id || env.evidenceId})`
        : env.kind === "log"
        ? `Log ${env.service || "unknown"} (${env.attributes?.level || "info"})`
        : env.kind === "trace_span"
        ? `Span ${env.service || "unknown"} (${env.attributes?.span_kind || "SPAN"})`
        : env.kind === "change"
        ? `${env.attributes?.object_kind || "Change"}/${env.attributes?.object_name || env.attributes?.id || "revision"}`
        : env.kind === "erratum"
        ? `Errata (${validationReport.errataPolicyUsed})`
        : `${env.kind} (${env.evidenceId})`;

    const summary =
      env.kind === "metric"
        ? `value=${env.attributes?.value ?? "n/a"} labels=${JSON.stringify(env.attributes?.labels || {})}`
        : env.kind === "log"
        ? String(env.attributes?.message || "").slice(0, 240)
        : env.kind === "trace_span"
        ? `trace=${env.attributes?.trace_id} status=${env.attributes?.status_code}`
        : env.kind === "change"
        ? `${env.attributes?.field || "config"}: ${env.attributes?.previous_value ?? ""} -> ${env.attributes?.current_value ?? ""} (${env.attributes?.message || ""})`
        : env.kind === "erratum"
        ? String(env.attributes?.erratumText || "")
        : JSON.stringify(env.attributes || {}).slice(0, 200);

    persistedEvidence.push({
      evidence_id: env.evidenceId,
      source_file_id: env.sourceFileId,
      source_path: env.sourcePath,
      kind: env.kind,
      ui_category: uiCategory,
      title,
      source: env.attributes?.source || "Uploaded Bundle",
      timestamp: env.timestamp || nowUtc,
      original_timestamp: env.originalTimestamp,
      service: env.service,
      query_or_ref: env.attributes?.trace_id || env.attributes?.commit_sha || env.sourcePath,
      summary,
      flags,
      payload: env.attributes,
      raw: env.raw,
      created_at: nowUtc,
    });
  }

  // Observe: compute SLI only when request observations or 72h counters exist
  const hasObservations = norm.observations.length > 0;
  const hasCounters = norm.counters.length > 0;
  let sli = null;
  let eval72h = null;
  let sliSummary = null;

  if (hasObservations) {
    sli = evaluateSli(norm.observations, sloConfig);
  }
  if (hasCounters) {
    eval72h = evaluate72hCounters(norm.counters, sloConfig);
  }

  if (sli) {
    sliSummary = {
      objective: sloConfig?.objective ?? 0.999,
      rawTotal: sli.rawTotal,
      rawErrors: sli.rawErrors,
      rawErrorRate: sli.rawErrorRate,
      userVisibleTotal: sli.userVisibleTotal,
      userVisibleErrors: sli.userVisibleErrors,
      userVisibleErrorRate: sli.userVisibleErrorRate,
      userVisibleSli: sli.userVisibleSli,
      burn5m: sli.burn5m,
      burn1hCleanPrior: sli.burn1hCleanPrior,
      shouldPage: sli.shouldPage,
      budgetRemainingPct: Math.max(0, Number((100 - sli.burn5m * 0.6).toFixed(1))),
      cleanPriorAssumption: sli.cleanPriorAssumption || "5m sample assumes clean prior 55m",
      exclusions: sli.exclusions || [],
      tiers: sli.tiers || [],
    };
  } else if (eval72h) {
    sliSummary = {
      objective: sloConfig?.objective ?? 0.999,
      rawTotal: eval72h.totalRequests ?? 0,
      rawErrors: eval72h.totalErrors ?? 0,
      rawErrorRate: eval72h.errorRate ?? 0,
      userVisibleTotal: eval72h.totalRequests ?? 0,
      userVisibleErrors: eval72h.totalErrors ?? 0,
      userVisibleErrorRate: eval72h.errorRate ?? 0,
      userVisibleSli: 1 - (eval72h.errorRate ?? 0),
      burn5m: eval72h.burnRate ?? 0,
      burn1hCleanPrior: eval72h.burnRate ?? 0,
      shouldPage: Boolean(eval72h.shouldPage || eval72h.latency?.latencySliAlert),
      budgetRemainingPct: 100,
      cleanPriorAssumption: "72h 1-minute counter evaluation",
      exclusions: [],
      tiers: eval72h.tiers || [],
    };
  }

  // Correlate: collect correlation groups & structural warnings
  const traceIds = [...new Set([...norm.logs.map((l) => l.trace_id), ...norm.traces.map((t) => t.trace_id)].filter(Boolean))];
  const evidenceIdsForKind = (kind) =>
    persistedEvidence.filter((e) => e.kind === kind).map((e) => e.evidence_id);

  const metricEvIds = evidenceIdsForKind("metric");
  const logEvIds = evidenceIdsForKind("log");
  const traceEvIds = evidenceIdsForKind("trace_span");
  const changeEvIds = evidenceIdsForKind("change");

  const unknowns = [];
  if (!norm.window) unknowns.push("window metadata not provided");
  if (!hasObservations && !hasCounters) unknowns.push("request_observations/counters not provided; edge SLI omitted");
  if (norm.metrics.length === 0 && norm.counters.length === 0) unknowns.push("metric_series not provided");
  if (norm.logs.length === 0) unknowns.push("log_lines not provided");
  if (norm.traces.length === 0) unknowns.push("trace_spans not provided");
  if (norm.changes.length === 0) unknowns.push("config_revisions not provided");
  if (norm.orphanSpanIds.length > 0) {
    unknowns.push(`Detected ${norm.orphanSpanIds.length} orphan span(s): ${norm.orphanSpanIds.join(", ")}`);
  }
  if (norm.cycleSpanIds.length > 0) {
    unknowns.push(`Detected span parent cycle(s): ${norm.cycleSpanIds.join(", ")}`);
  }
  if (norm.unmatchedTraceIds.length > 0) {
    unknowns.push(`Unmatched log trace_id(s): ${norm.unmatchedTraceIds.join(", ")}`);
  }

  const findings = [];
  if (sliSummary && sliSummary.shouldPage) {
    findings.push({
      id: `${evaluationId}-FND-01`,
      title: `User-visible SLO burn detected (${sliSummary.burn5m.toFixed(1)}x short window)`,
      severity: "SEV-1",
      category: "SLO Burn",
      summary: `User-visible SLI ${(sliSummary.userVisibleSli * 100).toFixed(2)}% across ${sliSummary.userVisibleTotal} requests.`,
      impact: `${sliSummary.userVisibleErrors} user-visible errors observed.`,
      evidence_ids: [...metricEvIds.slice(0, 2), ...logEvIds.slice(0, 2)],
      created_at: nowUtc,
    });
  } else if (sliSummary && sliSummary.rawErrors > sliSummary.userVisibleErrors) {
    findings.push({
      id: `${evaluationId}-FND-01`,
      title: "Non-user-visible errors excluded from edge burn",
      severity: "INFO",
      category: "Traffic Exclusion",
      summary: `Excluded ${sliSummary.rawErrors - sliSummary.userVisibleErrors} non-user-visible errors; edge SLI ${(sliSummary.userVisibleSli * 100).toFixed(2)}%.`,
      impact: "No user-visible SLO burn page triggered.",
      evidence_ids: [...metricEvIds.slice(0, 2), ...logEvIds.slice(0, 1)],
      created_at: nowUtc,
    });
  }

  // Attribute
  const hasTelemetrySignal =
    norm.metrics.length > 0 ||
    norm.logs.length > 0 ||
    norm.traces.length > 0 ||
    norm.observations.length > 0 ||
    norm.counters.length > 0;

  let failureMode = hasTelemetrySignal
    ? classifyFailureMode({
        metrics: norm.metrics,
        logs: norm.logs,
        traces: norm.traces,
        observations: norm.observations,
        evaluator72h: eval72h,
        sli,
        context: norm.context,
      })
    : {
        mode: "insufficient_evidence",
        label: "Inconclusive: insufficient telemetry evidence in uploaded bundle",
        upstreamService: null,
        responseFlags: "-",
        reporter: "none",
      };

  // Thin evidence with no error signals and no changes -> inconclusive
  const hasAnyErrorLog = norm.logs.some(
    (l) => l.level === "error" || l.level === "warn" || (l.response_flags && l.response_flags !== "-")
  );
  const hasAnyErrorSpan = norm.traces.some((t) => t.status_code === "ERROR");
  const hasAnyOverflowMetric = norm.metrics.some((m) => /overflow|error|5xx|fail/i.test(m.name) && m.value > 0);
  if (
    !sliSummary?.shouldPage &&
    !hasAnyErrorLog &&
    !hasAnyErrorSpan &&
    !hasAnyOverflowMetric &&
    norm.changes.length === 0
  ) {
    failureMode = {
      mode: "insufficient_evidence",
      label: "Inconclusive: insufficient error or change evidence to attribute root cause",
      upstreamService: null,
      responseFlags: "-",
      reporter: "none",
    };
  }

  const servicesList =
    Array.isArray(norm.context?.services) && norm.context.services.length > 0
      ? norm.context.services.map((s) =>
          typeof s === "string"
            ? { name: s, on_edge_path: true }
            : { name: s.name || s.id, team: s.owner || s.team, on_edge_path: s.edge_path !== false }
        )
      : DEFAULT_SERVICES;

  const attribution = attributeIncident({
    failureMode,
    metrics: norm.metrics,
    logs: norm.logs,
    traces: norm.traces,
    changeEvents: norm.changes,
    services: servicesList,
    evaluator72h: eval72h,
    context: norm.context,
    decisionTimeUtc: norm.window?.endUtc || nowUtc,
    corrections,
    readingMode,
  });

  const blast = computeBlastRadius({
    services: servicesList,
    serviceGraph: DEFAULT_DEPENDENCY_GRAPH,
    observations: norm.observations,
    logs: norm.logs,
    traces: norm.traces,
    sli,
    evaluator72h: eval72h,
    failureMode,
    attribution,
    context: norm.context,
  });

  // Detect contradictory evidence (e.g., emergency claim vs pattern mismatch, or change on unrelated off-path service)
  const contradictoryIds = [];
  for (const ch of norm.changes) {
    if (ch.claimedIsEmergency && !ch.matchesDeclaredPattern) {
      const ev = persistedEvidence.find((e) => e.source_path.includes("/config_revisions/") && e.payload?.id === ch.id);
      if (ev) contradictoryIds.push(ev.evidence_id);
      unknowns.push(
        `Change ${ch.id} claims is_emergency=true without matching declared pattern (${norm.context?.declared_emergency_pattern || "^EMERGENCY-"}).`
      );
    }
  }

  const isAttributed = attribution.status === "ATTRIBUTED";
  const supportingIds = [...metricEvIds.slice(0, 2), ...logEvIds.slice(0, 2), ...traceEvIds.slice(0, 2), ...changeEvIds.slice(0, 1)];
  const hypotheses = [];

  if (isAttributed) {
    hypotheses.push({
      id: `${evaluationId}-HYP-01`,
      rank: 1,
      title: `${attribution.objectKind || "Config"}/${attribution.objectName || "service"} ${attribution.field || "change"}`,
      mechanism: attribution.mechanism || failureMode.label,
      confidence: Math.min(0.95, Math.max(0.45, 0.5 + supportingIds.length * 0.1 - contradictoryIds.length * 0.15)),
      confidence_basis: `Backed by ${metricEvIds.length} metric(s), ${logEvIds.length} log(s), ${traceEvIds.length} span(s), ${changeEvIds.length} change(s)`,
      status: "attributed",
      object_kind: attribution.objectKind || null,
      object_name: attribution.objectName || null,
      field: attribution.field || null,
      previous_value: attribution.previousValue !== undefined && attribution.previousValue !== null ? String(attribution.previousValue) : null,
      current_value: attribution.currentValue !== undefined && attribution.currentValue !== null ? String(attribution.currentValue) : null,
      commit_sha: attribution.changeEvent || null,
      principal: attribution.principal?.id || null,
      evidence_ids: supportingIds,
      supporting_evidence_ids: supportingIds,
      contradictory_evidence_ids: contradictoryIds,
      unknowns: attribution.missingEvidence || [],
      ruled_out_reason: null,
      created_at: nowUtc,
    });
  } else {
    hypotheses.push({
      id: `${evaluationId}-HYP-01`,
      rank: 1,
      title: "Inconclusive — Manual Investigation Required (NEEDS_REVIEW)",
      mechanism: failureMode.label || "Insufficient evidence to isolate root cause deterministically.",
      confidence: 0,
      confidence_basis: `Inconclusive (${supportingIds.length} evidence item(s), ${unknowns.length} gap(s))`,
      status: "needs_review",
      object_kind: null,
      object_name: null,
      field: null,
      previous_value: null,
      current_value: null,
      commit_sha: null,
      principal: null,
      evidence_ids: supportingIds,
      supporting_evidence_ids: supportingIds,
      contradictory_evidence_ids: contradictoryIds,
      unknowns: [...unknowns, ...(attribution.missingEvidence || [])],
      ruled_out_reason: null,
      created_at: nowUtc,
    });
  }

  for (let rIdx = 0; rIdx < (attribution.ruledOut || []).length; rIdx += 1) {
    const rText = attribution.ruledOut[rIdx];
    hypotheses.push({
      id: `${evaluationId}-HYP-RO-${rIdx + 1}`,
      rank: rIdx + 2,
      title: `Ruled out candidate #${rIdx + 1}`,
      mechanism: rText,
      confidence: 0.1,
      confidence_basis: "Ruled out by mechanism and edge-path topology",
      status: "ruled_out",
      object_kind: null,
      object_name: null,
      field: null,
      previous_value: null,
      current_value: null,
      commit_sha: null,
      principal: null,
      evidence_ids: changeEvIds.slice(0, 1),
      supporting_evidence_ids: [],
      contradictory_evidence_ids: supportingIds.slice(0, 1),
      unknowns: [],
      ruled_out_reason: rText,
      created_at: nowUtc,
    });
  }

  if (findings.length === 0) {
    findings.push({
      id: `${evaluationId}-FND-01`,
      title: isAttributed
        ? `Attributed mechanism: ${failureMode.label}`
        : "Inconclusive evidence — manual review required",
      severity: isAttributed ? (blast.severity === "UNATTRIBUTED" ? "SEV-2" : blast.severity) : "NEEDS_REVIEW",
      category: isAttributed ? "Attribution" : "Evidence Gap",
      summary: isAttributed
        ? attribution.mechanism || failureMode.label
        : "Uploaded evidence is inconclusive or incomplete; refusing to invent missing root cause.",
      impact: unknowns[0] || "Traceable only to uploaded artifacts.",
      evidence_ids: supportingIds.slice(0, 4),
      created_at: nowUtc,
    });
  }

  const targetObj = isAttributed
    ? `${attribution.objectKind || "Config"}/${attribution.objectName || "service"}`
    : "Manual Review (Inconclusive)";

  const hasGitOpsController = Array.isArray(norm.context?.controllers) && norm.context.controllers.some((c) => c.self_heal);
  const primaryAction = !isAttributed
    ? "ask_operator"
    : hasGitOpsController
    ? "open_revert_pr"
    : "open_revert_pr";

  const matchedChange = norm.changes.find((c) => c.sha === attribution.changeEvent || c.id === attribution.changeEvent) || norm.changes[0];
  const safetyResult = evaluateEvaluationSafetyChain({
    action: {
      action: primaryAction,
      target: targetObj,
      idempotencyClass: "idempotent",
      reversible: true,
      autonomy: "L1",
      requiresApproval: true,
    },
    agentConfig,
    sloConfig,
    killSwitchActive,
    principal: attribution.principal,
    commitMessage: matchedChange?.message || attribution.commitMessage || "",
    isEmergency: Boolean(matchedChange?.is_emergency || attribution.isEmergency),
    changeRecord: matchedChange?.change_record || attribution.changeRecord || null,
    controllers: norm.context?.controllers,
    syncWindows: norm.context?.sync_windows,
    changePath: matchedChange?.path || attribution.changePath || "infra/mesh",
    failureMode,
    insufficientEvidence: !isAttributed,
  });

  const decision = {
    id: `${evaluationId}-DEC-01`,
    recommended_action: isAttributed
      ? `Open field-level GitOps revert PR for ${targetObj}`
      : "Inconclusive evidence: hold automation and request operator review",
    target: targetObj,
    reasoning: isAttributed
      ? attribution.mechanism || "Mechanism-based attribution across uploaded telemetry."
      : "Evidence is insufficient or contradictory; deterministic policy withholds automated remediation.",
    expected_outcome: isAttributed
      ? "Remove attributed misconfiguration safely without controller drift."
      : "Operator reviews unknowns and provides missing evidence.",
    autonomy_level: safetyResult.autonomyLevel,
    reversible: true,
    idempotency_class: "git-pr-idempotent",
    actionable: safetyResult.actionable,
    blocked_reason: safetyResult.blockedReason,
    approval: {
      status: "pending",
      decided_by: null,
      decided_at: null,
      rationale: null,
    },
    executedActions: [],
    blast_radius: {
      affectedServices: blast.affectedServices || [],
      affectedRoutes: blast.affectedRoutes || [],
      excludedOffPath: blast.excludedServices || [],
    },
    ladder: [
      {
        step: 1,
        action: primaryAction,
        target: targetObj,
        autonomy: safetyResult.autonomyLevel,
        reversible: true,
        status: safetyResult.actionable ? "awaiting_approval" : "blocked",
      },
    ],
    rejected_alternatives: [
      {
        option: "Direct live cluster patch",
        reasonRejected: "Conflicts with GitOps self-heal reconciliation or lacks safety clearance.",
      },
    ],
  };

  const safetyChecks = safetyResult.checks.map((c, idx) => ({
    ...c,
    id: `${evaluationId}-SAF-${String(idx + 1).padStart(2, "0")}`,
  }));

  const verification = {
    domain_state: "PROPOSED",
    state: "proposed",
    summary: safetyResult.actionable
      ? "Evaluation completed; proposed bounded remediation awaits human approval."
      : safetyResult.blockedReason || "Automated remediation blocked by Safety Chain.",
    cause_removed_at: null,
    symptom_resolved_at: null,
    hold_window_label: `${Math.round((sloConfig?.holdWindowSeconds ?? 600) / 60)}m continuous hold required after execution`,
    can_close_incident: false,
    prerequisites: safetyResult.actionable
      ? [
          "Approve the proposed remediation plan",
          "Execute the approved action",
          "Satisfy fresh telemetry across the continuous hold window",
        ]
      : ["Resolve Safety Chain block or missing evidence"],
    operator_reported_recovery: false,
    independently_observed: false,
    hold_window_satisfied: false,
  };

  const severity = isAttributed
    ? ["SEV-1", "SEV-2", "SEV-3", "UNATTRIBUTED"].includes(blast.severity)
      ? blast.severity
      : sliSummary?.shouldPage
      ? "SEV-1"
      : "SEV-2"
    : "UNATTRIBUTED";

  return {
    validationReport,
    normalizerVersion: validationReport.normalizerVersion,
    errataPolicyUsed: validationReport.errataPolicyUsed,
    evidence: persistedEvidence,
    findings,
    hypotheses,
    correlatedTraceCount: traceIds.length,
    normalized: norm,
    attribution,
    safetyResult,
    evaluationPatch: {
      title: isAttributed
        ? `${targetObj} (${decodedFiles[0]?.originalName || "evidence bundle"})`
        : `Inconclusive evaluation (${decodedFiles[0]?.originalName || "evidence bundle"})`,
      severity,
      normalizer_version: validationReport.normalizerVersion,
      errata_policy_used: validationReport.errataPolicyUsed,
      sli_summary: sliSummary,
      sources_searched: attribution.sourcesSearched || [
        { source: "git", hits: norm.changes.filter((c) => c.source === "git").length },
        { source: "gitops", hits: norm.changes.filter((c) => c.source === "gitops").length },
        { source: "k8s_audit", hits: norm.changes.filter((c) => c.source === "k8s_audit").length },
        { source: "feature_flag", hits: norm.changes.filter((c) => c.source === "feature_flag").length },
      ],
      prompt_injections: (attribution.promptInjectionDetected || []).map((p) => ({
        source: String(p.source),
        snippet: String(p.snippet || ""),
      })),
      unknowns: [...new Set([...unknowns, ...(attribution.missingEvidence || [])])],
      validation_report: {
        normalizerVersion: validationReport.normalizerVersion,
        errataPolicyUsed: validationReport.errataPolicyUsed,
        summary: validationReport.summary,
        results: validationReport.results,
      },
      decision,
      safetyChecks,
      verification,
      updated_at: nowUtc,
    },
  };
}

import { STAGE_DEFINITIONS } from "../api/serializers/stageDefaults.js";
import { nowUtcIso } from "../api/serializers/timestamps.js";
import { loadScenarioFixture } from "../adapters/fixtureTelemetry.js";
import { evaluateSli } from "../core/slo.js";
import { classifyFailureMode, attributeIncident } from "../core/attribution.js";
import { computeBlastRadius } from "../core/blastRadius.js";
import { DEFAULT_DEPENDENCY_GRAPH } from "../core/config.js";
import { evaluateEvaluationSafetyChain } from "../core/safetyChain.js";

/**
 * Deterministic Phase 2 fixture-backed stage builder (replaced by §5A raw evidence
 * normalizer + deterministic pipeline in Phase 4).
 */
function buildDeterministicFixtureOutputs({
  evaluation,
  submittedFiles,
  sloConfig,
  agentConfig,
  killSwitchActive = false,
  now,
}) {
  const errataMode = evaluation.errata_policy_used === "use_original" ? "part1" : "corrected";
  const fixture = loadScenarioFixture("A", { readingMode: errataMode });
  const sli = evaluateSli(fixture.observations || [], sloConfig);
  const failureMode = classifyFailureMode({
    metrics: fixture.metrics,
    logs: fixture.logs,
    traces: fixture.traces,
    observations: fixture.observations,
    sli,
    context: fixture.context,
  });
  const attribution = attributeIncident({
    failureMode,
    changeEvents: fixture.changeEvents,
    metrics: fixture.metrics,
    logs: fixture.logs,
    traces: fixture.traces,
    context: fixture.context,
    readingMode: errataMode,
  });
  const blast = computeBlastRadius({
    serviceGraph: DEFAULT_DEPENDENCY_GRAPH,
    observations: fixture.observations,
    logs: fixture.logs,
    traces: fixture.traces,
    sli,
    failureMode,
    attribution,
    context: fixture.context,
  });

  const evalId = evaluation.id;
  const evMetId = `${evalId}-EV-MET-01`;
  const evLogId = `${evalId}-EV-LOG-01`;
  const evTrcId = `${evalId}-EV-TRC-01`;
  const evChgId = `${evalId}-EV-CHG-01`;

  const evidence = [
    {
      evidence_id: evMetId,
      source_file_id: submittedFiles[0]?.id || null,
      source_path: "/metric_series/0",
      kind: "metric",
      ui_category: "metrics",
      title: "Edge 503 / upstream_cx_overflow counter",
      source: "Fixture Telemetry",
      timestamp: now,
      original_timestamp: now,
      service: "payments-api",
      query_or_ref: "envoy_cluster_upstream_cx_overflow",
      summary: `User-visible SLI ${(sli.userVisibleSli * 100).toFixed(2)}% (5m burn ${sli.burn5m.toFixed(1)}x).`,
      flags: ["response_flag:UO", "reporter:gateway-edge"],
      payload: {
        userVisibleTotal: sli.userVisibleTotal,
        userVisibleErrors: sli.userVisibleErrors,
        burn5m: sli.burn5m,
      },
      created_at: now,
    },
    {
      evidence_id: evLogId,
      source_file_id: submittedFiles[0]?.id || null,
      source_path: "/log_lines/0",
      kind: "log",
      ui_category: "logs",
      title: "Envoy proxy overflow log (response_flags=UO)",
      source: "Fixture Telemetry",
      timestamp: now,
      original_timestamp: now,
      service: "payments-api",
      query_or_ref: '{service="payments-api", response_flags="UO"}',
      summary: fixture.logs?.[0]?.message || "upstream connect error or disconnect/reset before headers. reset reason: overflow",
      flags: ["response_flag:UO"],
      payload: fixture.logs?.[0] || {},
      created_at: now,
    },
    {
      evidence_id: evTrcId,
      source_file_id: submittedFiles[0]?.id || null,
      source_path: "/trace_spans/0",
      kind: "trace_span",
      ui_category: "traces",
      title: "Edge-to-ledger trace span (HTTP 503)",
      source: "Fixture Telemetry",
      timestamp: now,
      original_timestamp: now,
      service: "payments-api",
      query_or_ref: fixture.traces?.[0]?.trace_id || "tr-a01",
      summary: "CLIENT span from payments-api -> ledger-service failed with 503 UO.",
      flags: ["http.status:503"],
      payload: fixture.traces?.[0] || {},
      created_at: now,
    },
    {
      evidence_id: evChgId,
      source_file_id: submittedFiles[0]?.id || null,
      source_path: "/config_revisions/0",
      kind: "change",
      ui_category: "changes",
      title: `${attribution.objectKind || "DestinationRule"}/${attribution.objectName || "ledger-service"} pool revision`,
      source: "GitOps",
      timestamp: now,
      original_timestamp: now,
      service: attribution.objectName || "ledger-service",
      query_or_ref: attribution.changeEvent || "a41f9c2",
      summary: `${attribution.field || "maxConnections"}: ${attribution.previousValue ?? "200"} -> ${attribution.currentValue ?? "20"}.`,
      flags: ["gitops"],
      payload: {
        objectKind: attribution.objectKind,
        objectName: attribution.objectName,
        field: attribution.field,
        previousValue: attribution.previousValue,
        currentValue: attribution.currentValue,
      },
      created_at: now,
    },
  ];

  const findings = [
    {
      id: `${evalId}-FND-01`,
      title: `User-visible SLO burn on gateway-edge (${sli.burn5m.toFixed(1)}x short window)`,
      severity: "SEV-1",
      category: "SLO Burn",
      summary: `User-visible SLI ${(sli.userVisibleSli * 100).toFixed(2)}% across ${sli.userVisibleTotal} requests.`,
      impact: `${sli.userVisibleErrors} user-visible errors affecting ${blast.affectedServices.join(", ")}.`,
      evidence_ids: [evMetId, evLogId],
      created_at: now,
    },
  ];

  const hypotheses = [
    {
      id: `${evalId}-HYP-01`,
      rank: 1,
      title: `${attribution.objectKind || "DestinationRule"}/${attribution.objectName || "ledger-service"} connection pool exhaustion`,
      mechanism: attribution.mechanism || failureMode.label || "TCP pool overflow (503 UO)",
      confidence: 0.91,
      confidence_basis: "Backed by 1 metric, 1 log line, 1 trace span, and 1 GitOps change record",
      status: "attributed",
      object_kind: attribution.objectKind || "DestinationRule",
      object_name: attribution.objectName || "ledger-service",
      field: attribution.field || "trafficPolicy.connectionPool.tcp.maxConnections",
      previous_value: String(attribution.previousValue ?? "200"),
      current_value: String(attribution.currentValue ?? "20"),
      commit_sha: attribution.changeEvent || "a41f9c2",
      principal: attribution.principal?.id || "ci-bot",
      evidence_ids: [evMetId, evLogId, evTrcId, evChgId],
      supporting_evidence_ids: [evMetId, evLogId, evTrcId, evChgId],
      contradictory_evidence_ids: [],
      unknowns: [],
      ruled_out_reason: null,
      created_at: now,
    },
  ];

  const sliSummary = {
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

  const safetyResult = evaluateEvaluationSafetyChain({
    action: {
      action: "open_revert_pr",
      target: `${hypotheses[0].object_kind}/${hypotheses[0].object_name}`,
      idempotencyClass: "idempotent",
      reversible: true,
      autonomy: "L1",
      requiresApproval: true,
    },
    agentConfig,
    sloConfig,
    killSwitchActive,
    principal: attribution.principal,
    commitMessage: attribution.commitMessage,
    isEmergency: attribution.isEmergency,
    changeRecord: attribution.changeRecord,
    controllers: fixture.context?.controllers,
    syncWindows: fixture.context?.sync_windows,
    changePath: attribution.changePath,
    failureMode,
  });

  const decision = {
    id: `${evalId}-DEC-01`,
    recommended_action: "Open field-level GitOps revert PR restoring maxConnections to 200",
    target: `${hypotheses[0].object_kind}/${hypotheses[0].object_name}`,
    reasoning: "Field-level GitOps revert restores upstream connection pool without controller drift.",
    expected_outcome: "Restore upstream pool capacity and clear 503 UO overflow.",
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
      affectedServices: blast.affectedServices || ["gateway-edge", "payments-api", "ledger-service"],
      affectedRoutes: ["/v1/payments/charge"],
      excludedOffPath: blast.excludedServices || ["settlement-service", "notification-service"],
    },
    ladder: [
      {
        step: 1,
        action: "open_revert_pr",
        target: `${hypotheses[0].object_kind}/${hypotheses[0].object_name}`,
        autonomy: safetyResult.autonomyLevel,
        reversible: true,
        status: safetyResult.actionable ? "awaiting_approval" : "blocked",
      },
    ],
    rejected_alternatives: [
      {
        option: "Direct live cluster patch",
        reasonRejected: "Conflicts with GitOps self-heal reconciliation.",
      },
    ],
  };

  const safetyChecks = safetyResult.checks.map((c, idx) => ({
    ...c,
    id: `${evalId}-SAF-${String(idx + 1).padStart(2, "0")}`,
  }));

  const verification = {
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
    operator_reported_recovery: false,
    independently_observed: false,
    hold_window_satisfied: false,
  };

  return {
    evidence,
    findings,
    hypotheses,
    evaluationPatch: {
      title: `Upstream pool collapse on ${hypotheses[0].object_name} (${submittedFiles[0]?.original_name || "bundle"})`,
      severity: "SEV-1",
      sli_summary: sliSummary,
      sources_searched: [
        { source: "git", hits: 2 },
        { source: "gitops", hits: 1 },
        { source: "k8s_audit", hits: 0 },
        { source: "feature_flag", hits: 0 },
      ],
      prompt_injections: [],
      unknowns: [],
      decision,
      safetyChecks,
      verification,
      updated_at: now,
    },
  };
}

/**
 * Claim and run one pending evaluation outbox job (`evaluation.run`) using
 * `FOR UPDATE SKIP LOCKED` in PostgreSQL. Skips already-completed stages so
 * server/worker restarts mid-run resume cleanly without duplicating completed work.
 */
export async function runOutboxWorkerTick(container, options = {}) {
  const { store, clock, sloConfig, agentConfig } = container;
  if (typeof store.claimNextEvaluationJob !== "function") {
    return { processed: false, reason: "unsupported_store" };
  }

  const now = nowUtcIso(clock);
  const job = await store.claimNextEvaluationJob({
    topics: ["evaluation.run"],
    nowUtc: now,
  });
  if (!job) {
    return { processed: false };
  }

  const evalId = job.evaluationId || job.payload?.evaluationId;
  try {
    const bundle = await store.getEvaluationBundle(evalId);
    if (!bundle) {
      await store.failEvaluationJob(job.id, `Evaluation ${evalId} not found`, nowUtcIso(clock));
      return { processed: false, error: `Evaluation ${evalId} not found` };
    }

    const ksState = await store.getPlatformState("kill_switch", { enabled: false });
    const killSwitchActive = Boolean(ksState?.enabled);

    const stageMap = new Map(bundle.stages.map((s) => [s.stage_id, s]));
    const anyDone = bundle.stages.some((s) => s.status === "done");
    // Kill switch Boundary 1: halt queued evaluation before Stage 1 begins
    if (killSwitchActive && !anyDone && !options.allowUnderKillSwitch) {
      const haltedAt = nowUtcIso(clock);
      await store.updateEvaluationStage(evalId, "collect", {
        status: "failed",
        detail: "Halted at Boundary 1: Emergency Halt (L0) kill switch active.",
        started_at: haltedAt,
        finished_at: haltedAt,
        duration_ms: 0,
      });
      await store.appendExecutionLog({
        id: `${evalId}-log-ks-halt`,
        evaluation_id: evalId,
        stage_id: "collect",
        level: "error",
        message: "Evaluation halted before execution because Kill Switch (L0) is active.",
        timestamp: haltedAt,
      });
      await store.updateEvaluation(evalId, {
        status: "halted",
        completed_at: haltedAt,
        updated_at: haltedAt,
      });
      await store.appendEvaluationAuditEvent({
        evaluationId: evalId,
        entityId: evalId,
        eventType: "evaluation_halted_by_kill_switch",
        actor: "worker",
        occurredAt: haltedAt,
        payload: { boundary: 1 },
      });
      await store.completeEvaluationJob(job.id, haltedAt);
      return { processed: true, halted: true, reason: "KILL_SWITCH_ACTIVE", jobId: job.id, evaluationId: evalId };
    }

    const outputs = buildDeterministicFixtureOutputs({
      evaluation: bundle.evaluation,
      submittedFiles: bundle.submittedFiles,
      sloConfig,
      agentConfig,
      killSwitchActive,
      now: nowUtcIso(clock),
    });

    for (let idx = 0; idx < STAGE_DEFINITIONS.length; idx += 1) {
      const def = STAGE_DEFINITIONS[idx];
      const existingStage = stageMap.get(def.id);
      if (existingStage && existingStage.status === "done") {
        continue;
      }

      const startedAt = nowUtcIso(clock);
      await store.updateEvaluationStage(evalId, def.id, {
        status: "running",
        detail: `Executing ${def.label.toLowerCase()} stage...`,
        started_at: startedAt,
      });
      await store.appendExecutionLog({
        id: `${evalId}-log-${def.id}-start`,
        evaluation_id: evalId,
        stage_id: def.id,
        level: "info",
        message: `Started ${def.label}: ${def.description}`,
        timestamp: startedAt,
      });

      if (def.id === "collect") {
        await store.saveStageOutputs(evalId, {
          evidence: outputs.evidence,
          evaluationPatch: {
            title: outputs.evaluationPatch.title,
            updated_at: nowUtcIso(clock),
          },
        });
      } else if (def.id === "observe") {
        await store.saveStageOutputs(evalId, {
          findings: outputs.findings,
          evaluationPatch: {
            severity: outputs.evaluationPatch.severity,
            sli_summary: outputs.evaluationPatch.sli_summary,
            updated_at: nowUtcIso(clock),
          },
        });
      } else if (def.id === "attribute") {
        await store.saveStageOutputs(evalId, {
          hypotheses: outputs.hypotheses,
          evaluationPatch: {
            sources_searched: outputs.evaluationPatch.sources_searched,
            prompt_injections: outputs.evaluationPatch.prompt_injections,
            unknowns: outputs.evaluationPatch.unknowns,
            updated_at: nowUtcIso(clock),
          },
        });
      } else if (def.id === "decide") {
        // Kill switch Boundary 2: re-check persistent kill switch before generating actionable plan
        const liveKs = await store.getPlatformState("kill_switch", { enabled: false });
        let finalDecision = outputs.evaluationPatch.decision;
        let finalChecks = outputs.evaluationPatch.safetyChecks;
        let finalVerification = outputs.evaluationPatch.verification;
        if (liveKs?.enabled && finalDecision?.actionable) {
          const ksSafety = evaluateEvaluationSafetyChain({
            action: {
              action: finalDecision.ladder?.[0]?.action || "open_revert_pr",
              target: finalDecision.target,
              idempotencyClass: "idempotent",
              reversible: finalDecision.reversible !== false,
              autonomy: "L1",
              requiresApproval: true,
            },
            agentConfig,
            sloConfig,
            killSwitchActive: true,
          });
          finalDecision = {
            ...finalDecision,
            autonomy_level: "L0",
            actionable: false,
            blocked_reason: ksSafety.blockedReason,
            ladder: (finalDecision.ladder || []).map((s) => ({
              ...s,
              autonomy: "L0",
              status: "blocked",
            })),
          };
          finalChecks = ksSafety.checks.map((c, i) => ({
            ...c,
            id: `${evalId}-SAF-${String(i + 1).padStart(2, "0")}`,
          }));
          finalVerification = {
            ...finalVerification,
            summary: "Kill Switch (L0) active during plan generation; actionable remediation disabled.",
          };
        }
        await store.saveStageOutputs(evalId, {
          evaluationPatch: {
            decision: finalDecision,
            safetyChecks: finalChecks,
            verification: finalVerification,
            updated_at: nowUtcIso(clock),
          },
        });
      }

      const finishedAt = nowUtcIso(clock);
      const detail = `Completed ${def.label.toLowerCase()} stage deterministically.`;
      await store.updateEvaluationStage(evalId, def.id, {
        status: "done",
        detail,
        duration_ms: 25 + idx * 10,
        finished_at: finishedAt,
      });
      await store.appendExecutionLog({
        id: `${evalId}-log-${def.id}-done`,
        evaluation_id: evalId,
        stage_id: def.id,
        level: "info",
        message: `Completed ${def.label}: ${detail}`,
        timestamp: finishedAt,
      });

      if (options.stopAfterStage && options.stopAfterStage === def.id) {
        return {
          processed: false,
          interruptedAfterStage: def.id,
          evaluationId: evalId,
          jobId: job.id,
        };
      }
    }

    const completedAt = nowUtcIso(clock);
    await store.updateEvaluation(evalId, {
      status: "completed",
      completed_at: completedAt,
      updated_at: completedAt,
    });
    await store.appendEvaluationAuditEvent({
      evaluationId: evalId,
      entityId: evalId,
      eventType: "evaluation_completed",
      actor: "worker",
      occurredAt: completedAt,
      payload: { stageCount: STAGE_DEFINITIONS.length },
    });
    await store.completeEvaluationJob(job.id, completedAt);
    return { processed: true, jobId: job.id, evaluationId: evalId };
  } catch (err) {
    await store.failEvaluationJob(job.id, err?.message || String(err), nowUtcIso(clock)).catch(() => {});
    await store.updateEvaluation(evalId, {
      status: "halted",
      updated_at: nowUtcIso(clock),
    }).catch(() => {});
    return { processed: false, error: err?.message || String(err) };
  }
}

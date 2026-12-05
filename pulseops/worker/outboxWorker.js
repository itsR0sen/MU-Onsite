import { STAGE_DEFINITIONS } from "../api/serializers/stageDefaults.js";
import { nowUtcIso } from "../api/serializers/timestamps.js";
import { decodeUploadedArtifacts } from "../adapters/evidenceParser.js";
import { runDeterministicEvaluationPipeline } from "../core/evaluationPipeline.js";
import { evaluateEvaluationSafetyChain } from "../core/safetyChain.js";
import { evaluateVerificationHold } from "../core/verificationHold.js";
import { runBoundedAgent } from "../agent/loop.js";

/**
 * Claim and run one pending evaluation outbox job (`evaluation.run`) using
 * `FOR UPDATE SKIP LOCKED` in PostgreSQL. Reads raw uploaded artifacts from
 * `evidenceStorage`, executes the pure §5A deterministic pipeline across all 8
 * stages, and skips already-completed stages so restarts resume cleanly.
 */
export async function runOutboxWorkerTick(container, options = {}) {
  const {
    store,
    evidenceStorage,
    reasoning,
    toolRegistry,
    selfTelemetry,
    clock,
    sloConfig,
    agentConfig,
  } = container;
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

    // Load raw artifacts untouched from EvidenceStorage and decode for §5A pipeline
    const rawFiles = [];
    for (const sf of bundle.submittedFiles || []) {
      const buf = evidenceStorage
        ? await evidenceStorage.getArtifact(sf.storage_ref)
        : null;
      rawFiles.push({
        id: sf.id,
        originalName: sf.original_name,
        extension: sf.extension,
        mimeType: sf.mime_type,
        sizeBytes: sf.size_bytes,
        buffer: buf || Buffer.alloc(0),
      });
    }

    const decodedFiles = decodeUploadedArtifacts(rawFiles);
    const corrections = typeof store.listCorrections === "function"
      ? await store.listCorrections()
      : [];

    const outputs = runDeterministicEvaluationPipeline({
      evaluationId: evalId,
      decodedFiles,
      sloConfig,
      agentConfig,
      errataPolicy: bundle.evaluation.errata_policy_used || sloConfig?.errataPolicy || "apply_errata",
      killSwitchActive,
      corrections,
      nowUtc: nowUtcIso(clock),
    });

    const submittedFileUpdates = (bundle.submittedFiles || []).map((sf) => {
      const val = outputs.validationReport.results?.[sf.id];
      return {
        id: sf.id,
        detected_format: val?.detectedFormat || sf.detected_format,
        status: val?.status || sf.status,
        validation_json: val || null,
      };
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

      let detail = `Completed ${def.label.toLowerCase()} stage deterministically.`;

      if (def.id === "collect") {
        await store.saveStageOutputs(evalId, {
          submittedFileUpdates,
          evidence: outputs.evidence,
          evaluationPatch: {
            title: outputs.evaluationPatch.title,
            normalizer_version: outputs.normalizerVersion,
            errata_policy_used: outputs.errataPolicyUsed,
            validation_report: outputs.evaluationPatch.validation_report,
            updated_at: nowUtcIso(clock),
          },
        });
        detail = `Normalized ${outputs.evidence.length} evidence record(s) across ${submittedFileUpdates.length} file(s) (policy: ${outputs.errataPolicyUsed}).`;
      } else if (def.id === "observe") {
        await store.saveStageOutputs(evalId, {
          findings: outputs.findings,
          evaluationPatch: {
            severity: outputs.evaluationPatch.severity,
            sli_summary: outputs.evaluationPatch.sli_summary,
            updated_at: nowUtcIso(clock),
          },
        });
        detail = outputs.evaluationPatch.sli_summary
          ? `Computed edge SLI ${(outputs.evaluationPatch.sli_summary.userVisibleSli * 100).toFixed(2)}% (burn ${outputs.evaluationPatch.sli_summary.burn5m.toFixed(1)}x).`
          : "No SLI observation series present; recorded qualitative findings only.";
      } else if (def.id === "correlate") {
        detail = `Correlated ${outputs.correlatedTraceCount} trace group(s) across uploaded evidence.`;
      } else if (def.id === "attribute") {
        let advisorySummary = null;
        const unknownsOut = [...(outputs.evaluationPatch.unknowns || [])];

        if (reasoning && toolRegistry) {
          const validIds = new Set();
          for (const ev of outputs.evidence) {
            validIds.add(ev.evidence_id);
            if (ev.payload?.id) validIds.add(String(ev.payload.id));
            if (ev.payload?.sha) validIds.add(String(ev.payload.sha));
          }

          let reasoningOut = null;
          try {
            reasoningOut = await reasoning.classifyAndExplain({
              metrics: outputs.normalized.metrics,
              logs: outputs.normalized.logs,
              traces: outputs.normalized.traces,
              changeEvents: outputs.normalized.changes,
              validEvidenceIds: [...validIds],
            });
          } catch (llmErr) {
            reasoningOut = {
              adapter: "rules (llm fallback)",
              degraded: true,
              degradedReason: `LLM reasoning error (${llmErr?.message || "unknown"}); deterministic results preserved`,
              llmMeta: {
                provider: reasoning.provider || "llm",
                model: reasoning.model || "unknown",
                latencyMs: 0,
                tokens: null,
                rawOutput: null,
                fallback: true,
                error: llmErr?.message || "LLM reasoning failed",
              },
            };
          }

          if (reasoningOut?.degraded && reasoningOut?.degradedReason) {
            unknownsOut.push(reasoningOut.degradedReason);
          }

          const collectedSteps = [];
          const agentStoreShim = {
            getPlatformState: (k, fb) => store.getPlatformState(k, fb),
            saveTrajectoryStep: async (_id, stepRec) => {
              collectedSteps.push({ ...stepRec, createdAt: nowUtcIso(clock) });
            },
          };

          const policyAutonomy = outputs.evaluationPatch.decision?.autonomy_level || "L1";
          const agentRes = await runBoundedAgent({
            incidentId: evalId,
            scenarioId: bundle.evaluation.profile_key || "live",
            fixture: {
              title: outputs.evaluationPatch.title,
              kind: outputs.normalized.counters?.length > 0 ? "part2" : "part1",
              logs: outputs.normalized.logs,
              traces: outputs.normalized.traces,
              changeEvents: outputs.normalized.changes,
            },
            attribution: outputs.attribution,
            safetySummary: {
              allowed: outputs.safetyResult?.actionable,
              shouldEscalate: false,
              blockingGuard: outputs.safetyResult?.blockingGuard,
            },
            validEvidenceIds: validIds,
            store: agentStoreShim,
            toolRegistry,
            reasoningPort: reasoning,
            llmMeta: reasoningOut?.llmMeta || null,
            degradedReason: reasoningOut?.degradedReason || null,
            agentConfig,
            currentAutonomy: policyAutonomy,
          });

          if (typeof store.saveEvaluationTrajectorySteps === "function") {
            await store.saveEvaluationTrajectorySteps(evalId, collectedSteps);
          }

          if (
            agentRes.llmDecision?.accepted &&
            agentRes.llmDecision?.guardrailPassed &&
            agentRes.llmDecision?.summary
          ) {
            advisorySummary = String(agentRes.llmDecision.summary);
          } else if (agentRes.llmDecision && agentRes.llmDecision.guardrailPassed === false) {
            unknownsOut.push(
              `Advisory LLM proposal rejected by ${agentRes.llmDecision.rejectedBy || "Guardrail"}; deterministic attribution retained.`
            );
          }
        }

        if (advisorySummary && outputs.evaluationPatch.decision) {
          outputs.evaluationPatch.decision = {
            ...outputs.evaluationPatch.decision,
            reasoning: `${outputs.evaluationPatch.decision.reasoning} Advisory analysis: ${advisorySummary}`,
          };
        }

        await store.saveStageOutputs(evalId, {
          hypotheses: outputs.hypotheses,
          evaluationPatch: {
            sources_searched: outputs.evaluationPatch.sources_searched,
            prompt_injections: outputs.evaluationPatch.prompt_injections,
            unknowns: [...new Set(unknownsOut)],
            updated_at: nowUtcIso(clock),
          },
        });
        detail = `Generated ${outputs.hypotheses.length} hypothesis(es) (${outputs.hypotheses[0]?.status || "needs_review"}).`;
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
        detail = finalDecision.actionable
          ? `Prepared ${finalDecision.autonomy_level} decision awaiting human consent.`
          : `Automation blocked (${finalDecision.blocked_reason || "safety policy"}).`;
      } else if (def.id === "remediate") {
        detail = "Remediation staged; awaiting explicit human approval and action execution.";
      } else if (def.id === "verify") {
        detail = "Verification gate initialized; post-execution fresh hold telemetry required.";
      } else if (def.id === "learn") {
        detail = "Persisted audit timeline and evidence-linked evaluation record.";
      }

      const durationMs = 25 + idx * 10;
      const finishedAt = nowUtcIso(clock);
      await store.updateEvaluationStage(evalId, def.id, {
        status: "done",
        detail,
        duration_ms: durationMs,
        finished_at: finishedAt,
      });
      if (selfTelemetry?.recordStageSpan) {
        await selfTelemetry.recordStageSpan({
          stage: def.id,
          durationMs,
          attributes: { evaluation_id: evalId, stage_label: def.label },
        });
      }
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
      payload: {
        stageCount: STAGE_DEFINITIONS.length,
        normalizerVersion: outputs.normalizerVersion,
        errataPolicyUsed: outputs.errataPolicyUsed,
      },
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

/**
 * Claim and run one pending `evaluation.verify_hold` job using `FOR UPDATE SKIP LOCKED`.
 * Samples telemetry strictly with `{ bypassCache: true }` so durable hold verification
 * resumes cleanly across worker/server restarts.
 */
export async function runVerificationWorkerTick(container, options = {}) {
  const { store, verificationTelemetry, clock, sloConfig } = container;
  if (typeof store.claimNextEvaluationJob !== "function") {
    return { processed: false, reason: "unsupported_store" };
  }

  const now = nowUtcIso(clock);
  const job = await store.claimNextEvaluationJob({
    topics: ["evaluation.verify_hold"],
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
    if (ksState?.enabled && !options.allowUnderKillSwitch) {
      await store.completeEvaluationJob(job.id, nowUtcIso(clock));
      return { processed: true, halted: true, reason: "KILL_SWITCH_ACTIVE", jobId: job.id, evaluationId: evalId };
    }

    const jobPayload = job.payload || {};
    const sample = verificationTelemetry
      ? await verificationTelemetry.sampleRecovery(evalId, {
          forceFreshSample: jobPayload.forceFreshSample !== false,
          simulateRegression: Boolean(jobPayload.simulateRegression),
          observedAt: jobPayload.observedAt || nowUtcIso(clock),
          bypassCache: true,
        })
      : { hasFreshSample: false };

    const holdOutcome = evaluateVerificationHold({
      currentVerification: bundle.verification || {},
      sample,
      operatorReported: Boolean(bundle.verification?.operator_reported_recovery),
      note: jobPayload.note || "",
      holdSeconds: bundle.verification?.hold_seconds ?? sloConfig?.safety?.holdWindowSeconds ?? 600,
      nowUtc: nowUtcIso(clock),
    });

    const completedAt = nowUtcIso(clock);
    await store.saveVerificationTx({
      evaluationId: evalId,
      verification: holdOutcome.verification,
      auditEvent: {
        entity_id: evalId,
        event_type: "verification_hold_sampled",
        actor: "worker",
        occurred_at: completedAt,
        payload: {
          reasonCode: holdOutcome.reasonCode,
          accepted: holdOutcome.accepted,
          bypassedCache: sample?.metadata?.bypassedCache ?? true,
          domainState: holdOutcome.verification.domain_state,
        },
      },
    });

    await store.completeEvaluationJob(job.id, completedAt);
    if (
      holdOutcome.reasonCode === "HOLD_IN_PROGRESS" &&
      options.requeueHold === true &&
      typeof store.enqueueVerificationHoldJob === "function"
    ) {
      await store.enqueueVerificationHoldJob({
        evaluationId: evalId,
        payload: { forceFreshSample: true, note: jobPayload.note || "" },
        createdAt: completedAt,
      });
    }

    return {
      processed: true,
      jobId: job.id,
      evaluationId: evalId,
      reasonCode: holdOutcome.reasonCode,
      domainState: holdOutcome.verification.domain_state,
    };
  } catch (err) {
    await store.failEvaluationJob(job.id, err?.message || String(err), nowUtcIso(clock)).catch(() => {});
    return { processed: false, error: err?.message || String(err) };
  }
}

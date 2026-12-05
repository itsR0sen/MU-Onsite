import { nowUtcIso } from "../api/serializers/timestamps.js";
import { executeSagaStepByStep } from "../core/saga.js";
import { evaluateEvaluationSafetyChain } from "../core/safetyChain.js";

/**
 * Durable Execution Worker (Phase 6):
 * Claims `evaluation.execute_action` jobs via `FOR UPDATE SKIP LOCKED`, executes
 * a stepwise Saga (`check_safety -> dry_run -> apply_remediation -> await_sync`),
 * re-checks Kill Switch before every step (Boundary 4), and runs reverse
 * compensation (`remediation.compensate`) on mid-Saga failure.
 */
export async function runExecutionWorkerTick(container, options = {}) {
  const { store, remediation, selfTelemetry, clock, sloConfig, agentConfig } = container;
  if (typeof store.claimNextEvaluationJob !== "function") {
    return { processed: false, reason: "unsupported_store" };
  }

  const now = nowUtcIso(clock);
  const job = await store.claimNextEvaluationJob({
    topics: ["evaluation.execute_action"],
    nowUtc: now,
  });
  if (!job) {
    return { processed: false };
  }

  const payload = job.payload || {};
  const evalId = job.evaluationId || payload.evaluationId;
  const actionId = payload.actionId;
  const idempotencyKey = payload.idempotencyKey;

  try {
    const bundle = await store.getEvaluationBundle(evalId);
    if (!bundle) {
      await store.failEvaluationJob(job.id, `Evaluation ${evalId} not found`, nowUtcIso(clock));
      return { processed: false, error: `Evaluation ${evalId} not found` };
    }

    const existing = (bundle.decision?.executedActions || []).find(
      (a) => a.id === actionId || a.idempotency_key === idempotencyKey
    );
    if (existing && ["succeeded", "compensated", "halted"].includes(existing.status)) {
      await store.completeEvaluationJob(job.id, nowUtcIso(clock));
      return { processed: true, alreadyFinalized: true, jobId: job.id, evaluationId: evalId, actionId };
    }

    const topHyp = bundle.hypotheses?.find((h) => h.status === "attributed") || bundle.hypotheses?.[0] || {};
    const remReq = {
      incidentId: evalId,
      action: payload.action || "open_revert_pr",
      target: payload.target || bundle.decision?.target || "DestinationRule/ledger-service",
      field: topHyp.field || "trafficPolicy.connectionPool.tcp.maxConnections",
      fromValue: topHyp.current_value ?? "20",
      toValue: topHyp.previous_value ?? "200",
      changePath: "destinationrules/ledger-service.yaml",
      idempotencyKey,
      actor: payload.actor || "SRE",
    };

    const sagaLog = [];
    let appliedOutcome = null;
    let dryRunOutcome = null;

    const plan = {
      steps: payload.dryRun
        ? [
            { name: "check_safety", compensateName: "noop" },
            { name: "dry_run", compensateName: "noop" },
          ]
        : [
            { name: "check_safety", compensateName: "noop" },
            { name: "dry_run", compensateName: "noop" },
            { name: "apply_remediation", compensateName: "compensate_remediation" },
            { name: "await_sync", compensateName: "noop" },
          ],
    };

    const sagaResult = await executeSagaStepByStep(
      plan,
      {
        check_safety: async () => {
          const ks = await store.getPlatformState("kill_switch", { enabled: false });
          const chain = evaluateEvaluationSafetyChain({
            action: {
              action: remReq.action,
              target: remReq.target,
              idempotencyClass: "idempotent",
              reversible: bundle.decision?.reversible !== false,
              autonomy: bundle.decision?.autonomy_level || "L1",
              requiresApproval: true,
            },
            agentConfig,
            sloConfig,
            killSwitchActive: Boolean(ks?.enabled),
            approval: bundle.decision?.approval,
          });
          if (!chain.actionable || bundle.decision?.approval?.status !== "approved") {
            sagaLog.push({ step: "check_safety", ok: false, reason: chain.blockedReason || "Not approved" });
            return { ok: false, reason: chain.blockedReason || "Safety Chain or approval check failed" };
          }
          sagaLog.push({ step: "check_safety", ok: true });
          return { ok: true };
        },
        dry_run: async () => {
          dryRunOutcome = await remediation.dryRun(remReq);
          sagaLog.push({ step: "dry_run", ok: true, detail: dryRunOutcome.message });
          return { ok: true };
        },
        apply_remediation: async () => {
          appliedOutcome = await remediation.execute(remReq);
          sagaLog.push({ step: "apply_remediation", ok: true, detail: appliedOutcome.message });
          return { ok: true, causeRemovedAt: nowUtcIso(clock) };
        },
        await_sync: async () => {
          if (payload.simulateStepFailure || options.simulateStepFailure) {
            sagaLog.push({ step: "await_sync", ok: false, reason: "Simulated downstream sync verification failure" });
            return { ok: false, reason: "Simulated downstream sync verification failure" };
          }
          sagaLog.push({ step: "await_sync", ok: true });
          return { ok: true };
        },
        compensate_remediation: async () => {
          const comp = await remediation.compensate({ ...remReq, ...(appliedOutcome || {}) });
          sagaLog.push({ step: "compensate_remediation", ok: true, detail: comp.message });
          return comp;
        },
      },
      {
        compensateOnHalt: true,
        shouldHaltBeforeStep: async (step) => {
          if (typeof options.beforeStepHook === "function") {
            await options.beforeStepHook(step);
          }
          const ks = await store.getPlatformState("kill_switch", { enabled: false });
          if (ks?.enabled) {
            sagaLog.push({
              step: step.name,
              ok: false,
              haltedBy: "KillSwitch",
              reason: "Emergency Halt (L0) kill switch enabled mid-Saga",
            });
            return `Kill switch (L0) active before Saga step ${step.name}`;
          }
          return false;
        },
      }
    );

    const completedAt = nowUtcIso(clock);
    const dec = bundle.decision || {};
    let finalStatus = "succeeded";
    let ladderStatus = "executed";
    let message = appliedOutcome?.message || dryRunOutcome?.message || `Executed ${remReq.action}.`;
    let eventType = "action_executed";
    let verificationPatch = {
      ...(bundle.verification || {}),
      domain_state: "EXECUTED",
      state: "executed",
      cause_removed_at: bundle.verification?.cause_removed_at || completedAt,
      symptom_resolved_at: null,
      summary: `Action executed by ${remReq.actor}; fresh telemetry across hold window required before recovery_verified.`,
      can_close_incident: false,
      updated_at: completedAt,
    };

    if (sagaResult.status === "HALTED") {
      finalStatus = "halted";
      ladderStatus = "escalated";
      message = `Saga halted before ${sagaResult.haltedAtStep}: ${sagaResult.reason}`;
      eventType = "saga_halted_by_kill_switch";
      verificationPatch = {
        ...(bundle.verification || {}),
        domain_state: "ESCALATED",
        state: "proposed",
        cause_removed_at: null,
        symptom_resolved_at: null,
        summary: message,
        can_close_incident: false,
        updated_at: completedAt,
      };
    } else if (sagaResult.status === "COMPENSATED") {
      finalStatus = "compensated";
      ladderStatus = "compensated";
      message = `Saga failed at ${sagaResult.failedStep} and compensated (${sagaResult.compensatedSteps.join(", ") || "none"}).`;
      eventType = "action_compensated";
      verificationPatch = {
        ...(bundle.verification || {}),
        domain_state: "PROPOSED",
        state: "proposed",
        cause_removed_at: null,
        symptom_resolved_at: null,
        summary: message,
        can_close_incident: false,
        updated_at: completedAt,
      };
    }

    const updatedDecision = {
      ...dec,
      ladder: (dec.ladder || []).map((s) =>
        s.step === Number(payload.step || 1) ? { ...s, status: ladderStatus } : s
      ),
    };

    await store.finalizeExecutedActionTx({
      evaluationId: evalId,
      actionId,
      idempotencyKey,
      status: finalStatus,
      sagaLog,
      outcome: appliedOutcome || dryRunOutcome || null,
      message,
      completedAt,
      decision: updatedDecision,
      verification: verificationPatch,
      auditEvent: {
        entity_id: evalId,
        event_type: eventType,
        actor: payload.actor || "worker",
        occurred_at: completedAt,
        payload: {
          actionId,
          step: Number(payload.step || 1),
          idempotencyKey,
          sagaStatus: sagaResult.status,
          compensatedSteps: sagaResult.compensatedSteps,
        },
      },
    });

    await store.completeEvaluationJob(job.id, completedAt);
    if (selfTelemetry?.recordActionExecuted && finalStatus === "succeeded") {
      selfTelemetry.recordActionExecuted();
    } else if (selfTelemetry?.recordSafetyBlock && finalStatus === "halted") {
      selfTelemetry.recordSafetyBlock();
    }
    return {
      processed: true,
      jobId: job.id,
      evaluationId: evalId,
      actionId,
      sagaStatus: sagaResult.status,
      actionStatus: finalStatus,
    };
  } catch (err) {
    await store.failEvaluationJob(job.id, err?.message || String(err), nowUtcIso(clock)).catch(() => {});
    return { processed: false, error: err?.message || String(err) };
  }
}

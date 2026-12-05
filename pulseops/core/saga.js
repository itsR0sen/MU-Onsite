/**
 * R11 & R12 — GitOps-Safe Remediation Saga (with Compensations) & Metastable Verification.
 * Pure JS — zero external imports.
 */

/**
 * Detect whether a blind `git revert` would conflict with or undo a later
 * EMERGENCY- or change-record commit on the same file/object (`gitops-revert-conflict`).
 *
 * @param {object} targetChange
 * @param {Array<object>} allChangeEvents
 */
export function detectRevertConflict(targetChange = {}, allChangeEvents = []) {
  const targetPath = targetChange.path || targetChange.changePath;
  const targetTime = targetChange.at || targetChange.commitTime;
  const targetSha = targetChange.sha || targetChange.changeEvent;

  if (!targetPath || !targetTime) {
    return { hasConflict: false, conflictingCommit: null, strategy: "field_level_patch" };
  }

  const targetMs = new Date(targetTime).getTime();
  const conflict = allChangeEvents.find((ev) => {
    if (ev.source !== "git") return false;
    if (ev.path !== targetPath) return false;
    if ((ev.sha || ev.commit_sha) === targetSha) return false;
    const evMs = new Date(ev.at || ev.committed_at).getTime();
    if (!Number.isFinite(evMs) || evMs <= targetMs) return false;
    return (
      ev.is_emergency === true ||
      Boolean(ev.change_record) ||
      /^EMERGENCY-/i.test(ev.message || "")
    );
  });

  return {
    hasConflict: Boolean(conflict),
    conflictingCommit: conflict
      ? {
        sha: conflict.sha || conflict.commit_sha,
        field: conflict.field,
        changeRecord: conflict.change_record || null,
        message: conflict.message,
      }
      : null,
    strategy: "field_level_patch",
  };
}

/**
 * Detect Flux-style slow reconciliation interval (e.g. 10m silent regression window).
 * @param {Array<object>} controllers
 */
export function detectFluxSilentRegression(controllers = []) {
  const flux = controllers.find((c) => String(c.name || "").toLowerCase() === "flux");
  if (!flux) {
    return { isFluxSlow: false, interval: null, warning: null };
  }
  const interval = flux.interval || "10m";
  return {
    isFluxSlow: true,
    interval,
    warning: `Flux ${flux.kind || "Kustomization"} interval is ${interval}: out-of-band patches silently regress after up to ${interval}. Remediate via Git PR and expect ${interval} sync latency.`,
  };
}

/**
 * Create a structured GitOps remediation Saga plan with explicit compensations.
 */
export function createGitOpsSagaPlan({
  attribution,
  changeEvents = [],
  controllers = [],
  syncWindows = [],
  metastableStorm = false,
}) {
  const conflict = detectRevertConflict(
    {
      path: attribution?.changePath,
      at: attribution?.commitTime,
      sha: attribution?.changeEvent,
    },
    changeEvents
  );
  const fluxInfo = detectFluxSilentRegression(controllers);

  // Choose metastable load-shedding saga when a revert already synced yet errors persist
  if (metastableStorm) {
    return {
      strategy: "metastable_load_shed",
      conflict,
      fluxInfo,
      steps: [
        { name: "check_safety", compensateName: "noop" },
        { name: "propose_held_load_shed", compensateName: "restore_retry_budget" },
        { name: "verify_hold_period", compensateName: "escalate" },
      ],
    };
  }

  return {
    strategy: conflict.hasConflict ? "field_level_patch_preserving_emergency" : "field_level_revert_pr",
    conflict,
    fluxInfo,
    syncWindows,
    steps: [
      { name: "check_safety", compensateName: "noop" },
      { name: "open_revert_pr", compensateName: "close_revert_pr" },
      { name: "await_approval_and_ci", compensateName: "close_revert_pr" },
      { name: "await_sync", compensateName: "restore_previous_revision" },
      { name: "verify_hold_period", compensateName: "propose_load_shed_or_escalate" },
    ],
  };
}

/**
 * Execute a Saga plan step-by-step and run `compensate()` in reverse order
 * for every completed step if any step fails or if `shouldHaltBeforeStep` triggers.
 */
export async function executeSagaStepByStep(plan, handlers = {}, options = {}) {
  const completedSteps = [];
  const compensatedSteps = [];
  let causeRemovedAt = null;
  let symptomResolvedAt = null;

  async function runCompensations() {
    for (let i = completedSteps.length - 1; i >= 0; i -= 1) {
      const done = completedSteps[i];
      const compName = done.compensateName;
      if (compName && compName !== "noop" && typeof handlers[compName] === "function") {
        await handlers[compName](done);
        compensatedSteps.push(compName);
      }
    }
  }

  for (const step of plan.steps || []) {
    if (typeof options.shouldHaltBeforeStep === "function") {
      const haltSignal = await options.shouldHaltBeforeStep(step);
      if (haltSignal) {
        if (options.compensateOnHalt !== false) {
          await runCompensations();
        }
        return {
          status: "HALTED",
          haltedAtStep: step.name,
          reason: typeof haltSignal === "string" ? haltSignal : haltSignal.reason || "Kill switch active",
          completedSteps: completedSteps.map((s) => s.name),
          compensatedSteps,
          causeRemovedAt,
          symptomResolvedAt,
        };
      }
    }

    const execFn = handlers[step.name];
    if (typeof execFn !== "function") {
      throw new Error(`Saga handler missing for step: ${step.name}`);
    }
    const res = await execFn(step);
    if (!res || res.ok === false) {
      await runCompensations();
      return {
        status: res?.metastable ? "CAUSE_REMOVED_SYMPTOM_PERSISTS" : "COMPENSATED",
        failedStep: step.name,
        reason: res?.reason || "Step failed",
        completedSteps: completedSteps.map((s) => s.name),
        compensatedSteps,
        causeRemovedAt,
        symptomResolvedAt,
      };
    }

    if (res.causeRemovedAt) causeRemovedAt = res.causeRemovedAt;
    if (res.symptomResolvedAt) symptomResolvedAt = res.symptomResolvedAt;
    completedSteps.push(step);
  }

  return {
    status: "COMPLETED",
    completedSteps: completedSteps.map((s) => s.name),
    compensatedSteps,
    causeRemovedAt,
    symptomResolvedAt,
  };
}


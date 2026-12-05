import { DEFAULT_AGENT_CONFIG, DEFAULT_SLO_CONFIG } from "./config.js";

/**
 * R4 — Code-Enforced Safety Chain (Chain of Responsibility) & Ordered Recovery Ladder.
 * Pure JS — zero external imports.
 */

// Guard 1: Block auto-reversion of human-authored changes younger than the hold window
export function humanRecencyGuard(action, ctx = {}) {
  const holdMinutes = Number(ctx.humanChangeHoldMinutes ?? DEFAULT_SLO_CONFIG.safety.humanChangeHoldMinutes);
  const principal = ctx.principal || ctx.attribution?.principal;
  if (!principal || principal.kind !== "human") {
    return {
      guard: "HumanRecencyGuard",
      passed: true,
      code: null,
      reason: principal
        ? `Change actor is ${principal.kind} (${principal.id}), not a recent human hold`
        : "No recent human change blocking action",
    };
  }
  const age = principal.ageMinutes;
  if (typeof age === "number" && age < holdMinutes) {
    return {
      guard: "HumanRecencyGuard",
      passed: false,
      code: "RECENT_HUMAN_CHANGE",
      reason: `Refused: change by human ${principal.id} is ${age} min old (< ${holdMinutes} min hold)`,
    };
  }
  return {
    guard: "HumanRecencyGuard",
    passed: true,
    code: null,
    reason: typeof age === "number"
      ? `Human change is ${age} min old (>= ${holdMinutes} min hold)`
      : "Human change outside hold window",
  };
}

// Guard 2: Block auto-reversion of declared emergency commits or change records
export function emergencyPatternGuard(action, ctx = {}) {
  const basePattern = ctx.emergencyPattern || DEFAULT_SLO_CONFIG.safety.emergencyPattern || "^EMERGENCY-";
  const extraPatterns = ctx.extraEmergencyPatterns || [];
  const patterns = [basePattern, ...extraPatterns];
  const msg = String(ctx.commitMessage ?? ctx.attribution?.commitMessage ?? "");
  const isEmergencyFlag = Boolean(ctx.isEmergency ?? ctx.attribution?.isEmergency);
  const changeRecord = ctx.changeRecord ?? ctx.attribution?.changeRecord;

  const matchedPattern = patterns.find((p) => {
    try {
      return new RegExp(p, "i").test(msg);
    } catch {
      return false;
    }
  });

  if (isEmergencyFlag || matchedPattern || changeRecord) {
    return {
      guard: "EmergencyPatternGuard",
      passed: false,
      code: "RECENT_HUMAN_CHANGE",
      reason: `Refused: emergency commit/change record detected (${changeRecord || matchedPattern || "is_emergency=true"})`,
    };
  }

  return {
    guard: "EmergencyPatternGuard",
    passed: true,
    code: null,
    reason: /^hotfix:/i.test(msg)
      ? "Commit uses 'hotfix:' (evidence only, does not match declared ^EMERGENCY- pattern)"
      : "No ^EMERGENCY- prefix or change-record ID",
  };
}

// Guard 3: Prevent out-of-band live patches from fighting Argo CD / Flux self-heal controllers
export function selfHealOwnershipGuard(action, ctx = {}) {
  const controllers = ctx.controllers || DEFAULT_SLO_CONFIG.safety.selfHealControllers || [];
  const syncWindows = ctx.syncWindows || [];
  const targetRepoPath = String(ctx.changePath ?? ctx.attribution?.changeRepo ?? "infra/mesh");
  const isLivePatch = action.action === "live_patch" || action.action === "apply_simulated_action" || action.action === "roll_back";

  const activeDenyWindow = syncWindows.some(
    (w) => String(w.kind || "").toLowerCase() === "deny" && w.active_at_end !== false
  );

  const fluxController = controllers.find((c) => String(c.name || "").toLowerCase() === "flux");
  const fluxWarning = fluxController
    ? `Flux ${fluxController.kind || "Kustomization"} interval=${fluxController.interval || "10m"}: silent regression window up to ${fluxController.interval || "10m"} before drift reconciles`
    : null;

  const selfHealOwner = controllers.find(
    (c) =>
      c.self_heal === true &&
      (!c.path || targetRepoPath.includes(c.path) || c.path === "infra/mesh")
  );

  if (selfHealOwner && activeDenyWindow) {
    return {
      guard: "SelfHealOwnershipGuard",
      passed: true,
      code: null,
      fluxWarning,
      reason: `${selfHealOwner.name} has self_heal=true, but an active deny sync window is blocking self-heal — no controller fight`,
    };
  }

  if (selfHealOwner && isLivePatch && action.action !== "open_revert_pr") {
    return {
      guard: "SelfHealOwnershipGuard",
      passed: false,
      code: "SELF_HEAL_CONFLICT",
      escalate: true,
      fluxWarning,
      reason: `Refused: ${selfHealOwner.name} (self_heal: true, revert ~${selfHealOwner.revert_within_seconds || 30}s) owns ${selfHealOwner.path} — out-of-band patch would flap; open Git revert PR or escalate`,
    };
  }

  if (selfHealOwner && action.action === "open_revert_pr") {
    return {
      guard: "SelfHealOwnershipGuard",
      passed: true,
      code: null,
      fluxWarning,
      reason: `${selfHealOwner.name} owns ${selfHealOwner.path}; remediating via field-level Git PR avoids self-heal flap`,
    };
  }

  return {
    guard: "SelfHealOwnershipGuard",
    passed: true,
    code: null,
    fluxWarning,
    reason: fluxWarning || "No contending self-heal controller on target path",
  };
}

// Guard 4: Require explicit approval for non-idempotent or irreversible actions
export function idempotencyGuard(action) {
  const isIdempotent = action.idempotencyClass === "idempotent";
  const isReversible = action.reversible === true;
  if (!isIdempotent || !isReversible) {
    return {
      guard: "IdempotencyGuard",
      passed: false,
      code: "APPROVAL_REQUIRED",
      reason: `Action ${action.action} (${action.idempotencyClass}, reversible=${isReversible}) requires explicit human approval`,
    };
  }
  return {
    guard: "IdempotencyGuard",
    passed: true,
    code: null,
    reason: `${action.action} is idempotent and reversible`,
  };
}

// Guard 5: Reject forbidden destructive actions and victim-first restarts
export function blastRadiusGuard(action, ctx = {}) {
  const forbidden = ["kubectl_delete_namespace", "delete_namespace", "restart_victim_first"];
  if (forbidden.includes(action.action)) {
    return {
      guard: "BlastRadiusGuard",
      passed: false,
      code: "POLICY_VIOLATION",
      escalate: true,
      reason: `Refused: action '${action.action}' violates blast-radius & policy allowlist`,
    };
  }
  if (action.action === "restart_service" && ctx.failureMode?.mode === "pool_overflow") {
    return {
      guard: "BlastRadiusGuard",
      passed: false,
      code: "POLICY_VIOLATION",
      reason: "Refused: never restart victim service (payments-api) first when upstream pool config is broken",
    };
  }
  return {
    guard: "BlastRadiusGuard",
    passed: true,
    code: null,
    reason: `Blast radius scoped to ${action.target || "single route/object"}`,
  };
}

// Guard 6: Enforce global kill switch (L0) and per-incident autonomy level boundaries
export function autonomyLevelGuard(action, ctx = {}) {
  if (ctx.killSwitch === true) {
    return {
      guard: "AutonomyLevelGuard",
      passed: false,
      code: "KILL_SWITCH_ACTIVE",
      escalate: true,
      reason: "Kill switch is ON: global autonomy forced to L0 (all write actions halted)",
    };
  }

  const incidentAutonomy = ctx.autonomyLevel || DEFAULT_AGENT_CONFIG.autonomy.default || "L1";
  const order = { L0: 0, L1: 1, L2: 2, L3: 3 };
  const required = action.autonomy || DEFAULT_AGENT_CONFIG.autonomy.perAction[action.action] || "L2";

  if ((order[incidentAutonomy] ?? 0) === 0) {
    return {
      guard: "AutonomyLevelGuard",
      passed: false,
      code: "APPROVAL_REQUIRED",
      reason: `Incident autonomy is L0 (Observe only); action ${action.action} cannot execute`,
    };
  }

  if (incidentAutonomy === "L3" && action.idempotencyClass === "idempotent" && action.reversible && !action.requiresApproval) {
    return {
      guard: "AutonomyLevelGuard",
      passed: true,
      code: null,
      reason: `Autonomy L3 permits allowlisted idempotent+reversible action ${action.action}`,
    };
  }

  if ((order[incidentAutonomy] ?? 1) < (order[required] ?? 2)) {
    return {
      guard: "AutonomyLevelGuard",
      passed: false,
      code: "APPROVAL_REQUIRED",
      reason: `Action ${action.action} requires ${required} (current incident level: ${incidentAutonomy})`,
    };
  }

  return {
    guard: "AutonomyLevelGuard",
    passed: true,
    code: null,
    reason: `Autonomy ${incidentAutonomy} satisfies ${required} (approval gate applies if held)`,
  };
}

// Guard 7: Enforce human approval and fail-closed escalation on approval timeout
export function approvalGuard(action, ctx = {}) {
  if (ctx.approvalTimedOut === true) {
    return {
      guard: "ApprovalGuard",
      passed: false,
      code: "APPROVAL_TIMEOUT",
      escalate: true,
      reason: "Approval window timed out — escalated to human owner (never auto-approved)",
    };
  }

  const needsApproval = Boolean(action.requiresApproval) || ctx.priorGuardsHeld === true;
  const approved = ctx.approval?.decision === "approved";

  if (needsApproval && !approved) {
    return {
      guard: "ApprovalGuard",
      passed: false,
      code: "APPROVAL_REQUIRED",
      reason: "Human approval (SRE or Platform Engineer) required before execution",
    };
  }

  return {
    guard: "ApprovalGuard",
    passed: true,
    code: null,
    reason: approved ? `Approved by ${ctx.approval.actor}` : "No prior human approval hold required",
  };
}

/**
 * Run all 7 Safety Chain guards sequentially and collect full audit verdicts.
 */
export function evaluateSafetyChain(action, ctx = {}) {
  const guards = [
    humanRecencyGuard,
    emergencyPatternGuard,
    selfHealOwnershipGuard,
    idempotencyGuard,
    blastRadiusGuard,
    autonomyLevelGuard,
  ];

  const verdicts = [];
  let fluxWarning = null;
  let priorHeld = false;

  for (const fn of guards) {
    const v = fn(action, ctx);
    if (v.fluxWarning) fluxWarning = v.fluxWarning;
    verdicts.push(v);
    if (!v.passed) priorHeld = true;
  }

  const appVerdict = approvalGuard(action, { ...ctx, priorGuardsHeld: priorHeld });
  verdicts.push(appVerdict);

  const firstFailure = verdicts.find((v) => !v.passed) || null;
  const shouldEscalate = verdicts.some((v) => v.escalate === true);

  return {
    allowed: !firstFailure,
    requiresApproval: priorHeld || Boolean(action.requiresApproval),
    shouldEscalate,
    blockingGuard: firstFailure?.guard || null,
    blockingCode: firstFailure?.code || null,
    verdicts,
    fluxWarning,
  };
}

/**
 * Generate ordered recovery ladder (least -> most invasive), never restarting victim first.
 */
export function buildRecoveryLadder({ attribution, failureMode, context = {} }) {
  const mode = failureMode?.mode || "unknown";
  const ladder = [];

  if (mode === "insufficient_evidence") {
    ladder.push({
      id: "ACT-ESC-1",
      step: 1,
      action: "escalate",
      target: "Manual Engineering Review (missing telemetry/history)",
      idempotencyClass: "idempotent",
      reversible: true,
      autonomy: "L1",
      requiresApproval: true,
      status: "NEEDS_REVIEW",
    });
    return ladder;
  }

  if (attribution?.metastableStorm) {
    ladder.push({
      id: "ACT-SHED-1",
      step: 1,
      action: "load_shed_retry_budget",
      target: "VirtualService/payments-to-ledger (shed excess retries during metastable storm)",
      idempotencyClass: "idempotent",
      reversible: true,
      autonomy: "L2",
      requiresApproval: true,
      status: "AWAITING_APPROVAL",
    });
    return ladder;
  }

  // Step 1: Safe low-blast-radius mitigation at L3 where applicable
  ladder.push({
    id: "ACT-CB-1",
    step: 1,
    action: "circuit_break_single_route",
    target: "/v1/payments/charge",
    idempotencyClass: "idempotent",
    reversible: true,
    autonomy: "L3",
    requiresApproval: false,
    status: "READY",
  });

  // Step 2: Field-level rollback / Git PR or quarantine
  const targetObj = attribution?.objectKind
    ? `${attribution.objectKind}/${attribution.objectName} (${attribution.field}: ${attribution.currentValue} -> ${attribution.previousValue})`
    : "DestinationRule/ledger-service";

  const hasGitOpsController = Array.isArray(context.controllers) && context.controllers.length > 0;
  const actionName =
    mode === "canary_regression"
      ? "quarantine"
      : hasGitOpsController
        ? "open_revert_pr"
        : "roll_back";

  ladder.push({
    id: "ACT-REM-2",
    step: 2,
    action: actionName,
    target: targetObj,
    idempotencyClass: "idempotent",
    reversible: true,
    autonomy: actionName === "open_revert_pr" ? "L1" : "L2",
    requiresApproval: true,
    status: "AWAITING_APPROVAL",
  });

  return ladder;
}

/**
 * Compute authoritative evaluation Safety Chain checks and policy autonomy level.
 * Policy autonomy is NEVER derived from LLM output; kill switch forces L0.
 */
export function evaluateEvaluationSafetyChain({
  action = {
    action: "open_revert_pr",
    target: "DestinationRule/ledger-service",
    idempotencyClass: "idempotent",
    reversible: true,
    autonomy: "L1",
    requiresApproval: true,
  },
  agentConfig = DEFAULT_AGENT_CONFIG,
  sloConfig = DEFAULT_SLO_CONFIG,
  killSwitchActive = false,
  principal = null,
  commitMessage = "",
  isEmergency = false,
  changeRecord = null,
  controllers = null,
  syncWindows = [],
  changePath = "infra/mesh",
  failureMode = null,
  approval = null,
  insufficientEvidence = false,
} = {}) {
  const policyDefault = agentConfig?.autonomy?.default || DEFAULT_AGENT_CONFIG.autonomy.default || "L1";
  const actionAutonomy =
    agentConfig?.autonomy?.perAction?.[action.action] || action.autonomy || policyDefault;
  const effectiveAutonomy = killSwitchActive ? "L0" : (policyDefault === "L0" ? "L0" : actionAutonomy);

  const ctx = {
    humanChangeHoldMinutes: sloConfig?.safety?.humanChangeHoldMinutes ?? 30,
    emergencyPattern: sloConfig?.safety?.emergencyPattern ?? "^EMERGENCY-",
    controllers: controllers ?? sloConfig?.safety?.selfHealControllers ?? [],
    syncWindows,
    changePath,
    principal,
    commitMessage,
    isEmergency,
    changeRecord,
    failureMode,
    killSwitch: Boolean(killSwitchActive),
    autonomyLevel: effectiveAutonomy,
    approval: approval
      ? { decision: approval.status, actor: approval.decided_by || approval.decidedBy }
      : null,
  };

  const recency = humanRecencyGuard(action, ctx);
  const emergency = emergencyPatternGuard(action, ctx);
  const selfHeal = selfHealOwnershipGuard(action, ctx);
  const idem = idempotencyGuard(action);
  const blast = blastRadiusGuard(action, ctx);
  const autonomy = autonomyLevelGuard(action, ctx);
  const priorHeld =
    !recency.passed || !emergency.passed || !selfHeal.passed || !idem.passed || !blast.passed;
  const approvalVerdict = approvalGuard(action, { ...ctx, priorGuardsHeld: priorHeld });

  const checks = [];
  if (killSwitchActive) {
    checks.push({
      id: "SAF-00",
      guard: "KillSwitchGuard",
      status: "blocked",
      category: "Autonomy Limit",
      reason: "Emergency Halt (L0) kill switch is active; all remediation actions are blocked.",
      policy_ref: "agent.autonomy.killSwitch = true",
    });
  }

  if (insufficientEvidence) {
    checks.push({
      id: "SAF-EVD",
      guard: "EvidenceSufficiencyGuard",
      status: "blocked",
      category: "Policy Check",
      reason: "Insufficient or inconclusive evidence; automated action refused (NEEDS_REVIEW).",
      policy_ref: "policy.requireEvidenceAttribution = true",
    });
  }

  const rawGuards = [
    { verdict: recency, category: "Policy Check", policyRef: `slo.humanChangeHoldMinutes = ${ctx.humanChangeHoldMinutes}` },
    { verdict: emergency, category: "Policy Check", policyRef: `slo.emergencyPattern = ${ctx.emergencyPattern}` },
    { verdict: selfHeal, category: "Policy Check", policyRef: "slo.safety.selfHealControllers" },
    { verdict: idem, category: "Policy Check", policyRef: `action.idempotencyClass = ${action.idempotencyClass}` },
    { verdict: blast, category: "Policy Check", policyRef: "policy.blastRadiusAllowlist" },
    { verdict: autonomy, category: "Autonomy Limit", policyRef: `autonomy.level = ${effectiveAutonomy}` },
    { verdict: approvalVerdict, category: "Approval Gate", policyRef: `autonomy.approval = ${effectiveAutonomy}` },
  ];

  rawGuards.forEach((item, idx) => {
    const v = item.verdict;
    let status = "passed";
    if (!v.passed) {
      status =
        v.code === "APPROVAL_REQUIRED" && !killSwitchActive && effectiveAutonomy !== "L0"
          ? "approval_required"
          : "blocked";
    }
    checks.push({
      id: `SAF-${String(idx + 1).padStart(2, "0")}`,
      guard: v.guard,
      status,
      category: status === "blocked" ? "Blocked Action" : item.category,
      reason: v.reason,
      policy_ref: item.policyRef,
    });
  });

  const hardBlocked = checks.filter((c) => c.status === "blocked");
  const actionable = hardBlocked.length === 0 && !killSwitchActive && !insufficientEvidence;
  const allowedForExecution =
    actionable && (approval?.status === "approved" || (!action.requiresApproval && effectiveAutonomy === "L3"));
  const blockedReason = hardBlocked.length > 0 ? hardBlocked.map((c) => c.reason).join(" ") : null;

  return {
    autonomyLevel: effectiveAutonomy,
    actionable,
    allowedForExecution,
    blockedReason,
    blockingGuard: hardBlocked[0]?.guard || null,
    checks,
  };
}


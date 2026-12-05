/**
 * R6 & R12 — Strict Incident Lifecycle State Machine (FSM).
 * Pure JS — zero external imports.
 */

// Canonical ordered lifecycle states for an incident
export const INCIDENT_STATES = Object.freeze([
  "DETECTED",
  "ATTRIBUTING",
  "ATTRIBUTED",
  "NEEDS_REVIEW",
  "PLANNING",
  "AWAITING_APPROVAL",
  "EXECUTING",
  "VERIFYING",
  "RESOLVED",
  "ESCALATED",
]);

// Allowed state-to-state transition graph enforcing strict lifecycle discipline
export const ALLOWED_TRANSITIONS = Object.freeze({
  DETECTED: ["ATTRIBUTING", "NEEDS_REVIEW", "ESCALATED"],
  ATTRIBUTING: ["ATTRIBUTED", "NEEDS_REVIEW", "ESCALATED"],
  NEEDS_REVIEW: ["ATTRIBUTING", "PLANNING", "ESCALATED"],
  ATTRIBUTED: ["PLANNING", "AWAITING_APPROVAL", "NEEDS_REVIEW", "ESCALATED"],
  PLANNING: ["AWAITING_APPROVAL", "EXECUTING", "ESCALATED", "NEEDS_REVIEW"],
  AWAITING_APPROVAL: ["EXECUTING", "NEEDS_REVIEW", "ESCALATED", "PLANNING"],
  EXECUTING: ["VERIFYING", "ESCALATED", "PLANNING"],
  VERIFYING: ["RESOLVED", "PLANNING", "ESCALATED"],
  ESCALATED: ["PLANNING", "ATTRIBUTING", "NEEDS_REVIEW"],
  RESOLVED: ["ATTRIBUTING"],
});

/**
 * Validate an incident lifecycle state transition without mutating state.
 * Closure (`RESOLVED`) is ONLY allowed from `VERIFYING` with recorded
 * `causeRemovedAt`, `symptomResolvedAt`, `holdPeriodVerified === true`, and human actor.
 *
 * @param {string} from
 * @param {string} to
 * @param {object} ctx
 */
export function validateTransition(from, to, ctx = {}) {
  if (!INCIDENT_STATES.includes(from)) {
    return {
      valid: false,
      code: "INVALID_STATE_TRANSITION",
      message: `Unknown current state '${from}'.`,
      detail: `Valid states: ${INCIDENT_STATES.join(", ")}.`,
    };
  }
  if (!INCIDENT_STATES.includes(to)) {
    return {
      valid: false,
      code: "INVALID_STATE_TRANSITION",
      message: `Unknown target state '${to}'.`,
      detail: `Valid states: ${INCIDENT_STATES.join(", ")}.`,
    };
  }

  if (to === "RESOLVED") {
    if (from !== "VERIFYING") {
      return {
        valid: false,
        code: "VERIFICATION_REQUIRED",
        message: `Cannot close incident (RESOLVED) from '${from}'.`,
        detail: "Incident must be in VERIFYING state with hold-period recovery verified first.",
      };
    }
    if (!ctx.causeRemovedAt || !ctx.symptomResolvedAt || ctx.holdPeriodVerified !== true) {
      return {
        valid: false,
        code: "VERIFICATION_REQUIRED",
        message: "Cannot close incident without recorded recovery verification (hold period).",
        detail: "Record both causeRemovedAt and hold-verified symptomResolvedAt before closing.",
      };
    }
    if (ctx.actorKind === "agent") {
      return {
        valid: false,
        code: "FORBIDDEN_AGENT_CLOSURE",
        message: "Only a human operator may close an incident.",
        detail: "Agent cannot transition incident to RESOLVED.",
      };
    }
    return { valid: true };
  }

  const allowed = ALLOWED_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    return {
      valid: false,
      code: "INVALID_STATE_TRANSITION",
      message: `Transition ${from} -> ${to} is not permitted.`,
      detail: `Allowed transitions from ${from}: ${allowed.join(", ")}.`,
    };
  }

  return { valid: true };
}

/**
 * Throw a structured state-transition error if invalid.
 */
export function assertTransition(from, to, ctx = {}) {
  const result = validateTransition(from, to, ctx);
  if (!result.valid) {
    const err = new Error(result.message);
    err.status = 409;
    err.code = result.code;
    err.detail = result.detail;
    throw err;
  }
  return true;
}

// Canonical evaluation authority lifecycle states (Sprint 2 Phase 3)
export const EVALUATION_AUTHORITY_STATES = Object.freeze([
  "PROPOSED",
  "APPROVED",
  "REJECTED",
  "ESCALATED",
  "EXECUTED",
  "VERIFYING",
  "RECOVERY_VERIFIED",
  "RECOVERY_NOT_VERIFIED",
  "HUMAN_CLOSURE",
  "CLOSED",
]);

export const EVALUATION_TRANSITIONS = Object.freeze({
  PROPOSED: ["APPROVED", "REJECTED", "ESCALATED"],
  APPROVED: ["EXECUTED", "REJECTED", "ESCALATED"],
  REJECTED: ["PROPOSED", "ESCALATED"],
  ESCALATED: ["PROPOSED", "APPROVED"],
  EXECUTED: ["VERIFYING", "RECOVERY_NOT_VERIFIED", "ESCALATED"],
  VERIFYING: ["VERIFYING", "RECOVERY_VERIFIED", "RECOVERY_NOT_VERIFIED", "ESCALATED"],
  RECOVERY_NOT_VERIFIED: ["VERIFYING", "RECOVERY_NOT_VERIFIED", "EXECUTED", "ESCALATED", "PROPOSED"],
  RECOVERY_VERIFIED: ["HUMAN_CLOSURE", "CLOSED", "RECOVERY_NOT_VERIFIED"],
  HUMAN_CLOSURE: ["CLOSED"],
  CLOSED: [],
});

/**
 * Validate evaluation authority FSM transition.
 */
export function validateEvaluationTransition(from, to, ctx = {}) {
  if (!EVALUATION_AUTHORITY_STATES.includes(from)) {
    return {
      valid: false,
      status: 409,
      code: "INVALID_STATE_TRANSITION",
      message: `Unknown evaluation authority state '${from}'.`,
      detail: `Valid states: ${EVALUATION_AUTHORITY_STATES.join(", ")}.`,
    };
  }
  if (!EVALUATION_AUTHORITY_STATES.includes(to)) {
    return {
      valid: false,
      status: 409,
      code: "INVALID_STATE_TRANSITION",
      message: `Unknown target evaluation authority state '${to}'.`,
      detail: `Valid states: ${EVALUATION_AUTHORITY_STATES.join(", ")}.`,
    };
  }

  if (to === "EXECUTED") {
    if (ctx.approvalStatus && ctx.approvalStatus !== "approved") {
      return {
        valid: false,
        status: 409,
        code: "APPROVAL_REQUIRED",
        message: "Human approval is required before executing any remediation action.",
        detail: `Current approval status is '${ctx.approvalStatus}'.`,
      };
    }
    if (!["APPROVED", "RECOVERY_NOT_VERIFIED"].includes(from)) {
      return {
        valid: false,
        status: 409,
        code: from === "PROPOSED" || from === "REJECTED" ? "APPROVAL_REQUIRED" : "INVALID_STATE_TRANSITION",
        message:
          from === "PROPOSED" || from === "REJECTED"
            ? "Human approval is required before transitioning to EXECUTED."
            : `Cannot execute remediation from state '${from}'.`,
        detail: `Current state is '${from}'.`,
      };
    }
  }

  if (to === "HUMAN_CLOSURE" || to === "CLOSED") {
    if (ctx.actorKind === "agent") {
      return {
        valid: false,
        status: 403,
        code: "FORBIDDEN_AGENT_CLOSURE",
        message: "Only a human operator may close an evaluation.",
        detail: "Autonomous agents cannot transition an evaluation to CLOSED.",
      };
    }
    if (to === "HUMAN_CLOSURE" && from !== "RECOVERY_VERIFIED") {
      return {
        valid: false,
        status: 409,
        code: "RECOVERY_NOT_VERIFIED",
        message: `Cannot enter HUMAN_CLOSURE from '${from}'.`,
        detail: "Independent hold-window recovery verification is required before closure.",
      };
    }
    if (to === "CLOSED" && !["RECOVERY_VERIFIED", "HUMAN_CLOSURE"].includes(from)) {
      return {
        valid: false,
        status: 409,
        code: "RECOVERY_NOT_VERIFIED",
        message: `Cannot close evaluation from '${from}'.`,
        detail: "Evaluation must reach RECOVERY_VERIFIED before human closure.",
      };
    }
    if (ctx.independentlyObserved !== true || ctx.holdWindowSatisfied !== true || !ctx.causeRemovedAt || !ctx.symptomResolvedAt) {
      return {
        valid: false,
        status: 409,
        code: "RECOVERY_NOT_VERIFIED",
        message: "Cannot close evaluation before independent hold-window recovery is verified.",
        detail: "Fresh post-remediation telemetry across the hold window is required.",
      };
    }
  }

  const allowed = EVALUATION_TRANSITIONS[from] || [];
  if (!allowed.includes(to)) {
    return {
      valid: false,
      status: 409,
      code: "INVALID_STATE_TRANSITION",
      message: `Evaluation transition ${from} -> ${to} is not permitted.`,
      detail: `Allowed transitions from ${from}: ${allowed.join(", ") || "none"}.`,
    };
  }

  return { valid: true };
}

/**
 * Throw structured error when an evaluation authority transition is illegal.
 */
export function assertEvaluationTransition(from, to, ctx = {}) {
  const result = validateEvaluationTransition(from, to, ctx);
  if (!result.valid) {
    const err = new Error(result.message);
    err.status = result.status || 409;
    err.code = result.code;
    err.detail = result.detail;
    throw err;
  }
  return true;
}

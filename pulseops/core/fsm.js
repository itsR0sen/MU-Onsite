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

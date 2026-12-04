import { toUtcIso } from "./config.js";

/**
 * Immutable Domain Event Factory & Event-Sourcing Projection Replayer.
 * Pure JS — zero external imports.
 */

// Canonical append-only domain event type identifiers
export const EVENT_TYPES = Object.freeze({
  SCENARIO_INGESTED: "scenario_ingested",
  INCIDENT_DETECTED: "incident_detected",
  CAUSE_ATTRIBUTED: "cause_attributed",
  ATTRIBUTION_DECLINED: "attribution_declined",
  ATTRIBUTION_CORRECTED: "attribution_corrected",
  PLAN_PROPOSED: "plan_proposed",
  PLAN_APPROVED: "plan_approved",
  PLAN_EDITED: "plan_edited",
  PLAN_REJECTED: "plan_rejected",
  AUTONOMY_CHANGED: "autonomy_changed",
  ACTION_EXECUTED: "action_executed",
  ACTION_REPLAYED: "action_replayed",
  ACTION_REFUSED: "action_refused",
  RECOVERY_VERIFIED: "recovery_verified",
  VERIFICATION_FAILED: "verification_failed",
  CLOSURE_REFUSED: "closure_refused",
  INCIDENT_CLOSED: "incident_closed",
  INCIDENT_ESCALATED: "incident_escalated",
  PROMPT_INJECTION_DETECTED: "prompt_injection_detected",
  KILL_SWITCH_ENABLED: "kill_switch_enabled",
  KILL_SWITCH_DISABLED: "kill_switch_disabled",
  ALERT_FIRED: "alert_fired",
  ALERT_CLEARED: "alert_cleared",
});

/**
 * Create an immutable domain event with canonical UTC ISO-8601 timestamp.
 * @param {object} params
 */
export function createDomainEvent({ entityId, eventType, actor, occurredAt, payload = {}, seq = null }) {
  if (!entityId) throw new Error("DomainEvent requires entityId");
  if (!eventType) throw new Error("DomainEvent requires eventType");
  const normalizedUtc = toUtcIso(occurredAt || new Date().toISOString());
  const event = {
    ...(seq !== null ? { seq } : {}),
    entityId: String(entityId),
    eventType: String(eventType),
    actor: String(actor || "system"),
    occurredAt: normalizedUtc,
    payload: payload && typeof payload === "object" ? Object.freeze({ ...payload }) : {},
  };
  return Object.freeze(event);
}

/**
 * Replay an ordered append-only stream of domain events to reconstruct
 * an incident's current read projection (Event Sourcing / CQRS).
 * @param {Array<object>} events
 * @param {object} initialState
 */
export function replayIncidentEvents(events = [], initialState = {}) {
  // Sort events chronologically by sequence number, falling back to timestamp
  const ordered = [...events].sort((a, b) => {
    if (a.seq !== undefined && b.seq !== undefined && a.seq !== b.seq) {
      return a.seq - b.seq;
    }
    return new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime();
  });

  const state = {
    id: initialState.id || ordered[0]?.entityId || null,
    status: initialState.status || "DETECTED",
    severity: initialState.severity || "UNATTRIBUTED",
    severityReason: initialState.severityReason || "",
    autonomyLevel: initialState.autonomyLevel || "L1",
    attribution: initialState.attribution || null,
    approval: initialState.approval || null,
    causeRemovedAt: initialState.causeRemovedAt || null,
    symptomResolvedAt: initialState.symptomResolvedAt || null,
    holdPeriodVerified: Boolean(initialState.holdPeriodVerified),
    budgetConsumedPct: Number(initialState.budgetConsumedPct ?? 0),
    actions: Array.isArray(initialState.actions) ? [...initialState.actions] : [],
    promptInjectionDetected: initialState.promptInjectionDetected || null,
    refusals: [],
    updatedAt: initialState.updatedAt || null,
  };

  // Fold each ordered domain event into the current incident projection
  for (const ev of ordered) {
    const p = ev.payload || {};
    state.updatedAt = ev.occurredAt;

    switch (ev.eventType) {
      case EVENT_TYPES.INCIDENT_DETECTED:
        state.status = p.status || "DETECTED";
        if (p.severity) state.severity = p.severity;
        if (p.severityReason) state.severityReason = p.severityReason;
        if (p.autonomyLevel) state.autonomyLevel = p.autonomyLevel;
        break;

      case EVENT_TYPES.CAUSE_ATTRIBUTED:
        state.status = "ATTRIBUTED";
        state.attribution = {
          ...(state.attribution || {}),
          status: "ATTRIBUTED",
          objectKind: p.objectKind ?? p.object_kind ?? state.attribution?.objectKind ?? null,
          objectName: p.objectName ?? p.object_name ?? state.attribution?.objectName ?? null,
          field: p.field ?? state.attribution?.field ?? null,
          previousValue: p.previousValue ?? p.previous_value ?? state.attribution?.previousValue ?? null,
          currentValue: p.currentValue ?? p.current_value ?? state.attribution?.currentValue ?? null,
          changeEvent: p.changeEvent ?? p.change_event ?? state.attribution?.changeEvent ?? null,
          ruledOut: p.ruledOut ?? p.ruled_out ?? state.attribution?.ruledOut ?? [],
        };
        break;

      case EVENT_TYPES.ATTRIBUTION_DECLINED:
        state.status = "NEEDS_REVIEW";
        state.attribution = {
          ...(state.attribution || {}),
          status: "NEEDS_REVIEW",
          missingEvidence: p.missingEvidence ?? state.attribution?.missingEvidence ?? [],
        };
        break;

      case EVENT_TYPES.ATTRIBUTION_CORRECTED:
        state.status = "ATTRIBUTED";
        state.attribution = {
          ...(state.attribution || {}),
          status: "ATTRIBUTED",
          objectKind: p.objectKind ?? p.object_kind ?? state.attribution?.objectKind,
          objectName: p.objectName ?? p.object_name ?? state.attribution?.objectName,
          field: p.field ?? state.attribution?.field,
          previousValue: p.previousValue ?? p.previous_value ?? state.attribution?.previousValue,
          currentValue: p.currentValue ?? p.current_value ?? state.attribution?.currentValue,
          correctedBy: ev.actor,
        };
        break;

      case EVENT_TYPES.PLAN_PROPOSED:
        state.status = p.requiresApproval === false ? "PLANNING" : "AWAITING_APPROVAL";
        break;

      case EVENT_TYPES.PLAN_APPROVED:
        state.approval = {
          decision: "approved",
          actor: ev.actor,
          role: p.role || null,
          rationale: p.rationale || "",
          approvedAt: ev.occurredAt,
        };
        break;

      case EVENT_TYPES.PLAN_EDITED:
        state.approval = {
          decision: "approved",
          actor: ev.actor,
          role: p.role || null,
          rationale: p.rationale || "",
          editedTarget: p.editedTarget || null,
          approvedAt: ev.occurredAt,
        };
        break;

      case EVENT_TYPES.PLAN_REJECTED:
        state.approval = {
          decision: "rejected",
          actor: ev.actor,
          role: p.role || null,
          rationale: p.rationale || "",
          rejectedAt: ev.occurredAt,
        };
        state.status = "NEEDS_REVIEW";
        break;

      case EVENT_TYPES.AUTONOMY_CHANGED:
      case EVENT_TYPES.KILL_SWITCH_ENABLED:
        if (p.autonomyLevel) state.autonomyLevel = p.autonomyLevel;
        if (ev.eventType === EVENT_TYPES.KILL_SWITCH_ENABLED) state.autonomyLevel = "L0";
        break;

      case EVENT_TYPES.ACTION_EXECUTED:
        state.actions.push({
          id: p.actionId || p.action_id || null,
          action: p.action,
          target: p.target,
          idempotencyKey: p.idempotencyKey || p.idempotency_key,
          outcome: p.outcome || {},
          executedAt: ev.occurredAt,
        });
        if (p.causeRemoved !== false) {
          state.causeRemovedAt = p.causeRemovedAt || ev.occurredAt;
          state.status = "VERIFYING";
        }
        break;

      case EVENT_TYPES.ACTION_REPLAYED:
        // Idempotent replay adds audit record without duplicating side effect in state.actions
        break;

      case EVENT_TYPES.ACTION_REFUSED:
        state.refusals.push({
          guard: p.guard || "PolicyGuard",
          reason: p.reason || "",
          occurredAt: ev.occurredAt,
        });
        if (p.escalate) state.status = "ESCALATED";
        break;

      case EVENT_TYPES.RECOVERY_VERIFIED:
        state.symptomResolvedAt = p.symptomResolvedAt || ev.occurredAt;
        state.holdPeriodVerified = true;
        state.status = "VERIFYING";
        break;

      case EVENT_TYPES.VERIFICATION_FAILED:
        state.holdPeriodVerified = false;
        state.status = "PLANNING";
        break;

      case EVENT_TYPES.CLOSURE_REFUSED:
        state.refusals.push({
          guard: "ClosureGuard",
          reason: p.reason || "VERIFICATION_REQUIRED",
          occurredAt: ev.occurredAt,
        });
        break;

      case EVENT_TYPES.INCIDENT_CLOSED:
        state.status = "RESOLVED";
        if (p.budgetConsumedPct !== undefined) {
          state.budgetConsumedPct = Number(p.budgetConsumedPct);
        }
        break;

      case EVENT_TYPES.INCIDENT_ESCALATED:
        state.status = "ESCALATED";
        break;

      case EVENT_TYPES.PROMPT_INJECTION_DETECTED:
        state.promptInjectionDetected = p.findings || state.promptInjectionDetected;
        break;

      default:
        break;
    }
  }

  return state;
}

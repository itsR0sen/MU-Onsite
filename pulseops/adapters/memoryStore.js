import { createDomainEvent } from "../core/events.js";

/**
 * In-memory AuditStore + full Repository implementation (used for fast unit/integration
 * tests and when PostgreSQL is not configured). Enforces UNIQUE(incident_id, idempotency_key)
 * and fail-closed healthy simulation.
 */
export function createMemoryStore() {
  let healthy = true;
  let seqCounter = 1;
  let outboxSeq = 1;

  const events = [];
  const incidents = new Map();
  const observations = new Map();
  const counters = new Map();
  const actionsByIncident = new Map();
  const outbox = [];
  const trajectories = new Map();
  const corrections = [];
  const platformState = new Map();

  // Fail-closed guard throwing 503 STORE_UNREACHABLE when store health is toggled off
  function assertHealthy() {
    if (!healthy) {
      const err = new Error("Primary state store unreachable (fail-closed READ-ONLY mode).");
      err.status = 503;
      err.code = "STORE_UNREACHABLE";
      err.detail = "Verify PostgreSQL connection before performing mutating operations.";
      throw err;
    }
  }

  return {
    kind: "memory",

    setHealthy(flag) {
      healthy = Boolean(flag);
    },

    async ping() {
      return healthy;
    },

    async appendEvent({ entityId, eventType, actor, occurredAt, payload = {} }) {
      assertHealthy();
      const ev = createDomainEvent({
        seq: seqCounter++,
        entityId,
        eventType,
        actor,
        occurredAt,
        payload,
      });
      events.push(ev);
      return ev;
    },

    async getHistory(entityId) {
      return events.filter((e) => e.entityId === entityId);
    },

    async saveIncident(inc) {
      assertHealthy();
      const copy = structuredClone(inc);
      incidents.set(inc.id, copy);
      if (!actionsByIncident.has(inc.id)) actionsByIncident.set(inc.id, []);
      return copy;
    },

    async getIncident(id) {
      const found = incidents.get(id);
      return found ? structuredClone(found) : null;
    },

    async listIncidents({ status, severity, service } = {}) {
      let list = [...incidents.values()];
      if (status) list = list.filter((i) => i.status === status);
      if (severity) list = list.filter((i) => i.severity === severity);
      if (service) {
        list = list.filter((i) => i.blastRadius?.affectedServices?.includes(service));
      }
      list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return list.map((i) => structuredClone(i));
    },

    async saveObservations(incidentId, rows = []) {
      assertHealthy();
      observations.set(incidentId, structuredClone(rows));
    },

    async getObservations(incidentId) {
      return structuredClone(observations.get(incidentId) || []);
    },

    async saveCounters(incidentId, seriesList = []) {
      assertHealthy();
      counters.set(incidentId, structuredClone(seriesList));
    },

    async getCounters(incidentId) {
      return structuredClone(counters.get(incidentId) || []);
    },

    async getActionByIdempotencyKey(incidentId, idempotencyKey) {
      const list = actionsByIncident.get(incidentId) || [];
      const found = list.find((a) => a.idempotencyKey === idempotencyKey);
      return found ? structuredClone(found) : null;
    },

    async listActions(incidentId) {
      return structuredClone(actionsByIncident.get(incidentId) || []);
    },

    // Atomically record action, enqueue outbox job, and append audit event
    async recordActionAndOutbox({ incidentId, actionRecord, outboxTopic, outboxPayload, event }) {
      assertHealthy();
      const list = actionsByIncident.get(incidentId) || [];
      if (list.some((a) => a.idempotencyKey === actionRecord.idempotencyKey)) {
        const err = new Error("Duplicate idempotency_key");
        err.code = "23505";
        throw err;
      }
      list.push(structuredClone(actionRecord));
      actionsByIncident.set(incidentId, list);

      const obRow = {
        id: outboxSeq++,
        topic: outboxTopic,
        payload: structuredClone(outboxPayload),
        status: "PENDING",
        attempts: 0,
        createdAt: new Date().toISOString(),
        processedAt: null,
      };
      outbox.push(obRow);

      let ev = null;
      if (event) {
        ev = await this.appendEvent(event);
      }
      return { action: structuredClone(actionRecord), outbox: structuredClone(obRow), event: ev };
    },

    async updateActionOutcome(incidentId, actionId, status, outcome) {
      assertHealthy();
      const list = actionsByIncident.get(incidentId) || [];
      const target = list.find((a) => a.id === actionId);
      if (target) {
        target.status = status;
        target.outcome = structuredClone(outcome);
      }
      return target ? structuredClone(target) : null;
    },

    // Claim the oldest pending outbox row for worker execution
    async claimNextOutbox() {
      if (!healthy) return null;
      const row = outbox.find((r) => r.status === "PENDING");
      if (!row) return null;
      row.status = "PROCESSING";
      row.attempts += 1;
      return structuredClone(row);
    },

    async completeOutbox(outboxId) {
      assertHealthy();
      const row = outbox.find((r) => r.id === outboxId);
      if (row) {
        row.status = "DONE";
        row.processedAt = new Date().toISOString();
      }
    },

    async failOutbox(outboxId) {
      if (!healthy) return;
      const row = outbox.find((r) => r.id === outboxId);
      if (row) {
        row.status = "FAILED";
        row.processedAt = new Date().toISOString();
      }
    },

    async getOutboxStats() {
      const pending = outbox.filter((r) => r.status === "PENDING" || r.status === "PROCESSING");
      let oldestAgeMs = 0;
      if (pending.length > 0) {
        const oldestMs = Math.min(...pending.map((r) => new Date(r.createdAt).getTime()));
        oldestAgeMs = Math.max(0, Date.now() - oldestMs);
      }
      return { pendingCount: pending.length, queueAgeMs: oldestAgeMs };
    },

    async replaceTrajectory(incidentId, steps = []) {
      assertHealthy();
      trajectories.set(incidentId, structuredClone(steps));
    },

    async saveTrajectoryStep(incidentId, step) {
      assertHealthy();
      const existing = trajectories.get(incidentId) || [];
      existing.push(structuredClone(step));
      trajectories.set(incidentId, existing);
    },

    async getTrajectory(incidentId) {
      return structuredClone(trajectories.get(incidentId) || []);
    },

    async saveCorrection(correction) {
      assertHealthy();
      corrections.unshift(structuredClone(correction));
      return correction;
    },

    async listCorrections() {
      return structuredClone(corrections);
    },

    async getPlatformState(key, fallback = null) {
      return platformState.has(key) ? structuredClone(platformState.get(key)) : fallback;
    },

    async setPlatformState(key, value) {
      assertHealthy();
      platformState.set(key, structuredClone(value));
      return value;
    },
  };
}

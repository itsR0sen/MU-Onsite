import pg from "pg";
import { createDomainEvent } from "../core/events.js";
import { runMigrations } from "../db/migrate.js";
import { createPgEvaluationRepository } from "../db/repositories/evaluationRepository.js";

const { Pool } = pg;

/**
 * PostgreSQL 16 Adapter implementing AuditStore + transactional CQRS projections,
 * UNIQUE(incident_id, idempotency_key) actions, and `FOR UPDATE SKIP LOCKED` Outbox.
 */
export function createPgStore({ connectionString, pool: externalPool } = {}) {
  const pool =
    externalPool ||
    new Pool({
      connectionString,
      connectionTimeoutMillis: 2000,
      idleTimeoutMillis: 10000,
    });

  // Run a callback inside an ACID PostgreSQL transaction with automatic rollback
  async function withTx(fn) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const res = await fn(client);
      await client.query("COMMIT");
      return res;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // Map a database incidents row and JSONB columns into canonical domain shape
  function mapIncidentRow(row) {
    if (!row) return null;
    const flags = row.flags || {};
    return {
      id: row.id,
      scenarioId: row.scenario_id,
      readingMode: row.reading_mode,
      title: row.title,
      status: row.status,
      severity: row.severity,
      severityReason: row.severity_reason,
      autonomyLevel: row.autonomy_level,
      sli: row.sli_snapshot,
      attribution: row.attribution,
      blastRadius: row.blast_radius,
      safetyChain: row.safety_chain,
      ladder: row.ladder,
      approval: row.approval,
      part2Signals: row.part2_signals,
      ...flags,
      causeRemovedAt: row.cause_removed_at ? new Date(row.cause_removed_at).toISOString() : null,
      symptomResolvedAt: row.symptom_resolved_at ? new Date(row.symptom_resolved_at).toISOString() : null,
      holdPeriodVerified: Boolean(row.hold_period_verified),
      budgetConsumedPct: Number(row.budget_consumed_pct ?? 0),
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  // Map a database actions row into canonical action shape
  function mapActionRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      incidentId: row.incident_id,
      planId: row.plan_id,
      action: row.action_type,
      target: row.target,
      idempotencyKey: row.idempotency_key,
      status: row.status,
      outcome: row.outcome,
      actor: row.actor,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  let migrated = false;
  const evalRepo = createPgEvaluationRepository({ pool, withTx });

  return {
    kind: "postgres",
    pool,
    withTx,

    async ensureMigrated() {
      if (migrated) return;
      await runMigrations(pool);
      migrated = true;
    },

    ...evalRepo,

    async ping() {
      try {
        await pool.query("SELECT 1");
        return true;
      } catch {
        return false;
      }
    },

    async close() {
      await pool.end();
    },

    async appendEvent({ entityId, eventType, actor, occurredAt, payload = {} }) {
      const ev = createDomainEvent({ entityId, eventType, actor, occurredAt, payload });
      const { rows } = await pool.query(
        `INSERT INTO events (entity_id, event_type, actor, occurred_at, payload)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         RETURNING seq, entity_id, event_type, actor, occurred_at, payload`,
        [ev.entityId, ev.eventType, ev.actor, ev.occurredAt, JSON.stringify(ev.payload)]
      );
      const r = rows[0];
      return createDomainEvent({
        seq: Number(r.seq),
        entityId: r.entity_id,
        eventType: r.event_type,
        actor: r.actor,
        occurredAt: new Date(r.occurred_at).toISOString(),
        payload: r.payload,
      });
    },

    async getHistory(entityId) {
      const { rows } = await pool.query(
        `SELECT seq, entity_id, event_type, actor, occurred_at, payload
         FROM events WHERE entity_id = $1 ORDER BY seq ASC`,
        [entityId]
      );
      return rows.map((r) => ({
        seq: Number(r.seq),
        entityId: r.entity_id,
        eventType: r.event_type,
        actor: r.actor,
        occurredAt: new Date(r.occurred_at).toISOString(),
        payload: r.payload,
      }));
    },

    async saveIncident(inc) {
      const flags = {
        promptInjectionDetected: inc.promptInjectionDetected || null,
        recentHumanBlock: inc.recentHumanBlock || null,
        selfHealConflict: Boolean(inc.selfHealConflict),
        monitoredServiceDown: Boolean(inc.monitoredServiceDown),
        metastableStorm: Boolean(inc.metastableStorm),
        fluxWarning: inc.fluxWarning || null,
        faultAdapterRun: Boolean(inc.faultAdapterRun),
        degradedReason: inc.degradedReason || null,
      };
      await pool.query(
        `INSERT INTO incidents (
           id, scenario_id, reading_mode, title, status, severity, severity_reason, autonomy_level,
           sli_snapshot, attribution, blast_radius, safety_chain, ladder, approval, part2_signals, flags,
           cause_removed_at, symptom_resolved_at, hold_period_verified, budget_consumed_pct, created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8,
           $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb, $16::jsonb,
           $17, $18, $19, $20, $21, $22
         )
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           severity = EXCLUDED.severity,
           severity_reason = EXCLUDED.severity_reason,
           autonomy_level = EXCLUDED.autonomy_level,
           sli_snapshot = EXCLUDED.sli_snapshot,
           attribution = EXCLUDED.attribution,
           blast_radius = EXCLUDED.blast_radius,
           safety_chain = EXCLUDED.safety_chain,
           ladder = EXCLUDED.ladder,
           approval = EXCLUDED.approval,
           part2_signals = EXCLUDED.part2_signals,
           flags = EXCLUDED.flags,
           cause_removed_at = EXCLUDED.cause_removed_at,
           symptom_resolved_at = EXCLUDED.symptom_resolved_at,
           hold_period_verified = EXCLUDED.hold_period_verified,
           budget_consumed_pct = EXCLUDED.budget_consumed_pct,
           updated_at = EXCLUDED.updated_at`,
        [
          inc.id,
          inc.scenarioId,
          inc.readingMode || "corrected",
          inc.title,
          inc.status,
          inc.severity,
          inc.severityReason,
          inc.autonomyLevel || "L1",
          JSON.stringify(inc.sli || null),
          JSON.stringify(inc.attribution || null),
          JSON.stringify(inc.blastRadius || null),
          JSON.stringify(inc.safetyChain || []),
          JSON.stringify(inc.ladder || []),
          JSON.stringify(inc.approval || null),
          JSON.stringify(inc.part2Signals || null),
          JSON.stringify(flags),
          inc.causeRemovedAt || null,
          inc.symptomResolvedAt || null,
          Boolean(inc.holdPeriodVerified),
          Number(inc.budgetConsumedPct ?? 0),
          inc.createdAt,
          inc.updatedAt,
        ]
      );
      return inc;
    },

    async getIncident(id) {
      const { rows } = await pool.query(`SELECT * FROM incidents WHERE id = $1`, [id]);
      return mapIncidentRow(rows[0]);
    },

    async listIncidents({ status, severity, service } = {}) {
      const { rows } = await pool.query(`SELECT * FROM incidents ORDER BY created_at DESC`);
      let list = rows.map(mapIncidentRow);
      if (status) list = list.filter((i) => i.status === status);
      if (severity) list = list.filter((i) => i.severity === severity);
      if (service) list = list.filter((i) => i.blastRadius?.affectedServices?.includes(service));
      return list;
    },

    async saveObservations(incidentId, rows = []) {
      await withTx(async (client) => {
        await client.query(`DELETE FROM request_observations WHERE incident_id = $1`, [incidentId]);
        if (rows.length === 0) return;
        // Batch insert in chunks of 1000 for speed
        const chunkSize = 1000;
        for (let i = 0; i < rows.length; i += chunkSize) {
          const chunk = rows.slice(i, i + chunkSize);
          const vals = [];
          const placeholders = chunk.map((r, idx) => {
            const base = idx * 12;
            vals.push(
              incidentId,
              r.scenarioId || "",
              r.readingMode || "corrected",
              r.id || `REQ-${i + idx + 1}`,
              r.timestamp || new Date().toISOString(),
              r.route || "/v1/payments/charge",
              r.service || "payments-api",
              r.outcome || "success",
              Number(r.attempt_number ?? 1),
              Boolean(r.is_canary),
              Boolean(r.mesh_rejected),
              Number(r.latency_ms ?? 0)
            );
            return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12})`;
          });
          await client.query(
            `INSERT INTO request_observations (
               incident_id, scenario_id, reading_mode, req_id, ts, route, service, outcome, attempt_num, is_canary, mesh_rejected, latency_ms
             ) VALUES ${placeholders.join(",")}`,
            vals
          );
        }
      });
    },

    async getObservations(incidentId) {
      const { rows } = await pool.query(
        `SELECT req_id, ts, route, service, outcome, attempt_num, is_canary, mesh_rejected, latency_ms
         FROM request_observations WHERE incident_id = $1 ORDER BY id ASC`,
        [incidentId]
      );
      return rows.map((r) => ({
        id: r.req_id,
        timestamp: new Date(r.ts).toISOString(),
        route: r.route,
        service: r.service,
        outcome: r.outcome,
        attempt_number: r.attempt_num,
        is_canary: r.is_canary,
        mesh_rejected: r.mesh_rejected,
        latency_ms: r.latency_ms,
      }));
    },

    async saveCounters(incidentId, seriesList = []) {
      await withTx(async (client) => {
        await client.query(`DELETE FROM counters_1m WHERE incident_id = $1`, [incidentId]);
        await client.query(
          `INSERT INTO counters_1m (incident_id, series_json) VALUES ($1, $2::jsonb)`,
          [incidentId, JSON.stringify(seriesList)]
        );
      });
    },

    async getCounters(incidentId) {
      const { rows } = await pool.query(`SELECT series_json FROM counters_1m WHERE incident_id = $1`, [incidentId]);
      return rows[0]?.series_json || [];
    },

    async getActionByIdempotencyKey(incidentId, idempotencyKey) {
      const { rows } = await pool.query(
        `SELECT * FROM actions WHERE incident_id = $1 AND idempotency_key = $2`,
        [incidentId, idempotencyKey]
      );
      return mapActionRow(rows[0]);
    },

    async listActions(incidentId) {
      const { rows } = await pool.query(
        `SELECT * FROM actions WHERE incident_id = $1 ORDER BY created_at ASC`,
        [incidentId]
      );
      return rows.map(mapActionRow);
    },

    // Atomically insert action, enqueue outbox message, and append audit event in one transaction
    async recordActionAndOutbox({ incidentId, actionRecord, outboxTopic, outboxPayload, event }) {
      return withTx(async (client) => {
        await client.query(
          `INSERT INTO actions (id, incident_id, plan_id, action_type, target, idempotency_key, status, outcome, actor, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)`,
          [
            actionRecord.id,
            incidentId,
            actionRecord.planId || null,
            actionRecord.action,
            actionRecord.target,
            actionRecord.idempotencyKey,
            actionRecord.status,
            JSON.stringify(actionRecord.outcome || {}),
            actionRecord.actor || "operator",
            actionRecord.createdAt,
          ]
        );

        const obRes = await client.query(
          `INSERT INTO outbox (topic, payload, status, attempts, created_at)
           VALUES ($1, $2::jsonb, 'PENDING', 0, NOW())
           RETURNING id, topic, payload, status, attempts, created_at`,
          [outboxTopic, JSON.stringify(outboxPayload)]
        );

        let evRes = null;
        if (event) {
          const ev = createDomainEvent(event);
          const r = await client.query(
            `INSERT INTO events (entity_id, event_type, actor, occurred_at, payload)
             VALUES ($1, $2, $3, $4, $5::jsonb)
             RETURNING seq, entity_id, event_type, actor, occurred_at, payload`,
            [ev.entityId, ev.eventType, ev.actor, ev.occurredAt, JSON.stringify(ev.payload)]
          );
          evRes = r.rows[0];
        }

        return {
          action: actionRecord,
          outbox: obRes.rows[0],
          event: evRes,
        };
      });
    },

    async updateActionOutcome(incidentId, actionId, status, outcome) {
      const { rows } = await pool.query(
        `UPDATE actions SET status = $1, outcome = $2::jsonb WHERE incident_id = $3 AND id = $4 RETURNING *`,
        [status, JSON.stringify(outcome), incidentId, actionId]
      );
      return mapActionRow(rows[0]);
    },

    // Claim next pending outbox job with FOR UPDATE SKIP LOCKED for HA worker safety
    async claimNextOutbox() {
      return withTx(async (client) => {
        const { rows } = await client.query(
          `SELECT * FROM outbox WHERE status = 'PENDING' ORDER BY id ASC FOR UPDATE SKIP LOCKED LIMIT 1`
        );
        if (rows.length === 0) return null;
        const row = rows[0];
        await client.query(
          `UPDATE outbox SET status = 'PROCESSING', attempts = attempts + 1 WHERE id = $1`,
          [row.id]
        );
        return {
          id: Number(row.id),
          topic: row.topic,
          payload: row.payload,
          status: "PROCESSING",
          attempts: row.attempts + 1,
          createdAt: new Date(row.created_at).toISOString(),
        };
      });
    },

    async completeOutbox(outboxId) {
      await pool.query(`UPDATE outbox SET status = 'DONE', processed_at = NOW() WHERE id = $1`, [outboxId]);
    },

    async failOutbox(outboxId) {
      await pool.query(`UPDATE outbox SET status = 'FAILED', processed_at = NOW() WHERE id = $1`, [outboxId]);
    },

    async getOutboxStats() {
      const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS cnt,
                COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN(created_at))) * 1000, 0)::int AS age_ms
         FROM outbox WHERE status IN ('PENDING', 'PROCESSING')`
      );
      return {
        pendingCount: rows[0]?.cnt ?? 0,
        queueAgeMs: rows[0]?.age_ms ?? 0,
      };
    },

    async replaceTrajectory(incidentId, steps = []) {
      await withTx(async (client) => {
        await client.query(`DELETE FROM trajectories WHERE incident_id = $1`, [incidentId]);
        for (const s of steps) {
          await client.query(
            `INSERT INTO trajectories (incident_id, step_num, phase, tool, args, result, guardrail, duration_ms, tokens, created_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8, $9, NOW())`,
            [
              incidentId,
              s.step,
              s.phase,
              s.tool,
              JSON.stringify(s.args ?? {}),
              s.result || "",
              JSON.stringify(s.guardrail || {}),
              Number(s.durationMs ?? 0),
              Number(s.tokens ?? 0),
            ]
          );
        }
      });
    },

    async saveTrajectoryStep(incidentId, s) {
      await pool.query(
        `INSERT INTO trajectories (incident_id, step_num, phase, tool, args, result, guardrail, duration_ms, tokens, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8, $9, NOW())`,
        [
          incidentId,
          s.step,
          s.phase,
          s.tool,
          JSON.stringify(s.args ?? {}),
          s.result || "",
          JSON.stringify(s.guardrail || {}),
          Number(s.durationMs ?? 0),
          Number(s.tokens ?? 0),
        ]
      );
    },

    async getTrajectory(incidentId) {
      const { rows } = await pool.query(
        `SELECT step_num, phase, tool, args, result, guardrail, duration_ms, tokens
         FROM trajectories WHERE incident_id = $1 ORDER BY step_num ASC, id ASC`,
        [incidentId]
      );
      return rows.map((r) => ({
        step: r.step_num,
        phase: r.phase,
        tool: r.tool,
        args: r.args,
        result: r.result,
        guardrail: r.guardrail,
        durationMs: r.duration_ms,
        tokens: r.tokens,
      }));
    },

    async saveCorrection(c) {
      await pool.query(
        `INSERT INTO corrections (id, incident_id, field, object_name, old_value, new_value, rationale, actor, later_impact, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10)`,
        [
          c.id,
          c.incidentId,
          c.field,
          c.objectName || null,
          JSON.stringify(c.oldValue ?? null),
          JSON.stringify(c.newValue ?? null),
          c.rationale,
          c.actor,
          c.laterImpact || null,
          c.createdAt,
        ]
      );
      return c;
    },

    async listCorrections() {
      const { rows } = await pool.query(`SELECT * FROM corrections ORDER BY created_at DESC`);
      return rows.map((r) => ({
        id: r.id,
        incidentId: r.incident_id,
        field: r.field,
        objectName: r.object_name,
        oldValue: r.old_value,
        newValue: r.new_value,
        rationale: r.rationale,
        actor: r.actor,
        laterImpact: r.later_impact,
        createdAt: new Date(r.created_at).toISOString(),
      }));
    },

    async getPlatformState(key, fallback = null) {
      const { rows } = await pool.query(`SELECT value FROM platform_state WHERE key = $1`, [key]);
      return rows.length > 0 ? rows[0].value : fallback;
    },

    async setPlatformState(key, value) {
      await pool.query(
        `INSERT INTO platform_state (key, value, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [key, JSON.stringify(value)]
      );
      return value;
    },
  };
}

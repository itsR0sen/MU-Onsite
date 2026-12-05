/**
 * PostgreSQL Repository for the Sprint 2 Evaluation Pipeline.
 * Provides transactional evaluation creation, FOR UPDATE SKIP LOCKED outbox
 * claiming, stage progress updates, and normalized bundle assembly.
 */
export function createPgEvaluationRepository({ pool, withTx }) {
  function mapEvalRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      profile_key: row.profile_key,
      severity: row.severity,
      status: row.status,
      normalizer_version: row.normalizer_version,
      errata_policy_used: row.errata_policy_used,
      sli_summary: row.sli_summary,
      sources_searched: row.sources_searched || [],
      prompt_injections: row.prompt_injections || [],
      unknowns: row.unknowns || [],
      validation_report: row.validation_report,
      decision: row.decision_json,
      safetyChecks: row.safety_checks_json || [],
      verification: row.verification_json,
      created_at: new Date(row.created_at).toISOString(),
      completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  function mapStageRow(row) {
    return {
      stage_id: row.stage_id,
      stage_index: row.stage_index,
      status: row.status,
      detail: row.detail || "",
      duration_ms: row.duration_ms ?? null,
      started_at: row.started_at ? new Date(row.started_at).toISOString() : null,
      finished_at: row.finished_at ? new Date(row.finished_at).toISOString() : null,
    };
  }

  function mapLogRow(row) {
    return {
      id: row.id,
      evaluation_id: row.evaluation_id,
      stage_id: row.stage_id,
      level: row.level,
      message: row.message,
      timestamp: new Date(row.created_at).toISOString(),
    };
  }

  function mapFileRow(row) {
    return {
      id: row.id,
      evaluation_id: row.evaluation_id,
      original_name: row.original_name,
      extension: row.extension,
      mime_type: row.mime_type,
      size_bytes: Number(row.size_bytes),
      storage_ref: row.storage_ref,
      sha256: row.sha256,
      detected_format: row.detected_format,
      status: row.status,
      validation_json: row.validation_json,
      created_at: new Date(row.created_at).toISOString(),
    };
  }

  return {
    /**
     * Atomically insert evaluation + submitted_files + 8 stages + audit_event + outbox_event
     * inside a single PostgreSQL transaction. Rolls back everything on any error.
     */
    async createEvaluationTx({
      evaluation,
      submittedFiles = [],
      stages = [],
      auditEvent = null,
      outboxEvent = null,
      beforeOutboxHook = null,
    }) {
      return withTx(async (client) => {
        await client.query(
          `INSERT INTO evaluations (
             id, title, profile_key, severity, status, normalizer_version, errata_policy_used,
             sli_summary, sources_searched, prompt_injections, unknowns, validation_report,
             decision_json, safety_checks_json, verification_json, created_at, completed_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb,
             $13::jsonb, $14::jsonb, $15::jsonb, $16, $17, $18
           )`,
          [
            evaluation.id,
            evaluation.title,
            evaluation.profile_key || "live",
            evaluation.severity || "UNATTRIBUTED",
            evaluation.status || "running",
            evaluation.normalizer_version || "1.0.0",
            evaluation.errata_policy_used || "apply_errata",
            JSON.stringify(evaluation.sli_summary ?? null),
            JSON.stringify(evaluation.sources_searched ?? []),
            JSON.stringify(evaluation.prompt_injections ?? []),
            JSON.stringify(evaluation.unknowns ?? []),
            JSON.stringify(evaluation.validation_report ?? null),
            JSON.stringify(evaluation.decision ?? null),
            JSON.stringify(evaluation.safetyChecks ?? []),
            JSON.stringify(evaluation.verification ?? null),
            evaluation.created_at,
            evaluation.completed_at ?? null,
            evaluation.updated_at || evaluation.created_at,
          ]
        );

        for (const f of submittedFiles) {
          await client.query(
            `INSERT INTO submitted_files (
               id, evaluation_id, original_name, extension, mime_type, size_bytes,
               storage_ref, sha256, detected_format, status, validation_json, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)`,
            [
              f.id,
              evaluation.id,
              f.original_name,
              f.extension || "",
              f.mime_type || "application/octet-stream",
              Number(f.size_bytes ?? 0),
              f.storage_ref,
              f.sha256,
              f.detected_format || "unknown",
              f.status || "Ready",
              JSON.stringify(f.validation_json ?? null),
              f.created_at || evaluation.created_at,
            ]
          );
        }

        for (let idx = 0; idx < stages.length; idx += 1) {
          const st = stages[idx];
          await client.query(
            `INSERT INTO evaluation_stages (
               evaluation_id, stage_index, stage_id, status, detail, duration_ms, started_at, finished_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              evaluation.id,
              st.stage_index ?? idx,
              st.stage_id,
              st.status || "pending",
              st.detail || "",
              st.duration_ms ?? null,
              st.started_at ?? null,
              st.finished_at ?? null,
            ]
          );
        }

        if (auditEvent) {
          await client.query(
            `INSERT INTO audit_events (evaluation_id, entity_id, event_type, actor, occurred_at, payload)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              evaluation.id,
              auditEvent.entity_id || evaluation.id,
              auditEvent.event_type,
              auditEvent.actor || "system",
              auditEvent.occurred_at || evaluation.created_at,
              JSON.stringify(auditEvent.payload || {}),
            ]
          );
        }

        if (typeof beforeOutboxHook === "function") {
          await beforeOutboxHook(client);
        }

        let job = null;
        if (outboxEvent) {
          const obRes = await client.query(
            `INSERT INTO outbox_events (evaluation_id, topic, payload, status, attempts, available_at, created_at)
             VALUES ($1, $2, $3::jsonb, 'pending', 0, $4, $5)
             RETURNING id, evaluation_id, topic, payload, status, attempts, created_at`,
            [
              evaluation.id,
              outboxEvent.topic,
              JSON.stringify(outboxEvent.payload || {}),
              outboxEvent.available_at || evaluation.created_at,
              outboxEvent.created_at || evaluation.created_at,
            ]
          );
          job = obRes.rows[0];
        }

        return { evaluationId: evaluation.id, outboxJob: job };
      });
    },

    async claimNextEvaluationJob({ topics = null, nowUtc = new Date().toISOString() } = {}) {
      return withTx(async (client) => {
        const hasTopics = Array.isArray(topics) && topics.length > 0;
        const sql = hasTopics
          ? `SELECT * FROM outbox_events
             WHERE status = 'pending' AND available_at <= $1 AND topic = ANY($2::text[])
             ORDER BY created_at ASC, id ASC
             FOR UPDATE SKIP LOCKED
             LIMIT 1`
          : `SELECT * FROM outbox_events
             WHERE status = 'pending' AND available_at <= $1
             ORDER BY created_at ASC, id ASC
             FOR UPDATE SKIP LOCKED
             LIMIT 1`;
        const params = hasTopics ? [nowUtc, topics] : [nowUtc];
        const { rows } = await client.query(sql, params);
        if (rows.length === 0) return null;
        const row = rows[0];
        await client.query(
          `UPDATE outbox_events SET status = 'processing', claimed_at = $1, attempts = attempts + 1 WHERE id = $2`,
          [nowUtc, row.id]
        );
        return {
          id: Number(row.id),
          evaluationId: row.evaluation_id,
          topic: row.topic,
          payload: row.payload || {},
          status: "processing",
          attempts: Number(row.attempts) + 1,
          createdAt: new Date(row.created_at).toISOString(),
        };
      });
    },

    async requeueInterruptedJobs() {
      const { rowCount } = await pool.query(
        `UPDATE outbox_events
         SET status = 'pending', claimed_at = NULL
         WHERE status = 'processing'`
      );
      return rowCount || 0;
    },

    async completeEvaluationJob(jobId, nowUtc = new Date().toISOString()) {
      await pool.query(
        `UPDATE outbox_events SET status = 'done', processed_at = $1 WHERE id = $2`,
        [nowUtc, jobId]
      );
    },

    async failEvaluationJob(jobId, errorMessage = "", nowUtc = new Date().toISOString()) {
      await pool.query(
        `UPDATE outbox_events SET status = 'failed', last_error = $1, processed_at = $2 WHERE id = $3`,
        [String(errorMessage || "Unknown error"), nowUtc, jobId]
      );
    },

    async getEvaluationOutboxStats() {
      const { rows } = await pool.query(
        `SELECT
           COUNT(*) FILTER (WHERE status IN ('pending', 'processing'))::int AS pending_count,
           COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_count,
           COALESCE(
             EXTRACT(EPOCH FROM (NOW() - MIN(created_at) FILTER (WHERE status IN ('pending', 'processing')))) * 1000,
             0
           )::int AS age_ms
         FROM outbox_events`
      );
      return {
        pendingCount: rows[0]?.pending_count ?? 0,
        failedCount: rows[0]?.failed_count ?? 0,
        queueAgeMs: rows[0]?.age_ms ?? 0,
      };
    },

    async updateEvaluationStage(evaluationId, stageId, patch = {}) {
      await pool.query(
        `UPDATE evaluation_stages
         SET status = COALESCE($1, status),
             detail = COALESCE($2, detail),
             duration_ms = COALESCE($3, duration_ms),
             started_at = COALESCE($4, started_at),
             finished_at = COALESCE($5, finished_at)
         WHERE evaluation_id = $6 AND stage_id = $7`,
        [
          patch.status ?? null,
          patch.detail ?? null,
          patch.duration_ms ?? null,
          patch.started_at ?? null,
          patch.finished_at ?? null,
          evaluationId,
          stageId,
        ]
      );
    },

    async appendExecutionLog(entry) {
      await pool.query(
        `INSERT INTO execution_logs (id, evaluation_id, stage_id, level, message, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO NOTHING`,
        [
          entry.id,
          entry.evaluation_id,
          entry.stage_id,
          entry.level || "info",
          entry.message,
          entry.timestamp || entry.created_at,
        ]
      );
    },

    async appendEvaluationAuditEvent({
      evaluationId,
      entityId,
      eventType,
      actor,
      occurredAt,
      payload = {},
    }) {
      const { rows } = await pool.query(
        `INSERT INTO audit_events (evaluation_id, entity_id, event_type, actor, occurred_at, payload)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         RETURNING seq, evaluation_id, entity_id, event_type, actor, occurred_at, payload`,
        [
          evaluationId,
          entityId || evaluationId,
          eventType,
          actor || "system",
          occurredAt || new Date().toISOString(),
          JSON.stringify(payload),
        ]
      );
      const r = rows[0];
      return {
        seq: Number(r.seq),
        evaluation_id: r.evaluation_id,
        entity_id: r.entity_id,
        event_type: r.event_type,
        actor: r.actor,
        occurred_at: new Date(r.occurred_at).toISOString(),
        payload: r.payload || {},
      };
    },

    async updateEvaluation(evaluationId, patch = {}) {
      await pool.query(
        `UPDATE evaluations
         SET title = COALESCE($1, title),
             severity = COALESCE($2, severity),
             status = COALESCE($3, status),
             normalizer_version = COALESCE($4, normalizer_version),
             errata_policy_used = COALESCE($5, errata_policy_used),
             sli_summary = CASE WHEN $6::boolean THEN $7::jsonb ELSE sli_summary END,
             sources_searched = COALESCE($8::jsonb, sources_searched),
             prompt_injections = COALESCE($9::jsonb, prompt_injections),
             unknowns = COALESCE($10::jsonb, unknowns),
             validation_report = CASE WHEN $11::boolean THEN $12::jsonb ELSE validation_report END,
             decision_json = CASE WHEN $13::boolean THEN $14::jsonb ELSE decision_json END,
             safety_checks_json = COALESCE($15::jsonb, safety_checks_json),
             verification_json = CASE WHEN $16::boolean THEN $17::jsonb ELSE verification_json END,
             completed_at = COALESCE($18, completed_at),
             updated_at = $19
         WHERE id = $20`,
        [
          patch.title ?? null,
          patch.severity ?? null,
          patch.status ?? null,
          patch.normalizer_version ?? null,
          patch.errata_policy_used ?? null,
          Object.prototype.hasOwnProperty.call(patch, "sli_summary"),
          JSON.stringify(patch.sli_summary ?? null),
          patch.sources_searched ? JSON.stringify(patch.sources_searched) : null,
          patch.prompt_injections ? JSON.stringify(patch.prompt_injections) : null,
          patch.unknowns ? JSON.stringify(patch.unknowns) : null,
          Object.prototype.hasOwnProperty.call(patch, "validation_report"),
          JSON.stringify(patch.validation_report ?? null),
          Object.prototype.hasOwnProperty.call(patch, "decision"),
          JSON.stringify(patch.decision ?? null),
          patch.safetyChecks ? JSON.stringify(patch.safetyChecks) : null,
          Object.prototype.hasOwnProperty.call(patch, "verification"),
          JSON.stringify(patch.verification ?? null),
          patch.completed_at ?? null,
          patch.updated_at || new Date().toISOString(),
          evaluationId,
        ]
      );
    },

    async saveStageOutputs(
      evaluationId,
      { evidence = null, findings = null, hypotheses = null, submittedFileUpdates = null, evaluationPatch = null }
    ) {
      return withTx(async (client) => {
        if (Array.isArray(submittedFileUpdates)) {
          for (const upd of submittedFileUpdates) {
            await client.query(
              `UPDATE submitted_files
               SET detected_format = COALESCE($1, detected_format),
                   status = COALESCE($2, status),
                   validation_json = COALESCE($3::jsonb, validation_json)
               WHERE id = $4 AND evaluation_id = $5`,
              [
                upd.detected_format ?? null,
                upd.status ?? null,
                upd.validation_json ? JSON.stringify(upd.validation_json) : null,
                upd.id,
                evaluationId,
              ]
            );
          }
        }

        if (Array.isArray(evidence)) {
          await client.query(`DELETE FROM evidence WHERE evaluation_id = $1`, [evaluationId]);
          for (const ev of evidence) {
            await client.query(
              `INSERT INTO evidence (
                 evidence_id, evaluation_id, source_file_id, source_path, kind, ui_category,
                 title, source, timestamp, original_timestamp, service, query_or_ref,
                 summary, flags, attributes, raw, created_at
               ) VALUES (
                 $1, $2, $3, $4, $5, $6,
                 $7, $8, $9, $10, $11, $12,
                 $13, $14::jsonb, $15::jsonb, $16::jsonb, $17
               )`,
              [
                ev.evidence_id,
                evaluationId,
                ev.source_file_id || null,
                ev.source_path || "",
                ev.kind || "log",
                ev.ui_category || "logs",
                ev.title || ev.evidence_id,
                ev.source || "Uploaded Bundle",
                ev.timestamp || null,
                ev.original_timestamp || null,
                ev.service || null,
                ev.query_or_ref || ev.source_path || "",
                ev.summary || "",
                JSON.stringify(ev.flags || []),
                JSON.stringify(ev.payload || ev.attributes || {}),
                JSON.stringify(ev.raw ?? null),
                ev.created_at || new Date().toISOString(),
              ]
            );
          }
        }

        if (Array.isArray(findings)) {
          await client.query(`DELETE FROM findings WHERE evaluation_id = $1`, [evaluationId]);
          for (const f of findings) {
            await client.query(
              `INSERT INTO findings (id, evaluation_id, title, severity, category, summary, impact, evidence_ids, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
              [
                f.id,
                evaluationId,
                f.title,
                f.severity,
                f.category,
                f.summary,
                f.impact || "",
                JSON.stringify(f.evidence_ids || []),
                f.created_at || new Date().toISOString(),
              ]
            );
          }
        }

        if (Array.isArray(hypotheses)) {
          await client.query(`DELETE FROM hypotheses WHERE evaluation_id = $1`, [evaluationId]);
          for (const h of hypotheses) {
            await client.query(
              `INSERT INTO hypotheses (
                 id, evaluation_id, rank, title, mechanism, confidence, confidence_basis, status,
                 object_kind, object_name, field, previous_value, current_value, commit_sha, principal,
                 evidence_ids, supporting_evidence_ids, contradictory_evidence_ids, unknowns, ruled_out_reason, created_at
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7, $8,
                 $9, $10, $11, $12, $13, $14, $15,
                 $16::jsonb, $17::jsonb, $18::jsonb, $19::jsonb, $20, $21
               )`,
              [
                h.id,
                evaluationId,
                h.rank,
                h.title,
                h.mechanism,
                Number(h.confidence ?? 0),
                h.confidence_basis || "Deterministic evidence count",
                h.status,
                h.object_kind ?? null,
                h.object_name ?? null,
                h.field ?? null,
                h.previous_value ?? null,
                h.current_value ?? null,
                h.commit_sha ?? null,
                h.principal ?? null,
                JSON.stringify(h.evidence_ids || []),
                JSON.stringify(h.supporting_evidence_ids || []),
                JSON.stringify(h.contradictory_evidence_ids || []),
                JSON.stringify(h.unknowns || []),
                h.ruled_out_reason ?? null,
                h.created_at || new Date().toISOString(),
              ]
            );
          }
        }

        if (evaluationPatch) {
          await client.query(
            `UPDATE evaluations
             SET title = COALESCE($1, title),
                 severity = COALESCE($2, severity),
                 status = COALESCE($3, status),
                 sli_summary = CASE WHEN $4::boolean THEN $5::jsonb ELSE sli_summary END,
                 sources_searched = COALESCE($6::jsonb, sources_searched),
                 prompt_injections = COALESCE($7::jsonb, prompt_injections),
                 unknowns = COALESCE($8::jsonb, unknowns),
                 validation_report = CASE WHEN $9::boolean THEN $10::jsonb ELSE validation_report END,
                 decision_json = CASE WHEN $11::boolean THEN $12::jsonb ELSE decision_json END,
                 safety_checks_json = COALESCE($13::jsonb, safety_checks_json),
                 verification_json = CASE WHEN $14::boolean THEN $15::jsonb ELSE verification_json END,
                 completed_at = COALESCE($16, completed_at),
                 updated_at = $17
             WHERE id = $18`,
            [
              evaluationPatch.title ?? null,
              evaluationPatch.severity ?? null,
              evaluationPatch.status ?? null,
              Object.prototype.hasOwnProperty.call(evaluationPatch, "sli_summary"),
              JSON.stringify(evaluationPatch.sli_summary ?? null),
              evaluationPatch.sources_searched ? JSON.stringify(evaluationPatch.sources_searched) : null,
              evaluationPatch.prompt_injections ? JSON.stringify(evaluationPatch.prompt_injections) : null,
              evaluationPatch.unknowns ? JSON.stringify(evaluationPatch.unknowns) : null,
              Object.prototype.hasOwnProperty.call(evaluationPatch, "validation_report"),
              JSON.stringify(evaluationPatch.validation_report ?? null),
              Object.prototype.hasOwnProperty.call(evaluationPatch, "decision"),
              JSON.stringify(evaluationPatch.decision ?? null),
              evaluationPatch.safetyChecks ? JSON.stringify(evaluationPatch.safetyChecks) : null,
              Object.prototype.hasOwnProperty.call(evaluationPatch, "verification"),
              JSON.stringify(evaluationPatch.verification ?? null),
              evaluationPatch.completed_at ?? null,
              evaluationPatch.updated_at || new Date().toISOString(),
              evaluationId,
            ]
          );

          const nowTs = evaluationPatch.updated_at || new Date().toISOString();
          if (evaluationPatch.decision) {
            const d = evaluationPatch.decision;
            await client.query(
              `INSERT INTO decisions (
                 id, evaluation_id, recommended_action, target, reasoning, expected_outcome,
                 autonomy_level, reversible, idempotency_class, actionable, blocked_reason,
                 blast_radius, ladder, rejected_alternatives, created_at, updated_at
               ) VALUES (
                 $1, $2, $3, $4, $5, $6,
                 $7, $8, $9, $10, $11,
                 $12::jsonb, $13::jsonb, $14::jsonb, $15, $16
               )
               ON CONFLICT (evaluation_id) DO UPDATE SET
                 recommended_action = EXCLUDED.recommended_action,
                 target = EXCLUDED.target,
                 reasoning = EXCLUDED.reasoning,
                 expected_outcome = EXCLUDED.expected_outcome,
                 autonomy_level = EXCLUDED.autonomy_level,
                 reversible = EXCLUDED.reversible,
                 idempotency_class = EXCLUDED.idempotency_class,
                 actionable = EXCLUDED.actionable,
                 blocked_reason = EXCLUDED.blocked_reason,
                 blast_radius = EXCLUDED.blast_radius,
                 ladder = EXCLUDED.ladder,
                 rejected_alternatives = EXCLUDED.rejected_alternatives,
                 updated_at = EXCLUDED.updated_at`,
              [
                d.id,
                evaluationId,
                d.recommended_action,
                d.target,
                d.reasoning || "",
                d.expected_outcome || "",
                d.autonomy_level || "L1",
                Boolean(d.reversible),
                d.idempotency_class || "git-pr-idempotent",
                Boolean(d.actionable),
                d.blocked_reason ?? null,
                JSON.stringify(d.blast_radius || {}),
                JSON.stringify(d.ladder || []),
                JSON.stringify(d.rejected_alternatives || []),
                nowTs,
                nowTs,
              ]
            );
          }

          if (Array.isArray(evaluationPatch.safetyChecks)) {
            await client.query(`DELETE FROM safety_checks WHERE evaluation_id = $1`, [evaluationId]);
            for (const sc of evaluationPatch.safetyChecks) {
              await client.query(
                `INSERT INTO safety_checks (id, evaluation_id, guard, status, category, reason, policy_ref, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [
                  sc.id,
                  evaluationId,
                  sc.guard,
                  sc.status,
                  sc.category,
                  sc.reason,
                  sc.policy_ref ?? null,
                  nowTs,
                ]
              );
            }
          }

          if (evaluationPatch.verification) {
            const v = evaluationPatch.verification;
            await client.query(
              `INSERT INTO verifications (
                 evaluation_id, domain_state, state, summary, cause_removed_at, symptom_resolved_at,
                 hold_window_label, can_close_incident, prerequisites, operator_reported_recovery,
                 independently_observed, hold_window_satisfied, closed_at, closed_by, updated_at
               ) VALUES (
                 $1, $2, $3, $4, $5, $6,
                 $7, $8, $9::jsonb, $10,
                 $11, $12, $13, $14, $15
               )
               ON CONFLICT (evaluation_id) DO UPDATE SET
                 domain_state = EXCLUDED.domain_state,
                 state = EXCLUDED.state,
                 summary = EXCLUDED.summary,
                 cause_removed_at = EXCLUDED.cause_removed_at,
                 symptom_resolved_at = EXCLUDED.symptom_resolved_at,
                 hold_window_label = EXCLUDED.hold_window_label,
                 can_close_incident = EXCLUDED.can_close_incident,
                 prerequisites = EXCLUDED.prerequisites,
                 operator_reported_recovery = EXCLUDED.operator_reported_recovery,
                 independently_observed = EXCLUDED.independently_observed,
                 hold_window_satisfied = EXCLUDED.hold_window_satisfied,
                 closed_at = EXCLUDED.closed_at,
                 closed_by = EXCLUDED.closed_by,
                 updated_at = EXCLUDED.updated_at`,
              [
                evaluationId,
                v.domain_state || "PROPOSED",
                v.state || "proposed",
                v.summary || "",
                v.cause_removed_at ?? null,
                v.symptom_resolved_at ?? null,
                v.hold_window_label || "10m continuous hold required",
                Boolean(v.can_close_incident),
                JSON.stringify(v.prerequisites || []),
                Boolean(v.operator_reported_recovery),
                Boolean(v.independently_observed),
                Boolean(v.hold_window_satisfied),
                v.closed_at ?? null,
                v.closed_by ?? null,
                nowTs,
              ]
            );
          }
        }
      });
    },

    async saveApprovalTx({
      evaluationId,
      decisionId,
      approval,
      decision,
      safetyChecks = null,
      verification,
      auditEvent,
      beforeAuditHook = null,
    }) {
      return withTx(async (client) => {
        const nowTs = approval.decided_at || new Date().toISOString();
        await client.query(
          `INSERT INTO approvals (evaluation_id, decision_id, status, decided_by, rationale, decided_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            evaluationId,
            decisionId,
            approval.status,
            approval.decided_by,
            approval.rationale || "",
            nowTs,
          ]
        );

        await client.query(
          `UPDATE decisions
           SET autonomy_level = $1,
               actionable = $2,
               blocked_reason = $3,
               ladder = $4::jsonb,
               updated_at = $5
           WHERE evaluation_id = $6`,
          [
            decision.autonomy_level,
            Boolean(decision.actionable),
            decision.blocked_reason ?? null,
            JSON.stringify(decision.ladder || []),
            nowTs,
            evaluationId,
          ]
        );

        if (Array.isArray(safetyChecks)) {
          await client.query(`DELETE FROM safety_checks WHERE evaluation_id = $1`, [evaluationId]);
          for (const sc of safetyChecks) {
            await client.query(
              `INSERT INTO safety_checks (id, evaluation_id, guard, status, category, reason, policy_ref, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [sc.id, evaluationId, sc.guard, sc.status, sc.category, sc.reason, sc.policy_ref ?? null, nowTs]
            );
          }
        }

        if (verification) {
          await client.query(
            `UPDATE verifications
             SET domain_state = $1,
                 state = $2,
                 summary = $3,
                 can_close_incident = $4,
                 prerequisites = $5::jsonb,
                 updated_at = $6
             WHERE evaluation_id = $7`,
            [
              verification.domain_state,
              verification.state,
              verification.summary,
              Boolean(verification.can_close_incident),
              JSON.stringify(verification.prerequisites || []),
              nowTs,
              evaluationId,
            ]
          );
        }

        await client.query(
          `UPDATE evaluations
           SET decision_json = $1::jsonb,
               safety_checks_json = COALESCE($2::jsonb, safety_checks_json),
               verification_json = $3::jsonb,
               updated_at = $4
           WHERE id = $5`,
          [
            JSON.stringify(decision),
            safetyChecks ? JSON.stringify(safetyChecks) : null,
            JSON.stringify(verification),
            nowTs,
            evaluationId,
          ]
        );

        if (typeof beforeAuditHook === "function") {
          await beforeAuditHook(client);
        }

        await client.query(
          `INSERT INTO audit_events (evaluation_id, entity_id, event_type, actor, occurred_at, payload)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
          [
            evaluationId,
            auditEvent.entity_id || evaluationId,
            auditEvent.event_type,
            auditEvent.actor,
            auditEvent.occurred_at || nowTs,
            JSON.stringify(auditEvent.payload || {}),
          ]
        );
      });
    },

    async saveVerificationTx({ evaluationId, verification, auditEvent, beforeAuditHook = null }) {
      return withTx(async (client) => {
        const nowTs = verification.closed_at || verification.updated_at || new Date().toISOString();
        await client.query(
          `INSERT INTO verifications (
             evaluation_id, domain_state, state, summary, cause_removed_at, symptom_resolved_at,
             hold_window_label, can_close_incident, prerequisites, operator_reported_recovery,
             independently_observed, hold_window_satisfied, closed_at, closed_by, updated_at,
             hold_started_at, hold_seconds, last_fresh_sample_at, fresh_samples_ok, interrupted_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9::jsonb, $10,
             $11, $12, $13, $14, $15,
             $16, $17, $18, $19, $20
           )
           ON CONFLICT (evaluation_id) DO UPDATE SET
             domain_state = EXCLUDED.domain_state,
             state = EXCLUDED.state,
             summary = EXCLUDED.summary,
             cause_removed_at = EXCLUDED.cause_removed_at,
             symptom_resolved_at = EXCLUDED.symptom_resolved_at,
             hold_window_label = EXCLUDED.hold_window_label,
             can_close_incident = EXCLUDED.can_close_incident,
             prerequisites = EXCLUDED.prerequisites,
             operator_reported_recovery = EXCLUDED.operator_reported_recovery,
             independently_observed = EXCLUDED.independently_observed,
             hold_window_satisfied = EXCLUDED.hold_window_satisfied,
             closed_at = EXCLUDED.closed_at,
             closed_by = EXCLUDED.closed_by,
             updated_at = EXCLUDED.updated_at,
             hold_started_at = EXCLUDED.hold_started_at,
             hold_seconds = EXCLUDED.hold_seconds,
             last_fresh_sample_at = EXCLUDED.last_fresh_sample_at,
             fresh_samples_ok = EXCLUDED.fresh_samples_ok,
             interrupted_at = EXCLUDED.interrupted_at`,
          [
            evaluationId,
            verification.domain_state,
            verification.state,
            verification.summary,
            verification.cause_removed_at ?? null,
            verification.symptom_resolved_at ?? null,
            verification.hold_window_label || "10m continuous hold required",
            Boolean(verification.can_close_incident),
            JSON.stringify(verification.prerequisites || []),
            Boolean(verification.operator_reported_recovery),
            Boolean(verification.independently_observed),
            Boolean(verification.hold_window_satisfied),
            verification.closed_at ?? null,
            verification.closed_by ?? null,
            nowTs,
            verification.hold_started_at ?? null,
            Number(verification.hold_seconds ?? 600),
            verification.last_fresh_sample_at ?? null,
            Number(verification.fresh_samples_ok ?? 0),
            verification.interrupted_at ?? null,
          ]
        );

        await client.query(
          `UPDATE evaluations SET verification_json = $1::jsonb, updated_at = $2 WHERE id = $3`,
          [JSON.stringify(verification), nowTs, evaluationId]
        );

        if (typeof beforeAuditHook === "function") {
          await beforeAuditHook(client);
        }

        if (auditEvent) {
          await client.query(
            `INSERT INTO audit_events (evaluation_id, entity_id, event_type, actor, occurred_at, payload)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              evaluationId,
              auditEvent.entity_id || evaluationId,
              auditEvent.event_type,
              auditEvent.actor,
              auditEvent.occurred_at || nowTs,
              JSON.stringify(auditEvent.payload || {}),
            ]
          );
        }
      });
    },

    async enqueueVerificationHoldJob({ evaluationId, payload = {}, availableAt, createdAt }) {
      const ts = createdAt || new Date().toISOString();
      const { rows } = await pool.query(
        `INSERT INTO outbox_events (evaluation_id, topic, payload, status, attempts, available_at, created_at)
         VALUES ($1, 'evaluation.verify_hold', $2::jsonb, 'pending', 0, $3, $4)
         RETURNING id, evaluation_id, topic, payload, status, created_at`,
        [evaluationId, JSON.stringify({ evaluationId, ...payload }), availableAt || ts, ts]
      );
      return rows[0];
    },

    async saveLearningRecordTx({ record, auditEvent = null }) {
      return withTx(async (client) => {
        await client.query(
          `INSERT INTO learning_records (
             id, evaluation_id, record_type, field, object_name, old_value, new_value,
             rationale, pir_markdown, calibration, actor, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10::jsonb, $11, $12)`,
          [
            record.id,
            record.evaluation_id,
            record.record_type,
            record.field ?? null,
            record.object_name ?? null,
            JSON.stringify(record.old_value ?? null),
            JSON.stringify(record.new_value ?? null),
            record.rationale,
            record.pir_markdown ?? null,
            JSON.stringify(record.calibration ?? null),
            record.actor || "SRE",
            record.created_at || new Date().toISOString(),
          ]
        );
        if (auditEvent) {
          await client.query(
            `INSERT INTO audit_events (evaluation_id, entity_id, event_type, actor, occurred_at, payload)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              record.evaluation_id,
              auditEvent.entity_id || record.evaluation_id,
              auditEvent.event_type,
              auditEvent.actor,
              auditEvent.occurred_at || record.created_at,
              JSON.stringify(auditEvent.payload || {}),
            ]
          );
        }
      });
    },

    async getIdempotencyKeyRecord(evaluationId, idempotencyKey) {
      const { rows } = await pool.query(
        `SELECT ik.evaluation_id, ik.idempotency_key, ik.step, ik.action_id, ik.response_json, ik.created_at,
                ea.action, ea.target, ea.status, ea.saga_log, ea.outcome, ea.message, ea.actor, ea.executed_at, ea.completed_at
         FROM idempotency_keys ik
         LEFT JOIN executed_actions ea ON ea.id = ik.action_id
         WHERE ik.evaluation_id = $1 AND ik.idempotency_key = $2`,
        [evaluationId, idempotencyKey]
      );
      if (rows.length === 0) return null;
      const r = rows[0];
      return {
        evaluationId: r.evaluation_id,
        idempotencyKey: r.idempotency_key,
        step: Number(r.step),
        actionId: r.action_id,
        responseJson: r.response_json,
        actionRecord: {
          id: r.action_id,
          step: Number(r.step),
          action: r.action || r.response_json?.action || "open_revert_pr",
          target: r.target || r.response_json?.target || "unknown",
          idempotency_key: r.idempotency_key,
          executed_at: new Date(r.executed_at || r.created_at).toISOString(),
          status: r.status || "queued",
          saga_log: r.saga_log || [],
          outcome: r.outcome || null,
          message: r.message || "",
        },
      };
    },

    async enqueueEvaluationActionTx({
      evaluationId,
      decisionId,
      actionRecord,
      idempotencyRecord,
      decision,
      verification,
      auditEvent,
      outboxEvent,
    }) {
      return withTx(async (client) => {
        const nowTs = actionRecord.executed_at || new Date().toISOString();
        await client.query(
          `INSERT INTO executed_actions (
             id, evaluation_id, decision_id, step, action, target, idempotency_key,
             status, saga_log, outcome, message, actor, executed_at, completed_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14)`,
          [
            actionRecord.id,
            evaluationId,
            decisionId,
            Number(actionRecord.step),
            actionRecord.action,
            actionRecord.target,
            actionRecord.idempotency_key,
            actionRecord.status || "queued",
            JSON.stringify(actionRecord.saga_log || []),
            JSON.stringify(actionRecord.outcome ?? null),
            actionRecord.message || "",
            actionRecord.actor || "SRE",
            nowTs,
            actionRecord.completed_at ?? null,
          ]
        );

        await client.query(
          `INSERT INTO idempotency_keys (evaluation_id, idempotency_key, step, action_id, response_json, created_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
          [
            evaluationId,
            idempotencyRecord.idempotency_key,
            Number(idempotencyRecord.step),
            actionRecord.id,
            JSON.stringify(idempotencyRecord.response_json || actionRecord),
            nowTs,
          ]
        );

        await client.query(
          `UPDATE decisions SET ladder = $1::jsonb, updated_at = $2 WHERE evaluation_id = $3`,
          [JSON.stringify(decision.ladder || []), nowTs, evaluationId]
        );

        if (verification) {
          await client.query(
            `UPDATE verifications
             SET domain_state = $1, state = $2, summary = $3, cause_removed_at = $4, symptom_resolved_at = $5,
                 can_close_incident = $6, updated_at = $7
             WHERE evaluation_id = $8`,
            [
              verification.domain_state,
              verification.state,
              verification.summary,
              verification.cause_removed_at ?? null,
              verification.symptom_resolved_at ?? null,
              Boolean(verification.can_close_incident),
              nowTs,
              evaluationId,
            ]
          );
        }

        await client.query(
          `UPDATE evaluations
           SET decision_json = $1::jsonb,
               verification_json = COALESCE($2::jsonb, verification_json),
               updated_at = $3
           WHERE id = $4`,
          [JSON.stringify(decision), verification ? JSON.stringify(verification) : null, nowTs, evaluationId]
        );

        if (auditEvent) {
          await client.query(
            `INSERT INTO audit_events (evaluation_id, entity_id, event_type, actor, occurred_at, payload)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              evaluationId,
              auditEvent.entity_id || evaluationId,
              auditEvent.event_type,
              auditEvent.actor,
              auditEvent.occurred_at || nowTs,
              JSON.stringify(auditEvent.payload || {}),
            ]
          );
        }

        if (outboxEvent) {
          await client.query(
            `INSERT INTO outbox_events (evaluation_id, topic, payload, status, attempts, available_at, created_at)
             VALUES ($1, $2, $3::jsonb, 'pending', 0, $4, $5)`,
            [
              evaluationId,
              outboxEvent.topic,
              JSON.stringify(outboxEvent.payload || {}),
              outboxEvent.available_at || nowTs,
              outboxEvent.created_at || nowTs,
            ]
          );
        }
      });
    },

    async finalizeExecutedActionTx({
      evaluationId,
      actionId,
      idempotencyKey,
      status,
      sagaLog = [],
      outcome = null,
      message = "",
      completedAt,
      decision,
      verification,
      auditEvent,
    }) {
      return withTx(async (client) => {
        const ts = completedAt || new Date().toISOString();
        await client.query(
          `UPDATE executed_actions
           SET status = $1, saga_log = $2::jsonb, outcome = $3::jsonb, message = $4, completed_at = $5
           WHERE id = $6 AND evaluation_id = $7`,
          [status, JSON.stringify(sagaLog), JSON.stringify(outcome), message, ts, actionId, evaluationId]
        );

        const updatedActionRes = await client.query(`SELECT * FROM executed_actions WHERE id = $1`, [actionId]);
        const row = updatedActionRes.rows[0];
        const responseSnap = row
          ? {
              step: Number(row.step),
              action: row.action,
              target: row.target,
              idempotency_key: row.idempotency_key,
              executed_at: new Date(row.executed_at).toISOString(),
              status: row.status,
              message: row.message,
            }
          : {};

        await client.query(
          `UPDATE idempotency_keys SET response_json = $1::jsonb
           WHERE evaluation_id = $2 AND idempotency_key = $3`,
          [JSON.stringify(responseSnap), evaluationId, idempotencyKey]
        );

        if (decision) {
          await client.query(
            `UPDATE decisions SET ladder = $1::jsonb, updated_at = $2 WHERE evaluation_id = $3`,
            [JSON.stringify(decision.ladder || []), ts, evaluationId]
          );
        }

        if (verification) {
          await client.query(
            `UPDATE verifications
             SET domain_state = $1, state = $2, summary = $3, cause_removed_at = $4, symptom_resolved_at = $5,
                 can_close_incident = $6, updated_at = $7
             WHERE evaluation_id = $8`,
            [
              verification.domain_state,
              verification.state,
              verification.summary,
              verification.cause_removed_at ?? null,
              verification.symptom_resolved_at ?? null,
              Boolean(verification.can_close_incident),
              ts,
              evaluationId,
            ]
          );
        }

        await client.query(
          `UPDATE evaluations
           SET decision_json = COALESCE($1::jsonb, decision_json),
               verification_json = COALESCE($2::jsonb, verification_json),
               updated_at = $3
           WHERE id = $4`,
          [
            decision ? JSON.stringify(decision) : null,
            verification ? JSON.stringify(verification) : null,
            ts,
            evaluationId,
          ]
        );

        if (auditEvent) {
          await client.query(
            `INSERT INTO audit_events (evaluation_id, entity_id, event_type, actor, occurred_at, payload)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              evaluationId,
              auditEvent.entity_id || evaluationId,
              auditEvent.event_type,
              auditEvent.actor,
              auditEvent.occurred_at || ts,
              JSON.stringify(auditEvent.payload || {}),
            ]
          );
        }
      });
    },

    async saveEvaluationTrajectorySteps(evaluationId, steps = []) {
      return withTx(async (client) => {
        await client.query(`DELETE FROM trajectory_steps WHERE evaluation_id = $1`, [evaluationId]);
        for (const s of steps) {
          await client.query(
            `INSERT INTO trajectory_steps (
               evaluation_id, step, phase, tool, args, guardrail, result, duration_ms, tokens, created_at
             ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10)`,
            [
              evaluationId,
              Number(s.step ?? 1),
              String(s.phase || "Observe"),
              String(s.tool || "noop"),
              JSON.stringify(s.args ?? {}),
              JSON.stringify(s.guardrail || { name: "ToolGuardrail", passed: true, reason: "" }),
              String(s.result ?? ""),
              Number(s.durationMs ?? s.duration_ms ?? 0),
              Number(s.tokens ?? 0),
              s.createdAt || new Date().toISOString(),
            ]
          );
        }
      });
    },

    async getEvaluationProgressBundle(evaluationId) {
      const evalRes = await pool.query(`SELECT * FROM evaluations WHERE id = $1`, [evaluationId]);
      if (evalRes.rows.length === 0) return null;
      const stagesRes = await pool.query(
        `SELECT * FROM evaluation_stages WHERE evaluation_id = $1 ORDER BY stage_index ASC`,
        [evaluationId]
      );
      const logsRes = await pool.query(
        `SELECT * FROM execution_logs WHERE evaluation_id = $1 ORDER BY created_at ASC, id ASC`,
        [evaluationId]
      );
      return {
        evaluation: mapEvalRow(evalRes.rows[0]),
        stages: stagesRes.rows.map(mapStageRow),
        executionLog: logsRes.rows.map(mapLogRow),
      };
    },

    async getEvaluationBundle(evaluationId) {
      const evalRes = await pool.query(`SELECT * FROM evaluations WHERE id = $1`, [evaluationId]);
      if (evalRes.rows.length === 0) return null;
      const evaluation = mapEvalRow(evalRes.rows[0]);

      const [
        filesRes,
        stagesRes,
        logsRes,
        evRes,
        findRes,
        hypRes,
        auditRes,
        decRes,
        safRes,
        appRes,
        verRes,
        trajRes,
        actRes,
        learnRes,
      ] = await Promise.all([
        pool.query(`SELECT * FROM submitted_files WHERE evaluation_id = $1 ORDER BY created_at ASC, id ASC`, [evaluationId]),
        pool.query(`SELECT * FROM evaluation_stages WHERE evaluation_id = $1 ORDER BY stage_index ASC`, [evaluationId]),
        pool.query(`SELECT * FROM execution_logs WHERE evaluation_id = $1 ORDER BY created_at ASC, id ASC`, [evaluationId]),
        pool.query(`SELECT * FROM evidence WHERE evaluation_id = $1 ORDER BY created_at ASC, evidence_id ASC`, [evaluationId]),
        pool.query(`SELECT * FROM findings WHERE evaluation_id = $1 ORDER BY created_at ASC, id ASC`, [evaluationId]),
        pool.query(`SELECT * FROM hypotheses WHERE evaluation_id = $1 ORDER BY rank ASC, id ASC`, [evaluationId]),
        pool.query(`SELECT * FROM audit_events WHERE evaluation_id = $1 ORDER BY seq ASC`, [evaluationId]),
        pool.query(`SELECT * FROM decisions WHERE evaluation_id = $1 LIMIT 1`, [evaluationId]).catch(() => ({ rows: [] })),
        pool.query(`SELECT * FROM safety_checks WHERE evaluation_id = $1 ORDER BY id ASC`, [evaluationId]).catch(() => ({ rows: [] })),
        pool.query(`SELECT * FROM approvals WHERE evaluation_id = $1 ORDER BY decided_at DESC, id DESC LIMIT 1`, [evaluationId]).catch(() => ({ rows: [] })),
        pool.query(`SELECT * FROM verifications WHERE evaluation_id = $1 LIMIT 1`, [evaluationId]).catch(() => ({ rows: [] })),
        pool.query(`SELECT * FROM trajectory_steps WHERE evaluation_id = $1 ORDER BY step ASC, id ASC`, [evaluationId]).catch(() => ({ rows: [] })),
        pool.query(`SELECT * FROM executed_actions WHERE evaluation_id = $1 ORDER BY executed_at ASC, id ASC`, [evaluationId]).catch(() => ({ rows: [] })),
        pool.query(`SELECT * FROM learning_records WHERE evaluation_id = $1 ORDER BY created_at DESC`, [evaluationId]).catch(() => ({ rows: [] })),
      ]);

      const decRow = decRes.rows[0];
      const appRow = appRes.rows[0];
      const verRow = verRes.rows[0];

      const mergedDecision = decRow
        ? {
            ...(evaluation.decision || {}),
            id: decRow.id,
            recommended_action: decRow.recommended_action,
            target: decRow.target,
            reasoning: decRow.reasoning,
            expected_outcome: decRow.expected_outcome,
            autonomy_level: decRow.autonomy_level,
            reversible: decRow.reversible,
            idempotency_class: decRow.idempotency_class,
            actionable: decRow.actionable,
            blocked_reason: decRow.blocked_reason,
            blast_radius: decRow.blast_radius,
            ladder: decRow.ladder,
            rejected_alternatives: decRow.rejected_alternatives,
            approval: appRow
              ? {
                  status: appRow.status,
                  decided_by: appRow.decided_by,
                  decided_at: new Date(appRow.decided_at).toISOString(),
                  rationale: appRow.rationale,
                }
              : (evaluation.decision?.approval || {
                  status: "pending",
                  decided_by: null,
                  decided_at: null,
                  rationale: null,
                }),
            executedActions:
              actRes.rows.length > 0
                ? actRes.rows.map((r) => ({
                    id: r.id,
                    step: Number(r.step),
                    action: r.action,
                    target: r.target,
                    idempotency_key: r.idempotency_key,
                    executed_at: new Date(r.executed_at).toISOString(),
                    status: r.status,
                    saga_log: r.saga_log || [],
                    outcome: r.outcome || null,
                    message: r.message || "",
                  }))
                : (evaluation.decision?.executedActions || []),
          }
        : evaluation.decision;

      const mergedSafetyChecks =
        safRes.rows.length > 0
          ? safRes.rows.map((r) => ({
              id: r.id,
              guard: r.guard,
              status: r.status,
              category: r.category,
              reason: r.reason,
              policy_ref: r.policy_ref,
            }))
          : evaluation.safetyChecks;

      const mergedVerification = verRow
        ? {
            domain_state: verRow.domain_state,
            state: verRow.state,
            summary: verRow.summary,
            cause_removed_at: verRow.cause_removed_at ? new Date(verRow.cause_removed_at).toISOString() : null,
            symptom_resolved_at: verRow.symptom_resolved_at ? new Date(verRow.symptom_resolved_at).toISOString() : null,
            hold_window_label: verRow.hold_window_label,
            can_close_incident: Boolean(verRow.can_close_incident),
            prerequisites: verRow.prerequisites || [],
            operator_reported_recovery: Boolean(verRow.operator_reported_recovery),
            independently_observed: Boolean(verRow.independently_observed),
            hold_window_satisfied: Boolean(verRow.hold_window_satisfied),
            closed_at: verRow.closed_at ? new Date(verRow.closed_at).toISOString() : null,
            closed_by: verRow.closed_by || null,
            hold_started_at: verRow.hold_started_at ? new Date(verRow.hold_started_at).toISOString() : null,
            hold_seconds: Number(verRow.hold_seconds ?? 600),
            last_fresh_sample_at: verRow.last_fresh_sample_at ? new Date(verRow.last_fresh_sample_at).toISOString() : null,
            fresh_samples_ok: Number(verRow.fresh_samples_ok ?? 0),
            interrupted_at: verRow.interrupted_at ? new Date(verRow.interrupted_at).toISOString() : null,
          }
        : evaluation.verification;

      const learningRecords = learnRes.rows.map((r) => ({
        id: r.id,
        evaluation_id: r.evaluation_id,
        record_type: r.record_type,
        field: r.field,
        object_name: r.object_name,
        old_value: r.old_value,
        new_value: r.new_value,
        rationale: r.rationale,
        pir_markdown: r.pir_markdown,
        calibration: r.calibration,
        actor: r.actor,
        created_at: new Date(r.created_at).toISOString(),
      }));
      const pirRecord = learningRecords.find((r) => r.record_type === "pir");

      return {
        evaluation,
        submittedFiles: filesRes.rows.map(mapFileRow),
        stages: stagesRes.rows.map(mapStageRow),
        executionLog: logsRes.rows.map(mapLogRow),
        evidence: evRes.rows.map((r) => ({
          evidence_id: r.evidence_id,
          source_file_id: r.source_file_id,
          source_path: r.source_path,
          kind: r.kind,
          ui_category: r.ui_category,
          title: r.title,
          source: r.source,
          timestamp: r.timestamp ? new Date(r.timestamp).toISOString() : evaluation.created_at,
          original_timestamp: r.original_timestamp,
          service: r.service,
          query_or_ref: r.query_or_ref,
          summary: r.summary,
          flags: r.flags || [],
          payload: r.attributes || {},
        })),
        findings: findRes.rows.map((r) => ({
          id: r.id,
          title: r.title,
          severity: r.severity,
          category: r.category,
          summary: r.summary,
          impact: r.impact,
          evidence_ids: r.evidence_ids || [],
        })),
        hypotheses: hypRes.rows.map((r) => ({
          id: r.id,
          rank: r.rank,
          title: r.title,
          mechanism: r.mechanism,
          confidence: r.confidence,
          confidence_basis: r.confidence_basis,
          status: r.status,
          object_kind: r.object_kind,
          object_name: r.object_name,
          field: r.field,
          previous_value: r.previous_value,
          current_value: r.current_value,
          commit_sha: r.commit_sha,
          principal: r.principal,
          evidence_ids: r.evidence_ids || [],
          supporting_evidence_ids: r.supporting_evidence_ids || [],
          contradictory_evidence_ids: r.contradictory_evidence_ids || [],
          unknowns: r.unknowns || [],
          ruled_out_reason: r.ruled_out_reason,
        })),
        decision: mergedDecision,
        safetyChecks: mergedSafetyChecks,
        verification: mergedVerification,
        auditEvents: auditRes.rows.map((r, idx) => ({
          seq: idx + 1,
          global_seq: Number(r.seq),
          entity_id: r.entity_id,
          event_type: r.event_type,
          actor: r.actor,
          occurred_at: new Date(r.occurred_at).toISOString(),
          payload: r.payload || {},
        })),
        trajectorySteps: trajRes.rows.map((r) => ({
          step: Number(r.step),
          phase: r.phase,
          tool: r.tool,
          args: r.args || {},
          guardrail: r.guardrail || { name: "ToolGuardrail", passed: true, reason: "" },
          result: r.result || "",
          durationMs: Number(r.duration_ms ?? 0),
          tokens: Number(r.tokens ?? 0),
        })),
        learningRecords,
        pir: pirRecord
          ? {
              incidentId: evaluation.id,
              recordId: pirRecord.id,
              generatedAt: pirRecord.created_at,
              markdown: pirRecord.pir_markdown,
            }
          : null,
      };
    },

    async listEvaluationSummaries() {
      const { rows } = await pool.query(
        `SELECT e.*,
                (SELECT COUNT(*)::int FROM submitted_files sf WHERE sf.evaluation_id = e.id) AS file_count,
                (SELECT COUNT(*)::int FROM findings f WHERE f.evaluation_id = e.id) AS finding_count
         FROM evaluations e
         ORDER BY e.created_at DESC`
      );
      return rows.map((r) => ({
        evaluation: {
          ...mapEvalRow(r),
          file_count: r.file_count,
          finding_count: r.finding_count,
        },
        verification: r.verification_json,
      }));
    },
  };
}

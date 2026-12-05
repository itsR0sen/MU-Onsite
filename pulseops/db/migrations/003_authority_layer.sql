-- Phase 3: Authority Layer (Decisions, Safety Checks, Approvals, Verifications, Append-Only Audit)

CREATE TABLE IF NOT EXISTS decisions (
    id                    TEXT PRIMARY KEY,
    evaluation_id         TEXT NOT NULL UNIQUE REFERENCES evaluations(id) ON DELETE CASCADE,
    recommended_action    TEXT NOT NULL,
    target                TEXT NOT NULL,
    reasoning             TEXT NOT NULL DEFAULT '',
    expected_outcome      TEXT NOT NULL DEFAULT '',
    autonomy_level        TEXT NOT NULL DEFAULT 'L1',
    reversible            BOOLEAN NOT NULL DEFAULT TRUE,
    idempotency_class     TEXT NOT NULL DEFAULT 'git-pr-idempotent',
    actionable            BOOLEAN NOT NULL DEFAULT FALSE,
    blocked_reason        TEXT,
    blast_radius          JSONB NOT NULL DEFAULT '{}'::jsonb,
    ladder                JSONB NOT NULL DEFAULT '[]'::jsonb,
    rejected_alternatives JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at            TIMESTAMPTZ NOT NULL,
    updated_at            TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS safety_checks (
    id            TEXT NOT NULL,
    evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    guard         TEXT NOT NULL,
    status        TEXT NOT NULL,
    category      TEXT NOT NULL,
    reason        TEXT NOT NULL,
    policy_ref    TEXT,
    created_at    TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (evaluation_id, id)
);

CREATE TABLE IF NOT EXISTS approvals (
    id            BIGSERIAL PRIMARY KEY,
    evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    decision_id   TEXT NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
    status        TEXT NOT NULL,
    decided_by    TEXT NOT NULL,
    rationale     TEXT NOT NULL,
    decided_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_approvals_eval ON approvals (evaluation_id, decided_at DESC);

CREATE TABLE IF NOT EXISTS verifications (
    evaluation_id              TEXT PRIMARY KEY REFERENCES evaluations(id) ON DELETE CASCADE,
    domain_state               TEXT NOT NULL,
    state                      TEXT NOT NULL,
    summary                    TEXT NOT NULL,
    cause_removed_at           TIMESTAMPTZ,
    symptom_resolved_at        TIMESTAMPTZ,
    hold_window_label          TEXT NOT NULL,
    can_close_incident         BOOLEAN NOT NULL DEFAULT FALSE,
    prerequisites              JSONB NOT NULL DEFAULT '[]'::jsonb,
    operator_reported_recovery BOOLEAN NOT NULL DEFAULT FALSE,
    independently_observed     BOOLEAN NOT NULL DEFAULT FALSE,
    hold_window_satisfied      BOOLEAN NOT NULL DEFAULT FALSE,
    closed_at                  TIMESTAMPTZ,
    closed_by                  TEXT,
    updated_at                 TIMESTAMPTZ NOT NULL
);

CREATE OR REPLACE FUNCTION reject_audit_events_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS 'BEGIN RAISE EXCEPTION ''audit_events is append-only (% forbidden)'', TG_OP; END;';

DROP TRIGGER IF EXISTS trg_audit_events_append_only ON audit_events;
CREATE TRIGGER trg_audit_events_append_only
BEFORE UPDATE OR DELETE ON audit_events
FOR EACH ROW
EXECUTE FUNCTION reject_audit_events_mutation();

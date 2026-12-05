-- Phase 2: Walking Skeleton Tables for Raw Evidence Evaluation Pipeline

CREATE TABLE IF NOT EXISTS schema_migrations (
    version    TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS evaluations (
    id                 TEXT PRIMARY KEY,
    title              TEXT NOT NULL,
    profile_key        TEXT NOT NULL DEFAULT 'live',
    severity           TEXT NOT NULL DEFAULT 'UNATTRIBUTED',
    status             TEXT NOT NULL DEFAULT 'running',
    normalizer_version TEXT NOT NULL DEFAULT '1.0.0',
    errata_policy_used TEXT NOT NULL DEFAULT 'apply_errata',
    sli_summary        JSONB,
    sources_searched   JSONB NOT NULL DEFAULT '[]'::jsonb,
    prompt_injections  JSONB NOT NULL DEFAULT '[]'::jsonb,
    unknowns           JSONB NOT NULL DEFAULT '[]'::jsonb,
    validation_report  JSONB,
    decision_json      JSONB,
    safety_checks_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    verification_json  JSONB,
    created_at         TIMESTAMPTZ NOT NULL,
    completed_at       TIMESTAMPTZ,
    updated_at         TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evaluations_created ON evaluations (created_at DESC);

CREATE TABLE IF NOT EXISTS submitted_files (
    id              TEXT PRIMARY KEY,
    evaluation_id   TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    original_name   TEXT NOT NULL,
    extension       TEXT NOT NULL,
    mime_type       TEXT NOT NULL,
    size_bytes      BIGINT NOT NULL,
    storage_ref     TEXT NOT NULL,
    sha256          TEXT NOT NULL,
    detected_format TEXT NOT NULL DEFAULT 'unknown',
    status          TEXT NOT NULL DEFAULT 'Ready',
    validation_json JSONB,
    created_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_submitted_files_eval ON submitted_files (evaluation_id);

CREATE TABLE IF NOT EXISTS evaluation_stages (
    evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    stage_index   INT NOT NULL,
    stage_id      TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending',
    detail        TEXT NOT NULL DEFAULT '',
    duration_ms   INT,
    started_at    TIMESTAMPTZ,
    finished_at   TIMESTAMPTZ,
    PRIMARY KEY (evaluation_id, stage_id)
);
CREATE INDEX IF NOT EXISTS idx_eval_stages_order ON evaluation_stages (evaluation_id, stage_index);

CREATE TABLE IF NOT EXISTS execution_logs (
    id            TEXT PRIMARY KEY,
    evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    stage_id      TEXT NOT NULL,
    level         TEXT NOT NULL,
    message       TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_exec_logs_eval ON execution_logs (evaluation_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS evidence (
    evidence_id        TEXT NOT NULL,
    evaluation_id      TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    source_file_id     TEXT,
    source_path        TEXT NOT NULL DEFAULT '',
    kind               TEXT NOT NULL,
    ui_category        TEXT NOT NULL,
    title              TEXT NOT NULL,
    source             TEXT NOT NULL,
    timestamp          TIMESTAMPTZ,
    original_timestamp TEXT,
    service            TEXT,
    query_or_ref       TEXT NOT NULL DEFAULT '',
    summary            TEXT NOT NULL DEFAULT '',
    flags              JSONB NOT NULL DEFAULT '[]'::jsonb,
    attributes         JSONB NOT NULL DEFAULT '{}'::jsonb,
    raw                JSONB,
    created_at         TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (evaluation_id, evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_evidence_eval ON evidence (evaluation_id);

CREATE TABLE IF NOT EXISTS findings (
    id            TEXT NOT NULL,
    evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    title         TEXT NOT NULL,
    severity      TEXT NOT NULL,
    category      TEXT NOT NULL,
    summary       TEXT NOT NULL,
    impact        TEXT NOT NULL DEFAULT '',
    evidence_ids  JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (evaluation_id, id)
);

CREATE TABLE IF NOT EXISTS hypotheses (
    id                       TEXT NOT NULL,
    evaluation_id            TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    rank                     INT NOT NULL,
    title                    TEXT NOT NULL,
    mechanism                TEXT NOT NULL,
    confidence               DOUBLE PRECISION NOT NULL DEFAULT 0,
    confidence_basis         TEXT NOT NULL,
    status                   TEXT NOT NULL,
    object_kind              TEXT,
    object_name              TEXT,
    field                    TEXT,
    previous_value           TEXT,
    current_value            TEXT,
    commit_sha               TEXT,
    principal                TEXT,
    evidence_ids             JSONB NOT NULL DEFAULT '[]'::jsonb,
    supporting_evidence_ids  JSONB NOT NULL DEFAULT '[]'::jsonb,
    contradictory_evidence_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
    unknowns                 JSONB NOT NULL DEFAULT '[]'::jsonb,
    ruled_out_reason         TEXT,
    created_at               TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (evaluation_id, id)
);

CREATE TABLE IF NOT EXISTS audit_events (
    seq           BIGSERIAL PRIMARY KEY,
    evaluation_id TEXT NOT NULL,
    entity_id     TEXT NOT NULL,
    event_type    TEXT NOT NULL,
    actor         TEXT NOT NULL,
    occurred_at   TIMESTAMPTZ NOT NULL,
    payload       JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_audit_events_eval ON audit_events (evaluation_id, seq);

CREATE TABLE IF NOT EXISTS outbox_events (
    id            BIGSERIAL PRIMARY KEY,
    evaluation_id TEXT REFERENCES evaluations(id) ON DELETE CASCADE,
    topic         TEXT NOT NULL,
    payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
    status        TEXT NOT NULL DEFAULT 'pending',
    attempts      INT NOT NULL DEFAULT 0,
    available_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    claimed_at    TIMESTAMPTZ,
    processed_at  TIMESTAMPTZ,
    last_error    TEXT,
    created_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_events_claim ON outbox_events (status, available_at, created_at, id);

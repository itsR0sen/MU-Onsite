-- PulseOps PostgreSQL 16 Schema (Event Sourcing + CQRS + Outbox + R14 Corrections)

CREATE TABLE IF NOT EXISTS events (
    seq         BIGSERIAL PRIMARY KEY,
    entity_id   TEXT NOT NULL,
    event_type  TEXT NOT NULL,
    actor       TEXT NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL,
    payload     JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_entity ON events (entity_id, seq);

CREATE TABLE IF NOT EXISTS incidents (
    id                    TEXT PRIMARY KEY,
    scenario_id           TEXT,
    reading_mode          TEXT NOT NULL DEFAULT 'corrected',
    title                 TEXT NOT NULL,
    status                TEXT NOT NULL,
    severity              TEXT NOT NULL,
    severity_reason       TEXT NOT NULL,
    autonomy_level        TEXT NOT NULL DEFAULT 'L1',
    sli_snapshot          JSONB,
    attribution           JSONB,
    blast_radius          JSONB,
    safety_chain          JSONB,
    ladder                JSONB,
    approval              JSONB,
    part2_signals         JSONB,
    flags                 JSONB,
    cause_removed_at      TIMESTAMPTZ,
    symptom_resolved_at   TIMESTAMPTZ,
    hold_period_verified  BOOLEAN NOT NULL DEFAULT FALSE,
    budget_consumed_pct   DOUBLE PRECISION NOT NULL DEFAULT 0.0,
    created_at            TIMESTAMPTZ NOT NULL,
    updated_at            TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS request_observations (
    id            BIGSERIAL PRIMARY KEY,
    incident_id   TEXT NOT NULL,
    scenario_id   TEXT NOT NULL,
    reading_mode  TEXT NOT NULL,
    req_id        TEXT NOT NULL,
    ts            TIMESTAMPTZ NOT NULL,
    route         TEXT NOT NULL,
    service       TEXT NOT NULL,
    outcome       TEXT NOT NULL,
    attempt_num   INT NOT NULL,
    is_canary     BOOLEAN NOT NULL,
    mesh_rejected BOOLEAN NOT NULL,
    latency_ms    DOUBLE PRECISION
);
CREATE INDEX IF NOT EXISTS idx_req_obs_incident ON request_observations (incident_id);

CREATE TABLE IF NOT EXISTS counters_1m (
    id          BIGSERIAL PRIMARY KEY,
    incident_id TEXT NOT NULL,
    series_json JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_counters_incident ON counters_1m (incident_id);

CREATE TABLE IF NOT EXISTS actions (
    id              TEXT PRIMARY KEY,
    incident_id     TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    plan_id         TEXT,
    action_type     TEXT NOT NULL,
    target          TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    status          TEXT NOT NULL,
    outcome         JSONB,
    actor           TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL,
    UNIQUE (incident_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS outbox (
    id           BIGSERIAL PRIMARY KEY,
    topic        TEXT NOT NULL,
    payload      JSONB NOT NULL,
    status       TEXT NOT NULL DEFAULT 'PENDING',
    attempts     INT NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL,
    processed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox (status, id);

CREATE TABLE IF NOT EXISTS trajectories (
    id          BIGSERIAL PRIMARY KEY,
    incident_id TEXT NOT NULL,
    step_num    INT NOT NULL,
    phase       TEXT NOT NULL,
    tool        TEXT NOT NULL,
    args        JSONB,
    result      TEXT,
    guardrail   JSONB,
    duration_ms INT DEFAULT 0,
    tokens      INT DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_traj_incident ON trajectories (incident_id, step_num);

CREATE TABLE IF NOT EXISTS corrections (
    id           TEXT PRIMARY KEY,
    incident_id  TEXT NOT NULL,
    field        TEXT NOT NULL,
    object_name  TEXT,
    old_value    JSONB,
    new_value    JSONB,
    rationale    TEXT NOT NULL,
    actor        TEXT NOT NULL,
    later_impact TEXT,
    created_at   TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_state (
    key        TEXT PRIMARY KEY,
    value      JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
);

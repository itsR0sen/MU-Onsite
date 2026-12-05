-- Phase 5: Agent Trajectory Steps Persistence

CREATE TABLE IF NOT EXISTS trajectory_steps (
    id            BIGSERIAL PRIMARY KEY,
    evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    step          INT NOT NULL,
    phase         TEXT NOT NULL,
    tool          TEXT NOT NULL,
    args          JSONB NOT NULL DEFAULT '{}'::jsonb,
    guardrail     JSONB NOT NULL,
    result        TEXT NOT NULL DEFAULT '',
    duration_ms   INT NOT NULL DEFAULT 0,
    tokens        INT NOT NULL DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trajectory_steps_eval ON trajectory_steps (evaluation_id, step ASC, id ASC);

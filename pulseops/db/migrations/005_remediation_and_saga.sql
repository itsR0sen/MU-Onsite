-- Phase 6: Durable Idempotency Keys & Executed Actions (Remediation Saga)

CREATE TABLE IF NOT EXISTS idempotency_keys (
    evaluation_id   TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    step            INT NOT NULL,
    action_id       TEXT NOT NULL,
    response_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (evaluation_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS executed_actions (
    id              TEXT PRIMARY KEY,
    evaluation_id   TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    decision_id     TEXT NOT NULL,
    step            INT NOT NULL,
    action          TEXT NOT NULL,
    target          TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    status          TEXT NOT NULL,
    saga_log        JSONB NOT NULL DEFAULT '[]'::jsonb,
    outcome         JSONB,
    message         TEXT NOT NULL DEFAULT '',
    actor           TEXT NOT NULL,
    executed_at     TIMESTAMPTZ NOT NULL,
    completed_at    TIMESTAMPTZ,
    UNIQUE (evaluation_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_executed_actions_eval ON executed_actions (evaluation_id, executed_at ASC);

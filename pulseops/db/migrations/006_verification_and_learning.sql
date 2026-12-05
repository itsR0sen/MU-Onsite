-- Phase 7: Hold-Window Verification Tracking & Post-Incident Learning Records

ALTER TABLE verifications ADD COLUMN IF NOT EXISTS hold_started_at TIMESTAMPTZ;
ALTER TABLE verifications ADD COLUMN IF NOT EXISTS hold_seconds INT NOT NULL DEFAULT 600;
ALTER TABLE verifications ADD COLUMN IF NOT EXISTS last_fresh_sample_at TIMESTAMPTZ;
ALTER TABLE verifications ADD COLUMN IF NOT EXISTS fresh_samples_ok INT NOT NULL DEFAULT 0;
ALTER TABLE verifications ADD COLUMN IF NOT EXISTS interrupted_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS learning_records (
    id            TEXT PRIMARY KEY,
    evaluation_id TEXT NOT NULL REFERENCES evaluations(id) ON DELETE CASCADE,
    record_type   TEXT NOT NULL,
    field         TEXT,
    object_name   TEXT,
    old_value     JSONB,
    new_value     JSONB,
    rationale     TEXT NOT NULL,
    pir_markdown  TEXT,
    calibration   JSONB,
    actor         TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_learning_records_eval ON learning_records (evaluation_id, created_at DESC);

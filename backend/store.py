"""SQLite persistence layer for incidents, config overrides, idempotency ledger, and decision history."""
import json
import sqlite3
from pathlib import Path
from typing import Any, Dict, List, Optional

from backend.domain.time_utils import to_bst_iso, to_utc_iso


class IncidentStore:
    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        return conn

    def _init_db(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS config_overrides (
                    key TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL,
                    updated_at_utc TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS incidents (
                    id TEXT PRIMARY KEY,
                    scenario_id TEXT,
                    service TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    status TEXT NOT NULL,
                    processing_state TEXT NOT NULL DEFAULT 'COMPLETED',
                    decision_state TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
                    recurrence_of TEXT,
                    telemetry_path_used TEXT NOT NULL DEFAULT 'primary:request_observations',
                    severity TEXT NOT NULL,
                    severity_reason TEXT NOT NULL,
                    evaluation_time_utc TEXT NOT NULL,
                    created_at_utc TEXT NOT NULL,
                    updated_at_utc TEXT NOT NULL,
                    request_summary_json TEXT NOT NULL,
                    metric_series_json TEXT NOT NULL,
                    log_lines_json TEXT NOT NULL,
                    trace_spans_json TEXT NOT NULL,
                    config_revisions_json TEXT NOT NULL,
                    context_json TEXT NOT NULL,
                    r1_json TEXT NOT NULL,
                    r2_json TEXT NOT NULL,
                    r3_json TEXT NOT NULL,
                    r4_json TEXT NOT NULL,
                    ai_analysis_json TEXT NOT NULL DEFAULT '{}',
                    approval_state TEXT NOT NULL DEFAULT 'NONE',
                    approved_by TEXT,
                    verified INTEGER NOT NULL DEFAULT 0,
                    closed INTEGER NOT NULL DEFAULT 0,
                    error_budget_consumed_pct REAL NOT NULL DEFAULT 0.0,
                    error_budget_remaining_pct REAL NOT NULL DEFAULT 100.0
                );

                CREATE TABLE IF NOT EXISTS action_executions (
                    idempotency_key TEXT PRIMARY KEY,
                    incident_id TEXT NOT NULL,
                    plan_id TEXT NOT NULL,
                    action_id TEXT NOT NULL,
                    action TEXT NOT NULL,
                    actor TEXT NOT NULL,
                    outcome_json TEXT NOT NULL,
                    executed_at_utc TEXT NOT NULL,
                    replay_count INTEGER NOT NULL DEFAULT 0
                );

                CREATE TABLE IF NOT EXISTS history_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    entity_id TEXT NOT NULL,
                    event_type TEXT NOT NULL,
                    actor TEXT NOT NULL,
                    timestamp_utc TEXT NOT NULL,
                    note TEXT NOT NULL,
                    details_json TEXT
                );

                CREATE INDEX IF NOT EXISTS idx_history_entity ON history_events(entity_id);
                """
            )
            # Safe migration for existing DBs created before Sections 7-14 columns
            existing_cols = {r["name"] for r in conn.execute("PRAGMA table_info(incidents)").fetchall()}
            migrations = [
                ("processing_state", "TEXT NOT NULL DEFAULT 'COMPLETED'"),
                ("decision_state", "TEXT NOT NULL DEFAULT 'PENDING_REVIEW'"),
                ("recurrence_of", "TEXT"),
                ("telemetry_path_used", "TEXT NOT NULL DEFAULT 'primary:request_observations'"),
                ("ai_analysis_json", "TEXT NOT NULL DEFAULT '{}'"),
            ]
            for col, ddl in migrations:
                if col not in existing_cols:
                    conn.execute(f"ALTER TABLE incidents ADD COLUMN {col} {ddl}")

    def next_incident_id(self) -> str:
        with self._connect() as conn:
            row = conn.execute("SELECT COUNT(*) AS cnt FROM incidents").fetchone()
            n = int(row["cnt"]) + 1
            return f"INC-{n:03d}"

    def find_latest_resolved_for_scenario(self, scenario_id: str, service: str) -> Optional[str]:
        """Section 8: Link a new incident as a recurrence if the same failure was previously closed."""
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT id FROM incidents
                WHERE scenario_id = ? AND service = ? AND status = 'RESOLVED'
                ORDER BY created_at_utc DESC LIMIT 1
                """,
                (scenario_id, service),
            ).fetchone()
            return str(row["id"]) if row else None

    def get_config_override(self, key: str) -> Optional[Any]:
        with self._connect() as conn:
            row = conn.execute("SELECT value_json FROM config_overrides WHERE key = ?", (key,)).fetchone()
            return json.loads(row["value_json"]) if row else None

    def set_config_override(self, key: str, value: Any) -> None:
        now_utc = to_utc_iso()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO config_overrides (key, value_json, updated_at_utc)
                VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_utc = excluded.updated_at_utc
                """,
                (key, json.dumps(value), now_utc),
            )

    def clear_config_overrides(self) -> None:
        with self._connect() as conn:
            conn.execute("DELETE FROM config_overrides")

    def save_incident(self, inc: Dict[str, Any]) -> None:
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO incidents (
                    id, scenario_id, service, summary, status,
                    processing_state, decision_state, recurrence_of, telemetry_path_used,
                    severity, severity_reason,
                    evaluation_time_utc, created_at_utc, updated_at_utc,
                    request_summary_json, metric_series_json, log_lines_json,
                    trace_spans_json, config_revisions_json, context_json,
                    r1_json, r2_json, r3_json, r4_json, ai_analysis_json,
                    approval_state, approved_by, verified, closed,
                    error_budget_consumed_pct, error_budget_remaining_pct
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    status = excluded.status,
                    processing_state = excluded.processing_state,
                    decision_state = excluded.decision_state,
                    recurrence_of = excluded.recurrence_of,
                    telemetry_path_used = excluded.telemetry_path_used,
                    severity = excluded.severity,
                    severity_reason = excluded.severity_reason,
                    updated_at_utc = excluded.updated_at_utc,
                    r1_json = excluded.r1_json,
                    r2_json = excluded.r2_json,
                    r3_json = excluded.r3_json,
                    r4_json = excluded.r4_json,
                    ai_analysis_json = excluded.ai_analysis_json,
                    approval_state = excluded.approval_state,
                    approved_by = excluded.approved_by,
                    verified = excluded.verified,
                    closed = excluded.closed,
                    error_budget_consumed_pct = excluded.error_budget_consumed_pct,
                    error_budget_remaining_pct = excluded.error_budget_remaining_pct
                """,
                (
                    inc["id"],
                    inc.get("scenario_id"),
                    inc["service"],
                    inc["summary"],
                    inc["status"],
                    inc.get("processing_state", "COMPLETED"),
                    inc.get("decision_state", "PENDING_REVIEW"),
                    inc.get("recurrence_of"),
                    inc.get("telemetry_path_used", "primary:request_observations"),
                    inc["severity"],
                    inc["severity_reason"],
                    inc["evaluation_time_utc"],
                    inc["created_at_utc"],
                    inc["updated_at_utc"],
                    json.dumps(inc["request_summary"]),
                    json.dumps(inc["metric_series"]),
                    json.dumps(inc["log_lines"]),
                    json.dumps(inc["trace_spans"]),
                    json.dumps(inc["config_revisions"]),
                    json.dumps(inc["context"]),
                    json.dumps(inc["r1"]),
                    json.dumps(inc["r2"]),
                    json.dumps(inc["r3"]),
                    json.dumps(inc["r4"]),
                    json.dumps(inc.get("ai_analysis", {})),
                    inc.get("approval_state", "NONE"),
                    inc.get("approved_by"),
                    1 if inc.get("verified") else 0,
                    1 if inc.get("closed") else 0,
                    float(inc.get("error_budget_consumed_pct", 0.0)),
                    float(inc.get("error_budget_remaining_pct", 100.0)),
                ),
            )

    def _row_to_incident(self, row: sqlite3.Row) -> Dict[str, Any]:
        return {
            "id": row["id"],
            "scenario_id": row["scenario_id"],
            "service": row["service"],
            "summary": row["summary"],
            "status": row["status"],
            "processing_state": row["processing_state"],
            "decision_state": row["decision_state"],
            "recurrence_of": row["recurrence_of"],
            "telemetry_path_used": row["telemetry_path_used"],
            "severity": row["severity"],
            "severity_reason": row["severity_reason"],
            "evaluation_time_utc": row["evaluation_time_utc"],
            "evaluation_time_bst": to_bst_iso(row["evaluation_time_utc"]),
            "created_at_utc": row["created_at_utc"],
            "created_at_bst": to_bst_iso(row["created_at_utc"]),
            "updated_at_utc": row["updated_at_utc"],
            "updated_at_bst": to_bst_iso(row["updated_at_utc"]),
            "request_summary": json.loads(row["request_summary_json"]),
            "metric_series": json.loads(row["metric_series_json"]),
            "log_lines": json.loads(row["log_lines_json"]),
            "trace_spans": json.loads(row["trace_spans_json"]),
            "config_revisions": json.loads(row["config_revisions_json"]),
            "context": json.loads(row["context_json"]),
            "r1": json.loads(row["r1_json"]),
            "r2": json.loads(row["r2_json"]),
            "r3": json.loads(row["r3_json"]),
            "r4": json.loads(row["r4_json"]),
            "ai_analysis": json.loads(row["ai_analysis_json"]) if row["ai_analysis_json"] else {},
            "approval_state": row["approval_state"],
            "approved_by": row["approved_by"],
            "verified": bool(row["verified"]),
            "closed": bool(row["closed"]),
            "error_budget_consumed_pct": row["error_budget_consumed_pct"],
            "error_budget_remaining_pct": row["error_budget_remaining_pct"],
        }

    def get_incident(self, incident_id: str) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM incidents WHERE id = ?", (incident_id,)).fetchone()
            return self._row_to_incident(row) if row else None

    def list_incidents(
        self,
        severity: Optional[str] = None,
        status: Optional[str] = None,
        service: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        clauses = []
        params: List[Any] = []
        if severity:
            clauses.append("severity = ?")
            params.append(severity)
        if status:
            clauses.append("status = ?")
            params.append(status)
        if service:
            clauses.append("service = ?")
            params.append(service)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with self._connect() as conn:
            rows = conn.execute(f"SELECT * FROM incidents {where} ORDER BY created_at_utc DESC", params).fetchall()
            return [self._row_to_incident(r) for r in rows]

    def record_history(
        self,
        entity_id: str,
        event_type: str,
        actor: str,
        note: str,
        details: Optional[Dict[str, Any]] = None,
        timestamp_iso: Optional[str] = None,
    ) -> Dict[str, Any]:
        ts_utc = to_utc_iso(timestamp_iso)
        with self._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO history_events (entity_id, event_type, actor, timestamp_utc, note, details_json)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (entity_id, event_type, actor, ts_utc, note, json.dumps(details) if details else None),
            )
            ev_id = cur.lastrowid
        return {
            "id": ev_id,
            "entity_id": entity_id,
            "event_type": event_type,
            "actor": actor,
            "timestamp_utc": ts_utc,
            "timestamp_bst": to_bst_iso(ts_utc),
            "note": note,
            "details": details,
        }

    def get_history(self, entity_id: str) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM history_events WHERE entity_id = ? ORDER BY id ASC",
                (entity_id,),
            ).fetchall()
            return [
                {
                    "id": r["id"],
                    "entity_id": r["entity_id"],
                    "event_type": r["event_type"],
                    "actor": r["actor"],
                    "timestamp_utc": r["timestamp_utc"],
                    "timestamp_bst": to_bst_iso(r["timestamp_utc"]),
                    "note": r["note"],
                    "details": json.loads(r["details_json"]) if r["details_json"] else None,
                }
                for r in rows
            ]

    def get_execution_by_key(self, idempotency_key: str) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM action_executions WHERE idempotency_key = ?",
                (idempotency_key,),
            ).fetchone()
            if not row:
                return None
            return {
                "idempotency_key": row["idempotency_key"],
                "incident_id": row["incident_id"],
                "plan_id": row["plan_id"],
                "action_id": row["action_id"],
                "action": row["action"],
                "actor": row["actor"],
                "outcome": json.loads(row["outcome_json"]),
                "executed_at_utc": row["executed_at_utc"],
                "executed_at_bst": to_bst_iso(row["executed_at_utc"]),
                "replay_count": row["replay_count"],
            }

    def record_execution(
        self,
        idempotency_key: str,
        incident_id: str,
        plan_id: str,
        action_id: str,
        action: str,
        actor: str,
        outcome: Dict[str, Any],
    ) -> Dict[str, Any]:
        ts_utc = to_utc_iso()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO action_executions (
                    idempotency_key, incident_id, plan_id, action_id, action, actor, outcome_json, executed_at_utc, replay_count
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
                """,
                (idempotency_key, incident_id, plan_id, action_id, action, actor, json.dumps(outcome), ts_utc),
            )
        return {
            "idempotency_key": idempotency_key,
            "incident_id": incident_id,
            "plan_id": plan_id,
            "action_id": action_id,
            "action": action,
            "actor": actor,
            "outcome": outcome,
            "executed_at_utc": ts_utc,
            "executed_at_bst": to_bst_iso(ts_utc),
            "replay_count": 0,
        }

    def increment_replay_count(self, idempotency_key: str) -> int:
        with self._connect() as conn:
            conn.execute(
                "UPDATE action_executions SET replay_count = replay_count + 1 WHERE idempotency_key = ?",
                (idempotency_key,),
            )
            row = conn.execute(
                "SELECT replay_count FROM action_executions WHERE idempotency_key = ?",
                (idempotency_key,),
            ).fetchone()
            return int(row["replay_count"]) if row else 1

    def list_executions_for_incident(self, incident_id: str) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM action_executions WHERE incident_id = ? ORDER BY executed_at_utc ASC",
                (incident_id,),
            ).fetchall()
            return [
                {
                    "idempotency_key": r["idempotency_key"],
                    "incident_id": r["incident_id"],
                    "plan_id": r["plan_id"],
                    "action_id": r["action_id"],
                    "action": r["action"],
                    "actor": r["actor"],
                    "outcome": json.loads(r["outcome_json"]),
                    "executed_at_utc": r["executed_at_utc"],
                    "executed_at_bst": to_bst_iso(r["executed_at_utc"]),
                    "replay_count": r["replay_count"],
                }
                for r in rows
            ]

    def reset_all(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                DELETE FROM incidents;
                DELETE FROM action_executions;
                DELETE FROM history_events;
                DELETE FROM config_overrides;
                """
            )

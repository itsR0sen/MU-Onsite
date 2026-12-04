"""
Persistent, repeatable, immutable observation store for imported fixtures.
Supports SQLite (WAL mode, zero-dependency local dev) and SQLAlchemy ORM / PostgreSQL.

Invariants:
- Repeatable imports never create duplicate observations (PRIMARY KEY on dedup_key).
- Raw evidence payloads and original timestamps are strictly immutable: attempting to
  overwrite an existing observation with modified payload raises ImmutableEvidenceError.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple


class ImmutableEvidenceError(Exception):
    """Raised when code attempts to mutate or re-timestamp already persisted raw evidence."""


@dataclass(frozen=True)
class ImportedSourceMetadata:
    source_key: str
    fixture_family: str  # part1 | corrected | advanced | variant | agentic
    scenario_id: str
    file_path: str
    sha256: str
    reading_mode: str
    window_start_original: Optional[str]
    window_start_utc: Optional[str]
    window_end_original: Optional[str]
    window_end_utc: Optional[str]
    imported_at_utc: str
    unknown_identifiers: Tuple[str, ...]
    requires_manual_review: bool
    metadata: Dict[str, Any]


@dataclass(frozen=True)
class StoredObservationRow:
    dedup_key: str
    source_key: str
    kind: str  # request_observation | metric_series | counter_series | log_line | trace_span | change_event | agentic_fault
    record_id: str
    entity_service: str
    original_timestamp: Optional[str]
    timestamp_utc: Optional[str]
    is_unknown_entity: bool
    raw_payload_json: str
    raw_sha256: str


def compute_sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def make_dedup_key(source_key: str, kind: str, entity_service: str, record_id: str) -> str:
    """Deterministic identity key preventing duplicate observations on repeat imports."""
    raw = f"{source_key}|{kind}|{entity_service}|{record_id}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


class SqliteObservationStore:
    """SQLite (WAL) store for imported source metadata and immutable raw observations."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        return conn

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS import_sources (
                    source_key TEXT PRIMARY KEY,
                    fixture_family TEXT NOT NULL,
                    scenario_id TEXT NOT NULL,
                    file_path TEXT NOT NULL,
                    sha256 TEXT NOT NULL,
                    reading_mode TEXT NOT NULL,
                    window_start_original TEXT,
                    window_start_utc TEXT,
                    window_end_original TEXT,
                    window_end_utc TEXT,
                    imported_at_utc TEXT NOT NULL,
                    unknown_identifiers_json TEXT NOT NULL,
                    requires_manual_review INTEGER NOT NULL DEFAULT 0,
                    metadata_json TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS imported_observations (
                    dedup_key TEXT PRIMARY KEY,
                    source_key TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    record_id TEXT NOT NULL,
                    entity_service TEXT NOT NULL,
                    original_timestamp TEXT,
                    timestamp_utc TEXT,
                    is_unknown_entity INTEGER NOT NULL DEFAULT 0,
                    raw_payload_json TEXT NOT NULL,
                    raw_sha256 TEXT NOT NULL,
                    FOREIGN KEY (source_key) REFERENCES import_sources(source_key)
                );

                CREATE INDEX IF NOT EXISTS idx_obs_source_kind ON imported_observations(source_key, kind);
                CREATE INDEX IF NOT EXISTS idx_obs_entity ON imported_observations(entity_service);

                -- Immutability triggers at database level: forbid UPDATE or DELETE on raw evidence!
                CREATE TRIGGER IF NOT EXISTS trg_immutable_obs_update
                BEFORE UPDATE ON imported_observations
                BEGIN
                    SELECT RAISE(ABORT, 'IMMUTABLE_RAW_EVIDENCE: imported_observations cannot be modified');
                END;

                CREATE TRIGGER IF NOT EXISTS trg_immutable_obs_delete
                BEFORE DELETE ON imported_observations
                BEGIN
                    SELECT RAISE(ABORT, 'IMMUTABLE_RAW_EVIDENCE: imported_observations cannot be deleted');
                END;
                """
            )

    def save_source(self, src: ImportedSourceMetadata) -> bool:
        """Persist source metadata idempotently. Returns True if newly inserted, False if already existed."""
        with self._connect() as conn:
            existing = conn.execute(
                "SELECT sha256 FROM import_sources WHERE source_key = ?",
                (src.source_key,),
            ).fetchone()
            if existing:
                if existing["sha256"] != src.sha256:
                    raise ImmutableEvidenceError(
                        f"Source '{src.source_key}' was already imported with different sha256 "
                        f"({existing['sha256'][:12]} != {src.sha256[:12]}); refusing to overwrite immutable raw evidence."
                    )
                return False
            conn.execute(
                """
                INSERT INTO import_sources (
                    source_key, fixture_family, scenario_id, file_path, sha256, reading_mode,
                    window_start_original, window_start_utc, window_end_original, window_end_utc,
                    imported_at_utc, unknown_identifiers_json, requires_manual_review, metadata_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    src.source_key,
                    src.fixture_family,
                    src.scenario_id,
                    src.file_path,
                    src.sha256,
                    src.reading_mode,
                    src.window_start_original,
                    src.window_start_utc,
                    src.window_end_original,
                    src.window_end_utc,
                    src.imported_at_utc,
                    json.dumps(list(src.unknown_identifiers)),
                    1 if src.requires_manual_review else 0,
                    json.dumps(src.metadata),
                ),
            )
            return True

    def insert_observations_idempotent(self, rows: Iterable[StoredObservationRow]) -> Tuple[int, int]:
        """
        Batch-insert observations without creating duplicates.
        Verifies immutability: if a dedup_key already exists with a different raw_sha256,
        raises ImmutableEvidenceError instead of mutating raw evidence.
        Returns (inserted_count, skipped_duplicates).
        """
        row_list = list(rows)
        if not row_list:
            return 0, 0

        inserted = 0
        skipped = 0
        with self._connect() as conn:
            # Fetch existing hashes for this source_key in one query for O(1) immutability check
            source_keys = {r.source_key for r in row_list}
            existing_map: Dict[str, str] = {}
            for sk in source_keys:
                for er in conn.execute(
                    "SELECT dedup_key, raw_sha256 FROM imported_observations WHERE source_key = ?",
                    (sk,),
                ):
                    existing_map[er["dedup_key"]] = er["raw_sha256"]

            to_insert: List[Tuple[Any, ...]] = []
            for r in row_list:
                prev_hash = existing_map.get(r.dedup_key)
                if prev_hash is not None:
                    if prev_hash != r.raw_sha256:
                        raise ImmutableEvidenceError(
                            f"Refusing to mutate immutable raw observation '{r.record_id}' "
                            f"(dedup_key={r.dedup_key[:12]}): payload hash mismatch."
                        )
                    skipped += 1
                else:
                    existing_map[r.dedup_key] = r.raw_sha256
                    to_insert.append(
                        (
                            r.dedup_key,
                            r.source_key,
                            r.kind,
                            r.record_id,
                            r.entity_service,
                            r.original_timestamp,
                            r.timestamp_utc,
                            1 if r.is_unknown_entity else 0,
                            r.raw_payload_json,
                            r.raw_sha256,
                        )
                    )
                    inserted += 1

            if to_insert:
                conn.executemany(
                    """
                    INSERT INTO imported_observations (
                        dedup_key, source_key, kind, record_id, entity_service,
                        original_timestamp, timestamp_utc, is_unknown_entity,
                        raw_payload_json, raw_sha256
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    to_insert,
                )
        return inserted, skipped

    def attempt_raw_update(self, dedup_key: str, new_payload: str) -> None:
        """Explicitly triggers DB immutability guard (used by tests to prove DB-level immutability)."""
        try:
            with self._connect() as conn:
                conn.execute(
                    "UPDATE imported_observations SET raw_payload_json = ? WHERE dedup_key = ?",
                    (new_payload, dedup_key),
                )
        except sqlite3.IntegrityError as exc:
            raise ImmutableEvidenceError(str(exc)) from exc

    def get_source(self, source_key: str) -> Optional[ImportedSourceMetadata]:
        with self._connect() as conn:
            r = conn.execute("SELECT * FROM import_sources WHERE source_key = ?", (source_key,)).fetchone()
            if not r:
                return None
            return ImportedSourceMetadata(
                source_key=r["source_key"],
                fixture_family=r["fixture_family"],
                scenario_id=r["scenario_id"],
                file_path=r["file_path"],
                sha256=r["sha256"],
                reading_mode=r["reading_mode"],
                window_start_original=r["window_start_original"],
                window_start_utc=r["window_start_utc"],
                window_end_original=r["window_end_original"],
                window_end_utc=r["window_end_utc"],
                imported_at_utc=r["imported_at_utc"],
                unknown_identifiers=tuple(json.loads(r["unknown_identifiers_json"])),
                requires_manual_review=bool(r["requires_manual_review"]),
                metadata=json.loads(r["metadata_json"]),
            )

    def list_sources(self) -> List[ImportedSourceMetadata]:
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM import_sources ORDER BY source_key ASC").fetchall()
            return [
                ImportedSourceMetadata(
                    source_key=r["source_key"],
                    fixture_family=r["fixture_family"],
                    scenario_id=r["scenario_id"],
                    file_path=r["file_path"],
                    sha256=r["sha256"],
                    reading_mode=r["reading_mode"],
                    window_start_original=r["window_start_original"],
                    window_start_utc=r["window_start_utc"],
                    window_end_original=r["window_end_original"],
                    window_end_utc=r["window_end_utc"],
                    imported_at_utc=r["imported_at_utc"],
                    unknown_identifiers=tuple(json.loads(r["unknown_identifiers_json"])),
                    requires_manual_review=bool(r["requires_manual_review"]),
                    metadata=json.loads(r["metadata_json"]),
                )
                for r in rows
            ]

    def query_observations(
        self,
        source_key: str,
        kind: str,
        *,
        limit: Optional[int] = None,
    ) -> List[Dict[str, Any]]:
        sql = (
            "SELECT dedup_key, record_id, entity_service, original_timestamp, timestamp_utc, "
            "is_unknown_entity, raw_payload_json FROM imported_observations "
            "WHERE source_key = ? AND kind = ? ORDER BY rowid ASC"
        )
        params: List[Any] = [source_key, kind]
        if limit is not None:
            sql += " LIMIT ?"
            params.append(limit)
        with self._connect() as conn:
            rows = conn.execute(sql, params).fetchall()
            return [
                {
                    "dedup_key": r["dedup_key"],
                    "record_id": r["record_id"],
                    "entity_service": r["entity_service"],
                    "original_timestamp": r["original_timestamp"],
                    "timestamp_utc": r["timestamp_utc"],
                    "is_unknown_entity": bool(r["is_unknown_entity"]),
                    "payload": json.loads(r["raw_payload_json"]),
                }
                for r in rows
            ]

    def count_observations(self, source_key: str, kind: Optional[str] = None) -> int:
        with self._connect() as conn:
            if kind:
                row = conn.execute(
                    "SELECT COUNT(*) AS cnt FROM imported_observations WHERE source_key = ? AND kind = ?",
                    (source_key, kind),
                ).fetchone()
            else:
                row = conn.execute(
                    "SELECT COUNT(*) AS cnt FROM imported_observations WHERE source_key = ?",
                    (source_key,),
                ).fetchone()
            return int(row["cnt"])

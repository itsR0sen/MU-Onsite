"""
SQLAlchemy 2.0 ORM Models + PostgreSQL AuditStore Adapter (Event Sourcing + CQRS + Outbox + Idempotency).
Also provides SqliteAuditStore (shared WAL SQLite across processes) and InMemoryAuditStore.
"""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from chabagan.domain.models import DomainEvent

try:
    from sqlalchemy import DateTime, Integer, String, Text, create_engine, select, text
    from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

    HAS_SQLALCHEMY = True
except ImportError:
    HAS_SQLALCHEMY = False


if HAS_SQLALCHEMY:

    class Base(DeclarativeBase):
        pass

    class EventStreamORM(Base):
        __tablename__ = "event_stream"

        id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
        entity_id: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
        event_type: Mapped[str] = mapped_column(String(64), nullable=False)
        actor: Mapped[str] = mapped_column(String(128), nullable=False)
        timestamp_utc: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
        note: Mapped[str] = mapped_column(Text, nullable=False)
        details_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")

    class IncidentProjectionORM(Base):
        __tablename__ = "incident_projections"

        id: Mapped[str] = mapped_column(String(64), primary_key=True)
        scenario_id: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
        service: Mapped[str] = mapped_column(String(128), index=True, nullable=False)
        status: Mapped[str] = mapped_column(String(32), index=True, nullable=False)
        severity: Mapped[str] = mapped_column(String(32), index=True, nullable=False)
        payload_json: Mapped[str] = mapped_column(Text, nullable=False)
        updated_at_utc: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)

    class IdempotencyLedgerORM(Base):
        __tablename__ = "idempotency_ledger"

        idempotency_key: Mapped[str] = mapped_column(String(192), primary_key=True)
        incident_id: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
        action_id: Mapped[str] = mapped_column(String(64), nullable=False)
        actor: Mapped[str] = mapped_column(String(128), nullable=False)
        result_json: Mapped[str] = mapped_column(Text, nullable=False)
        created_at_utc: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)

    class OutboxMessageORM(Base):
        __tablename__ = "transactional_outbox"

        id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
        aggregate_id: Mapped[str] = mapped_column(String(64), index=True, nullable=False)
        topic: Mapped[str] = mapped_column(String(128), nullable=False)
        payload_json: Mapped[str] = mapped_column(Text, nullable=False)
        status: Mapped[str] = mapped_column(String(32), default="PENDING", nullable=False)
        created_at_utc: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)

    class SqlAlchemyAuditStore:
        """PostgreSQL/SQLAlchemy implementation of the AuditStore driven port."""

        def __init__(self, database_url: str) -> None:
            self.engine = create_engine(database_url, pool_pre_ping=True)
            self.SessionLocal = sessionmaker(bind=self.engine, expire_on_commit=False)

        def create_tables(self) -> None:
            Base.metadata.create_all(self.engine)

        def ping(self) -> bool:
            try:
                with self.engine.connect() as conn:
                    conn.execute(text("SELECT 1"))
                return True
            except Exception:
                return False

        def append_event(self, event: DomainEvent) -> int:
            with self.SessionLocal() as session:
                row = EventStreamORM(
                    entity_id=event.entity_id,
                    event_type=event.event_type,
                    actor=event.actor,
                    timestamp_utc=event.timestamp_utc,
                    note=event.note,
                    details_json=json.dumps(event.details),
                )
                session.add(row)
                session.commit()
                return int(row.id)

        def list_events(self, entity_id: str) -> List[DomainEvent]:
            with self.SessionLocal() as session:
                rows = session.scalars(
                    select(EventStreamORM).where(EventStreamORM.entity_id == entity_id).order_by(EventStreamORM.id.asc())
                ).all()
                return [
                    DomainEvent(
                        entity_id=r.entity_id,
                        event_type=r.event_type,
                        actor=r.actor,
                        timestamp_utc=r.timestamp_utc.replace(tzinfo=timezone.utc) if r.timestamp_utc.tzinfo is None else r.timestamp_utc,
                        note=r.note,
                        details=json.loads(r.details_json),
                    )
                    for r in rows
                ]

        def save_incident_projection(self, incident: Dict[str, Any]) -> None:
            now = datetime.now(timezone.utc)
            with self.SessionLocal() as session:
                existing = session.get(IncidentProjectionORM, incident["id"])
                if existing:
                    existing.status = incident["status"]
                    existing.severity = incident["severity"]
                    existing.payload_json = json.dumps(incident)
                    existing.updated_at_utc = now
                else:
                    session.add(
                        IncidentProjectionORM(
                            id=incident["id"],
                            scenario_id=incident.get("scenario_id"),
                            service=incident["service"],
                            status=incident["status"],
                            severity=incident["severity"],
                            payload_json=json.dumps(incident),
                            updated_at_utc=now,
                        )
                    )
                session.commit()

        def get_incident_projection(self, incident_id: str) -> Optional[Dict[str, Any]]:
            with self.SessionLocal() as session:
                row = session.get(IncidentProjectionORM, incident_id)
                return json.loads(row.payload_json) if row else None

        def list_incident_projections(
            self,
            *,
            severity: Optional[str] = None,
            status: Optional[str] = None,
            service: Optional[str] = None,
        ) -> List[Dict[str, Any]]:
            with self.SessionLocal() as session:
                stmt = select(IncidentProjectionORM)
                if severity:
                    stmt = stmt.where(IncidentProjectionORM.severity == severity)
                if status:
                    stmt = stmt.where(IncidentProjectionORM.status == status)
                if service:
                    stmt = stmt.where(IncidentProjectionORM.service == service)
                stmt = stmt.order_by(IncidentProjectionORM.updated_at_utc.desc())
                return [json.loads(r.payload_json) for r in session.scalars(stmt).all()]

        def get_idempotent_result(self, idempotency_key: str) -> Optional[Dict[str, Any]]:
            with self.SessionLocal() as session:
                row = session.get(IdempotencyLedgerORM, idempotency_key)
                return json.loads(row.result_json) if row else None

        def record_idempotent_result(
            self,
            idempotency_key: str,
            incident_id: str,
            action_id: str,
            actor: str,
            result: Dict[str, Any],
        ) -> Dict[str, Any]:
            with self.SessionLocal() as session:
                session.add(
                    IdempotencyLedgerORM(
                        idempotency_key=idempotency_key,
                        incident_id=incident_id,
                        action_id=action_id,
                        actor=actor,
                        result_json=json.dumps(result),
                        created_at_utc=datetime.now(timezone.utc),
                    )
                )
                session.commit()
            return result

        def enqueue_outbox(self, aggregate_id: str, topic: str, payload: Dict[str, Any]) -> int:
            with self.SessionLocal() as session:
                row = OutboxMessageORM(
                    aggregate_id=aggregate_id,
                    topic=topic,
                    payload_json=json.dumps(payload),
                    status="PENDING",
                    created_at_utc=datetime.now(timezone.utc),
                )
                session.add(row)
                session.commit()
                return int(row.id)

        def list_outbox(
            self,
            *,
            aggregate_id: Optional[str] = None,
            status: Optional[str] = None,
        ) -> List[Dict[str, Any]]:
            with self.SessionLocal() as session:
                stmt = select(OutboxMessageORM)
                if aggregate_id:
                    stmt = stmt.where(OutboxMessageORM.aggregate_id == aggregate_id)
                if status:
                    stmt = stmt.where(OutboxMessageORM.status == status)
                stmt = stmt.order_by(OutboxMessageORM.id.asc())
                return [
                    {
                        "id": int(r.id),
                        "aggregate_id": r.aggregate_id,
                        "topic": r.topic,
                        "payload": json.loads(r.payload_json),
                        "status": r.status,
                        "created_at_utc": r.created_at_utc.isoformat(),
                    }
                    for r in session.scalars(stmt).all()
                ]

        def mark_outbox_dispatched(self, outbox_id: int) -> None:
            with self.SessionLocal() as session:
                row = session.get(OutboxMessageORM, outbox_id)
                if row:
                    row.status = "DISPATCHED"
                    session.commit()

        def commit_action_transaction(
            self,
            *,
            incident: Dict[str, Any],
            idempotency_key: str,
            action_id: str,
            actor: str,
            action_result: Dict[str, Any],
            event: DomainEvent,
            outbox_topic: str,
            outbox_payload: Dict[str, Any],
        ) -> Dict[str, Any]:
            now = datetime.now(timezone.utc)
            with self.SessionLocal.begin() as session:
                prior = session.get(IdempotencyLedgerORM, idempotency_key)
                if prior is not None:
                    return {"replayed": True, "result": json.loads(prior.result_json)}
                session.add(
                    IdempotencyLedgerORM(
                        idempotency_key=idempotency_key,
                        incident_id=incident["id"],
                        action_id=action_id,
                        actor=actor,
                        result_json=json.dumps(action_result),
                        created_at_utc=now,
                    )
                )
                existing = session.get(IncidentProjectionORM, incident["id"])
                if existing:
                    existing.status = incident["status"]
                    existing.severity = incident["severity"]
                    existing.payload_json = json.dumps(incident)
                    existing.updated_at_utc = now
                else:
                    session.add(
                        IncidentProjectionORM(
                            id=incident["id"],
                            scenario_id=incident.get("scenario_id"),
                            service=incident["service"],
                            status=incident["status"],
                            severity=incident["severity"],
                            payload_json=json.dumps(incident),
                            updated_at_utc=now,
                        )
                    )
                session.add(
                    EventStreamORM(
                        entity_id=event.entity_id,
                        event_type=event.event_type,
                        actor=event.actor,
                        timestamp_utc=event.timestamp_utc,
                        note=event.note,
                        details_json=json.dumps(event.details),
                    )
                )
                outbox_row = OutboxMessageORM(
                    aggregate_id=incident["id"],
                    topic=outbox_topic,
                    payload_json=json.dumps(outbox_payload),
                    status="PENDING",
                    created_at_utc=now,
                )
                session.add(outbox_row)
                session.flush()
                return {"replayed": False, "result": action_result, "outbox_id": int(outbox_row.id)}


class SqliteAuditStore:
    """Zero-dependency shared SQLite (WAL) AuditStore with atomic action transactions & outbox."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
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
                CREATE TABLE IF NOT EXISTS event_stream (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    entity_id TEXT NOT NULL,
                    event_type TEXT NOT NULL,
                    actor TEXT NOT NULL,
                    timestamp_utc TEXT NOT NULL,
                    note TEXT NOT NULL,
                    details_json TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS incident_projections (
                    id TEXT PRIMARY KEY,
                    scenario_id TEXT,
                    service TEXT NOT NULL,
                    status TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    updated_at_utc TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS idempotency_ledger (
                    idempotency_key TEXT PRIMARY KEY,
                    incident_id TEXT NOT NULL,
                    action_id TEXT NOT NULL,
                    actor TEXT NOT NULL,
                    result_json TEXT NOT NULL,
                    created_at_utc TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS transactional_outbox (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    aggregate_id TEXT NOT NULL,
                    topic TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'PENDING',
                    created_at_utc TEXT NOT NULL
                );
                """
            )

    def append_event(self, event: DomainEvent) -> int:
        with self._connect() as conn:
            cur = conn.execute(
                "INSERT INTO event_stream(entity_id, event_type, actor, timestamp_utc, note, details_json) VALUES (?, ?, ?, ?, ?, ?)",
                (event.entity_id, event.event_type, event.actor, event.timestamp_utc.isoformat(), event.note, json.dumps(event.details)),
            )
            return int(cur.lastrowid)

    def list_events(self, entity_id: str) -> List[DomainEvent]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM event_stream WHERE entity_id = ? ORDER BY id ASC",
                (entity_id,),
            ).fetchall()
            return [
                DomainEvent(
                    entity_id=r["entity_id"],
                    event_type=r["event_type"],
                    actor=r["actor"],
                    timestamp_utc=datetime.fromisoformat(r["timestamp_utc"]),
                    note=r["note"],
                    details=json.loads(r["details_json"]),
                )
                for r in rows
            ]

    def save_incident_projection(self, incident: Dict[str, Any]) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO incident_projections(id, scenario_id, service, status, severity, payload_json, updated_at_utc)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    status = excluded.status,
                    severity = excluded.severity,
                    payload_json = excluded.payload_json,
                    updated_at_utc = excluded.updated_at_utc
                """,
                (incident["id"], incident.get("scenario_id"), incident["service"], incident["status"], incident["severity"], json.dumps(incident), now),
            )

    def get_incident_projection(self, incident_id: str) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute("SELECT payload_json FROM incident_projections WHERE id = ?", (incident_id,)).fetchone()
            return json.loads(row["payload_json"]) if row else None

    def list_incident_projections(
        self,
        *,
        severity: Optional[str] = None,
        status: Optional[str] = None,
        service: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        clauses: List[str] = []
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
            rows = conn.execute(f"SELECT payload_json FROM incident_projections {where} ORDER BY updated_at_utc DESC", params).fetchall()
            return [json.loads(r["payload_json"]) for r in rows]

    def get_idempotent_result(self, idempotency_key: str) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute("SELECT result_json FROM idempotency_ledger WHERE idempotency_key = ?", (idempotency_key,)).fetchone()
            return json.loads(row["result_json"]) if row else None

    def record_idempotent_result(
        self,
        idempotency_key: str,
        incident_id: str,
        action_id: str,
        actor: str,
        result: Dict[str, Any],
    ) -> Dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        with self._connect() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO idempotency_ledger(idempotency_key, incident_id, action_id, actor, result_json, created_at_utc) VALUES (?, ?, ?, ?, ?, ?)",
                (idempotency_key, incident_id, action_id, actor, json.dumps(result), now),
            )
        return result

    def enqueue_outbox(self, aggregate_id: str, topic: str, payload: Dict[str, Any]) -> int:
        now = datetime.now(timezone.utc).isoformat()
        with self._connect() as conn:
            cur = conn.execute(
                "INSERT INTO transactional_outbox(aggregate_id, topic, payload_json, status, created_at_utc) VALUES (?, ?, ?, 'PENDING', ?)",
                (aggregate_id, topic, json.dumps(payload), now),
            )
            return int(cur.lastrowid)

    def list_outbox(
        self,
        *,
        aggregate_id: Optional[str] = None,
        status: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        clauses: List[str] = []
        params: List[Any] = []
        if aggregate_id:
            clauses.append("aggregate_id = ?")
            params.append(aggregate_id)
        if status:
            clauses.append("status = ?")
            params.append(status)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with self._connect() as conn:
            rows = conn.execute(f"SELECT * FROM transactional_outbox {where} ORDER BY id ASC", params).fetchall()
            return [
                {
                    "id": int(r["id"]),
                    "aggregate_id": r["aggregate_id"],
                    "topic": r["topic"],
                    "payload": json.loads(r["payload_json"]),
                    "status": r["status"],
                    "created_at_utc": r["created_at_utc"],
                }
                for r in rows
            ]

    def mark_outbox_dispatched(self, outbox_id: int) -> None:
        with self._connect() as conn:
            conn.execute("UPDATE transactional_outbox SET status = 'DISPATCHED' WHERE id = ?", (outbox_id,))

    def commit_action_transaction(
        self,
        *,
        incident: Dict[str, Any],
        idempotency_key: str,
        action_id: str,
        actor: str,
        action_result: Dict[str, Any],
        event: DomainEvent,
        outbox_topic: str,
        outbox_payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Single atomic SQLite IMMEDIATE transaction across idempotency, state, event history, and outbox."""
        now = datetime.now(timezone.utc).isoformat()
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE;")
            existing_key = conn.execute(
                "SELECT result_json FROM idempotency_ledger WHERE idempotency_key = ?",
                (idempotency_key,),
            ).fetchone()
            if existing_key is not None:
                conn.execute("ROLLBACK;")
                return {"replayed": True, "result": json.loads(existing_key["result_json"])}
            conn.execute(
                "INSERT INTO idempotency_ledger(idempotency_key, incident_id, action_id, actor, result_json, created_at_utc) VALUES (?, ?, ?, ?, ?, ?)",
                (idempotency_key, incident["id"], action_id, actor, json.dumps(action_result), now),
            )
            conn.execute(
                """
                INSERT INTO incident_projections(id, scenario_id, service, status, severity, payload_json, updated_at_utc)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    status = excluded.status,
                    severity = excluded.severity,
                    payload_json = excluded.payload_json,
                    updated_at_utc = excluded.updated_at_utc
                """,
                (incident["id"], incident.get("scenario_id"), incident["service"], incident["status"], incident["severity"], json.dumps(incident), now),
            )
            conn.execute(
                "INSERT INTO event_stream(entity_id, event_type, actor, timestamp_utc, note, details_json) VALUES (?, ?, ?, ?, ?, ?)",
                (event.entity_id, event.event_type, event.actor, event.timestamp_utc.isoformat(), event.note, json.dumps(event.details)),
            )
            cur = conn.execute(
                "INSERT INTO transactional_outbox(aggregate_id, topic, payload_json, status, created_at_utc) VALUES (?, ?, ?, 'PENDING', ?)",
                (incident["id"], outbox_topic, json.dumps(outbox_payload), now),
            )
            outbox_id = int(cur.lastrowid)
            conn.execute("COMMIT;")
            return {"replayed": False, "result": action_result, "outbox_id": outbox_id}
        except Exception:
            conn.execute("ROLLBACK;")
            raise
        finally:
            conn.close()

    def ping(self) -> bool:
        try:
            conn = self._connect()
            try:
                conn.execute("SELECT 1").fetchone()
            finally:
                conn.close()
            return True
        except Exception:
            return False


class InMemoryAuditStore:
    """Zero-dependency AuditStore adapter for fast isolated contract & domain tests."""

    def __init__(self) -> None:
        self._events: List[DomainEvent] = []
        self._incidents: Dict[str, Dict[str, Any]] = {}
        self._idempotency: Dict[str, Dict[str, Any]] = {}
        self._outbox: List[Dict[str, Any]] = []
        self.reachable: bool = True

    def ping(self) -> bool:
        return bool(self.reachable)

    def append_event(self, event: DomainEvent) -> int:
        self._events.append(event)
        return len(self._events)

    def list_events(self, entity_id: str) -> List[DomainEvent]:
        return [e for e in self._events if e.entity_id == entity_id]

    def save_incident_projection(self, incident: Dict[str, Any]) -> None:
        self._incidents[incident["id"]] = json.loads(json.dumps(incident))

    def get_incident_projection(self, incident_id: str) -> Optional[Dict[str, Any]]:
        inc = self._incidents.get(incident_id)
        return json.loads(json.dumps(inc)) if inc else None

    def list_incident_projections(
        self,
        *,
        severity: Optional[str] = None,
        status: Optional[str] = None,
        service: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        out = []
        for inc in reversed(list(self._incidents.values())):
            if severity and inc.get("severity") != severity:
                continue
            if status and inc.get("status") != status:
                continue
            if service and inc.get("service") != service:
                continue
            out.append(json.loads(json.dumps(inc)))
        return out

    def get_idempotent_result(self, idempotency_key: str) -> Optional[Dict[str, Any]]:
        res = self._idempotency.get(idempotency_key)
        return json.loads(json.dumps(res)) if res else None

    def record_idempotent_result(
        self,
        idempotency_key: str,
        incident_id: str,
        action_id: str,
        actor: str,
        result: Dict[str, Any],
    ) -> Dict[str, Any]:
        self._idempotency[idempotency_key] = json.loads(json.dumps(result))
        return result

    def enqueue_outbox(self, aggregate_id: str, topic: str, payload: Dict[str, Any]) -> int:
        entry = {
            "id": len(self._outbox) + 1,
            "aggregate_id": aggregate_id,
            "topic": topic,
            "payload": json.loads(json.dumps(payload)),
            "status": "PENDING",
            "created_at_utc": datetime.now(timezone.utc).isoformat(),
        }
        self._outbox.append(entry)
        return entry["id"]

    def list_outbox(
        self,
        *,
        aggregate_id: Optional[str] = None,
        status: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        out = []
        for row in self._outbox:
            if aggregate_id and row["aggregate_id"] != aggregate_id:
                continue
            if status and row["status"] != status:
                continue
            out.append(json.loads(json.dumps(row)))
        return out

    def mark_outbox_dispatched(self, outbox_id: int) -> None:
        for row in self._outbox:
            if row["id"] == outbox_id:
                row["status"] = "DISPATCHED"
                return

    def commit_action_transaction(
        self,
        *,
        incident: Dict[str, Any],
        idempotency_key: str,
        action_id: str,
        actor: str,
        action_result: Dict[str, Any],
        event: DomainEvent,
        outbox_topic: str,
        outbox_payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        if idempotency_key in self._idempotency:
            return {"replayed": True, "result": json.loads(json.dumps(self._idempotency[idempotency_key]))}
        self._idempotency[idempotency_key] = json.loads(json.dumps(action_result))
        self._incidents[incident["id"]] = json.loads(json.dumps(incident))
        self._events.append(event)
        oid = self.enqueue_outbox(incident["id"], outbox_topic, outbox_payload)
        return {"replayed": False, "result": action_result, "outbox_id": oid}

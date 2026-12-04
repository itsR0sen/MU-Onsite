"""
Separate Transactional Outbox & Notification Worker Process (R13 / R17).

Polls shared PostgreSQL `transactional_outbox` using row-level `FOR UPDATE SKIP LOCKED`
so concurrent workers never double-dispatch a message, records OTel worker spans and
heartbeats, and survives transient DB/notification failures without losing messages.
"""
from __future__ import annotations

import logging
import os
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from chabagan.adapters.notification import InMemoryNotificationAdapter
from chabagan.adapters.otel_instrumentation import build_otel_span_sink
from chabagan.domain.platform_observability import PlatformTelemetryRecorder, monotonic_ms
from chabagan.domain.ports import AuditStore, Notification

logging.basicConfig(level=logging.INFO, format="%(asctime)s [worker] %(levelname)s %(message)s")
logger = logging.getLogger("chabagan.worker")


def drain_outbox_once(
    store: AuditStore,
    notification: Notification,
    *,
    recorder: Optional[PlatformTelemetryRecorder] = None,
    limit: int = 20,
) -> Dict[str, Any]:
    """
    Single deterministic poll-and-dispatch pass usable with any AuditStore
    (PostgreSQL, SQLite WAL, or InMemory) and testable without an external DB.
    """
    t0 = monotonic_ms()
    now = datetime.now(timezone.utc)
    try:
        if not store.ping():
            if recorder is not None:
                recorder.record_worker_poll(dispatched_count=0, status="ERROR", duration_ms=monotonic_ms() - t0, now_utc=now)
            return {"ok": False, "dispatched_count": 0, "error": "state_store_unreachable"}

        pending = store.list_outbox(status="PENDING")[:limit]
        dispatched: List[Dict[str, Any]] = []
        for msg in pending:
            notification.notify(
                channel="ops-incidents",
                subject=f"[{msg['topic']}] {msg['aggregate_id']}",
                payload=msg["payload"],
            )
            store.mark_outbox_dispatched(int(msg["id"]))
            dispatched.append({"id": int(msg["id"]), "topic": msg["topic"], "aggregate_id": msg["aggregate_id"]})

        if recorder is not None:
            recorder.record_worker_poll(
                dispatched_count=len(dispatched),
                status="OK",
                duration_ms=monotonic_ms() - t0,
                now_utc=now,
            )
        return {"ok": True, "dispatched_count": len(dispatched), "dispatched": dispatched}
    except Exception as exc:
        if recorder is not None:
            recorder.record_worker_poll(dispatched_count=0, status="ERROR", duration_ms=monotonic_ms() - t0, now_utc=now)
        return {"ok": False, "dispatched_count": 0, "error": str(exc)}


def run_worker_loop() -> None:
    from sqlalchemy import create_engine, select
    from sqlalchemy.orm import sessionmaker

    from chabagan.adapters.persistence import OutboxMessageORM

    db_url = os.getenv("DATABASE_URL", "postgresql+psycopg://chabagan:chabagan@postgres:5432/chabagan")
    poll_interval = float(os.getenv("WORKER_POLL_SECONDS", "2.0"))
    worker_id = os.getenv("WORKER_ID", "worker-1")
    engine = create_engine(db_url, pool_pre_ping=True)
    SessionLocal = sessionmaker(bind=engine)
    notifier = InMemoryNotificationAdapter()
    recorder = PlatformTelemetryRecorder(
        instance_id=worker_id,
        span_sink=build_otel_span_sink(service_name="cha-bagan-worker", instance_id=worker_id),
    )
    logger.info("Worker '%s' started; polling PostgreSQL transactional_outbox every %.1fs", worker_id, poll_interval)

    while True:
        t0 = monotonic_ms()
        now = datetime.now(timezone.utc)
        try:
            dispatched = 0
            with SessionLocal.begin() as session:
                stmt = (
                    select(OutboxMessageORM)
                    .where(OutboxMessageORM.status == "PENDING")
                    .order_by(OutboxMessageORM.id.asc())
                    .limit(20)
                    .with_for_update(skip_locked=True)
                )
                pending = session.scalars(stmt).all()
                for msg in pending:
                    logger.info("Dispatching outbox #%d topic=%s aggregate=%s", msg.id, msg.topic, msg.aggregate_id)
                    notifier.notify(
                        channel="ops-incidents",
                        subject=f"[{msg.topic}] {msg.aggregate_id}",
                        payload={"id": msg.id, "topic": msg.topic, "aggregate_id": msg.aggregate_id},
                    )
                    msg.status = "DISPATCHED"
                    dispatched += 1
            recorder.record_worker_poll(dispatched_count=dispatched, status="OK", duration_ms=monotonic_ms() - t0, now_utc=now)
        except Exception as exc:
            logger.warning("Worker poll error (will retry safely): %s", exc)
            recorder.record_worker_poll(dispatched_count=0, status="ERROR", duration_ms=monotonic_ms() - t0, now_utc=now)
        time.sleep(poll_interval)


if __name__ == "__main__":
    run_worker_loop()

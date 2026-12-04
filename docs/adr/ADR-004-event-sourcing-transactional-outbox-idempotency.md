# ADR-004: Event Sourcing, Transactional Outbox & Shared PostgreSQL Idempotency Ledger

- **Status:** Accepted
- **Date:** 2026-12-04

## Context
Requirement R17 mandates running at least two independent API instances behind a load balancer (`nginx`) plus a separate worker process, where killing one API instance mid-incident must not lose state or cause a retried action to apply twice. Section 9/19 also requires full audit history, trajectory replay, and atomic notification/action dispatch.

## Decision
We back the `AuditStore` port with PostgreSQL (`SQLAlchemy 2.0` + `Alembic` migrations in `alembic/versions/0001_initial_schema.py`) using four core tables:
1. `event_stream`: Append-only UTC domain events (`incident_detected`, `cause_attributed`, `action_refused`, `action_executed`, `action_replayed`, `recovery_verified`, `incident_resolved`, etc.) for Event Sourcing & replay.
2. `incident_projections`: CQRS read projections updated alongside event appends for fast operator UI queries.
3. `idempotency_ledger`: Primary-keyed on `idempotency_key` in the shared database, checked **before** state preconditions (Section 12 validation order) so any API instance serves a legitimate retry with `200` and zero duplicate side effects.
4. `transactional_outbox`: Written in the same database transaction as state updates and drained asynchronously by the separate `worker` process (`chabagan.worker_main`).

## Consequences
- **Benefit:** Any API instance can serve any request; mid-incident instance failure or duplicate HTTP retries remain strictly once-only and crash-safe.
- **Trade-off:** Requires running `alembic upgrade head` before API startup (automated via the `migrate` service in `docker-compose.yml`).

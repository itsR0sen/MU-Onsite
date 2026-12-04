# ADR-004: Stateless 2× API + Transactional Outbox & Idempotent Action Execution

- **Status:** Accepted
- **Date:** 2026-12-04

## Context
Requirement R5 requires exact-once side-effect execution with auditable replay (`action_replayed`) and three distinct `409` conflict semantics. Requirement R17 requires at least two stateless API instances behind a load balancer (`nginx`), a separate worker process, and survival if an API instance is killed mid-incident.

## Decision
1. **Stateless API Instances Behind `nginx`:** `api-1:8001` and `api-2:8002` store zero mutable state in process memory when backed by PostgreSQL 16 (`pgStore.js`). `nginx` (`pulseops/nginx.conf`) uses `max_fails=2 fail_timeout=5s` and `proxy_next_upstream error timeout http_502 http_503 http_504`.
2. **Strict 5-Step Validation Order (`api/incidentService.js`):**
   `1. Field presence/type (422)` → `2. Exact ID resolution (404, never substitute)` → `3. Idempotency key lookup (200 original outcome + action_replayed event)` → `4. Authz/Safety/Approval (403 / 409 APPROVAL_REQUIRED / RECENT_HUMAN_CHANGE / SELF_HEAL_CONFLICT)` → `5. State precondition (409 INVALID_STATE_TRANSITION)`.
   Evaluating idempotency **before** state checks guarantees that a network retry after the incident moved to `VERIFYING` still returns `200` with the original outcome instead of a false `409`.
3. **Database Unique Constraint + Transactional Outbox:** `actions` enforces `UNIQUE (incident_id, idempotency_key)`. Accepting an action writes `actions`, `outbox`, and `events` inside a single Postgres `BEGIN ... COMMIT` transaction. The worker (`worker/main.js`) claims rows using `SELECT ... FROM outbox WHERE status = 'PENDING' ORDER BY id ASC FOR UPDATE SKIP LOCKED LIMIT 1`.
4. **Fail-Closed Store Outage:** If Postgres `ping()` fails, `/readyz` returns `503 READ-ONLY` and all mutating endpoints refuse writes (`503 STORE_UNREACHABLE`).

## Alternatives Rejected
- **In-memory API idempotency cache:** Fails when a retry hits `api-2` after `api-1` executed or was killed.
- **Synchronous HTTP side-effect before DB commit:** Risks executing a remediation twice or losing the audit record on crash.

## Consequences
- Killing `api-1` mid-incident seamlessly fails over to `api-2` without losing state or re-executing idempotent actions.

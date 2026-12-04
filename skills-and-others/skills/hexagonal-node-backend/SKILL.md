---
name: hexagonal-node-backend
description: Industry-standard Hexagonal (Ports & Adapters) Node.js + Express.js REST API (plain JavaScript ESM, no TypeScript) + PostgreSQL backend engineering standards for PulseOps. Use this skill whenever writing or refactoring domain core logic, ports, database schemas, Postgres repositories, Transactional Outbox workers, Express.js REST API routes, error handlers, or HA nginx/Docker Compose configurations — ensuring zero framework leaks into core/, strict idempotency, Event Sourcing/CQRS, and race-safe multi-instance API behavior.
---

# Hexagonal Node.js + Express.js REST API Backend Standards

Build a plain JavaScript (Node.js 20+ ESM, **no TypeScript**) backend that survives judge inspection of the codebase, live adapter swaps by config, duplicate requests, and mid-incident API container kills.

## 1. Strict Hexagonal Boundary (Enforced in CI/Tests)
- **`core/` is sacred:** Pure JavaScript ESM only (no third-party packages). It must **never** import `express`, `pg`, `axios`, `undici`, `openai`, `@opentelemetry/*`, `js-yaml`, `ajv`, `zod`, `adapters`, `api`, `worker`, or `agent`.
- **Why:** Judges explicitly test architecture boundaries and ask to swap one port adapter by config alone during the demo.
- **Enforcement:** Keep `tests/architecture.test.js` scanning every `.js` file in `core/` (parsing `import` / `require` statements) and failing the test if any forbidden module or outer layer is imported. Run it on every change.
- **Ports (`ports/`):** Define clear JSDoc contracts + runtime contract validators (`assertPortContract`) for all 9 driven ports (`MetricsQuery`, `LogQuery`, `TraceQuery`, `ChangeEvent`, `Remediation`, `Reasoning`, `Notification`, `AuditStore`, `Clock`) and the driving port (`IncidentCommand`).
- **Composition Root (`api/container.js` & `worker/main.js`):** Wire concrete adapters from `config/*.yaml` and env vars at startup — nowhere else.

## 2. Event Sourcing + CQRS Projections in PostgreSQL
- **Append-Only Truth:** Every state change writes an immutable row to `events(seq, entity_id, event_type, actor, occurred_at, payload)` using `pg` with `occurred_at` in **UTC ISO-8601**. Never mutate or delete past events when reopening incidents or linking observations.
- **Atomic Projection Update:** Wrap the `events` insert and the read-model projection update (`incidents`, `actions`, `corrections`) in a single Postgres `BEGIN ... COMMIT` transaction so dashboards never read stale or split-brain state.
- **Persistent Error Budget:** Store error budget consumption in Postgres so `docker compose restart` never resets consumed budget.

## 3. Transactional Outbox & Race-Safe Idempotency (R5, R17)
- **Stateless REST API Instances:** Keep **zero** in-memory mutable state in `api-1` or `api-2`. All incident state, idempotency keys, kill-switch flags, and outbox rows live in Postgres.
- **Idempotency Constraint:** Enforce `UNIQUE (incident_id, idempotency_key)` at the database level on `actions`.
- **Outbox Dispatch:** When an approved action is accepted, insert into `actions` + `events` + `outbox` in one transaction. The separate `worker` (`node worker/main.js`) claims rows with `SELECT ... FROM outbox WHERE status = 'PENDING' ORDER BY id FOR UPDATE SKIP LOCKED LIMIT 1`, executes the side effect once, and writes `action_executed`.
- **Replay Behavior:** If `POST /incidents/:id/actions` arrives with an existing `(incident_id, idempotency_key)` on *either* `api-1` or `api-2`, do **not** execute again — append `action_replayed` to `events` and return HTTP `200` with the original stored outcome.

## 4. Mandatory Request Validation Order (Express Middleware / Handlers)
Always evaluate write endpoints in this exact order so legitimate retries never turn into false `409`s:
1. **Field presence & type** → `400` / `422`
2. **Identifier resolution** (incident, service, revision, plan) → `404` (**never** silently substitute a valid ID; route unknown IDs to manual review if from an external/AI payload)
3. **Idempotency key check** → `200` with original outcome + log `action_replayed`
4. **Authorisation & Approval check** → `403` (wrong role) or `409` (`APPROVAL_REQUIRED`, retaining prior state)
5. **State & Safety preconditions** → `409` with distinct error codes (`INVALID_STATE_TRANSITION`, `RECENT_HUMAN_CHANGE`, `VERIFICATION_REQUIRED`)

All error responses use the standard body:
```json
{"error": "<CODE>", "message": "<human readable>", "detail": "<actionable detail>"}
```

## 5. Failure Modes, Circuit Breakers & HA (R17)
- **Fail-Closed on Store Outage:** If Postgres/AuditStore is unreachable, refuse all write/remediation actions and expose `READ-ONLY` in `/readyz`.
- **Circuit Breaker on LLM:** Wrap `ReasoningLLM` (`fetch` with `AbortSignal.timeout(30000)`) in a Circuit Breaker. On failure/open circuit, preserve the original input, automatically fall back to `ReasoningRules` (or `NEEDS_REVIEW`), and surface `DEGRADED` in `/readyz` without blocking other adapters.
- **Health vs Readiness:**
  - `GET /healthz`: lightweight process liveness (`200`, includes `instance_id`).
  - `GET /readyz`: runs `SELECT 1` on Postgres, reports `mode: LIVE | DEGRADED | READ-ONLY`, LLM circuit state, and Collector reachability; returns `503` if DB is down so nginx stops routing to that instance.
- **Load Balancer (`nginx`):** Upstream `api-1:8001` and `api-2:8002` with `max_fails=2 fail_timeout=5s` and `proxy_next_upstream error timeout http_502 http_503 http_504`.

---
name: pulseops-phase1-dev
description: Actionable Phase 0 and Phase 1 development playbook, tech stack, hexagonal repository layout, workflow, and verification checklist for building PulseOps (Kolapata Pay incident commander) with Node.js + Express.js REST API (plain JavaScript, no TypeScript) and React. Use this skill whenever scaffolding the repository, setting up Docker Compose/Postgres/nginx/Express REST API/React, defining hexagonal ports, implementing the first vertical slice (R1 SLI + exclusions + multi-window burn, R2 attribution, R3 blast radius & severity on Scenarios A-E), or coordinating the team's first 6 hours of development.
---

# PulseOps — Phase 1 Development Playbook

Build a **thin, rock-solid vertical slice first** (Phase 0 + Phase 1, Hours 0–6) so the hexagonal boundaries, Postgres event store, 2× Express.js REST API + nginx load balancer, and Scenarios A–E work end-to-end before adding the Safety Chain (Phase 2) and Bounded Agent (Phase 3).

## Locked Tech Stack (24-Hour Optimal — Plain JavaScript, No TypeScript)
- **Domain Core (`/core`):** Node.js 20+ **pure JavaScript ESM** (`"type": "module"`). Zero third-party imports; enforced by an automated import boundary test from commit #1.
- **REST API (`/api`):** **Node.js + Express.js** (run as **2 stateless instances**: `api-1:8001`, `api-2:8002`) behind **nginx** (`:8080`, passive health checks on `/readyz`).
- **Worker (`/worker`):** Separate Node.js process (`node worker/main.js`) polling Postgres `outbox` (`SELECT ... FOR UPDATE SKIP LOCKED`) and running async analysis jobs.
- **Database:** PostgreSQL 16 via `pg` (shared by `api-1`, `api-2`, `worker`) — append-only `events` table, projected `incidents`, `request_observations`, `counters_1m`, `actions` (`UNIQUE(incident_id, idempotency_key)`), `outbox`, `trajectories`, `corrections`.
- **Telemetry Stack (R7/R13):** Copy `stack/` from `pset_final` (OTel Collector + Prometheus + Loki + Tempo + Grafana). Wire with `@opentelemetry/sdk-node` in Phase 4/5 without touching `/core`.
- **Reasoning / AI (`/adapters/reasoning-*.js`):** Native `fetch` OpenAI-compatible HTTP client (free hosted tier or local Ollama) behind `ReasoningPort` + deterministic `rules` fallback + `fault` replay adapter (`fixtures/agentic/llm-faults.json`).
- **Frontend (`/ui`):** React + Vite + plain JavaScript (`.jsx`) + Tailwind CSS (single-pane SRE command center).
- **Testing:** Node built-in test runner (`node --test`) or `vitest` + `supertest` + import boundary test (`tests/architecture.test.js`).

## Phase 0 — Foundation (Hours 0–1)
Execute in order:
1. **Verify reference assets in `pulseops/`:** `fixtures/` (including `corrected/`, `advanced/`, `agentic/`), `stack/`, `tests/acceptance/`, `config/*.example.yaml`, and `.env.example` are ready; `.env` is gitignored.
2. **Initialize `package.json` (`"type": "module"`):** Install `express`, `pg`, `cors`, `js-yaml`, `ajv` (JSON Schema validation for API & R16 guardrails), and `dotenv`.
3. **Define driven & driving ports (`ports/`):** Create JSDoc port contracts + `assertPortContract` helpers for `MetricsQuery`, `LogQuery`, `TraceQuery`, `ChangeEvent`, `Remediation`, `Reasoning`, `Notification`, `AuditStore`, `Clock`, and `IncidentCommand`.
4. **Add architecture test immediately (`tests/architecture.test.js`):** Scan every `.js` file under `core/` and fail the test if any `import` or `require` references `express`, `pg`, `axios`, `openai`, `@opentelemetry`, `adapters`, `api`, `worker`, or `agent`.
5. **Bring up infra skeleton:** `docker compose up -d` starts `postgres`, `api-1`, `api-2`, `worker`, and `nginx`. Verify `GET http://localhost:8080/healthz` and `/readyz` return `200` and alternate across `api-1` and `api-2`.

## Phase 1 — Vertical Slice: R1 + R2 + R3 on Scenarios A–E (Hours 1–6)
Execute in parallel across the team once Phase 0 is green:

### Track A — R1 & R3 Core Math (`core/slo.js`, `core/blastRadius.js`, `core/severity.js`)
1. **Config Loader:** Parse `config/slo.yaml` into plain domain config objects (objective, 30d window, 3 exclusion specs, 4-tier burn ladder, timezone `UTC → +06:00`).
2. **Specification Pattern for Exclusions:** Implement `CanaryExclusion`, `RateLimitExclusion`, and `RetryOfFailedExclusion`. Each returns `{ removedCount, sliWithoutRule, explanation }`.
3. **SLI & Multi-Window Burn:**
   - Compute user-visible SLI at `gateway-edge` from `request_observations` AND cross-check against `metric_series`.
   - Compute 5m burn and 1h burn; for 5m fixtures, explicitly record the clean-prior-55m assumption (`14.2% × 5/60 ÷ 0.1% ≈ 11.8×`).
   - Also surface **canary health** (Scenario B) and **shed rate** (Scenario C) separately so real user pain is never hidden.
   - Support **live recompute** when `objective` changes (e.g., `0.999 → 0.99`) from stored Postgres rows with zero re-ingest.
4. **Retry Amplification & Blast Radius (R3):**
   - Compute `failed_attempt_rate` (`11.1%`), `attempts_per_failed_request` (`3`), and `load_amplification` (`total / (total - retry) = 1.08×`). Charge error budget on **user-visible** errors only.
   - Traverse dependency graph on **edge-path routes only**; never include off-path services (`settlement-service`, `notification-service`, `fx-rates-cache`).
   - Implement config-driven severity classifier (`SEV-1`, `SEV-2`, `SEV-3`, `UNATTRIBUTED`) with stored `severity_reason` (Scenario E: crashed pod → `SEV-2`, pod named, 0 budget burn).

### Track B — R2 Attribution & Fixture Adapters (`core/attribution.js`, `adapters/fixtureTelemetry.js`)
1. **Fixture Loader Adapter:** Expand Part I compact rows (`REQ-00001…`, ISO-8601 timestamps) and ingest into Postgres `request_observations` + `metric_series` + `log_lines` + `trace_spans` + `config_revisions`. Support both `part1` and `corrected` readings and expose a toggle/label.
2. **Failure-Mode Classifier:** Map `response_flags × reporter` + Envoy overflow metrics (`upstream_rq_pending_overflow`, `upstream_cx_overflow`, `outlier_detection.ejections_active`, `RL`, `UT`, missing upstream SERVER span) to failure modes.
3. **Mechanism-Based Attribution:** Match failure mode against change events by **mechanism** (not recency), require exact service/object ID lookup (no fuzzy matching), attach ≥1 metric + ≥1 log + ≥1 span + ≥1 **ruled-out alternative**, and return `NEEDS_REVIEW` if evidence is thin.
4. **Reasoning Adapter (`rules` + `llm`):** Start with `rules` passing A–E deterministically, then wire `llm` (with Circuit Breaker fallback to `rules`) for unstructured proxy log classification and operator narrative generation.

### Track C — Persistence, Event Stream & Express.js REST API (`adapters/pgStore.js`, `api/routes/`)
1. **Append-Only Event Store:** Every state transition, observation ingest, and attribution writes an immutable row to `events` (UTC ISO-8601) and updates the `incidents` read projection in the same Postgres transaction.
2. **Core Phase 1 REST Endpoints:** `POST /scenarios/:id/replay` (ingests fixture through the real pipeline), `GET /services`, `GET /slo`, `PATCH /slo` (live objective recompute), `GET /observations`, `GET /incidents`, `GET /incidents/:id`, `POST /incidents/:id/attribution`, `GET /revisions`, `GET /history/:entityId`.
3. **Error Handling:** Return standard `{"error", "message", "detail"}` JSON. Return `404` on unknown IDs (never substitute).

### Track D — Operator UI (`ui/`)
1. **Single-Pane SRE View:** Scenario Replay selector (A–E, Part I vs Corrected toggle), SLO/Objective live control (`99.9% ↔ 99%`), SLI card with Exclusion Waterfall + Dual-Window Burn + Budget Remaining, Attribution card with Evidence Links & Ruled-Out Alternatives, Blast Radius + Severity badge, and Event History timeline (rendered in BST `+06:00`).

## Phase 1 "Done" Gate (Verify Before Starting Phase 2)
Run these checks before moving to Phase 2 (R4–R6, Safety Chain, FSM, Scenarios F–H):
1. `node --test tests/architecture.test.js` → **PASS** (zero illegal imports in `core/`).
2. `node --test tests/scenarios-part1.test.js` → Scenarios **A, B, C, D, E** match `tests/acceptance/cases-part1.json` (both `part1` and `corrected` readings).
3. Live SLO change (`99.9% → 99%`) recomputes SLI, burn rate, and paging decision from Postgres without re-ingesting.
4. `docker compose restart api-1` → error budget and incident history persist in Postgres, and `nginx` routes seamlessly to `api-2`.

## Reference Details
Read [references/architecture-and-stack.md](references/architecture-and-stack.md) for the exact folder tree, JavaScript port contracts, Postgres schema DDL, Docker Compose topology, and Express REST API validation order.

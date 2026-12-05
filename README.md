# PulseOps — Bounded Agentic Incident Commander

> **Submission for:** AI Builders Hackathon 2026 Grand Finale · MU CSE Fest · Track: *Agentic AI & Autonomous Systems (FinTech)*  
> **Core Mandate:** Compute real user-visible SLO burn, attribute failures to exact configuration objects/fields/changes with telemetry proof, enforce **code-level restraint** (know when *not* to act), remediate without fighting GitOps, and prove recovery before human-only closure.

*All company, service, personnel, and incident records (including Kolapata Pay Ltd.) are synthetic challenge fixtures.*

---

## Table of Contents
1. [Overview & 8-Stage Pipeline](#1-overview--8-stage-pipeline)
2. [Architecture (Hexagonal Ports & Adapters)](#2-architecture-hexagonal-ports--adapters)
3. [Setup](#3-setup)
4. [Configuration](#4-configuration)
5. [Startup Commands](#5-startup-commands)
6. [Demo Roles & Access Control](#6-demo-roles--access-control)
7. [Data Reset & Seed Steps](#7-data-reset--seed-steps)
8. [AI Approach & Guardrails](#8-ai-approach--guardrails)
9. [External Dependencies](#9-external-dependencies)
10. [Verification & Test Suites](#10-verification--test-suites)
11. [Attribution & Limitations](#11-attribution--limitations)

---

## 1. Overview & 8-Stage Pipeline

Modern microservice platforms behind a service mesh fail in ways that mislead naive dashboards: canary deployments inflate raw error counts, mesh rate limiters shed traffic with HTTP `429` (`RL`), internal retries amplify failure rates, and victim services (`payments-api`) emit `503`s caused by a single upstream pool parameter (`DestinationRule/ledger-service`: `maxConnections 200 → 20`).

**PulseOps** implements the complete **Part I & Part II (R1–R17)** specification across **Scenarios A–R** and **10 Part II variants** through an 8-stage pipeline where stopping early (`No Page`, `NEEDS_REVIEW`, or `ESCALATED`) is a first-class outcome:

```mermaid
flowchart LR
    C["1. Collect (R7)<br/>OTel / Evidence Upload"] --> O["2. Observe (R1, R8)<br/>Edge SLI & Burn"]
    O --> K["3. Correlate (R9)<br/>PromQL / LogQL / TraceQL"]
    K --> A["4. Attribute (R2, R10)<br/>Object, Field & Commit"]
    A --> D["5. Decide (R3, R4)<br/>Blast Radius & Safety Chain"]
    D --> R["6. Remediate (R5, R11)<br/>Idempotent Git PR Saga"]
    R --> V["7. Verify (R6, R12)<br/>Hold Period Proof"]
    V --> L["8. Learn (R14)<br/>Corrections & PIR"]

    O -. "No user-visible burn" .-> X1(["No Page"])
    A -. "Insufficient evidence" .-> X2(["NEEDS_REVIEW"])
    D -. "Human <30m / Self-heal" .-> X3(["ESCALATED"])
    V -. "Symptom persists" .-> D
```

### Three Headline Operational Decisions
- **D1 — Is the SLO truly burning?** Computes user-visible SLI at `gateway-edge` from raw observations and 72-hour 1-minute counters, applying three configurable exclusions (*canary rollout*, *mesh rate limit*, *retry attempts*) with per-rule counts and counterfactual SLIs, evaluated on a 4-tier multi-window burn ladder (`1h/5m @ 14.4×`, `6h/30m @ 6×`, `1d/2h @ 3×`, `3d/6h @ 1×`).
- **D2 — What actually broke?** Classifies every `5xx`/`429` by `response_flags × reporter` (`UO`, `UH`, `UT`, `UC`, `URX`, `RL`, or genuine upstream `503` at both reporters), ranks multi-source changes (*Git*, *GitOps*, *Kubernetes audit*, *feature flags*) by **mechanism** rather than recency, and declines (`NEEDS_REVIEW`) when evidence is missing.
- **D3 — Is automated action safe?** Enforces a deterministic Safety Chain in code: refuses auto-reversion of human changes under 30 minutes or `^EMERGENCY-` commits, refuses out-of-band patches against self-healing GitOps controllers (while respecting active deny sync windows), enforces a 4-boundary persistent `L0` kill switch, and requires human verification before closure.

---

## 2. Architecture (Hexagonal Ports & Adapters)

PulseOps enforces strict **Hexagonal Architecture**: `pulseops/core/` contains pure JavaScript ESM domain logic with **zero** imports of Express, PostgreSQL, HTTP clients, `ajv`, `js-yaml`, Node built-ins, or LLM SDKs (verified by `pulseops/tests/unit/architecture.test.js`). All concrete dependencies are wired in the sole composition root ([`pulseops/api/container.js`](pulseops/api/container.js)).

| Port (`pulseops/ports/index.js`) | Implemented Adapters | Swap Variable |
|---|---|---|
| `MetricsQuery` / `LogQuery` / `TraceQuery` / `ChangeEventPort` | `fixtureTelemetry.js` · `livePrometheus.js` / `liveLoki.js` / `liveTempo.js` (with `queryBudget.js` & `cacheAdapter.js`) | `TELEMETRY_ADAPTER=fixture\|live` |
| `ReasoningPort` | `reasoningRules.js` (deterministic) · `reasoningLlm.js` (Circuit Breaker) · `reasoningFault.js` (Scenario R) | `REASONING_ADAPTER=rules\|llm\|fault` |
| `RemediationPort` | `remediationSim.js` · `remediationGit.js` (local bare Git repo field-level PR + `compensate()`) | `REMEDIATION_ADAPTER=sim\|git` |
| `AuditStore` | `memoryStore.js` · `pgStore.js` (PostgreSQL 16 + `FOR UPDATE SKIP LOCKED` outbox + append-only `audit_events`) | `DATABASE_URL` |
| `EvidenceStorage` | `createMemoryEvidenceStorage()` · `createDiskEvidenceStorage()` | `EVIDENCE_STORAGE_DIR` / `DATABASE_URL` |
| `NotificationPort` / `Clock` | `notification.js` (3 R13 fire/clear alerts) · `createSystemClock()` / `createReplayClock()` | Composition root (`api/container.js`) |

### Supporting Architecture Docs
- **C4 Context & Container Diagrams:** [pulseops/docs/architecture.md](pulseops/docs/architecture.md)
- **Rules of Evidence Matrix:** [pulseops/docs/rules-of-evidence.md](pulseops/docs/rules-of-evidence.md)
- **ADRs (`pulseops/docs/adr/`):** [001-hexagonal-architecture](pulseops/docs/adr/001-hexagonal-architecture.md) · [002-avoiding-gitops-fights](pulseops/docs/adr/002-avoiding-gitops-fights.md) · [003-guardrails-outside-model](pulseops/docs/adr/003-guardrails-outside-model.md) · [004-transactional-outbox-and-idempotency](pulseops/docs/adr/004-transactional-outbox-and-idempotency.md) · [005-dual-reading-and-honest-uncertainty](pulseops/docs/adr/005-dual-reading-and-honest-uncertainty.md)

---

## 3. Setup

### Prerequisites
- **Node.js 20+** and **npm 10+**
- **Python 3.10+** (standard library only; runs fixture generation & verification scripts in `pulseops/tools/` and `pulseops/tests/`)
- **PostgreSQL 16+** (either via Docker Compose or a local PostgreSQL instance on `127.0.0.1:5432`) — *optional for in-memory API mode, required for `npm run dev`, durable outbox/worker persistence, and the full PostgreSQL integration/security test suites*
- **Docker & Docker Compose** (optional, for the multi-instance HA stack and the local OTel/Prometheus/Loki/Tempo/Grafana telemetry stack)
- **Git CLI** (required only when using `REMEDIATION_ADAPTER=git`)

### 1. Install Dependencies
```bash
# Backend API & worker dependencies
npm --prefix pulseops install

# Operator Console UI dependencies
npm --prefix pulseops/ui install
```

### 2. Copy Template Config & Environment Files
```bash
cp pulseops/.env.example pulseops/.env
cp pulseops/config/slo.example.yaml pulseops/config/slo.yaml
cp pulseops/config/agent.example.yaml pulseops/config/agent.yaml
```
*Never commit `pulseops/.env` or real API keys.*

### 3. Provision PostgreSQL (Local Dev & Test Databases)
If running PostgreSQL via Docker:
```bash
docker compose -f pulseops/docker-compose.yml up -d postgres
```
If using a local PostgreSQL server (`127.0.0.1:5432`), create the `pulseops` user and the `pulseops` + `pulseops_test` databases:
```bash
psql postgres -c "CREATE USER pulseops WITH PASSWORD 'pulseops' CREATEDB;"
psql postgres -c "CREATE DATABASE pulseops OWNER pulseops;"
psql postgres -c "CREATE DATABASE pulseops_test OWNER pulseops;"
```
Schema initialization (`pulseops/db/init.sql`) and incremental SQL migrations (`pulseops/db/migrations/002_*.sql` through `006_*.sql`) run automatically via `pulseops/db/migrate.js` whenever the API or worker boots against PostgreSQL.

---

## 4. Configuration

PulseOps separates **operational policy** (YAML) from **runtime adapter wiring** (environment variables).

### YAML Configuration Files (`pulseops/config/`)
| File | Template | Controls |
|---|---|---|
| `slo.yaml` | `slo.example.yaml` | Service SLO objective (`0.999`), `window_days`, `budgeting_method` (`occurrences` \| `timeslices`), exclusion rules (`canary-route`, `mesh-local-rate-limit`, `retried-attempt`), 4-tier `burn_rate_ladder`, `safety` (`human_change_hold_minutes: 30`, `emergency_pattern: "^EMERGENCY-"`, `self_heal_controllers`), and `timezone` (`store: UTC`, `display: "+06:00"`). Live changes via `PATCH /api/slo` recompute burn without re-ingesting data. |
| `agent.yaml` | `agent.example.yaml` | Default `reasoning.adapter` (`rules` \| `llm` \| `fault`), LLM provider/model/endpoint/timeout, `autonomy` defaults & per-action levels (`L0`–`L3`), `kill_switch`, tool allowlists (`read`, `propose`, `write`), execution `budgets` (`max_agent_steps: 12`, `max_tool_calls: 30`, `max_tokens: 60000`, `max_wall_clock_seconds: 300`, `max_identical_plans: 2`, `max_actions_per_hour: 3`), and approval timeout policy (`on_timeout: escalate`). |

### Environment Variables
Backend (`pulseops/.env` or shell environment; `api/server.js` and `api/dev.js` load `pulseops/.env` automatically without overriding already-set shell variables):

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | HTTP port for the Express API (`api-1` uses `8001`, `api-2` uses `8002` in Docker HA). |
| `INSTANCE_ID` | `api-<PORT>` / `dev-api-<PORT>` | Instance identifier emitted in structured logs, `/api/readyz`, and `/metrics`. |
| `DATABASE_URL` | *(empty in `server.js`; local PG in `dev.js`)* | PostgreSQL connection URI (`postgres://pulseops:pulseops@127.0.0.1:5432/pulseops`). When unset in `start:api`, falls back to `memoryStore`. |
| `TEST_DATABASE_URL` | `postgres://pulseops:pulseops@127.0.0.1:5432/pulseops_test` | PostgreSQL database used by DB-backed integration & security tests. |
| `REASONING_ADAPTER` | `rules` | `rules` (deterministic), `llm` (remote/local LLM with circuit breaker), or `fault` (Scenario R fault replay). |
| `LLM_PROVIDER` | `ollama` | `ollama`, `gemini` (OpenAI-compatible endpoint), `anthropic` (Messages API), or any OpenAI-compatible provider. |
| `LLM_MODEL` | `qwen2.5:3b` / `gemini-3.5-flash-lite` / `claude-sonnet-4-20250514` | Model ID sent to the configured `LLM_PROVIDER`. |
| `LLM_ENDPOINT` | Provider default | Base URL (e.g., `http://127.0.0.1:11434`, `https://generativelanguage.googleapis.com/v1beta/openai`, `https://api.anthropic.com`). |
| `LLM_API_KEY` | *(empty)* | API key for remote LLM providers (also falls back to `ANTHROPIC_API_KEY` or `GEMINI_API_KEY`). |
| `LLM_TIMEOUT_MS` | `30000` | Per-request timeout (ms) for LLM calls before circuit breaker accounting. |
| `REMEDIATION_ADAPTER` | `sim` | `sim` (in-process simulated cluster) or `git` (creates/compensates field-level PR branches in a local bare Git repo). |
| `GITOPS_BARE_REPO` | `/tmp/pulseops-gitops-bare.git` | Path to the local bare Git repository used when `REMEDIATION_ADAPTER=git`. |
| `TELEMETRY_ADAPTER` | `fixture` | `fixture` (challenge JSON fixtures) or `live` (Prometheus + Loki + Tempo HTTP adapters). |
| `PROMETHEUS_URL` / `LOKI_URL` / `TEMPO_URL` | `http://localhost:9090` / `:3100` / `:3200` | Endpoints queried when `TELEMETRY_ADAPTER=live`. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | *(empty)* | Optional OTLP HTTP endpoint for exporting PulseOps self-telemetry stage spans. |
| `EVIDENCE_STORAGE_DIR` | *(temp/local dir when PG active)* | Directory for persisted raw uploaded evidence bundles (defaults to in-memory when no PG/dir is set). |
| `OUTBOX_ASYNC` | `false` (`server.js`), `true` (`dev.js` & Docker) | `true` dispatches evaluation/remediation/verification jobs via the outbox worker; `false` runs inline. |
| `WORKER_POLL_MS` | `250` | Outbox worker polling interval in milliseconds. |
| `LOG_LEVEL` | `info` | Structured JSON log level (`silent` disables logs during tests). |

Frontend (`pulseops/ui/`):
| Variable | Default | Description |
|---|---|---|
| `VITE_API_TARGET` | `http://127.0.0.1:8080` | Vite dev server proxy target for `/api/*` requests (`pulseops/ui/vite.config.js`). |
| `VITE_API_BASE_URL` | `/api` | Base URL used by `pulseops/ui/src/api/evaluationService.js` and `client.js`. |

---

## 5. Startup Commands

### Option A — Recommended Local Dev (API + Embedded Worker + PostgreSQL + UI)
```bash
# Terminal 1: Start Express API on :8080 with PostgreSQL migrations & embedded outbox worker
npm --prefix pulseops run dev

# Terminal 2: Start React Operator Console on :5173 (proxies /api -> 127.0.0.1:8080)
npm --prefix pulseops/ui run dev
```
Open **http://localhost:5173**. The top bar indicator shows **`LIVE`** once `/api/readyz` responds.

### Option B — Standalone API & Worker (In-Memory or Custom Provider)
```bash
# Deterministic rules mode (in-memory unless DATABASE_URL is set)
PORT=8080 npm --prefix pulseops run start:api

# With Gemini LLM adapter (requires LLM_API_KEY or GEMINI_API_KEY in .env)
npm --prefix pulseops run start:api:gemini

# With local Ollama (requires `ollama serve` and `ollama pull qwen2.5:3b`)
npm --prefix pulseops run start:api:ollama

# Standalone outbox worker process (when running with OUTBOX_ASYNC=true + PostgreSQL)
npm --prefix pulseops run start:worker
```

### Option C — Full Multi-Instance HA Stack (Docker Compose)
Runs PostgreSQL 16, two stateless API replicas (`api-1:8001`, `api-2:8002`), the outbox `worker`, and an `nginx` load balancer on `:8080`:
```bash
docker compose -f pulseops/docker-compose.yml up -d --build

# Check readiness through nginx
curl -s http://localhost:8080/api/readyz
```

### Option D — Local OpenTelemetry Observability Stack (Optional, Part II Live Telemetry)
Runs OTel Collector (`4317`/`4318`), Prometheus (`9090`), Loki (`3100`), Tempo (`3200`), and Grafana (`3000`, anonymous local admin):
```bash
docker compose -f pulseops/stack/docker-compose.yml up -d

# Replay Scenario I traces and logs into the Collector
python3 pulseops/tools/replay_otlp.py I --shift-to-now

# Optional: start with R7 pipeline fault injection (split tail sampler / collector outage)
docker compose -f pulseops/stack/docker-compose.yml \
  -f pulseops/stack/faults/docker-compose.faults.yml up -d
```

### Frontend Production Build / Preview
```bash
npm --prefix pulseops/ui run build
npm --prefix pulseops/ui run preview
```

---

## 6. Demo Roles & Access Control

PulseOps includes four demo operator roles selectable from the **Role Selector** in the UI top command bar ([`TopCommandBar.jsx`](pulseops/ui/src/components/TopCommandBar.jsx)) or passed via the `X-Actor-Role` HTTP header. Permissions are enforced server-side by [`roleContextMiddleware`](pulseops/api/middleware/roleContext.js) and [`requireActorRole`](pulseops/api/middleware/roleContext.js); attempting to override `X-Actor-Role` with a mismatched `role` field in the JSON body is rejected with `403 FORBIDDEN_ROLE`.

| Role (`X-Actor-Role`) | Read / Validate / Create Evaluations | Approve, Reject & Escalate Plans | Execute Remediation Actions | Submit Verification & Close Incidents | Record R14 Corrections | Toggle Global `L0` Kill Switch |
|---|---|---|---|---|---|---|
| **`SRE`** *(default when header omitted on reads)* | Allowed | Allowed | Allowed | Allowed | Allowed | Allowed |
| **`Platform Engineer`** | Allowed | Allowed | Allowed | Allowed | Allowed | Allowed |
| **`Service Owner`** | Allowed | Allowed | Allowed | Allowed | Allowed | Allowed |
| **`Manager`** | Allowed | Denied (`403 FORBIDDEN_ROLE`) | Denied (`403 FORBIDDEN_ROLE`) *(legacy `/incidents/:id/actions` allows `escalate` only)* | Denied (`403 FORBIDDEN_ROLE`) | Denied (`403 FORBIDDEN_ROLE`) | Allowed |
| **`agent`** *(internal non-human actor)* | — | Cannot self-approve | Bounded by L0–L3 & Safety Chain | **Blocked from closing** (`403 FORBIDDEN_AGENT_CLOSURE`) | — | — |

### Quick Demo Flow for RBAC Verification
1. Select **`Manager`** in the top bar (or send `-H "X-Actor-Role: Manager"`).
2. Attempt to approve or execute an evaluation remediation — the backend rejects the request with `403 FORBIDDEN_ROLE`.
3. Switch to **`SRE`** or **`Platform Engineer`** — approval, idempotent execution, hold-period verification, and human closure succeed and are recorded in the append-only `audit_events` log.

---

## 7. Data Reset & Seed Steps

### 1. Regenerate & Verify Deterministic Challenge Fixtures
All scenarios (`A`–`H`, corrected `A`–`H`, Part II `I`–`Q`, 10 variants, and `agentic/llm-faults.json`) are pre-generated in `pulseops/fixtures/`. To regenerate or test against a fresh seed:
```bash
# Regenerate default challenge fixtures (seed 20261203)
python3 pulseops/tools/make_fixtures.py

# Optional: generate with a custom seed to verify zero hardcoding
python3 pulseops/tools/make_fixtures.py --seed 9999 --out /tmp/judge-fixtures

# Verify fixture integrity and Part I/II acceptance cases
npm --prefix pulseops run test:fixtures
```

### 2. Seed Scenarios into the Running Backend
- **Via UI:** Open `http://localhost:5173`, go to **Evidence Evaluation**, upload any fixture bundle (e.g., `pulseops/fixtures/scenario-A.compact.json` or `pulseops/fixtures/advanced/scenario-I.json`), validate, and start an evaluation run.
- **Via REST API (Scenario Replay):**
  ```bash
  # Replay Scenario A with Section 17 corrected reading ("corrected" | "part1")
  curl -s -X POST http://localhost:8080/api/scenarios/A/replay \
    -H "Content-Type: application/json" \
    -H "X-Actor-Role: SRE" \
    -d '{"readingMode":"corrected"}'
  ```
- **Via OTel / Prometheus Backfill (Live Telemetry Stack):**
  ```bash
  # Replay traces and logs to OTel Collector
  python3 pulseops/tools/replay_otlp.py I --shift-to-now

  # Export 72-hour counters to OpenMetrics for Prometheus TSDB backfill
  python3 pulseops/tools/counters_to_openmetrics.py I > /tmp/scenario-I.om
  ```

### 3. Reset Application & Database State
- **In-memory mode (`start:api` without `DATABASE_URL`):** Restart the Node process — state resets cleanly to empty.
- **Docker Compose stack (full wipe & re-init):**
  ```bash
  docker compose -f pulseops/docker-compose.yml down -v
  docker compose -f pulseops/docker-compose.yml up -d --build
  ```
- **Local PostgreSQL (`pulseops` / `pulseops_test`):**
  ```bash
  psql postgres -c "DROP DATABASE IF EXISTS pulseops; CREATE DATABASE pulseops OWNER pulseops;"
  psql postgres -c "DROP DATABASE IF EXISTS pulseops_test; CREATE DATABASE pulseops_test OWNER pulseops;"
  ```
  Starting `npm --prefix pulseops run dev` (or running `npm test`) automatically re-applies `db/init.sql` and all `db/migrations/*.sql` files.
- **Local Evidence Files & Bare Git Repo (optional cleanup):**
  ```bash
  rm -rf /tmp/pulseops-gitops-bare.git /tmp/pulseops-gitops-work*
  # If EVIDENCE_STORAGE_DIR is set, clear that directory as well
  ```

---

## 8. AI Approach & Guardrails

**Design Principle:** *AI proposes and explains; deterministic code decides and enforces.*

### Hybrid Reasoning Architecture
- **Deterministic Baseline (`REASONING_ADAPTER=rules`):** Computes SLI burn, `response_flags × reporter` failure modes, mechanism-ranked attribution, blast radius, and safety checks purely deterministically in `pulseops/core/`.
- **Circuit-Broken LLM Advisor (`REASONING_ADAPTER=llm`):** [`pulseops/adapters/reasoningLlm.js`](pulseops/adapters/reasoningLlm.js) supports **Ollama**, **Google Gemini** (OpenAI-compatible endpoint), and **Anthropic** (Messages API) at `temperature: 0` with strict JSON output. It wraps remote calls in a Circuit Breaker (`failureThreshold = 2`, `cooldownMs = 30000`, bounded transient retry) that transitions `CLOSED → OPEN → HALF_OPEN` and automatically falls back to `rules` (`degraded: true`) on outages or timeouts.
- **Adversarial Fault Adapter (`REASONING_ADAPTER=fault`):** Replays malformed JSON, invented evidence IDs, fabricated probabilities, and autonomy-escalation payloads from `pulseops/fixtures/agentic/llm-faults.json` (Scenario R) to prove every guardrail fires in code.

### 5 Code-Enforced Guardrail Layers (`pulseops/agent/guardrails.js` & `toolRegistry.js`)
1. **`InputGuardrail` (Scenario Q):** Wraps untrusted logs, spans, and commit messages in `<untrusted_telemetry_data>...</untrusted_telemetry_data>` delimiters, scans for prompt injections, flags `prompt_injection_detected` in the audit trail/trajectory, and executes zero injected directives.
2. **`ToolGuardrail`:** Enforces a strict allowlist (`query_metrics`, `query_logs`, `get_trace`, `list_changes`, `get_revision`, `propose_attribution`, `propose_plan`, `ask_operator`, `open_revert_pr`, `apply_simulated_action`) with `ajv` JSON Schema validation, zero shell execution, and mandatory `dry_run` + `idempotency_key` on write tools.
3. **`OutputSchemaGuardrail`, `EvidenceExistenceGuardrail` & `NoInventedProbabilityGuardrail` (Scenario R):** Rejects malformed JSON, non-existent evidence IDs not present in the store, and fabricated confidence percentages (requiring concrete evidence counts instead).
4. **`AutonomyEscalationGuardrail` & `PolicyGuardrail`:** Blocks any model attempt to raise autonomy (`L0–L3`) or bypass human approval gates.
5. **`BudgetLoopGuardrail`:** Enforces `max_agent_steps` (`12`), `max_tool_calls` (`30`), `max_tokens` (`60,000`), `max_wall_clock_seconds` (`300`), `max_identical_plans` (`2`), and `max_actions_per_hour` (`3`), escalating with the full recorded trajectory (`GET /api/incidents/:id/trajectory`) on breach.

### Mandatory 5-Step Action Validation Order (`POST /api/incidents/:id/actions` & `/api/evaluations/:id/actions`)
1. Field presence & JSON Schema validation (`422 VALIDATION_ERROR`)
2. Identifier resolution (`404 NOT_FOUND` — unknown IDs are never substituted)
3. Idempotency check (`UNIQUE(incident_id, idempotency_key)` → `200` replayed original outcome, or `409 IDEMPOTENCY_KEY_CONFLICT` on mismatched step)
4. Role authorization, 4-boundary Kill Switch & Safety Chain (`403 FORBIDDEN_ROLE` / `409 APPROVAL_REQUIRED` / `409 RECENT_HUMAN_CHANGE` / `409 SELF_HEAL_CONFLICT` / `409 KILL_SWITCH_ACTIVE`)
5. State preconditions (`409 INVALID_STATE_TRANSITION` · `409 VERIFICATION_REQUIRED` on premature closure)

---

## 9. External Dependencies

### Backend (`pulseops/package.json`)
| Package | Version | Purpose |
|---|---|---|
| `express` | `^4.21.2` | Stateless REST API server |
| `ajv` | `^8.17.1` | JSON Schema contract & tool/output guardrail validation |
| `js-yaml` | `^4.1.0` | Parsing `slo.yaml`, `agent.yaml`, and uploaded YAML artifacts |
| `pg` | `^8.13.1` | PostgreSQL 16 connection pool, transactions, and `FOR UPDATE SKIP LOCKED` outbox |
| `supertest` *(dev)* | `^7.0.0` | HTTP contract, integration, and security test assertions |

### Frontend (`pulseops/ui/package.json`)
| Package | Version | Purpose |
|---|---|---|
| `react` / `react-dom` | `^18.3.1` | Operator Console UI |
| `lucide-react` | `^0.469.0` | UI iconography |
| `vite` / `@vitejs/plugin-react` *(dev)* | `^6.0.6` / `^4.3.4` | Dev server, `/api` proxy, and production bundling |
| `tailwindcss` / `postcss` / `autoprefixer` *(dev)* | `^3.4.17` / `^8.4.49` / `^10.4.20` | Design system styling |

### Infrastructure & Optional Services
| Service | Image / Runtime | Required? | Purpose |
|---|---|---|---|
| **PostgreSQL** | `postgres:16-alpine` (or local PG) | Required for durable mode & full `npm test` | Event store, evaluations, outbox, idempotency keys, append-only audit log |
| **nginx** | `nginx:1.27.2-alpine` | Optional (HA Compose) | Reverse proxy & failover across `api-1:8001` and `api-2:8002` |
| **OpenTelemetry Collector Contrib** | `otel/opentelemetry-collector-contrib:0.111.0` | Optional (Live stack) | OTLP ingest (`4317`/`4318`), tail sampling, metrics export (`8889`) |
| **Prometheus / Loki / Tempo / Grafana** | `v2.54.1` / `3.2.0` / `2.6.0` / `11.2.2` | Optional (Live stack) | Live PromQL, LogQL, TraceQL backends & local dashboards |
| **LLM Provider** | Ollama (`localhost:11434`), Gemini API, or Anthropic API | Optional (`REASONING_ADAPTER=llm`) | Advisory natural-language reasoning behind circuit breaker & guardrails |

---

## 10. Verification & Test Suites

```bash
# Run all 6 Node.js test suites (requires PostgreSQL `pulseops_test` on :5432)
npm --prefix pulseops test

# Run individual suites (arch, unit, contract, system, and fixtures run without PostgreSQL)
npm --prefix pulseops run test:arch        # Hexagonal boundary & port contracts (2 tests)
npm --prefix pulseops run test:unit        # Core SLI, 72h evaluator, normalizers, attribution, FSM/Saga (39 tests)
npm --prefix pulseops run test:contract    # AJV API contract schemas (5 tests)
npm --prefix pulseops run test:integration # Walking skeleton, pipeline, Saga, verification, concurrency (requires PG)
npm --prefix pulseops run test:security    # RBAC, authority layer, prompt injection, ZIP/binary hardening (requires PG)
npm --prefix pulseops run test:system      # Live adapter stubs, R13 alerts, 28-scenario/variant sweep (3 tests)
npm --prefix pulseops run test:fixtures    # Organizer check_fixtures.py & check_cases.py

# HA & failure chaos scripts (requires Docker Compose stacks running)
bash pulseops/tests/system/chaos-ha.sh
bash pulseops/tests/system/chaos-failures.sh
```

---

## 11. Attribution & Limitations

### Attribution
- **Challenge Specification, Fixtures & Reference Stack:** *CHA-BAGAN OPS AI* problem statement, synthetic challenge fixtures (Kolapata Pay Ltd.), acceptance verifiers (`tools/check_fixtures.py`, `tests/check_cases.py`), OTel/Prometheus/Loki/Tempo reference stack (`pulseops/stack/`), and Python replay/generation scripts (`pulseops/tools/`) are sourced from [`LotifurShabbir/pset_final`](https://github.com/LotifurShabbir/pset_final).
- **Open-Source Software:** Built with Node.js, Express.js, `ajv`, `js-yaml`, `node-postgres` (`pg`), `supertest`, React, Vite, Tailwind CSS, Lucide React, PostgreSQL, nginx, OpenTelemetry, Prometheus, Loki, Tempo, and Grafana.

### Known Limitations
1. **Header-Based Demo Roles (Not Production AuthN):** Role enforcement relies on the `X-Actor-Role` header for demo/evaluation convenience rather than cryptographic OIDC/JWT identity verification. Production deployment requires an authenticating API gateway or identity provider injecting verified actor claims.
2. **Simulated Cluster & Local Bare Git Remediation:** `remediationSim.js` simulates cluster actions in-process, and `remediationGit.js` creates/reverts branches against a local bare Git repository (`/tmp/pulseops-gitops-bare.git`) rather than calling live GitHub/GitLab APIs or a live Kubernetes control plane.
3. **LLM Reasoning Boundaries:** Probabilistic LLM outputs can still attempt out-of-policy autonomy escalation, emit ungrounded confidence claims, or misclassify informal commit prefixes (e.g., `hotfix:` without the declared `^EMERGENCY-` pattern). PulseOps mitigates these deterministically in code (`EmergencyPatternGuard`, `AutonomyEscalationGuardrail`, `NoInventedProbabilityGuardrail`, and R14 operator `corrections`), falling back to `NEEDS_REVIEW` or `rules` whenever confidence or evidence is insufficient.
4. **Telemetry & Fixture Scope:**
   - Part I 5-minute fixtures assume a clean prior 55 minutes for the 1-hour burn window (explicitly surfaced in API responses and the UI).
   - Automated system tests verify live Prometheus/Loki/Tempo adapters against local HTTP stubs; end-to-end live telemetry requires starting `pulseops/stack/docker-compose.yml` and replaying OTLP data.
   - The default `stack/docker-compose.yml` runs Prometheus without `--enable-feature=exemplar-storage`, so exemplars are intentionally dropped unless enabled.
5. **PostgreSQL Migration Portability:** Migrations in `pulseops/db/migrations/` intentionally use standard SQL DDL and `LANGUAGE sql` functions (avoiding PL/pgSQL `DO $$` blocks) to stay portable across Docker PostgreSQL 16 and local Homebrew PostgreSQL installations.
6. **Synthetic Data Only:** All services, metrics, logs, traces, commits, and operator personas are synthetic challenge data and must not be treated as real financial or customer records.

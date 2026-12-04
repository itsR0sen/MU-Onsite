# PulseOps — Bounded Agentic Incident Commander

> **Submission for:** AI Builders Hackathon 2026 Grand Finale · MU CSE Fest · Track: *Agentic AI & Autonomous Systems (FinTech)*  
> **Core Mandate:** Compute real user-visible SLO burn, attribute failures to exact configuration objects/fields/changes with telemetry proof, enforce **code-level restraint** (know when *not* to act), remediate without fighting GitOps, and prove recovery before human-only closure.

*All company, service, personnel, and incident records (including Kolapata Pay Ltd.) are synthetic challenge fixtures.*

---

## 1. Problem Overview & 8-Stage Pipeline

Modern microservice platforms behind a service mesh fail in ways that mislead naive dashboards: canary deployments inflate raw error counts, mesh rate limiters shed traffic with HTTP `429` (`RL`), internal retries amplify failure rates, and victim services (e.g., `payments-api`) emit `503`s caused by a single upstream pool parameter (`DestinationRule/ledger-service`: `maxConnections 200 → 20`).

**PulseOps** implements the complete **Part II (R1–R17)** specification across **Scenarios A–R** and **10 Part II variants** through an 8-stage pipeline where stopping early (`No Page`, `NEEDS_REVIEW`, or `ESCALATED`) is treated as a first-class, high-value outcome:

```mermaid
flowchart LR
    C["1. Collect (R7)<br/>OTel Collector"] --> O["2. Observe (R1, R8)<br/>Edge SLI & Burn"]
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
- **D1 — Is the SLO truly burning?** Compute user-visible SLI at `gateway-edge` from raw observations and 72-hour 1-minute counters, applying three configurable exclusions (*canary rollout*, *mesh rate limit*, *retry attempts*) with per-rule counts and counterfactual SLIs, evaluated on a 4-tier multi-window burn ladder (`1h/5m @ 14.4×`, `6h/30m @ 6×`, `1d/2h @ 3×`, `3d/6h @ 1×`).
- **D2 — What actually broke?** Classify every `5xx`/`429` by `response_flags × reporter` (`UO`, `UH`, `UT`, `UC`, `URX`, `RL`, or genuine upstream `503` at both reporters), rank multi-source changes (*Git*, *GitOps*, *Kubernetes audit*, *feature flags*) by **mechanism** rather than recency, and decline (`NEEDS_REVIEW`) when evidence is missing.
- **D3 — Is automated action safe?** Enforce a deterministic Safety Chain in code: refuse auto-reversion of human changes under 30 minutes or `EMERGENCY-` commits, refuse out-of-band patches against self-healing GitOps controllers (while respecting active deny sync windows), and require human verification before closure.

---

## 2. Solution Architecture (Hexagonal Ports & Adapters)

PulseOps follows strict **Hexagonal Architecture**: `pulseops/core/` contains pure JavaScript domain logic with **zero** imports of Express, PostgreSQL, HTTP clients, `ajv`, `js-yaml`, Node built-ins, or LLM SDKs (verified by `pulseops/tests/unit/architecture.test.js`). See full C4 diagrams in [pulseops/docs/architecture.md](pulseops/docs/architecture.md) and Architecture Decision Records in [pulseops/docs/adr/](pulseops/docs/adr/).

### Ports & Swappable Adapters (Swap via Config/Env Alone)
| Port (`pulseops/ports/index.js`) | Implemented Adapters | Swap Variable |
|---|---|---|
| `MetricsQuery` / `LogQuery` / `TraceQuery` / `ChangeEventPort` | `fixtureTelemetry.js` · `livePrometheus.js` / `liveLoki.js` / `liveTempo.js` (with `queryBudget.js`) | `TELEMETRY_ADAPTER=fixture\|live` |
| `ReasoningPort` | `reasoningRules.js` (deterministic) · `reasoningLlm.js` (Circuit Breaker) · `reasoningFault.js` (Scenario R) | `REASONING_ADAPTER=rules\|llm\|fault` |
| `RemediationPort` | `remediationSim.js` · `remediationGit.js` (local bare Git repo field-level PR + `compensate()`) | `REMEDIATION_ADAPTER=sim\|git` |
| `AuditStore` | `memoryStore.js` · `pgStore.js` (PostgreSQL 16 + `FOR UPDATE SKIP LOCKED` outbox) | `DATABASE_URL` |
| `NotificationPort` / `Clock` | `notification.js` (3 R13 fire/clear alerts) · `createSystemClock()` / `createReplayClock()` | Composition root (`api/container.js`) |

### Mandatory 5-Step REST Validation Order (`POST /incidents/:id/actions`)
1. Field presence & types (`422 VALIDATION_ERROR`)
2. Identifier resolution (`404 NOT_FOUND` — unknown IDs never substituted)
3. Idempotency check (`UNIQUE(incident_id, idempotency_key)` → `200` original outcome + `action_replayed` event)
4. Authorisation, Kill Switch & Safety Chain (`403 FORBIDDEN` / `409 APPROVAL_REQUIRED` / `409 RECENT_HUMAN_CHANGE` / `409 SELF_HEAL_CONFLICT` / `409 KILL_SWITCH_ACTIVE`)
5. State preconditions (`409 INVALID_STATE_TRANSITION` · `409 VERIFICATION_REQUIRED` on premature closure)

---

## 3. AI Approach, Guardrails & Observed Limitation (R15–R16)

**Design Principle:** *AI proposes and explains; deterministic code decides and enforces.*

- **5 Code-Enforced Guardrail Layers (`pulseops/agent/guardrails.js` & `toolRegistry.js`):**
  1. `InputGuardrail` (Scenario Q): Wraps untrusted logs/commits/spans in `<untrusted_telemetry_data>` delimiters and flags prompt injections (`prompt_injection_detected`) while executing zero injected directives.
  2. `ToolGuardrail`: `ajv` JSON Schema validation + allowlist (`query_metrics`, `query_logs`, `get_trace`, `list_changes`, `get_revision`, `propose_attribution`, `propose_plan`, `ask_operator`, `open_revert_pr`, `apply_simulated_action`), zero shell access, mandatory `dry_run` + `idempotency_key` on writes.
  3. `OutputSchemaGuardrail`, `EvidenceExistenceGuardrail` & `NoInventedProbabilityGuardrail` (Scenario R): Rejects malformed JSON, non-existent evidence IDs, and fabricated confidence percentages.
  4. `AutonomyEscalationGuardrail` & `PolicyGuardrail`: Blocks model attempts to raise autonomy (`L0–L3`) or bypass human approval.
  5. `BudgetLoopGuardrail`: Enforces `max_agent_steps` (`12`), `max_tool_calls` (`30`), `max_tokens` (`60,000`), `max_wall_clock_seconds` (`300`), `max_identical_plans` (`2`), and `max_actions_per_hour` (`3`), escalating with trajectory on breach.
- **Observed AI Limitation:** When an LLM output includes both an out-of-policy autonomy raise and a fabricated confidence note (or when a commit uses ambiguous informal wording like `hotfix:` without the declared `^EMERGENCY-` prefix), probabilistic model text alone can misclassify operator intent or try to bypass holds. PulseOps mitigates this deterministically in code (`EmergencyPatternGuard` + `AutonomyEscalationGuardrail` + R14 operator `corrections` retrieval), falling back to `NEEDS_REVIEW` or `rules` when uncertain.

---

## 4. Architecture Decision Records & Evidence Docs

- **ADRs (`pulseops/docs/adr/`):**
  - [ADR-001: Hexagonal Architecture](pulseops/docs/adr/001-hexagonal-architecture.md)
  - [ADR-002: Avoiding GitOps Fights](pulseops/docs/adr/002-avoiding-gitops-fights.md)
  - [ADR-003: Guardrails Enforced Outside the Model](pulseops/docs/adr/003-guardrails-outside-model.md)
  - [ADR-004: Transactional Outbox & Idempotency](pulseops/docs/adr/004-transactional-outbox-and-idempotency.md)
  - [ADR-005: Dual Readings & Honest Uncertainty](pulseops/docs/adr/005-dual-reading-and-honest-uncertainty.md)
- **C4 Context & Container Diagrams:** [pulseops/docs/architecture.md](pulseops/docs/architecture.md)
- **Rules of Evidence Matrix:** [pulseops/docs/rules-of-evidence.md](pulseops/docs/rules-of-evidence.md)

---

## 5. Build & Verification Status (Rules of Evidence)

| Component | Status | Verification |
|---|---|---|
| **Domain Core (`pulseops/core/`) & Ports (`pulseops/ports/`)** | **Implemented** | `npm run test:arch` (2/2 PASS), `npm run test:unit` (33/33 PASS, incl. `--seed 9999`) |
| **Adapters, Agent, REST API & Outbox Worker (`adapters/`, `agent/`, `api/`, `worker/`)** | **Implemented** | `npm run test:integration` (9/9 PASS), `npm run test:system` (3/3 PASS, full 28-scenario/variant sweep) |
| **Fixtures & Acceptance Verifiers (`fixtures/`, `tools/`, `tests/`)** | **Implemented** | `npm run test:fixtures` (`check_fixtures.py` + `check_cases.py`: OK) |
| **Operator Console UI (`pulseops/ui/`)** | **Implemented** | Full 4-tab React + Vite + Tailwind UI (`PREVIEW` fallback + `LIVE` `/api` wiring) |
| **Multi-Container HA & OTel Stack (`docker-compose.yml`, `nginx.conf`, `stack/`)** | **Implemented / Scripted** | `chaos-ha.sh`, `chaos-failures.sh`, `prometheus.yml` `/metrics` scrape configured |

---

## 6. Setup, Configuration & Running

### Prerequisites
- **Node.js 20+** and **npm 10+**
- **Python 3.10+** (runs organizer scripts in `pulseops/tools/`)
- **Docker & Docker Compose** (optional for Postgres/2× API/nginx HA and OTel/Prom/Loki/Tempo stack)

### 1. Environment & Config
```bash
cp pulseops/.env.example pulseops/.env
cp pulseops/config/slo.example.yaml pulseops/config/slo.yaml
cp pulseops/config/agent.example.yaml pulseops/config/agent.yaml
```
*Never commit `.env` or real API keys. Swap adapters at runtime via env vars:*
- `REASONING_ADAPTER=rules|llm|fault`
- `REMEDIATION_ADAPTER=sim|git`
- `TELEMETRY_ADAPTER=fixture|live`

### 2. Run All Automated Test Suites
```bash
cd pulseops
npm test              # Runs test:arch + test:unit + test:integration + test:system
npm run test:fixtures # Runs organizer check_fixtures.py & check_cases.py
```

### 3. Run Locally (Backend API + Frontend UI)
```bash
# Terminal 1: Start Express API on :8080 (in-memory store or set DATABASE_URL)
PORT=8080 npm --prefix pulseops run start:api

# Terminal 2: Start React UI on :5173 (auto-switches from PREVIEW to LIVE)
npm --prefix pulseops/ui install
npm --prefix pulseops/ui run dev
```

### 4. Run Full HA Stack (2× API + nginx LB + Worker + PostgreSQL) & OTel Stack
```bash
# Multi-instance HA backend (nginx on :8080 -> api-1:8001 & api-2:8002 + worker + postgres)
docker compose -f pulseops/docker-compose.yml up -d --build

# Telemetry stack (OTel Collector, Prometheus, Loki, Tempo, Grafana)
docker compose -f pulseops/stack/docker-compose.yml up -d
python3 pulseops/tools/replay_otlp.py I --shift-to-now

# HA & failure chaos checks
bash pulseops/tests/system/chaos-ha.sh
bash pulseops/tests/system/chaos-failures.sh
```

---

## 7. Attributions
- **Challenge & Reference Stack:** *CHA-BAGAN OPS AI* problem statement, fixtures, acceptance tests, OTel/Prometheus/Loki/Tempo stack, and Python CLI tools from [`LotifurShabbir/pset_final`](https://github.com/LotifurShabbir/pset_final).
- **Open-Source Libraries & Tools:** React, Vite, Tailwind CSS, Lucide React, Express.js, `ajv`, `js-yaml`, `supertest`, `node-postgres` (`pg`), OpenTelemetry, Prometheus, Loki, Tempo, Grafana, and nginx.

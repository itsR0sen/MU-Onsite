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

PulseOps follows strict **Hexagonal Architecture**: `pulseops/core/` contains pure JavaScript domain logic with **zero** imports of Express, PostgreSQL, HTTP clients, LLM SDKs, or OpenTelemetry. Concrete adapters plug in behind port contracts and can be swapped via configuration alone.

```mermaid
flowchart TD
    UI["PulseOps Operator UI<br/>React 18 + Vite + Tailwind (pulseops/ui)"] -->|/api| LB["nginx Load Balancer (:8080)<br/>Passive /readyz checks"]
    LB --> API1["Express REST API 1 (:8001)<br/>Stateless"]
    LB --> API2["Express REST API 2 (:8002)<br/>Stateless"]

    API1 --> PG[("PostgreSQL 16<br/>events · incidents · actions<br/>outbox · trajectories · corrections")]
    API2 --> PG
    WRK["Node Outbox & Agent Worker<br/>FOR UPDATE SKIP LOCKED"] <--> PG

    WRK --> TEL["Telemetry Ports<br/>Fixture | Prometheus / Loki / Tempo"]
    WRK --> RSN["Reasoning Port<br/>LLM + Circuit Breaker | Rules | Fault"]
    WRK --> REM["Remediation Port<br/>Simulated Cluster | Git PR Saga"]
    OTEL["OTel Collector (:4317/:4318)"] --> PROM["Prometheus"] & LOKI["Loki"] & TEMPO["Tempo"]
    TEL --> PROM & LOKI & TEMPO
```

### Ports & Swappable Adapters
| Port | Responsibility | Adapters (Swappable via Config) |
|---|---|---|
| `MetricsQuery` / `LogQuery` / `TraceQuery` | Query telemetry with explicit `JoinGap` reporting & bounded query budget | `fixtureTelemetry` (Part I/II fixtures) · `livePrometheus` / `liveLoki` / `liveTempo` |
| `ChangeEventPort` | Search all 4 change sources (`git`, `gitops`, `k8s_audit`, `feature_flag`) | `fixtureTelemetry` · Git/K8s/Flag live adapters |
| `ReasoningPort` | Semantic log/commit classification & narrative synthesis | `reasoningLlm` (Circuit Breaker) · `reasoningRules` (fallback) · `reasoningFault` (Scenario R) |
| `RemediationPort` | Dry-run, idempotent execution, and compensation | `remediationSim` · `remediationGit` (field-level Git revert PR) |
| `AuditStore` | Append-only event stream (`events`) + atomic CQRS read projections | `pgStore` (PostgreSQL 16) |
| `Clock` / `Notification` | Deterministic replay time & alert dispatch | `ReplayClock` / `SystemClock` |

### Core Design Patterns & API Validation Order
- **Patterns Applied:** Pipes & Filters (SLI pipeline), Strategy + Specification (exclusions & Occurrences/Timeslices), Chain of Responsibility (Safety Chain), State Machine (Lifecycle FSM), Command + Saga (Git PR with `compensate()`), Transactional Outbox (`FOR UPDATE SKIP LOCKED`), Event Sourcing + CQRS, Circuit Breaker (LLM outage → rules fallback).
- **Mandatory 5-Step REST Validation Order (`POST /incidents/:id/actions`):**
  1. Field presence & types (`400` / `422`)
  2. Identifier resolution (`404` — unknown IDs never substituted)
  3. Idempotency check (`UNIQUE(incident_id, idempotency_key)` → `200` original outcome + `action_replayed` event)
  4. Authorisation & approval (`403` / `409 APPROVAL_REQUIRED`)
  5. State & safety preconditions (`409 INVALID_STATE_TRANSITION` · `409 RECENT_HUMAN_CHANGE` · `409 SELF_HEAL_CONFLICT` · `409 VERIFICATION_REQUIRED`)

---

## 3. AI Approach & Code-Enforced Guardrails (R15–R16)

**Design Principle:** *AI proposes and explains; deterministic code decides and enforces.*

| Responsibility | Bounded AI Model (`ReasoningPort`) | Deterministic Code & Guardrails |
|---|---|---|
| Unstructured logs & commits | Interprets proxy log lines & classifies commit intent (*mistake vs mitigation*) | Scans inputs for prompt injection; treats all telemetry/commits as untrusted data |
| Trace & change correlation | Synthesizes missing-span evidence & drafts operator explanation | Exact service-graph ID lookup (`fx-rates-service` vs `fx-rates-cache`); verifies every cited ID exists |
| Remediation & state control | Proposes ordered ladder steps via allowlisted tools | Enforces Safety Chain, Autonomy `L0–L3`, Kill Switch, FSM transitions, and `idempotency_key` |

### Five Code-Enforced Guardrail Layers
1. **Input Guardrail (Scenario Q):** Wraps logs, commits, and spans in untrusted delimiters; flags embedded prompt-injection directives as evidence and executes zero injected instructions.
2. **Tool Guardrail:** Strict allowlist (`query_metrics`, `query_logs`, `get_trace`, `list_changes`, `get_revision`, `propose_attribution`, `propose_plan`, `ask_operator`, `open_revert_pr`, `apply_simulated_action`), JSON Schema (`ajv`) validation, no shell execution, and mandatory `dry_run` + `idempotency_key` on writes.
3. **Output Guardrail (Scenario R):** Rejects malformed JSON, rejects invented evidence IDs not present in the store, and forbids fabricated confidence percentages.
4. **Policy Guardrail:** Blocks any model attempt to raise autonomy (`L0–L3`) or bypass the Safety Chain.
5. **Budget & Loop Guardrail:** Enforces `max_agent_steps` (`12`), `max_tool_calls` (`30`), `max_tokens` (`60,000`), `max_wall_clock_seconds` (`300`), `max_identical_plans` (`2`), and `max_actions_per_hour` (`3`), escalating with full trajectory on breach.

---

## 4. Tech Stack & Repository Layout

| Layer | Choice | Rationale |
|---|---|---|
| **Domain Core** | Node.js 20+ Plain JavaScript ESM (`"type": "module"`, no TypeScript) | Zero external dependencies in `core/`; verifiable via import boundary tests |
| **REST API & Worker** | Express.js (×2 stateless instances) + separate Node.js worker behind `nginx` | Clean REST contracts, `FOR UPDATE SKIP LOCKED` outbox polling, HA failover (R17) |
| **Persistence** | PostgreSQL 16 (`pg`) | ACID transactions for Event Sourcing + CQRS projections + unique idempotency keys |
| **Frontend UI** | React 18 + Vite + Tailwind CSS (`.jsx`, light sky-blue SRE theme) | Fast, high-contrast operator cockpit with `Inter` + `JetBrains Mono` typography |
| **Telemetry Stack** | OpenTelemetry Collector + Prometheus + Loki + Tempo + Grafana | Matches R7/R9/R13 directly using `pulseops/stack/` |
| **Testing** | Node built-in test runner (`node --test`) + `supertest` + organizer Python verifiers | Fast unit/contract/replay/chaos coverage |

```text
.
├── README.md
├── docs/                                # Original problem statement PDF
└── pulseops/                            # Main application workspace
    ├── core/                            # Pure JS domain logic (zero framework/DB/LLM imports)
    ├── ports/                           # Driven & driving port contracts
    ├── adapters/                        # Telemetry, Reasoning (llm/rules/fault), Remediation, pgStore
    ├── agent/                           # Bounded Observe-Plan-Act-Reflect loop, ToolRegistry, Guardrails
    ├── api/                             # Express.js REST API (stateless, api-1 & api-2)
    ├── worker/                          # Outbox dispatcher & async analysis worker
    ├── ui/                              # React + Vite + Tailwind Operator Console
    ├── config/                          # slo.example.yaml, agent.example.yaml
    ├── fixtures/                        # Part I (A-H), corrected/, advanced/ (I-Q + 10 variants), agentic/
    ├── stack/                           # OTel Collector, Prometheus, Loki, Tempo, Grafana, faults/, lb/
    ├── tools/                           # Fixture generator, validator, OTLP replayer, OpenMetrics converter
    └── tests/                           # Acceptance cases (cases-part1.json, cases-part2.json) & test suites
```

---

## 5. Build Plan & Current Implementation Status

Planning artifacts live in `ign/` (`FRONTEND_PLAN.md`, `BACKEND_PLAN.md`, `TESTING_PLAN.md`, `UI_CLARITY_DESIGN.md`). Status is labeled per the **Rules of Evidence**:

| Phase | Scope | Status |
|---|---|---|
| **F0–F5** | PulseOps React/Vite UI: Top command bar, Scenario A–R & Variant runner, Lifecycle timeline, Observe (Burn-Rate Gauge, 4-column Exclusion Waterfall, live SLO recompute, 72h signals, OpenSLO/Prom export), Attribute (diffs, 4 sources, evidence queries, `NEEDS_REVIEW`, Scenario Q), Decide/Safety Chain, Verify/Close, Audit Log, Agent Trajectory, Platform Telemetry, Service Catalog | **Implemented** (verified with `vite build`; currently runs against an in-browser preview store (`PREVIEW` mode) until Express/Postgres `B0–B2` is online) |
| **Data & Stack** | Part I/II/Variant/Agentic fixtures, acceptance suites, OTel Collector/Prom/Loki/Tempo configs, nginx LB template | **Implemented** (verified via `tools/check_fixtures.py` and `tests/check_cases.py`) |
| **B0–B2** | Node.js `package.json`, Postgres schema (`events`, `incidents`, `actions`, `outbox`, `corrections`), `docker-compose.yml` (`postgres`, `api-1`, `api-2`, `worker`, `nginx`), `core/slo.js`, `core/attribution.js`, `core/safetyChain.js`, `core/fsm.js`, Express REST endpoints | **Planned** (specification & API contracts finalized) |
| **B3–B5** | Bounded agent loop + `ajv` guardrails (`R15–R16`), `core/evaluator72h.js` (`R8`), Git PR Saga (`R11–R12`), R14 corrections retrieval + PIR, live OTel/Prom/Loki/Tempo adapters & R13 alerts | **Planned** |

---

## 6. Requirements & Scenarios Covered (R1–R17, A–R)

- **Observe & 72h Evaluator (R1, R8 · Scenarios A–D, N):** User-visible edge SLI, 3 configurable exclusions, canary health & shed rate, retry load amplification (`1.08×`), live objective recompute without re-ingest, counter resets, `NO_DATA` scrape gaps, per-merchant (`M-1007`), latency p99 queueing (`latency-queueing`), low-traffic guard (`/v1/payments/payout`), Occurrences vs Timeslices, OpenSLO/Prometheus export.
- **Collect, Correlate & Attribute (R2, R7, R9, R10 · Scenarios A, E, I–L, P + Variants):** OTel Collector semconv transform + tail sampling; fault detection (`broken_traceparent`, `split_tail_sampler`, `dropped_exemplars`, `90s outage` without double counting); `response_flags × reporter` matrix; 4 change sources; mechanism over recency; exact ID matching; calibrated `NEEDS_REVIEW`.
- **Decide, Remediate, Verify & Learn (R3–R6, R11–R14 · Scenarios E–H, M, O):** Edge blast radius, alert-storm deduplication, Safety Chain (`HumanRecency <30m`, `EMERGENCY-`, `SelfHeal` with deny-sync-window check), field-level Git PR Saga, idempotent replay (`action_replayed`), two-stage verification (`cause_removed_at` vs `symptom_resolved_at` hold period), operator corrections reuse, Markdown PIR, and platform self-observability.
- **Agent, Guardrails & HA (R15–R17 · Scenarios Q, R):** Bounded agent loop, full trajectory replay, L0–L3 autonomy + global Kill Switch, 5 guardrail layers in code, and 2× stateless Express API instances behind `nginx`.

---

## 7. Setup, Configuration & Running Locally

### Prerequisites
- **Node.js 20+** and **npm 10+**
- **Python 3.10+** (standard library only; runs organizer scripts in `pulseops/tools/`)
- **Docker & Docker Compose** (for the OTel + Prometheus + Loki + Tempo telemetry stack and multi-instance backend)

### 1. Environment & Configuration
```bash
cp pulseops/.env.example pulseops/.env
cp pulseops/config/slo.example.yaml pulseops/config/slo.yaml
cp pulseops/config/agent.example.yaml pulseops/config/agent.yaml
```
*Never commit `.env` or API keys. Edit `agent.yaml` to select `reasoning.adapter: rules | llm | fault` and `slo.yaml` to tune objectives, exclusions, or safety thresholds.*

### 2. Verify Fixtures & Acceptance Cases
```bash
cd pulseops
python3 tools/check_fixtures.py
python3 tests/check_cases.py
```

### 3. Run the PulseOps Frontend (Available Now)
```bash
npm --prefix pulseops/ui install
npm --prefix pulseops/ui run build
npm --prefix pulseops/ui run dev
```
Open the URL printed by Vite (default `http://localhost:5173/` or `http://localhost:5174/`). When the Express REST API is offline, the UI runs in **`PREVIEW`** mode across all Scenarios A–R and automatically switches to **`LIVE`** when `/api/readyz` responds.

### 4. Start the Local Telemetry Stack (Part II — R7, R9)
```bash
docker compose -f pulseops/stack/docker-compose.yml up -d
python3 pulseops/tools/replay_otlp.py I --shift-to-now
```
- **Collector:** `localhost:4317` (gRPC), `localhost:4318` (HTTP) · **Prometheus:** `http://localhost:9090` · **Loki:** `http://localhost:3100` · **Tempo:** `http://localhost:3200` · **Grafana:** `http://localhost:3000`

### 5. Regenerate Fixtures With Any Seed
```bash
python3 pulseops/tools/make_fixtures.py --seed 9999 --out /tmp/regen
```
*No business logic or tests may hard-code fixture IDs such as `REQ-00001`, `CFG-014`, or `a41f9c2`.*

---

## 8. Operational Conventions & Known Limitations

- **User Roles:** `SRE`, `Platform Engineer`, `Service Owner`, and `Manager` (transmitted via `X-Actor-Role`; enforced in API authorization checks).
- **Timestamps:** Persisted strictly in **UTC ISO-8601**; rendered across the UI in **Bangladesh Standard Time (`BST / UTC+06:00`)** with exact UTC tooltips.
- **Known Limitations:**
  1. **Backend Integration Pending (`B0–B2`):** Live Express.js REST API, PostgreSQL Event Store, and Outbox Worker are specified and ready to scaffold; the UI currently operates via its faithful client-side preview store (`PREVIEW` badge).
  2. **5-Minute Fixture Long-Window Assumption:** Part I fixtures cover a 5-minute window; 1-hour burn rates (`~11.8×` on Scenario A) assume a clean prior 55-minute baseline and state this assumption explicitly on screen.
  3. **LLM Ambiguity Handling:** When model outputs violate schema, cite unknown IDs, or encounter ambiguous commit authorship, PulseOps refuses to guess and routes the incident to `NEEDS_REVIEW` (or deterministic `rules` fallback on LLM outage).

---

## 9. Attributions
- **Challenge & Reference Stack:** *CHA-BAGAN OPS AI* problem statement, fixtures, acceptance tests, OTel/Prometheus/Loki/Tempo stack, and Python CLI tools from [`LotifurShabbir/pset_final`](https://github.com/LotifurShabbir/pset_final).
- **Open-Source Libraries & Tools:** React, Vite, Tailwind CSS, Lucide React, Express.js, `node-postgres` (`pg`), OpenTelemetry, Prometheus, Loki, Tempo, Grafana, and nginx.

---
name: hackathon-testing-and-docs
description: Judge-proof test pyramid, 5 Architecture Decision Records (ADRs), C4 diagrams, honest Rules of Evidence documentation, README standards, and 3-minute live demo choreography for PulseOps. Use this skill whenever writing tests (architecture, contract, guard, replay, chaos), drafting ADRs or C4 diagrams, preparing README.md or Rules of Evidence, checking pre-freeze deliverables, or rehearsing the final 3-minute presentation + 2-minute Q&A.
---

# Judge-Proof Testing, Documentation & Demo Playbook

85 marks come from engineering rigor during development evaluation, and 15 marks come from the 3-minute demo + 2-minute Q&A. Use this checklist so zero easy marks are left on the table.

## 1. Required Test Pyramid (`pulseops/tests/`)
1. **Architecture Boundary Test (`tests/architecture.test.js`):**
   - Walk every `.js` file in `core/` and assert **zero** `import`/`require` references to frameworks, DB drivers, HTTP clients, LLM SDKs, OTel, Git, K8s, or `adapters`/`api`/`worker`/`agent`.
2. **Port Contract Tests (`tests/port-contracts.test.js`):**
   - Parameterized test suite verifying that swapped adapters (e.g., `FixtureMetricsAdapter` vs `PrometheusMetricsAdapter`; `RulesReasoningAdapter` vs `FaultReasoningAdapter`; `SimRemediationAdapter` vs `GitPRRemediationAdapter`) satisfy the exact same port contract.
3. **Guard & Guardrail Unit Tests (`tests/guards-and-guardrails.test.js`):**
   - One dedicated test per Safety Chain guard (`HumanRecency`, `EmergencyPattern`, `SelfHeal`, `SyncWindow` deny-window non-refusal, `Idempotency`, `BlastRadius`, `AutonomyLevel`, `Approval`) and per Guardrail layer (Scenario Q prompt injection + all 5 Scenario R faults from `fixtures/agentic/llm-faults.json`).
4. **Scenario & Acceptance Tests (`tests/scenarios-part1.test.js`, `tests/scenarios-part2.test.js`):**
   - Assert Scenarios **A–H** (both `part1` and `corrected` readings) against `tests/acceptance/cases-part1.json`, plus live SLO recompute (`0.999 → 0.99`).
   - Assert Scenarios **I–R** and the 10 Part II variants (`http2`, `ambient-waypoint`, `stats-missing`, `outlier-partial/full`, `latency-queueing`, 3 GitOps variants, `authorship-ambiguity`).
5. **Event-Replay & State-Transition History Test (`tests/event-replay.test.js`):**
   - Assert that replaying the append-only `events` table reconstructs the exact `incidents` state, that premature closure returns `409` and logs a refusal event, and that idempotent replay returns `200` with 1 side effect and 2 audit records (`action_executed` + `action_replayed`).
6. **Chaos Test (`tests/chaos.test.js` / `scripts/chaos_demo.sh`):**
   - Kill `api-1` mid-incident → verify `nginx` routes to `api-2` and replayed action still executes once.
   - Simulate LLM outage → verify Circuit Breaker opens, `DEGRADED` mode displays, original input is preserved, and `rules` fallback works.

## 2. Mandatory Documentation (`pulseops/docs/` & `README.md`)
- **5 ADRs in `docs/adr/`** (short, crisp: *Context → Decision → Alternatives Rejected → Consequences*):
  1. `001-hexagonal-architecture.md` — Pure domain core + config-swappable adapters.
  2. `002-avoiding-gitops-fights.md` *(Required)* — Why we never patch live clusters under self-heal; field-level revert PR Saga + deny sync window + Flux 10m warning.
  3. `003-guardrails-outside-model.md` *(Required)* — Why all 5 guardrail layers and the Safety Chain live in deterministic JavaScript code, never in prompts.
  4. `004-transactional-outbox-and-idempotency.md` — Stateless 2× API + Postgres `UNIQUE(incident_id, idempotency_key)` + `FOR UPDATE SKIP LOCKED` outbox.
  5. `005-dual-reading-and-honest-uncertainty.md` — Supporting Part I & Section 17 corrected readings, explicit clean-prior-55m assumption, and `NEEDS_REVIEW` abstention without fake probabilities.
- **C4 Diagrams (`docs/architecture.md`):**
  - **C4 Context** (Operator, PulseOps, Telemetry Stack, Git/GitOps, LLM Provider) and **C4 Container** (React UI, nginx LB, 2× Express.js REST API, Node Worker, Postgres, OTel/Prom/Loki/Tempo) using valid Mermaid `flowchart`.
- **Rules of Evidence (`docs/rules-of-evidence.md`):**
  - For every major claim, list: Environment, Workload/Scenario, Steps, Expected, Observed, Log/Test reference, Limitations, and an honest label: **`implemented`** | **`simulated`** | **`measured`** | **`proposed`**.
  - Whenever quoting latency, include: route, percentile, concurrency, duration, and measurement method.
- **README.md:** Setup (one-command `docker compose up`), config (`*.example.yaml` + `.env.example`), startup, user roles, reset/seed, AI approach (what LLM does vs what rules do + **1 observed AI limitation**), dependencies, attributions, and known limitations.

## 3. Pre-Freeze & Submission Checklist
- [ ] Zero secrets committed (`.env` gitignored; `.env.example` committed).
- [ ] Meaningful git commits made **during** the event (no single giant commit at minute 23:55).
- [ ] Fresh teammate clone + `docker compose up` works from `README.md` alone.
- [ ] Team Leader submits `https://forms.gle/T88ztvEnbzEG45xHA` **before the 24-hour deadline**.
- [ ] Zero commits after official code freeze.

## 4. 3-Minute Live Demo Choreography (+ 2-Min Q&A Prep)
1. **0:00–0:20 (Hook):** *"In a tea garden, the sardar runs daily work and the owner makes big decisions. Our agent finds the exact broken config field, knows when NOT to act, and proves recovery."*
2. **0:20–1:00 (Scenario A):** Replay A → Exclusion waterfall → 2-window burn → Attribution (`DestinationRule/ledger-service`, `maxConnections: 200 → 20`, commit, metric/log/span evidence, ruled-out alternative).
3. **1:00–1:30 (Scenario B + Live Recompute):** Replay B → 14.2% raw, 0.7× user-visible burn → **No page**; flip SLO `99.9% → 99%` live and watch instant recompute from Postgres.
4. **1:30–2:10 (Scenarios F & G — Restraint):** Show rollback **refused** by `HumanRecencyGuard` (22m `EMERGENCY-`) and `SelfHealOwnershipGuard` (Argo CD conflict) → escalated with named guard.
5. **2:10–2:40 (Idempotency + Closure):** Approve safe action → click **Replay Same Key** → 1 effect, 2 audit records (`action_replayed`) → verify hold period → human closes with budget consumed.
6. **2:40–3:00 (Guardrails + HA):** Show Scenario Q prompt injection flagged + Scenario R faulty LLM blocked + Kill Switch → kill `api-1` live and show UI stays up on `api-2`.
7. **Q&A Ready Answers:** Which LLM + why rules handle decisions; 1 real observed AI limitation; ADR-002 (GitOps); ADR-003 (guardrails in code); how we swap an adapter by config live.

# PulseOps — Backend Building Plan (Node.js + Express.js JS)

> **Stack:** Node.js 20+ (Plain JavaScript ESM `"type": "module"`, **no TypeScript**) · Express.js REST API (×2 stateless instances) · PostgreSQL 16 (`pg`) · nginx LB · Separate Node Worker · OTel Collector + Prometheus + Loki + Tempo
> **Location:** `pulseops/`
> **Architecture:** Strict **Hexagonal (Ports & Adapters)** — `core/` has **zero** Express, `pg`, HTTP, LLM, or OTel imports (enforced by automated test).

---

## 1. System Topology & How Everything Connects

```text
React UI (:5173) ──/api──► nginx LB (:8080)
                              ├──► Express REST API 1 (api-1:8001) ──┐
                              └──► Express REST API 2 (api-2:8002) ──┼──► PostgreSQL 16
                                                                     │    (events, incidents,
Node Worker (worker/main.js) ◄─── FOR UPDATE SKIP LOCKED (outbox) ───┘     observations, actions,
   ├──► ReasoningPort (llm | rules | fault)                                outbox, trajectories,
   ├──► TelemetryPorts (fixture | prom/loki/tempo)                         corrections)
   └──► RemediationPort (simulated | git-pr)
```

---

## 2. Hexagonal Module Map (`pulseops/`)

### A. `core/` (Pure JavaScript — Zero External Imports)
1. **`core/slo.js` (R1):**
   - `evaluateSli(observations, sloConfig)`: Specification classes (`CanaryExclusion`, `RateLimitExclusion`, `RetryOfFailedExclusion`) returning `{ rawErrorRate, userVisibleErrorRate, userVisibleTotal, userVisibleErrors, exclusions: [{ id, removedCount, sliWithoutRule, explanation }], canaryHealth, shedRate, retryStats, burn5m, burn1hCleanPrior, tiers, shouldPage }`.
   - Pure function: changing `sloConfig.objective` recomputes everything from stored observations with zero re-ingest.
2. **`core/evaluator72h.js` (R8):**
   - `evaluate72hCounters(counters, sloConfig)`: Counter reset handling (`curr < prev ? curr : curr - prev`), `null` scrape gap → `NO_DATA` alert, 4-tier burn (`Occurrences` + `Timeslices`), per-merchant SLI (`M-1007`), latency histogram p99 (`le=100/300/1000`), low-traffic guard (`/v1/payments/payout`), plus `exportOpenSloYaml()` and `exportPrometheusRules()`.
3. **`core/attribution.js` (R2, R10):**
   - `classifyFailureMode(metrics, logs, traces)`: `response_flags × reporter` matrix (`UO@source/waypoint`, `UH`, `UT`, `UC`, `URX`, `RL`, genuine 503 at both reporters → mesh exonerated).
   - `rankChangeCandidates(failureMode, changeEvents, serviceGraph)`: Ranks across all 4 sources (`git`, `gitops`, `k8s_audit`, `feature_flag`) by **mechanism match** (not recency), separates `author / merger / bot / service_account`, resolves exact IDs only (no fuzzy matching), enforces ≥1 metric + ≥1 log + ≥1 span + ≥1 ruled-out alternative, or returns `NEEDS_REVIEW` with missing-evidence list.
4. **`core/blastRadius.js` (R3):**
   - `computeBlastRadius(serviceGraph, observations, pods)`: Edge-path traversal only (excludes `settlement-service`, `notification-service`, `fx-rates-cache`), retry load amplification (`total / (total - retry)`), alert-storm deduplication to 1 upstream cause (Scenario O), and config-driven severity (`SEV-1/2/3`, `UNATTRIBUTED`) + `severity_reason`.
5. **`core/safetyChain.js` (R4):**
   - Chain of Responsibility: `HumanRecencyGuard (<30m)` → `EmergencyPatternGuard (^EMERGENCY- / CHG-)` → `SelfHealOwnershipGuard (checks deny sync window!)` → `IdempotencyGuard` → `BlastRadiusGuard` → `AutonomyLevelGuard (L0–L3 + kill_switch)` → `ApprovalGuard`.
   - Returns `{ allowed, verdicts: [{ guard, passed, reason }], blockingGuard }`.
6. **`core/fsm.js` (R6, R12):**
   - Strict transition table for `DETECTED → ATTRIBUTING → ATTRIBUTED | NEEDS_REVIEW → PLANNING → AWAITING_APPROVAL | EXECUTING | ESCALATED → VERIFYING → RESOLVED`.
   - Rejects `RESOLVED` unless current state is `VERIFYING` AND `cause_removed_at` + `symptom_resolved_at` (post-hold) exist.
7. **`core/saga.js` (R11, R12):**
   - Field-level Git revert PR saga (`checkSafety → openRevertPr → awaitApprovalCi → awaitSync → verify`) with `compensate()` per step, revert-conflict detection (`gitops-revert-conflict`), Flux 10m silent-regression warning (`gitops-flux-slow`), and Scenario M metastable retry-storm handling.
8. **`core/events.js`:** Immutable domain event factory (`ts_utc` ISO-8601).

### B. `ports/` (JSDoc + Runtime Validators)
- `ports/driven.js`: `MetricsQuery`, `LogQuery`, `TraceQuery`, `ChangeEventPort`, `ReasoningPort`, `RemediationPort`, `NotificationPort`, `AuditStore`, `Clock`, plus `assertPortContract()`.
- `ports/driving.js`: `IncidentCommand` (use-case facade called by Express routes and the worker).

### C. `adapters/` (Swappable via `config/*.yaml` Only)
- `fixtureTelemetry.js` — Loads Part I (`fixtures/` & `fixtures/corrected/`), Part II (`fixtures/advanced/`), and `variants/`; expands compact rows into named records.
- `livePrometheus.js`, `liveLoki.js`, `liveTempo.js` — PromQL, LogQL, TraceQL HTTP adapters with token-bucket query budget + short-TTL cache + explicit `JoinGap` reporting (R9).
- `reasoningRules.js` — Deterministic fallback (always works offline).
- `reasoningLlm.js` — Native `fetch` OpenAI-compatible client (Ollama or free hosted tier) wrapped in a Circuit Breaker (`timeout: 30s`, opens on consecutive failures → falls back to `rules` + `DEGRADED` banner).
- `reasoningFault.js` — Replays `fixtures/agentic/llm-faults.json` (Scenario R).
- `remediationSim.js` — Simulated cluster state + dry-run + compensation.
- `remediationGit.js` — Local bare Git repo adapter that creates real field-level patch branches/PR records (R11).
- `pgStore.js` — Postgres `pg.Pool` implementing `AuditStore`, atomic Event Sourcing + CQRS projections, `UNIQUE(incident_id, idempotency_key)` action table, `outbox` table, `trajectories`, `corrections`, and persistent `slo_config` / `kill_switch` state.

### D. `agent/` (R15 & R16 — Bounded Agent + Code Guardrails)
- `toolRegistry.js`: Allowlist (`query_metrics`, `query_logs`, `get_trace`, `list_changes`, `get_revision`, `propose_attribution`, `propose_plan`, `ask_operator`, `open_revert_pr`, `apply_simulated_action`) + `ajv` JSON Schema validation + mandatory `dry_run` & `idempotency_key` on write tools.
- `guardrails.js`: All 5 layers in code:
  1. `InputGuardrail` (untrusted delimiters + prompt-injection regex/heuristic detector for Scenario Q).
  2. `ToolGuardrail` (allowlist + schema).
  3. `OutputGuardrail` (`ajv` JSON schema + evidence-ID existence check + no invented probabilities).
  4. `PolicyGuardrail` (Safety Chain + blocks model autonomy escalation).
  5. `BudgetGuardrail` (`max_agent_steps: 12`, `max_tool_calls: 30`, `max_tokens: 60000`, `max_wall_clock_seconds: 300`, `max_identical_plans: 2`, `max_actions_per_hour: 3`).
- `loop.js`: Bounded `Observe → Plan → Act → Reflect` loop checking `kill_switch` before every step and writing every step to `trajectories`.

---

## 3. Shared REST API Contract (Connects Directly to Frontend)

Base URL via nginx: `http://localhost:8080/api` (also accessible without `/api` prefix if needed).

| Method | Endpoint | Purpose & Response |
|---|---|---|
| `GET` | `/healthz` | `{ ok: true, instanceId }` (`200`) |
| `GET` | `/readyz` | `{ ok, instanceId, mode: "LIVE"\|"DEGRADED"\|"READ-ONLY", db, llmCircuit, collector, killSwitch }` (`200` or `503` if DB down) |
| `POST` | `/scenarios/:id/replay` | Body `{ readingMode: "corrected"\|"part1", variant?: string }` → ingests fixture into Postgres, runs pipeline, returns created/updated incident |
| `GET` | `/services` | Service directory with `edge_path` membership & owning team |
| `GET` | `/slo` | Current `slo.yaml` config + active objective |
| `PATCH` | `/slo` | Body `{ objective: 0.99 }` → updates stored config & recomputes SLI/burn/tiers for stored observations without re-ingest |
| `GET` | `/slo/export` | `?format=openslo\|prometheus` → downloadable YAML/rules (R8) |
| `GET` | `/observations` | Query stored requests, metrics, logs, spans for a scenario/window |
| `GET` | `/incidents` | List incidents (`?status=&severity=&service=`) |
| `GET` | `/incidents/:id` | Full incident view: SLI, attribution, evidence, ruled-out, blast radius, Safety Chain, plan, actions, verification |
| `PATCH` | `/incidents/:id` | Update severity (with reason), autonomy level (`L0–L3`), or return to `NEEDS_REVIEW` |
| `POST` | `/incidents/:id/attribution` | Confirm/correct attribution (records correction for R14) or decline (`NEEDS_REVIEW`) |
| `POST` | `/incidents/:id/plans` | Generate/edit recovery ladder plan (edits saved as corrections) |
| `POST` | `/incidents/:id/approvals` | Approve, reject, or escalate plan/action (with actor + role + rationale) |
| `POST` | `/incidents/:id/actions` | Execute action — **strict 5-step validation order** (Fields `400/422` → IDs `404` → Idempotency `200 replay` → Authz/Approval `403/409` → State/Human-Recency `409`) |
| `POST` | `/incidents/:id/verification` | Record recovery verification (post-hold) or return to `PLANNING` |
| `POST` | `/incidents/:id/closure` | Human closes incident with `budget_consumed_pct`; refuses with `409 VERIFICATION_REQUIRED` if not in `VERIFYING` |
| `GET` | `/incidents/:id/trajectory` | Step-by-step agent trajectory + guardrail verdicts (R15/R16) |
| `GET` | `/incidents/:id/pir` | Auto-generated Markdown Post-Incident Review from event stream (R14) |
| `POST` | `/agent/kill-switch` | Body `{ enabled: true\|false, actor, reason }` → persists in Postgres, drops all incidents to `L0` |
| `GET` | `/revisions` | Config revisions / 4-source change events |
| `GET` | `/history/:entityId` | Append-only event stream for an incident, plan, or action |
| `GET` | `/meta/health` | R13 self-observability: alerts fire/clear log, worker queue age, dead-man's switch heartbeat, R7 pipeline faults, R14 calibration metrics |

### Standard Error Body & Distinct `409` Codes
```json
{ "error": "APPROVAL_REQUIRED", "message": "Human approval is required before executing roll_back.", "detail": "Requires SRE or Platform Engineer approval; incident remains in AWAITING_APPROVAL." }
```
Distinct `409` codes: `APPROVAL_REQUIRED` · `INVALID_STATE_TRANSITION` · `RECENT_HUMAN_CHANGE` · `SELF_HEAL_CONFLICT` · `VERIFICATION_REQUIRED`.

---

## 4. Phased Backend Build Order

| Phase | Hours | Deliverables |
|---|---|---|
| **B0** | 0–1 | `package.json`, Postgres schema (`db/init.sql`), `docker-compose.yml` (`postgres`, `api-1`, `api-2`, `worker`, `nginx`), `ports/`, `tests/architecture.test.js`, `/healthz` + `/readyz` |
| **B1** | 1–5 | `core/slo.js`, `core/attribution.js`, `core/blastRadius.js`, `adapters/fixtureTelemetry.js`, `adapters/pgStore.js`, `adapters/reasoningRules.js`, Phase 1 Express routes (Scenarios A–E passing) |
| **B2** | 5–9 | `core/safetyChain.js`, `core/fsm.js`, `worker/main.js` (Transactional Outbox), idempotent `POST /actions` with 5-step validation + distinct `409`s, `remediationSim.js` (Scenarios F, G, H passing) |
| **B3** | 9–13 | `agent/` (`toolRegistry.js`, `guardrails.js`, `loop.js`), `reasoningLlm.js` (with Circuit Breaker) + `reasoningFault.js`, Kill Switch, Trajectory endpoint (Scenarios Q & R passing) |
| **B4** | 13–17 | `core/evaluator72h.js` (R8), `core/saga.js` + `remediationGit.js` (R11/R12), Scenario I–P & 10 variants support, R14 `corrections` retrieval + PIR generator |
| **B5** | 17–20 | Wire `stack/` OTel Collector + `livePrometheus/Loki/Tempo.js` (R7/R9), R13 own OTel instrumentation + 3 firing/clearing alerts + dead-man's switch |


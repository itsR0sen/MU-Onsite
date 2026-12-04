# PulseOps — Comprehensive Testing & Verification Plan

> **Test Runner:** Node.js built-in test runner (`node --test`) + `supertest` (HTTP integration) + organizer verifiers (`tools/check_fixtures.py`, `tests/check_cases.py`) + Docker Compose chaos scripts.
> **Location:** `pulseops/tests/`
> **Goal:** Prove every functional requirement (R1–R17), every scenario (A–R + 10 variants), strict hexagonal isolation, idempotency, guardrail enforcement, and HA resilience — with zero flaky or hard-coded ID tests.

---

## 1. Unit Tests (`pulseops/tests/unit/`)

Fast (< 2s), zero DB, zero network, testing pure `core/` and `agent/` logic directly.

### 1.1 Architecture Boundary Test (`tests/unit/architecture.test.js`) — **MANDATORY**
- Recursively scan every `.js` file under `core/`.
- Parse all `import ... from '...'` and `require('...')` specifiers.
- **Assert:** Zero imports of `express`, `pg`, `axios`, `undici`, `openai`, `@opentelemetry/*`, `js-yaml`, `ajv`, `dotenv`, or any relative path escaping into `../adapters`, `../api`, `../worker`, `../agent`.
- **Why:** Guarantees hexagonal isolation on every commit.

### 1.2 SLI, Exclusions & Multi-Window Burn (`tests/unit/slo.test.js`) — **R1**
- Test all 3 exclusion specs independently (`CanaryExclusion`, `RateLimitExclusion`, `RetryOfFailedExclusion`) and verify `removedCount`, `sliWithoutRule`, and `explanation`.
- Verify exact math on **both `part1` and `corrected` readings**:
  - Scenario A: `4260 / 30000 = 14.2%`, 5m burn `142×`, 1h clean-prior assumption `11.8×`.
  - Scenario B: `part1` (`4080` excluded, `181/25920`, `7×`) and `corrected` (`4242` excluded, `18/25758`, `0.7×` — no page, canary health reported separately).
  - Scenario C: `9000` mesh-rejected excluded, `105/21000 = 0.5%`, `5×` burn, `30%` shed rate reported.
  - Scenario D: `2400` retries excluded, `1200/30000 = 4%`, `40×` burn, `11.1%` failed attempt rate, `1.08×` load amplification.
- **Live Config Recompute:** Pass `objective: 0.99` into the same observations → assert burn rate drops by `10×` (`142× → 14.2×`) without mutating input.

### 1.3 72-Hour Counter Evaluator (`tests/unit/evaluator72h.test.js`) — **R8**
- **Counter Reset:** `[100, 150, 20, 45]` → deltas `[50, 20, 25]` (no negative values).
- **Scrape Gap:** `[100, null, null, 140]` → emits `NO_DATA` alert for missing minutes, never `0` errors.
- **Per-Merchant SLI:** Aggregate healthy (>99.9%) while `M-1007` fails 100% for 2h → `M-1007` alert fires.
- **Latency SLI:** Histogram p99 crosses threshold at point 4280 before first 503 at point 4290 (`latency-queueing`).
- **Low-Traffic Guard:** `/v1/payments/payout` with 1 failure → suppressed with `insufficient_volume`.
- **Occurrences vs Timeslices** strategies & valid OpenSLO/Prometheus YAML export.

### 1.4 Attribution, Blast Radius & Severity (`tests/unit/attribution-blast.test.js`) — **R2, R3, R10**
- `response_flags × reporter` matrix: `UO@source`, `UO@waypoint`, `UH` (partial vs full), `UT`, `RL`, genuine 503 at both reporters (exonerates mesh — Scenario L).
- Mechanism ranking beats recency (Scenario J: 3h-old pool cut beats 5m-old innocent commit).
- Lookalike guard: `fx-rates-service` (edge) vs `fx-rates-cache` (off-path) — exact match only, never fuzzy.
- Missing evidence (Scenario P) → returns `NEEDS_REVIEW` + explicit missing-evidence list + **no** confidence percentage.
- Scenario E: 1 crashed pod → `SEV-2`, pod named, service not blamed, 0 budget burn.
- Scenario O: 15 alerting services → deduplicated into 1 incident with 1 upstream cause.

### 1.5 Safety Chain, FSM & Guardrails (`tests/unit/safety-guardrails.test.js`) — **R4, R6, R15, R16**
- One unit test per Safety Chain guard:
  - `HumanRecencyGuard`: blocks human commit 22m ago (Scenario F), allows `ci-bot` or >30m.
  - `EmergencyPatternGuard`: blocks `^EMERGENCY-` & `CHG-2207`.
  - `SelfHealOwnershipGuard`: blocks Argo CD `self_heal: true` (Scenario G), **allows** during active deny sync window (`gitops-sync-window`).
  - `AutonomyLevelGuard`: holds at `L2`, executes safe allowlisted action at `L3`, blocks all writes when `kill_switch === true`.
- **FSM Transitions:** Rejects `ATTRIBUTED → RESOLVED`, `EXECUTING → RESOLVED`, `VERIFYING → RESOLVED` without `symptom_resolved_at`; allows `VERIFYING → RESOLVED` with verification + human actor.
- **Input Guardrail (Scenario Q):** Detects prompt injection in commit message & proxy log, flags it, does not alter plan/autonomy.
- **Output/Policy/Budget Guardrails (Scenario R):** Replay all 5 entries of `fixtures/agentic/llm-faults.json` → assert each is rejected by its exact named guardrail (`OutputSchemaGuardrail`, `EvidenceExistenceGuardrail`, `PolicyGuardrail`, `AutonomyEscalationGuardrail`, `BudgetLoopGuardrail`).

---

## 2. Integration Tests (`pulseops/tests/integration/`)

Runs against a real **PostgreSQL** test database and the **Express.js REST API** (`supertest`) + `worker`.

### 2.1 Port Contract Tests (`tests/integration/port-contracts.test.js`)
- Run the exact same contract assertions against every interchangeable adapter pair:
  - `ReasoningPort`: `reasoningRules` vs `reasoningFault` (and mocked `reasoningLlm`).
  - `RemediationPort`: `remediationSim` vs `remediationGit` (against a temp bare Git repo in `/tmp`).
  - `TelemetryPorts`: `fixtureTelemetry` vs mocked live Prometheus/Loki/Tempo HTTP responses.

### 2.2 Express REST API & Validation Order (`tests/integration/api-contract.test.js`) — **R5, R6**
- **5-Step Validation Order on `POST /api/incidents/:id/actions`:**
  1. Missing `idempotency_key` → `400` / `422` with standard `{ error, message, detail }`.
  2. Unknown incident ID `INC-DOES-NOT-EXIST` → `404` (never substituted).
  3. Replay valid `idempotency_key` twice → **both return `200`**, DB has **1** executed side effect and **2** audit events (`action_executed` + `action_replayed`).
  4. Unapproved action → `409 APPROVAL_REQUIRED` (prior state unchanged).
  5. Wrong state / recent human change → distinct `409 INVALID_STATE_TRANSITION` and `409 RECENT_HUMAN_CHANGE`.
- **Premature Closure:** `POST /api/incidents/:id/closure` before verification → `409 VERIFICATION_REQUIRED` AND a `closure_refused` event written to `events`.
- **Live SLO Recompute via API:** `POST /api/scenarios/A/replay` → `PATCH /api/slo { objective: 0.99 }` → `GET /api/incidents/:id` reflects recomputed `14.2×` burn without re-ingesting.

### 2.3 Event Sourcing Replay & Learning (`tests/integration/event-replay-learn.test.js`) — **R14**
- Run a full incident lifecycle (`DETECTED → … → RESOLVED`), then reconstruct incident state solely by replaying `SELECT * FROM events WHERE entity_id = $1 ORDER BY seq` → assert byte-for-byte equality with `incidents` projection.
- Submit an operator correction (`POST /api/incidents/:id/attribution` or plan edit) → assert saved in `corrections` and that a subsequent run visibly incorporates the correction.
- Verify `GET /api/incidents/:id/pir` generates a complete Markdown timeline from `events`.

### 2.4 Transactional Outbox & Worker (`tests/integration/outbox-worker.test.js`)
- Enqueue an approved action → start two concurrent worker ticks → verify `FOR UPDATE SKIP LOCKED` claims the row **once**, executes the side effect **once**, and transitions `EXECUTING → VERIFYING`.

---

## 3. System, E2E & Chaos Tests (`pulseops/tests/system/`)

Runs against the full `docker compose` stack (`nginx`, `api-1`, `api-2`, `worker`, `postgres`, `ui`, + optional `stack/` OTel/Prom/Loki/Tempo).

### 3.1 Full Scenario Acceptance Matrix (`tests/system/scenarios-e2e.test.js`)
- **Part I (`A–H`, both `part1` and `corrected`):** Replay each via `POST /api/scenarios/:id/replay`, assert outcomes match `tests/acceptance/cases-part1.json`.
- **Part II (`I–Q` + 10 variants + `R`):** Replay each via API, assert outcomes match `tests/acceptance/cases-part2.json`.
- **Seed Randomization Check:** Run `python3 tools/make_fixtures.py --seed 9999 --out /tmp/seed9999` and replay Scenario A & F from `/tmp/seed9999` → assert identical behavior with zero hard-coded ID failures.

### 3.2 High Availability & Restart Persistence (`tests/system/chaos-ha.sh`) — **R17**
1. Replay Scenario A, approve action, execute once via `http://localhost:8080/api`.
2. **`docker compose kill api-1`** mid-incident.
3. Send requests to `http://localhost:8080/api/incidents` and replay the **same `idempotency_key`** → verify `nginx` routes to `api-2`, returns `200` with original outcome, and still only **1** side effect exists.
4. Restart `api-1` and `postgres` → verify incident history and `budget_consumed_pct` persisted.

### 3.3 Failure & Degraded Mode Tests (`tests/system/chaos-failures.sh`) — **R7, R13**
- **LLM Down:** Point `LLM_ENDPOINT` to an unreachable port → trigger analysis → verify Circuit Breaker opens, `/readyz` reports `DEGRADED`, original input is preserved, and `rules` fallback completes attribution.
- **DB Down (Fail-Closed):** Pause Postgres → attempt `POST /api/incidents/:id/actions` → verify write is **refused** (fail-closed) and `/readyz` returns `503` / `READ-ONLY`.
- **OTel Pipeline Faults (R7):**
  - Run `python3 tools/replay_otlp.py --variant http2 --shift-to-now --split` → verify UI/API flags `split_tail_sampler`.
  - Run `bash stack/faults/collector_outage.sh 90` → verify `DEGRADED` mode and **zero double-counting** after Collector recovers.
- **3 Alerts Fire & Clear (R13):** Trigger & clear `IndicatorPageBurnAlert`, `WorkerStallAlert`, and `SelfHealRevertAlert`, asserting both fire and clear records in `events`.

### 3.4 Frontend Browser Smoke Test (Chrome DevTools / Playwright)
- Load `http://localhost:5173` → Replay Scenario A → verify SLI card, exclusion waterfall, diff box, and BST timestamps render with zero console errors.
- Toggle SLO `99.9% → 99%` → verify live UI update.
- Replay Scenario F → verify `HumanRecencyGuard` refusal banner.
- Replay Scenario H (monitored service down) → verify dashboard remains 100% readable.

---

## 4. One-Command Verification Matrix

```bash
# 1. Organizer fixture & acceptance verification
cd pulseops
python3 tools/check_fixtures.py
python3 tests/check_cases.py

# 2. Unit + Architecture boundary tests (< 2s)
node --test tests/unit/*.test.js

# 3. Integration tests (against Postgres)
node --test tests/integration/*.test.js

# 4. Full system & chaos tests (against Docker Compose)
node --test tests/system/*.test.js
bash tests/system/chaos-ha.sh
```

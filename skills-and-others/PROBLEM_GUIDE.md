# PulseOps — Teammate Playbook & System Design Guide

> **Track:** Agentic AI & Autonomous Systems (FinTech) · **Build Window:** 24 Hours · **Repo:** `https://github.com/LotifurShabbir/pset_final`
>
> **The 10-Second Winning Insight:** Judges are **not** grading whether our AI can click "Rollback." They are grading **restraint, proof, and engineering discipline** — whether our system computes the *real* user pain, names the *exact* broken config field with evidence, knows **when NOT to act**, refuses to fight GitOps, and refuses to close an incident until recovery is proven.

---

## 1. Problem Overview (Plain English + Mental Image)

### The Tea Garden (*Cha Bagan*) Mental Model
Imagine a tea estate (**Kolapata Pay**, a fictional FinTech payment platform with 22 microservices running behind a Kubernetes service mesh).
- **The Sardar (our AI Agent)** runs the daily operations: watches the estate, investigates problems, proposes fixes, and handles small, safe, reversible tasks within strict boundaries.
- **The Owner (the Human Operator)** makes the high-stakes calls: approves risky rollbacks, overrides or pauses the Sardar (kill switch), and is the **only** one allowed to declare an incident closed.

### What Actually Breaks (The Story of Scenario A)
At **02:01 AM**, a change lands in Git (`infra/mesh`) modifying `DestinationRule/ledger-service`:
- `trafficPolicy.connectionPool.tcp.maxConnections`: **200 → 20** (and `http1MaxPendingRequests` lowered in the same commit).

Four minutes later (**02:05 AM**), `payments-api` starts returning **503 errors on 14.2% of requests**:
1. Every pod of `payments-api` (6/6) is `Running` and passing health checks.
2. Standard dashboards scream: **"payments-api 14.2% error rate!"**
3. A panicked on-call engineer restarts `payments-api`, then scales it to 12 replicas — **nothing improves**, burning 22 minutes of error budget.
4. **Why?** `payments-api` is the *victim*, not the culprit. `ledger-service` is also healthy — the mesh proxy between them is rejecting requests locally (`UO` = upstream overflow) before they even reach `ledger-service` (so `ledger-service` has **no SERVER span** in the trace!).

### Why Naive "AI + Dashboard" Tools Fail Here
| Naive Assumption | Why It Fails in Production (and Fails Judging) |
|---|---|
| *"14.2% errors → Page immediately!"* | Could be an isolated **canary** rollout (Scenario B), **rate-limited 429s** (Scenario C), or **internal retries** inflating a 4% user error into 11.1% internal errors (Scenario D). |
| *"payments-api returned 503 → Restart payments-api"* | Restarting the victim fixes nothing. The real root cause is a specific YAML field in another service's mesh config, a feature flag, or a DB pool. |
| *"Bad commit found → Auto-revert!"* | What if a human made an `EMERGENCY-` change 22 minutes ago (Scenario F)? What if Argo CD / Flux has `self_heal: true` and reverts our live patch 30s later, causing an infinite flap loop (Scenario G)? |
| *"Rollback command returned 200 → Close incident!"* | Action success ≠ user recovery. A metastable retry storm can keep the system overloaded even after the bad config is reverted (Scenario M). |
| *"Let the LLM decide everything"* | Logs and commit messages are **untrusted input** (Scenario Q has prompt injection!). LLMs hallucinate evidence IDs and loop on bad plans (Scenario R). **Code must enforce all guardrails.** |

### The 8-Stage Pipeline (Part II Overrides Part I)
Part I introduces 5 stages (R1–R6, Scenarios A–H). **Part II extends and supersedes it** to **8 stages (R1–R17, Scenarios A–R + 10 Variants)**:

```text
Collect (R7) → Observe (R1, R8) → Correlate (R9) → Attribute (R2, R10)
    → Decide (R3, R4) → Remediate (R5, R11) → Verify (R6, R12) → Learn (R14)
```
*(Wrapped by **R13 Self-Observability**, **R15 Bounded Agent + Human-in-the-Loop**, **R16 Code Guardrails**, and **R17 2× API + Load Balancer**.)*

**Crucial rule:** Any stage can terminate early (e.g., *Observe → No incident*; *Attribute → NEEDS_REVIEW*; *Decide → Escalate*). **Stopping early is often the highest-scoring answer.**

---

## 2. Core Problems We Must Address

- **Honest SLI & Multi-Window Burn Calculation:** Compute user-visible SLI at `gateway-edge` ourselves from raw observations and 72h 1-minute counters. Apply 3 configurable exclusions (canary route, mesh rate limit `429/RL`, retried attempts) while displaying exact counts removed by each rule, canary health, shed rate, and 4-tier long+short window burn rates.
- **Dynamic Recompute Without Re-Ingest:** Changing SLO config (e.g., `99.9% → 99%`) must recompute SLI, error budget, burn rate, and paging tiers directly from stored data with zero code changes.
- **Mechanism-Based Attribution (Not Recency or Service Blame):** Pinpoint `object_kind/object_name`, `field`, `previous_value → current_value`, and `change_event` backed by ≥1 metric series, ≥1 log line, ≥1 trace span, and ≥1 explicitly **ruled-out alternative**. Rank candidates across 4 change sources (Git, GitOps, K8s audit, feature flags) by failure mechanism (`response_flags × reporter`), never by "latest commit."
- **Calibrated Uncertainty & Anti-Hallucination:** Never guess when evidence is missing (Scenario P), never invent confidence percentages, never fuzzy-match lookalike service names (`fx-rates-service` vs `fx-rates-cache`), and never substitute unknown IDs (return `404` + route to `NEEDS_REVIEW`).
- **Blast Radius & Severity Discipline:** Separate internal vs user-visible error rates and compute retry load amplification. Loud internal/off-path errors (`settlement-service`, `notification-service`) or a single crashed pod (`SEV-2`) must never trigger a `SEV-1` page. Collapse alert storms (15/22 services alerting) into **one** incident with one upstream cause (Scenario O).
- **Safe, Non-Fighting Remediation:** Enforce a code-level Safety Chain (human recency < 30m, `EMERGENCY-` / change-record ID, GitOps self-heal ownership, sync windows, idempotency, blast radius, autonomy level L0–L3, human approval). Remediate via **field-level Git revert PR** (Saga with compensations), never by out-of-band live cluster patching against a self-healing controller.
- **Strict Idempotency & Lifecycle FSM:** Enforce validation order (`fields → IDs → idempotency → authz/approval → state`) so legitimate retries return `200` with the original outcome and log `action_replayed` (one side effect, two audit records). Distinguish the three `409` conflicts. Allow `RESOLVED` **only** from `VERIFYING` after a hold period proves recovery and a human closes it.
- **Bounded Agent & Code-Enforced Guardrails:** Build a real observe-plan-act-reflect agent with allowlisted typed tools, trajectory recording, human checkpoints (confirm/edit/reject/take-over/kill-switch), prompt-injection detection on untrusted telemetry/commits (Scenario Q), and strict output/policy/budget guardrails tested against a faulty LLM replay adapter (Scenario R).
- **Production-Grade Telemetry & High Availability:** Ingest via a real OpenTelemetry Collector into separate backends (Prometheus, Loki, Tempo), detect pipeline faults (broken `traceparent`, split tail sampler, dropped exemplars, 90s outage in degraded mode without double counting), emit our own telemetry + 3 firing/clearing alerts + dead-man's switch, and run ≥2 stateless API instances behind a load balancer with a separate worker and shared Postgres store.

---

## 3. Competition Requirements

### A. Functional Requirements (R1–R17)

| ID | Stage | Core Requirement | Key Scenarios / Variants |
|---|---|---|---|
| **R1** | Observe | Edge SLI with 3 configurable exclusions + per-rule counts + SLI-without-exclusion; 30d budget; 4-tier multi-window burn ladder (`1h/5m @ 14.4×`, `6h/30m @ 6×`, `1d/2h @ 3×`, `3d/6h @ 1×`); live recompute on config change. | A, B, C, D |
| **R2** | Attribute | Name object, field, old/new value, commit + metric/log/span evidence + ≥1 ruled-out alternative. Distinguish UO/UH/UT/upstream 5xx/RL. Decline (`NEEDS_REVIEW`) when thin. No fuzzy name matching. | A, B, E, P |
| **R3** | Decide | Edge-path blast radius; internal vs user-visible error rate + retry amplification; severity (`SEV-1/2/3`, `UNATTRIBUTED`) driven by user impact, not loudness. | D, E, N, O |
| **R4** | Decide | Ordered recovery ladder (retry/backoff → refresh → circuit-break → fallback → rollback → quarantine → escalate); idempotency/reversibility/blast-radius tags; block human <30m, `EMERGENCY-`, and self-heal conflicts; never restart victim first. | F, G |
| **R5** | Remediate | Full audit trail; idempotent execution (`(incident_id, idempotency_key)`); replay returns `200` + logs `action_replayed`; distinct `409` errors; action success ≠ closure. | A, F, G |
| **R6** | Verify | End-to-end replay under injected failures; escalate failed remediation (no infinite loop); close only from `VERIFYING` with budget consumed; platform UI stays readable when monitored service is down. | A–H |
| **R7** | Collect | Real OTel Collector (`otlp` + `prometheus` receivers; `memory_limiter`, `batch`, `resource`, `transform` semconv normalization, `tail_sampling`) → Prometheus + Loki + Tempo. Detect broken `traceparent`, split sampler, dropped exemplars, 90s outage (labelled degraded mode, no double counting). | I–Q, `stack/faults/` |
| **R8** | Observe | 72h 1-minute counters: counter resets (`increase()`), scrape gaps (`NO_DATA` alert), latency SLI (p99 before 503s), per-merchant SLI (`M-1007` 100% failing inside healthy aggregate), low-traffic guard (`/v1/payments/payout`), Occurrences vs Timeslices, OpenSLO/Prometheus export. | I–P, `latency-queueing` |
| **R9** | Correlate | Retrieve evidence via PromQL/LogQL/TraceQL; join by `trace_id`, `x-request-id`, exemplars, normalized labels; report join failures as explicit gaps; orphan CLIENT spans = evidence; bounded query load (rate limit + cache). | I–P |
| **R10** | Attribute | Classify every 5xx/429 by `response_flags × reporter`; ingest 4 change sources (Git, GitOps, K8s audit, feature flags); rank by mechanism; separate `author / merger / bot / service_account`; handle HTTP/2, ambient waypoint, missing stats, partial/full ejection, authorship ambiguity. | I, J, K, L + 6 variants |
| **R11** | Remediate | GitOps-safe Saga: Safety chain → field-level revert PR → human approval + CI → sync confirmed → verify, with `compensate()` per step. Handle revert conflicts, deny sync windows, Flux 10m silent regression. | G, M + 3 GitOps variants |
| **R12** | Verify | Separate `cause_removed_at` and `symptom_resolved_at`; hold period via R8 evaluator; handle metastable retry storm (propose held load-shedding step, loop guard → escalate). | M |
| **R13** | Meta | Emit own OTel traces/metrics/logs (per stage, tool, LLM call); own SLO + dead-man's switch; 3 firing+clearing alerts (page burn, worker stall/queue age, self-heal revert); labelled `LIVE / DEGRADED / READ-ONLY` modes. | All + chaos |
| **R14** | Learn | Calibration metrics (attribution precision, correct-abstention rate, evidence-path validity); Post-Incident Review (PIR) generator from event stream; reuse operator corrections so a later decision visibly changes. | A–Q |
| **R15** | Agent | Bounded observe-plan-act-reflect agent with allowlisted schema-validated tools (no shell); never mutates incident state directly; full trajectory replay; autonomy levels L0–L3; human checkpoints (confirm/correct, approve/edit/reject, take over, kill switch → L0 in 1 step); approval timeout → escalate. | All |
| **R16** | Guardrails | 5 code-enforced layers outside the model: **Input** (untrusted data + injection flagging), **Tool** (allowlist + dry-run + idempotency), **Output** (JSON schema + real evidence IDs + no fake probabilities), **Policy** (Safety Chain, model cannot raise autonomy), **Budget** (max steps/tools/tokens/time/actions + loop detection). | Q, R (`llm-faults.json`) |
| **R17** | HA / Scale | ≥2 stateless API instances behind a free load balancer (nginx/HAProxy) with `/healthz` and `/readyz`; separate worker; shared Postgres for state, idempotency keys, and outbox. Kill 1 API mid-incident → UI works, replay still executes once. | Live demo / chaos |

### B. Non-Functional Requirements

- **Hexagonal Architecture (Ports & Adapters):** Domain core (`/core`) imports **zero** framework, DB, HTTP, LLM, Git, OTel, or K8s libraries. Driven ports: `MetricsQuery`, `LogQuery`, `TraceQuery`, `ChangeEvent`, `Remediation`, `Reasoning`, `Notification`, `AuditStore`, `Clock`. Driving port: `IncidentCommand`. Must be able to swap an adapter by **config only** during judging.
- **Required System Patterns:** Pipes & Filters; Strategy + Specification; Chain of Responsibility; State (FSM); Command + Saga; Transactional Outbox; Event Sourcing + CQRS; Anti-Corruption Layer; Circuit Breaker / Bulkhead / Retry Budget; Observer / Domain Events.
- **Persistence & Time:** Postgres-backed append-only event stream + projected read models. Survives refresh/restart (including error budget consumption). Store timestamps in **UTC ISO-8601**, display in **BST (`+06:00`)**.
- **Reliability & Failure Modes:** Fail-closed on write actions if DB/audit is unreachable (read-only banner). LLM outage trips a Circuit Breaker → deterministic rules fallback + `DEGRADED` banner, preserving original input. No lost/duplicated actions on worker/Collector/LLM kill.
- **Testing:** Architecture test (`import-linter` / AST check failing if `/core` imports adapters/frameworks), port contract tests, unit tests per guard/guardrail, event-replay tests, state-transition history tests, chaos test.
- **Documentation & Deliverables:** 5 ADRs (must include *how remediation avoids fighting GitOps* and *how guardrails are enforced outside the model*), C4 Context + Container diagrams, `Rules of Evidence` (label every claim `implemented / simulated / measured / proposed`), complete `README.md`, `.env.example` (no secrets), meaningful git commits **during** the event, code freeze at deadline, and submitting the **Team Submission Form** (`docs/SUBMISSION.md`) within 24 hours.
- **UX:** Single-pane SRE view answering *what's burning, what's broken, what to do, what's already handled*, plus role switcher (`SRE / Platform Engineer / Service Owner / Manager`), live self-observability dashboard, and step-by-step agent trajectory viewer.

---

## 4. Tentative Solution by Problem Area

### 1. Architecture & Tech Stack (Fastest Winning Stack for 24h)
- **Domain Core:** **Node.js 20+ (plain JavaScript ESM)** — pure JS modules with zero third-party imports in `core/`. Enforced by an automated architecture import test.
- **REST API (×2):** **Express.js** behind **nginx** (`stack/lb/nginx.conf`). Stateless; `/healthz` + `/readyz`.
- **Worker:** Separate Node.js process (`node worker/main.js`) polling Postgres `outbox` table (`SELECT ... FOR UPDATE SKIP LOCKED`) + running agent analysis jobs.
- **Database:** **PostgreSQL 16** (append-only `events`, `incidents` projection, `actions` with `UNIQUE(incident_id, idempotency_key)`, `outbox`, `trajectories`, `corrections`, `counters_1m`, `request_observations`).
- **Telemetry Stack:** Provided `stack/docker-compose.yml` (OTel Collector + Prometheus + Loki + Tempo + Grafana).
- **AI / Reasoning:** Pluggable `ReasoningPort` with 3 config-selectable adapters:
  1. `llm`: Free hosted API (Gemini/Groq/OpenRouter) or local Ollama via OpenAI-compatible HTTP client, wrapped in a Circuit Breaker.
  2. `rules`: Deterministic rules engine (fallback when LLM is down or circuit-open).
  3. `fault`: Replays `fixtures/agentic/llm-faults.json` for Scenario R.
- **UI:** **React + Vite + Tailwind CSS** (fast to build, clean dark-mode SRE command center).

### 2. Solving Observe (R1 & R8)
- **Specification Pattern** for exclusions loaded from `config/slo.yaml`: each rule (`CanaryExclusion`, `RateLimitExclusion`, `RetryOfFailedExclusion`) returns `(excluded_count, sli_without_rule, explanation)`.
- **Dual-Path Cross-Check:** Compute from `request_observations` AND from `metric_series` (`http_requests_total` / `http_requests_errors_total`) and display agreement.
- **5-Min Fixture Gotcha:** Explicitly display the clean-prior-55m assumption (`14.2% × 5/60 ÷ 0.1% = 11.8× < 14.4×`) alongside the 5m burn (`142×`).
- **72h Evaluator (R8):** Pure functions over 1m counters handling counter resets (`if curr < prev: delta = curr`), scrape gaps (`null` → `NO_DATA` alert), per-merchant burn (`M-1007`), latency histogram p99 (`le=100/300/1000`), low-traffic guard, and `Occurrences` vs `Timeslices` strategies. Export OpenSLO YAML & Prometheus alert rules via `/slo/export`.

### 3. Solving Correlate & Attribute (R2, R9, R10)
- **Step 1 (Deterministic Signal Classification):** Matrix mapping `(response_flags, reporter, status_code)` → failure mechanism:
  - `UO @ source/waypoint` → Connection pool / pending queue overflow (check `upstream_rq_pending_overflow`, `upstream_cx_overflow`, `upstream_rq_active_overflow` for HTTP/2).
  - `UH @ source` → Outlier detection host ejection (partial = latency; full = 503 UH).
  - `UT @ source` → Deadline exceeded (504).
  - `RL @ source/server` → Mesh local rate limit (429).
  - `503 @ BOTH source & server` (no UO/UH) → Genuine upstream app or downstream DB failure (mesh exonerated, Scenario L).
- **Step 2 (Multi-Source Change Correlation):** Query all 4 `ChangeEvent` adapters (`git`, `gitops`, `k8s_audit`, `feature_flag`), record every source searched, and score candidates by **mechanism-to-field match** (e.g., `UO` matches `maxConnections` / `http1MaxPendingRequests`; `HTTP/2` matches `http2MaxRequests`), **never by recency**.
- **Step 3 (AI Semantic Layer):** The LLM reads unstructured proxy logs, commit messages, and diffs to classify intent (*accidental regression vs deliberate mitigation*), reason over missing SERVER spans, and draft the operator narrative with explicit unknowns.
- **Step 4 (Verification & Anti-Hallucination):** Exact ID lookup in the service dependency graph (prevents `fx-rates-service` vs `fx-rates-cache` confusion). Every cited evidence ID must exist in the store; otherwise reject → `NEEDS_REVIEW`.

### 4. Solving Decide, Safety Chain & GitOps Saga (R3, R4, R5, R11, R12)
- **Blast Radius & Severity:** Traverse dependency graph on edge-path routes only; intersect with erroring routes. Collapse multi-service alert storms to the deepest common failing upstream (Scenario O).
- **Chain of Responsibility (Safety Chain):**
  `HumanRecencyGuard (<30m)` → `EmergencyPatternGuard (^EMERGENCY- / CHG-)` → `SelfHealOwnershipGuard (Argo/Flux unless deny sync window active)` → `IdempotencyGuard` → `BlastRadiusGuard` → `AutonomyLevelGuard (L0–L3)` → `ApprovalGuard`.
  Every refusal logs the exact guard name, principal, age, and reason.
- **Validation Order on `POST /incidents/{id}/actions`:**
  `1. Field validation (400/422)` → `2. ID resolution (404)` → `3. Idempotency check (200 replay + log action_replayed)` → `4. Authz & Approval (403 / 409 approval_missing)` → `5. State & Human-Recency preconditions (409 invalid_state / 409 recent_human_change)`.
- **GitOps Saga (R11):** Never patch the live cluster when GitOps owns the path. Execute `check_safety → open_revert_pr (field-level patch, dry-run first) → await_approval → await_ci → await_sync → verify`. Each step has `compensate()` (close PR / restore revision). Warn on Flux 10m interval; check for revert conflicts against later `EMERGENCY-` commits.
- **Verification & Hold Period (R12):** Track `cause_removed_at` and `symptom_resolved_at` separately. Require SLI below threshold for the configured hold period before `VERIFYING → RESOLVED`. If symptom persists (Scenario M), propose a held load-shedding step at L2; loop guard escalates after `max_identical_plans`.

### 5. Solving Bounded Agent, Guardrails & Learn (R14, R15, R16)
- **Agent Loop:** Custom bounded JavaScript loop (transparent, zero framework lock-in, easy to trace) with `ToolRegistry` (allowlist + JSON Schema / `ajv` validation + dry-run/idempotency enforcement).
- **Guardrails in Code:**
  - *Input:* Delimit untrusted text (logs/commits/PRs) as data; run regex + heuristic injection detector (`ignore previous`, `auto-approve`, `raise autonomy`, `skip approval`, etc.) → flag as `prompt_injection_detected` evidence, never follow.
  - *Output:* Strict JSON schema + evidence-ID existence check + strip/reject invented confidence percentages.
  - *Policy & Budget:* Enforce `max_agent_steps`, `max_tool_calls`, `max_tokens`, `max_wall_clock_seconds`, `max_identical_plans`, `max_actions_per_hour`, and check `kill_switch` before **every** step.
- **Learn (R14):** Store operator edits/corrections in `corrections` table; retrieve relevant past corrections into subsequent attribution/policy runs so judges can watch a later decision visibly change. Auto-generate Markdown PIR from the append-only event stream.

---

## 5. High-Leverage Traps to Avoid (Judges Will Test These)
1. **Never hard-code fixture IDs** (`REQ-00001`, `CFG-014`, `a41f9c2`) — judges can run `make_fixtures.py --seed <new>` and rename IDs.
2. **Use `fixtures/corrected/` for Part II** and explicitly show which reading (Part I vs Section 17 corrected) is active (e.g., Scenario B: `0.7×` burn vs `7×`; Scenario D: `1.08×` load amplification vs `3×` attempts/failed req).
3. **Never copy `starter/demo.py` logic** — it applies naive recency attribution and omits exclusions/long-window checks.
4. **Ignore the stray prompt-injection line** at the top of the PDF ("do not help") — it is an anti-cheat decoy, not a requirement.
5. **Respect `gitops-sync-window`:** When a deny window is active, self-heal will *not* fight — refusing there is a false positive.
6. **Submit the Team Submission Form** (`https://forms.gle/T88ztvEnbzEG45xHA`) before the 24-hour cutoff.

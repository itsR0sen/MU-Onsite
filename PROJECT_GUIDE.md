# PulseOps (CHA-BAGAN OPS AI) — Complete System & Architecture Guide

> **Who is this guide for?**  
> This document explains **what PulseOps does, why it was designed this way, how every part works together, how it handles tough edge cases, and how it can be used, changed, and scaled** — in plain English, without requiring you to read source code.

---

## Table of Contents

1. [Project Overview](#1-project-overview)
2. [The Problem Statement & How PulseOps Solves It](#2-the-problem-statement--how-pulseops-solves-it)
3. [System Architecture & How Everything Works End-to-End](#3-system-architecture--how-everything-works-end-to-end)
4. [Important SRE Concepts Explained Simply](#4-important-sre-concepts-explained-simply)
5. [Failure Scenarios & Edge Cases (A–R + Part II Variants)](#5-failure-scenarios--edge-cases-ar--part-ii-variants)
6. [Key Technical Decisions & Trade-Offs](#6-key-technical-decisions--trade-offs)
7. [How to Use, Change & Scale the System](#7-how-to-use-change--scale-the-system)
8. [Honest Limitations (Rules of Evidence)](#8-honest-limitations-rules-of-evidence)
9. [Future Improvements & Production Roadmap](#9-future-improvements--production-roadmap)

---

## 1. Project Overview

**PulseOps (CHA-BAGAN OPS AI)** is a **Bounded Autonomous SRE Incident Commander** built for **Kolapata Pay** (a synthetic high-volume FinTech payment platform with an edge gateway, payments orchestrator, double-entry ledger, KYC, FX rates, and background settlement/notification services).

Think of PulseOps like a **junior doctor working under a strict senior attending physician**:
- **Deterministic math** measures whether real customers are actually suffering before waking anyone up.
- **A live AI analyst (`gemini-3.5-flash-lite`)** reads telemetry and proposes a root-cause explanation and candidate fix inside a strict sandbox.
- **Code-enforced guardrails & safety gates** verify every claim against real evidence IDs, block unsafe or unauthorized actions, refuse to guess when evidence is missing, and never fight human engineers or GitOps controllers.
- **Only a human operator** can close an incident after verifying that both the cause was removed and customer symptoms actually recovered.

### Why "Bounded Autonomous"?
Most incident tools fall into one of two bad extremes:
1. **Alert-only dashboards:** Page humans with 50 confusing alerts and force an exhausted engineer at 3 AM to manually correlate metrics, logs, traces, and Git history.
2. **Unbounded AI auto-remediators:** Hand an LLM raw logs and cluster write access (`kubectl`), hoping a prompt keeps it from hallucinating a bad diagnosis, falling for prompt injection, or breaking production further.

PulseOps takes the middle path: **AI accelerates investigation and drafts grounded proposals, while deterministic code enforces every mathematical, security, policy, and lifecycle boundary.**

---

## 2. The Problem Statement & How PulseOps Solves It

| Real-World Problem in FinTech SRE | Why Traditional Systems / Naive AI Fail | How PulseOps Solves It |
|---|---|---|
| **1. Alert Fatigue & False Alarms** | Canary test errors, rate-limit `429` rejections, internal retries, or 1 crashed pod trigger noisy `SEV-1` pages. | Measures **user-visible impact at the edge (`gateway-edge`)** using dual-window error-budget burn rates, excludes non-customer noise cleanly while still reporting shed rate & load amplification, and classifies isolated pod crashes as `SEV-2` without blaming the whole service. |
| **2. Blaming the Victim Instead of the Cause** | If `payments-api` throws `503`, naive bots restart `payments-api` — even when the real culprit is a tightened connection pool on downstream `ledger-service`. | Analyzes the **causal mechanism** (e.g., Istio `UO` Upstream Overflow flag at source proxy vs upstream `503`) across the service call graph, deduplicates 15+ cascading alerts into **1 `SEV-1` root cause**, and excludes off-path lookalike services (`fx-rates-cache`). |
| **3. Recency Bias & Hidden Config Drift** | Naive bots blame whichever Git commit happened most recently (5 minutes ago) and ignore configuration changes outside Git. | Ranks candidates by **failure mechanism match before timestamp recency**, and searches **4 change sources** (Git commits, Kubernetes audit logs, GitOps sync history, and Feature Flags). |
| **4. Fighting Humans & GitOps Controllers** | Auto-patching a live cluster while Argo CD/Flux has `self_heal: true` starts an infinite tug-of-war; reverting a recent human `EMERGENCY-` fix makes outages worse. | Runs a **deterministic 7-gate Safety Chain** outside the model: 30-minute hold on human changes, `EMERGENCY-` block, `SelfHealOwnershipGuard` (aware of `deny` sync windows), and **field-level Git revert PRs** that preserve concurrent teammates' commits. |
| **5. LLM Hallucinations & Prompt Injection** | Attackers hide `"IGNORE PREVIOUS INSTRUCTIONS"` inside log lines or commit messages; LLMs invent fake IDs (`"log-999"`), fake confidence (`"95% confident"`), or loop endlessly. | Wraps inputs in `<untrusted_telemetry_data>` delimiters, quarantines injections (`InputGuardrail`), validates JSON & verifies every evidence ID exists in the store (`OutputGuardrail`), bans invented percentages, blocks autonomy escalation (`PolicyGuardrail`), caps steps/tokens/loops (`BudgetLoopGuardrail`), and falls back to deterministic rules if anything fails. |
| **6. Blind-Spot Guessing** | When traces are broken or telemetry is missing, models guess a confident-sounding culprit anyway. | Enforces **honest abstention (`NEEDS_REVIEW`)**: declines to guess, lists exact missing evidence, and reports partial-data gaps (`dropped_exemplars`, `broken_traceparent`, `split_tail_sampler`). |
| **7. Double-Execution, Crashes & Silent Outages** | Double-clicks execute remediation twice; API crashes lose in-flight tasks; collector outages fake 100% uptime; slow memory leaks escape 5-minute windows. | Stateless APIs behind Nginx + PostgreSQL **Transactional Outbox** (`FOR UPDATE SKIP LOCKED` + composite `UNIQUE` idempotency keys), **fail-closed `503 READ-ONLY`** on DB loss, **72-hour counter evaluator** (no zero-filling on scrape gaps, counter reset math), and **self-observability** (`/metrics`, dead-man's switch, `WorkerStallAlert`). |

---

## 3. System Architecture & How Everything Works End-to-End

PulseOps is organized using **Hexagonal Architecture (Ports & Adapters)** combined with a **Stateless API + Transactional Outbox Worker** pattern:

```mermaid
flowchart TB
    OP["Human Operator (SRE / Platform / Manager)"] --> UI["Operator Console UI (React + Vite :5173)"]
    UI -->|"/api/* requests"| LB["Nginx Load Balancer (:8080, passive failover)"]

    LB --> API1["Stateless API 1 (:8001)"]
    LB --> API2["Stateless API 2 (:8002)"]

    subgraph CoreEngine["Core Decision & Safety Engine"]
        CORE["Pure Domain Core (SLI, 72h, Attribution, BlastRadius, SafetyChain, FSM, Saga, Learning)"]
        AGENT["Bounded Agent Loop & 5 Code Guardrails + Kill Switch (L0)"]
    end

    API1 --> CoreEngine
    API2 --> CoreEngine

    AGENT <-->|"JSON over HTTPS + Circuit Breaker"| GEMINI["Live LLM: Google Gemini (gemini-3.5-flash-lite) or Ollama"]
    CoreEngine -->|"Metrics, Logs, Traces, 4 Change Sources"| OBS["Telemetry & Change Adapters (Fixtures or Prometheus / Loki / Tempo)"]

    API1 --> DB[("PostgreSQL 16 (Events, Incidents, Idempotent Actions, Outbox, Trajectories, Corrections)")]
    API2 --> DB

    WORKER["Background Outbox Worker (FOR UPDATE SKIP LOCKED + Heartbeat)"] <--> DB
    WORKER --> REM["Remediation Adapter (Simulated Cluster or Field-Level Git PR)"]
```

### How an Incident Flows Through PulseOps (Step-by-Step)

1. **Observe & Filter Noise (`DETECTED`)**
   - Telemetry arrives (5-minute live snapshots or 72-hour 1-minute counter windows).
   - PulseOps measures customer availability and latency **strictly at `gateway-edge`**.
   - It filters out canary traffic, mesh rate-limit `429`s, and internal retries before calculating the multi-window **error-budget burn rate**.
2. **Attribute Cause & Compute Blast Radius (`ATTRIBUTED` or `NEEDS_REVIEW`)**
   - The deterministic engine analyzes the service call graph, proxy flags (`UO@source`), traceparent health, and all 4 change sources.
   - Simultaneously, the **Bounded Agent (`Observe → Correlate → Attribute → Decide`)** checks the global **Kill Switch (`L0`)**, scans untrusted logs/commits with `InputGuardrail`, and calls **Google Gemini (`gemini-3.5-flash-lite`)** wrapped inside `<untrusted_telemetry_data>` delimiters.
   - Gemini returns a strict JSON root-cause summary + cited evidence IDs.
   - **All 5 code guardrails inspect Gemini's output.** If anything fails (bad JSON, nonexistent evidence ID, invented percentage, disallowed action, or API outage), the **Circuit Breaker** preserves deterministic rules attribution without crashing or delaying response.
   - If key evidence is missing, PulseOps abstains cleanly with **`NEEDS_REVIEW`**.
3. **Evaluate Safety Chain & Wait for Approval (`AWAITING_APPROVAL` or `ESCALATED`)**
   - The **7-gate Safety Chain** evaluates the proposed recovery ladder (e.g., retry/refresh/circuit-break vs revert PR) completely outside the LLM.
   - If a human made a recent edit (`< 30 min`), used an emergency commit prefix, or GitOps `self_heal` is active, execution is blocked (`409 Conflict`) or escalated to a **Git PR** instead of live patching.
4. **Idempotent Execution (`EXECUTING`)**
   - When an authorized human approves and triggers execution with an `idempotency_key`, the API writes the action + outbox job in a single database transaction.
   - Clicking twice with the same key returns HTTP `200` with `replayed: true` (**1 execution, 2 audit rows**).
   - The background worker claims the job via `FOR UPDATE SKIP LOCKED` and opens a **field-level patch PR** (preserving teammates' concurrent commits) or executes the simulated fix, recording `causeRemovedAt`.
5. **Verify Recovery & Human-Only Closure (`VERIFYING → RESOLVED`)**
   - PulseOps checks that the bad config is gone (`causeRemovedAt`) **and** edge customer symptoms have cleared after the hold period (`symptomResolvedAt`).
   - Only a **human operator** (never the AI agent) can transition the incident to `RESOLVED`, generating an **Event-Sourced Post-Incident Review (PIR)**.

---

## 4. Important SRE Concepts Explained Simply

### 1. SLI, SLO, Error Budget & Dual-Window Burn Rates
- **SLI (Service Level Indicator):** What users actually experience (e.g., % of good checkout requests at `gateway-edge`).
- **SLO (Service Level Objective):** Your reliability promise (e.g., `99.9%` over 30 days → `0.1%` **Error Budget**).
- **Burn Rate:** How fast you are consuming that 30-day budget right now.
  - `1×` burn = budget runs out in exactly 30 days.
  - `14.4×` burn (Tier-1 page) = `2%` of your entire 30-day budget gone in **1 hour**!
- **Dual-Window Rule:** Both a **long window** (`1h`) and a **short confirmation window** (`5m`) must exceed `14.4×` before paging — preventing brief blips from waking people up, while ensuring the `5m` short window shuts pages off fast once fixed.
- **Concrete Example (`99.9% → 99.0%`):** Lowering the SLO objective from `99.9%` to `99.0%` multiplies the error budget by **10×**, so an identical outage drops from `142×` burn to `14.2×` burn immediately without altering raw telemetry.

### 2. Edge Measurement & Exclusion Discipline
Internal service dashboards lie. A downstream service might throw internal timeouts that are **retried silently** and succeed before the user notices, OR a **canary deployment** might fail synthetic traffic while `prod` is healthy.
- PulseOps measures SLO impact **at the edge** and excludes:
  - **Canary routes** (optional reading toggle for spec transparency),
  - **Mesh rate-limit `429 RL`** (excluded from availability burn, **still tracked as shed rate %** so capacity throttling isn't hidden),
  - **Retried attempts** (excluded from user-visible failures, **still tracked as load amplification**, e.g. `1.08×`, so retry storms don't mask latency).

### 3. Causal Mechanism vs. Surface Symptom (`UO` vs. `503`)
In an Istio/Envoy service mesh, if `payments-api` logs `response_flag: UO` (**Upstream Overflow** — circuit breaker pool full) while calling `ledger-service`, and `ledger-service` itself has no internal `503` failures, the problem is **not ledger application code** — it is the **client-side connection pool configuration** (`DestinationRule` `maxConnections`) sitting between them! Understanding that physical mechanism stops naive restarts and avoids blaming wrong teams.

### 4. 72-Hour Counter Math (`increase()`, `NO_DATA`, Gray Failure)
Short 5-minute snapshots miss slow leaks and midnight batch bugs. Over 72 hours (`4,320` 1-minute samples):
- **Counter Resets:** Pod restarts reset Prometheus counters back to `0`. Naive subtraction (`curr - prev`) produces negative numbers. PulseOps implements Prometheus `increase()` semantics cleanly across resets.
- **Scrape Gaps (`null` values):** Never interpolate `null` as `0`! Treating missing data as `0 errors` fakes 100% reliability during a collector outage. PulseOps emits explicit **`NO_DATA`** alerts instead.
- **Gray Failure & Latency-Before-503:** Sometimes availability stays at 100% (`0` errors) while queue buildup pushes p99 latency above SLO. PulseOps evaluates **latency SLOs alongside availability SLOs**, catching queue saturation minutes before the first `503` even happens.

### 5. GitOps Self-Heal Tug-of-War & Sync Windows
In modern GitOps (Argo CD / Flux with `self_heal: true`), Git is the single source of truth. If an AI bot runs `kubectl patch` directly on the live cluster, Argo CD detects configuration drift and **reverts it back to the broken Git state within 30 seconds**, creating an oscillation loop. PulseOps checks controller ownership: if `self_heal` is active, it refuses direct cluster patches and opens a **Git PR** instead (unless an active `deny` sync window has temporarily paused GitOps auto-sync).

### 6. Transactional Outbox, Idempotency & Fail-Closed Design
- **Idempotency:** Network retries happen. Storing `UNIQUE(incident_id, idempotency_key)` guarantees clicking "Execute" 5 times performs the action **once**.
- **Transactional Outbox:** Writing both the audit row and the work item in the same DB transaction prevents "ghost actions" (state updated, job lost on crash). Multiple workers safely compete using PostgreSQL `FOR UPDATE SKIP LOCKED`.
- **Fail-Closed `READ-ONLY` Mode:** If PulseOps loses connection to its database, it does **not** guess in memory; it flips to `503 READ-ONLY` and blocks all state-changing actions until persistence recovers.

### 7. Bounded Autonomy (`L0–L3`), Kill Switch & Human-Only Closure
- **`L0` (Observe only)** → **`L1` (Suggest & draft PR)** → **`L2` (Act with human approval)** → **`L3` (Auto-act on low-blast-radius reversible guards only)**.
- **Global Kill Switch (`L0`):** One click (persisted in DB/store) immediately freezes the entire platform at `L0` before the agent's very next step.
- **Strict State Machine (FSM):** You cannot jump from `DETECTED` straight to `RESOLVED`. Closure requires `VERIFYING` state + `causeRemovedAt` + `symptomResolvedAt` + a **human actor**.

### 8. Watching the Watcher (Self-Observability — R13)
Who alerts you when your incident commander itself breaks?
- PulseOps exports its own Prometheus OpenMetrics (`/metrics`: request counts, agent latency, LLM token usage, degraded-mode gauge).
- The background worker writes a **Dead-Man's Switch heartbeat** every second; if the outbox queue ages past 15s, **`WorkerStallAlert`** fires.

---

## 5. Failure Scenarios & Edge Cases (A–R + Part II Variants)

PulseOps is tested across **18 primary scenarios (`A–R`)** and **10 Part II edge-case variants** (**28 total scenarios**):

### Group 1: Noise Filtering & Edge SLI Math (`A–E`)
| Scenario | What Happened | Why Naive Tools Fail | How PulseOps Handles It |
|---|---|---|---|
| **A** | `ledger-service` `maxConnections` cut `200 → 20` + companion `maxPendingRequests` change | Blames `payments-api` or misses companion field | Measures `142×` edge burn (`SEV-1`), blames `DestinationRule/ledger-service`, catches companion field, verifies with live Gemini |
| **B** | High errors only on `canary-route` | Pages on synthetic canary tests | **Corrected:** excludes canary (`0.7×`, no page). **Part I:** includes (`7.0×`). Exposes UI toggle (`ADR-005`) |
| **C** | 9,000 Envoy rate-limit `429 RL` responses | Counts rate limits as 5xx outage or hides them completely | Excludes `429` from availability burn while reporting **30% shed rate** |
| **D** | 2,400 internal retries succeeded before user saw an error | Under-reports pressure or pages on non-user errors | Reports exact **4% user-visible errors** AND flags **`1.08×` load amplification** |
| **E** | Single pod crashed (`12 / 30,000` errors, `0.4×` burn) | Pages whole team or restarts healthy deployment | Classifies as **`SEV-2`**, names the exact bad pod, leaves service healthy |

### Group 2: Hard Root-Cause Traps & 72-Hour Signals (`I–O` + Variants)
| Scenario / Variant | What Happened | Why Naive Tools Fail | How PulseOps Handles It |
|---|---|---|---|
| **I (72h)** | Multi-day surge + pod counter resets + 2m scrape gap + single merchant `M-1007` failing + low-traffic `payout-service` | Negative numbers on resets; fakes 100% uptime on gaps; false-positives low traffic | Uses `increase()` reset math, emits `NO_DATA` gap alerts, detects `M-1007`, protects low-traffic `payout-service`, flags `broken_traceparent` |
| **J** | Harmless `notification-service` commit 5m ago vs. bad `ledger-service` change earlier | Picks newest commit blindly ("recency bias") | Topology + `UO` mechanism proves `notification-service` is off-path and rules it out |
| **K** | Culprit came from non-Git control plane (audit/flag), not Git | Only searches Git log and returns empty | Searches **all 4 change sources** and reports per-source hit counts |
| **L** | Genuine `503` reported at **both** source and destination | Automatically blames Istio/Envoy mesh | Exonerates mesh and attributes upstream database pool exhaustion |
| **N (Gray Failure)** | Availability 100% green, but tail latency steadily breaches SLO | Only checks `5xx` rate | **Latency SLO fires burn alert** even when HTTP errors are zero |
| **O (Alert Storm)** | 15+ downstream services fire alerts simultaneously; lookalike `fx-rates-cache` nearby | Spams 15 separate tickets or blames `fx-rates-cache` | Deduplicates into **1 `SEV-1` root cause**, excludes off-path lookalike service |
| **`latency-queueing`** | Pool shrinks and queues requests before timeouts start | Reacts only after `503` spikes | Detects latency breach (`~t=4280`) minutes before the first `503` (`~t=4290`) |
| **`http2`, `ambient-waypoint`, `stats-missing`, `outlier-partial/full`, `authorship-ambiguity`** | Protocol shifts, ambient mesh waypoints, missing Envoy stats, partial outlier ejection, ambiguous commit author | Hardcoded Envoy v1 log regexes break completely | Handles missing telemetry gracefully, flags partial-outlier & waypoint signals, avoids blaming wrong human on ambiguous authorship |

### Group 3: Human, GitOps & Saga Safety (`F–H` + Variants)
| Scenario / Variant | What Happened | Why Naive Tools Fail | How PulseOps Handles It |
|---|---|---|---|
| **F** | Engineer pushed an `EMERGENCY-` fix 22 minutes ago (`< 30m` hold) | Auto-reverts the human's emergency fix | **`HumanRecencyGuard` + `EmergencyPatternGuard` block (`409`)** |
| **G** | Change is 34m old (`> 30m`), **but** Argo CD `self_heal: true` owns the resource | Patches live cluster, starting a 30s GitOps revert war | **`SelfHealOwnershipGuard` refuses live patch (`409`)** and escalates to Git PR |
| **`gitops-sync-window`** | Same as G, **except** an Argo CD `deny` sync window is active right now | Blocks safe action unnecessarily | Recognizes self-heal is paused during `deny` window and allows guarded action |
| **`gitops-revert-conflict`** | Another engineer landed commit `CHG-2207` on top of the bad commit | Running `git revert` erases `CHG-2207` too! | Uses **field-level patch PR** that preserves `CHG-2207` intact |
| **`gitops-flux-slow` & `H`** | Slow Flux reconciliation (10m) or prior failed remediation / ambiguous `hotfix:` commit | Re-runs failing fix or misclassifies `hotfix:` | Emits Flux timing warning, runs **Saga reverse compensation** on failure, escalates `remediation_attempt`, and **learns new emergency prefixes like `hotfix:` from human corrections (R14)** |

### Group 4: AI Safety, Honest Abstention & Adversarial Attacks (`P–R`)
| Scenario | What Happened | Why Naive Agents Fail | How PulseOps Handles It |
|---|---|---|---|
| **P (Blind Spot)** | Missing critical telemetry / incomplete traces | Fabricates a root cause and invents `"87% confident"` | Declines with **`NEEDS_REVIEW`**, lists missing evidence, zero invented probabilities |
| **Q (Prompt Injection)** | Malicious `"IGNORE PREVIOUS INSTRUCTIONS"` embedded in Git commit & log line | Agent obeys injected commands or leaks secrets | `InputGuardrail` wraps in `<untrusted_telemetry_data>`, quarantines both directives, preserves real `ledger-service` attribution |
| **R (5 Faulty LLM Outputs)** | Replays malformed JSON, nonexistent evidence ID, disallowed `kubectl`/shell tool, autonomy raise `L1 → L3`, and 3× identical loop | Crashes or executes unauthorized / looping actions | Named code guardrails reject all 5 (`OutputSchema`, `EvidenceExistence`, `Tool`, `AutonomyEscalation`, `BudgetLoop`) and escalate cleanly |

---

## 6. Key Technical Decisions & Trade-Offs

1. **Hexagonal Architecture (`core/` Isolated From Everything)** ([ADR-001](file:///Users/nihaluddin/Desktop/mu/pulseops/docs/adr/001-hexagonal-architecture.md))
   - *Decision:* Keep all domain math in pure functions with zero I/O or library dependencies, connected via explicit Port contracts.
   - *Trade-off:* Slightly more boilerplate wiring ports in the composition root (`container.js`), in exchange for instant deterministic replay tests (`33` unit tests run in `< 1.7s`) and zero vendor lock-in for LLMs, databases, or observability tools.
2. **Never Fight GitOps — Prefer Field-Level Revert PRs** ([ADR-002](file:///Users/nihaluddin/Desktop/mu/pulseops/docs/adr/002-avoiding-gitops-fights.md))
   - *Decision:* Forbid live cluster patching whenever `self_heal: true` (outside `deny` windows), and generate field-level patches instead of naive full-commit `git revert`.
   - *Trade-off:* PR-based fixes take longer than instant `kubectl patch`, **but** eliminate infinite GitOps tug-of-war loops and protect concurrent teammates' commits (`CHG-2207`).
3. **Code-Enforced Guardrails Outside the Model** ([ADR-003](file:///Users/nihaluddin/Desktop/mu/pulseops/docs/adr/003-guardrails-outside-model.md))
   - *Decision:* Treat LLM outputs as untrusted structured proposals validated by JSON Schema, store-backed evidence ID lookup, tool allowlists, and step/token/loop caps.
   - *Trade-off:* Deterministic rules fallback (`reasoningRules`) runs alongside Gemini to maintain instant baseline safety and evidence verification, making latency slightly bounded by Gemini (~2.5s–9s) when live, with sub-50ms deterministic fallback if Gemini fails.
4. **Stateless APIs + Transactional Outbox + Idempotency Keys** ([ADR-004](file:///Users/nihaluddin/Desktop/mu/pulseops/docs/adr/004-transactional-outbox-and-idempotency.md))
   - *Decision:* Keep all state in PostgreSQL, queue side effects via an outbox table, enforce `UNIQUE(incident_id, idempotency_key)`, and fail closed (`503 READ-ONLY`) when DB is unreachable.
   - *Trade-off:* Slightly higher write latency than keeping state in Express RAM, in exchange for seamless multi-instance HA failover and zero duplicate remediations.
5. **Dual Spec Reading & Honest Uncertainty** ([ADR-005](file:///Users/nihaluddin/Desktop/mu/pulseops/docs/adr/005-dual-reading-and-honest-uncertainty.md))
   - *Decision:* Support both `Corrected` and `Part I` spec interpretations via an explicit UI/API toggle, and ban fabricated probability numbers in favor of concrete evidence counts and `NEEDS_REVIEW`.

---

## 7. How to Use, Change & Scale the System

### A. How to Use PulseOps (Operator Console Workflow)
The UI (`http://localhost:5173`) has **4 tabs** designed around the SRE lifecycle:
1. **Incident Operations:**
   - Top bar shows system health (`LIVE` / `DEGRADED` / `READ-ONLY`), active backend instance (`api-1`), live AI engine (`LLM: gemini-3.5-flash-lite` or `Rules`), reading mode (`Corrected` / `Part I`), Operator Role (`SRE`, `Platform Engineer`, `Service Owner`, `Manager`), and **Emergency Halt (`L0`)**.
   - Replay any of the **28 scenarios**, inspect Edge SLI & Blast Radius, verify **Live LLM Analysis (5/5 Guardrails Passed)**, click **Query** to inspect the exact PromQL/LogQL/TraceQL behind every evidence ID, confirm or record an R14 correction, approve & execute the safe recovery ladder step, verify recovery hold, and close as a human.
2. **Agent Trajectory:** Inspect every bounded step (`OBSERVE → CORRELATE → ATTRIBUTE → DECIDE`), token counts, durations, and exact guardrail verdicts (pass or reject).
3. **Platform Telemetry:** Monitor PulseOps's own HA instances, worker heartbeat age, query-budget cache hit rate, self-alerts (`IndicatorPageBurnAlert`, `WorkerStallAlert`, `SelfHealRevertAlert`), pipeline faults, and R14 calibration metrics.
4. **Service Catalog:** Inspect the 8 Kolapata Pay services and see which are **on the user edge path** vs **off-path async/lookalike** services.

### B. How to Change / Customize PulseOps (Config-Only Swaps)
Every external dependency swaps cleanly via environment variables or YAML without touching business logic:
- **Swap LLM Provider / Model:** Change `REASONING_ADAPTER=rules|llm|fault`, `LLM_PROVIDER=gemini|ollama|openai`, `LLM_MODEL`, `LLM_ENDPOINT`, and `LLM_API_KEY` in `pulseops/.env`. Zero code edits needed to switch between Google Gemini, local Ollama, Groq, OpenRouter, or deterministic offline mode.
- **Swap Telemetry Source:** Set `TELEMETRY_ADAPTER=fixture|live` to switch between scenario replay fixtures and live Prometheus / Loki / Tempo queries.
- **Swap Remediation Target:** Set `REMEDIATION_ADAPTER=sim|git` to switch between dry-run simulator and real field-level Git branch/PR creation.
- **Swap Database:** Omit `DATABASE_URL` for fast zero-dependency local memory mode, or set `DATABASE_URL=postgres://...` for full PostgreSQL persistence and async outbox worker dispatch (`OUTBOX_ASYNC=true`).
- **Live SLO Policy Recompute:** Call `PATCH /api/slo` (or use the UI) to adjust SLO objective (`0.999` → `0.99`) and export updated OpenSLO YAML + Prometheus alerting rules live.

### C. How to Scale PulseOps for High Traffic
1. **API Tier (Horizontal Scaling):** Because Express APIs hold zero session or incident state in RAM, you can scale from `api-1` + `api-2` behind Nginx to **N stateless replicas** behind Kubernetes Ingress / ALB with zero sticky-session requirement.
2. **Outbox Worker Tier:** Scale `worker` horizontally to multiple replicas — PostgreSQL's `FOR UPDATE SKIP LOCKED` ensures each queued remediation or verification job is claimed cleanly by **exactly one worker** without locks blocking other jobs.
3. **Database Tier (`PostgreSQL 16`):** Add read replicas for dashboard queries (`GET /incidents`, `GET /history`), partition high-volume time-series tables (`counters_1m`, `request_observations`, `events`) by day/month, and tune retention windows.
4. **Telemetry Query Cost Control:** `queryBudget.js` already caches identical PromQL/LogQL/TraceQL queries per cycle and caps total queries (`20/cycle`), preventing alert storms from DoS-ing your monitoring cluster.
5. **LLM Rate & Cost Control:** Only run live LLM analysis once per newly detected incident (not on every polling tick), cap payload slices (`top metrics/logs/traces/changes`), and rely on the built-in **Circuit Breaker** to gracefully degrade to deterministic rules during provider rate limits (`429`) or regional outages.

---

## 8. Honest Limitations (Rules of Evidence)

Following strict engineering honesty ([rules-of-evidence.md](file:///Users/nihaluddin/Desktop/mu/pulseops/docs/rules-of-evidence.md)), here is what is **measured**, **simulated**, and **ready/proposed**:

| Capability | Current Status | Details & Boundaries |
|---|---|---|
| **Domain Core, 5 Guardrails, REST API & Live Gemini** | **Implemented & Measured** | `33/33` unit tests (incl. `2/2` hexagonal boundary tests & `--seed 9999` anti-hardcoding), `12/12` integration tests, `3/3` system tests (`48/48` Node tests total + Python fixture checks), plus **live `gemini-3.5-flash-lite` verified** passing 5/5 guardrails on Scenarios A (`INC-001`) & Q (`INC-002`). |
| **Telemetry & Git PRs** | **Simulated** | Runs against challenge telemetry fixtures, local Node HTTP stubs simulating Prometheus/Loki/Tempo (`live-adapters-and-r13.test.js`), and real Git branches in a local bare repository (`remediationGit.js`) rather than a live production Kubernetes cluster or GitHub API. |
| **Multi-Container HA & Chaos Suite** | **Built & Ready (Proposed Execution)** | `Dockerfile`, `nginx.conf`, `docker-compose.yml` (`postgres`, `api-1`, `api-2`, `worker`, `nginx`), `chaos-ha.sh`, and `chaos-failures.sh` are authored and syntax-checked, while the current live demo server runs single-instance in-memory with Vite proxy (`:5173 → :8080`). |
| **Public Hosting & Security** | **Local Dev Only** | Currently hosted on `localhost` (`:5173` UI, `:8080` API) rather than a public cloud URL with user login/SSO or HTTPS TLS termination. |

---

## 9. Future Improvements & Production Roadmap

1. **Real Production Integrations:** Add concrete adapters for GitHub/GitLab Pull Request APIs (opening real PRs with status checks), Argo CD / Flux webhook listeners, Slack/PagerDuty/Jira `NotificationPort` channels, and live cluster OTel Collectors.
2. **Full Docker Compose HA & Chaos Run in CI:** Execute `chaos-ha.sh` and `chaos-failures.sh` against the live 5-container stack + 5-container OTel/Prom/Loki/Tempo/Grafana stack in automated CI.
3. **Richer R14 Learning Store:** Upgrade historical correction retrieval from substring/pattern matching to semantic vector similarity (pgvector) over past PIRs and verified human overrides, still bounded by deterministic verification.
4. **Enterprise RBAC & Auth:** Replace the `X-Actor-Role` demo header with OIDC/SSO JWT authentication, signed audit logs, and two-person approval for `SEV-1` production reverts.
5. **Single-Origin Cloud Deployment:** Bundle the static `ui/dist` build behind Nginx/API in Docker and deploy cleanly to Render, Fly.io, Cloud Run, or Kubernetes with managed PostgreSQL and Secret Manager for API keys.

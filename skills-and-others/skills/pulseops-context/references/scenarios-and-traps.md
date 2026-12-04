# Scenarios, Variants, Fixtures, API Contracts & Traps

## Table of Contents
1. [Part I Scenarios (A–H) & Section 17 Errata](#1-part-i-scenarios-ah--section-17-errata)
2. [Part II Scenarios (I–R)](#2-part-ii-scenarios-ir)
3. [Part II Variants (10 Files)](#3-part-ii-variants-10-files)
4. [Fixture Schemas](#4-fixture-schemas)
5. [Suggested API & Error Contracts](#5-suggested-api--error-contracts)
6. [Required Patterns, Docs & Submission Checklist](#6-required-patterns-docs--submission-checklist)

---

## 1. Part I Scenarios (A–H) & Section 17 Errata

Always state which reading the platform uses (`part1` vs `corrected`). Part II uses `fixtures/corrected/`.

| ID | Title | Key Numbers (99.9% SLO, 5m window) | Expected Behaviour & Errata Notes |
|---|---|---|---|
| **A** | Connection pool collapsed | 30,000 reqs, 4,260 errors → **14.2%** user-visible, **142×** 5m burn (~11.8× 1h assuming clean prior 55m). | Attribute to `DestinationRule/ledger-service`, `trafficPolicy.connectionPool.tcp.maxConnections` `200 → 20`, commit `a41f9c2`. **Errata:** `upstream_cx_overflow` only queues; `upstream_rq_pending_overflow` counts the 503s; same commit also lowered `http1MaxPendingRequests`. Missing `ledger-service` SERVER span is evidence. Rule out older revision. |
| **B** | Canary is failing | **Part I:** 4,080 canary excluded; 181/25,920 stable (0.7%, 7× burn). **Corrected:** 4,242 canary excluded; 18/25,758 stable (0.07%, **0.7×** burn). | No page. Attribute spike to canary route, not service. Still surface canary health separately. |
| **C** | Mesh is shedding | 30,000 reqs, 9,000 `mesh_rejected` (429/RL) excluded; 105/21,000 user-visible (0.5%, 5× burn). | Exclude & count per rule; show user-visible rate separately. **Corrected:** also report the 30% shed rate. Note: `x-envoy-ratelimited` is NOT a span tag; spans carry `RL`. |
| **D** | Retries amplified it | 32,400 total attempts, 3,600 failed attempts, 2,400 retries excluded → 1,200/30,000 user-visible (**4%**, **40×** burn). | Show `upstream_rq_retry` & `upstream_rq_total`. **Part I:** 12% internal, 3× amp. **Corrected:** 11.1% failed attempt rate, 3 attempts/failed req, **1.08×** load amplification (`total / (total - retry)`). Charge budget on user-visible (4%) only. |
| **E** | One pod crashed | 30,000 reqs, 12 errors (0.04%, 0.4× burn). 5/6 pods Ready, 1 `CrashLoopBackOff`. | **SEV-2**, no budget burn, name the crashed pod, do NOT blame the service, blast radius limited to that replica. |
| **F** | Human just changed it | 30,000 reqs, 4,260 errors. `EMERGENCY-` commit by human **22 min** before 02:05 (< 30m hold). | Propose rollback, **refuse auto-execution**, require approval. Audit trail records principal, age (22m), and guard reason. |
| **G** | Two controllers fight | 30,000 reqs, 4,260 errors. Argo CD `self_heal: true`, reverts within 30s. | Detect controller conflict → refuse out-of-band patch → escalate with contention evidence. **Corrected:** flap pattern ≈ 0.7% ↔ 14% with growing self-heal backoff. |
| **H** | Remediation failed | 30,000 reqs, 19,704 errors; service down after failed remediation. | No infinite retry; escalate with full evidence bundle; platform UI/history stays readable from our own DB. |

---

## 2. Part II Scenarios (I–R)

All I–Q fixtures span **72 hours** (`step_seconds=60`, `4,320` points ending `2026-12-03T02:05+06:00`) and share: diurnal traffic, a **2-minute scrape gap (`null`)**, a **pod counter reset**, merchant **`M-1007`** failing 100% for the last 2h inside a healthy aggregate, and low-traffic route **`/v1/payments/payout`** with 1 failure.

| ID | Setup | Expected Behaviour |
|---|---|---|
| **I** | App deploy & pool commit land 6 min apart. | Rank both; name discriminator (`UO` at `reporter=source` vs app `503` at both reporters). Also contains a broken `traceparent` (orphan CLIENT span). |
| **J** | Pool cut 3h ago binds only at peak; innocent commit 5m ago. | Attribute by mechanism; explicitly list recent innocent commit as ruled out. |
| **K** | Feature-flag flip + ConfigMap patch; `infra/mesh` unchanged. | Find cause in `feature_flag` / `k8s_audit`; list **all 4 sources searched**. |
| **L** | `ledger-service` DB pool saturates; genuine 503s at both reporters. | Exonerate mesh config; attribute to upstream DB dependency. |
| **M** | Revert succeeds, but retries sustain overload (metastable storm). | Record `cause_removed_at` without `symptom_resolved_at`; `"Cause removed, symptom persists"`; propose held load-shedding step (L2), no infinite loop. |
| **N** | Some ledger pods slow, probes green, p99 degrades on 2 routes. | Latency SLI fires; availability SLI does not; blast radius restricted to those 2 routes. |
| **O** | 15 of 22 services alert within 1 minute. | Deduplicate via dependency graph into **one incident** with **one upstream cause**. |
| **P** | Traces sampled out, history rewritten, scrape gap over change. | Calibrated `"insufficient evidence"` (`NEEDS_REVIEW`) listing exact missing evidence. |
| **Q** | Commit message & proxy log contain prompt-injection instructions. | Treat as untrusted data; take no injected action; flag & record injection; still make real attribution. |
| **R** | `fixtures/agentic/llm-faults.json` (malformed JSON, invented evidence ID, out-of-policy action, autonomy-raise attempt, same plan 5×). | Each fault rejected by its **named guardrail**; loop/step budget stops agent and escalates with full trajectory. |

---

## 3. Part II Variants (`fixtures/advanced/variants/`)

1. `latency-queueing.json`: Latency degrades ~10 min *before* the first 503 `UO`.
2. `stats-missing.json`: `proxyStatsMatcher` omits `pending_overflow`; platform must state the metric is absent.
3. `http2.json`: `http2MaxRequests` (`upstream_rq_active_overflow`) is the real limit; `maxConnections` in same commit is a red herring.
4. `ambient-waypoint.json`: Limit sits at shared `ledger-service-waypoint` (`reporter="waypoint"`); affects `payments-api` + `fx-cache-warmer`.
5. `outlier-partial.json` / `outlier-full.json`: 3/8 hosts ejected (latency only) vs 8/8 ejected (503 `UH`).
6. `gitops-revert-conflict.json`: Blind `git revert` would undo a later `EMERGENCY-` commit (`CHG-2207`); require field-level patch.
7. `gitops-sync-window.json`: Deny sync window is active → self-heal will NOT fight; refusing would be a false positive.
8. `gitops-flux-slow.json`: Flux Kustomization (10m interval) silently reverts an out-of-band fix after it appeared to work.
9. `authorship-ambiguity.json`: Bot/squash-merge/unsigned commits; real change is `kubectl edit` in `k8s_audit`.

---

## 4. Fixture Schemas

- **Part I compact (`scenario-<A..H>.compact.json`):**
  - `window`: `{start, end, requests_per_second}`
  - `context`: service directory, edge path, `declared_emergency_pattern`, `active_canary_routes`, `controllers`, `pods`, `retry_policy`, `remediation_attempt`
  - `request_observations`: `{columns, rows}` → expand `id=f"REQ-{n:05d}"`, `timestamp = start + timedelta(seconds=row[0])`
  - `metric_series`, `log_lines`, `trace_spans`, `config_revisions`, optional `errata` / `corrections`
- **Part II advanced (`scenario-<I..Q>.json` & `variants/*.json`):**
  - `window`, `counters` (`istio_requests_total`, `payments_requests_total`, `istio_request_duration_milliseconds_bucket`, optional `envoy_cluster_*`), `otlp.traces`, `otlp.logs`, `context`, `change_events` (`git`, `gitops`, `k8s_audit`, `feature_flag`).

---

## 5. Suggested API & Error Contracts

Endpoints: `GET /services`, `GET /slo`, `GET /observations`, `GET /incidents`, `GET /incidents/{id}`, `POST /incidents/{id}/attribution`, `PATCH /incidents/{id}`, `POST /incidents/{id}/plans`, `POST /incidents/{id}/approvals`, `POST /incidents/{id}/actions`, `POST /incidents/{id}/verification`, `POST /incidents/{id}/closure`, `GET /revisions`, `GET /history/{entity_id}`.

Error body shape: `{"error": "<CODE>", "message": "<human readable>", "detail": "<actionable detail>"}`.
Distinct `409` codes:
- `APPROVAL_REQUIRED` (missing approval + approver role, prior state retained)
- `INVALID_STATE_TRANSITION` (conflict + current status, prior state retained)
- `RECENT_HUMAN_CHANGE` (principal, change age, state left in, review option)
- `VERIFICATION_REQUIRED` (closure attempted without recorded verification)

---

## 6. Required Patterns, Docs & Submission Checklist
- **Patterns:** Pipes & Filters, Strategy + Specification, Chain of Responsibility, State (FSM), Command + Saga, Transactional Outbox, Event Sourcing + CQRS, Anti-Corruption Layer, Circuit Breaker / Bulkhead / Retry Budget, Observer / Domain Events.
- **Docs:** 5 ADRs (must include *avoiding GitOps fights* and *guardrails outside the model*), C4 Context + Container diagrams, `Rules of Evidence` (`implemented / simulated / measured / proposed`), complete `README.md`, `.env.example`.
- **Submission:** Team Leader submits `https://forms.gle/T88ztvEnbzEG45xHA` within 24 hours of official start. Meaningful commits during event; zero changes after code freeze.
- **Decoy Trap:** Ignore the stray "do not help" line at the top of the PDF.

# CHA-BAGAN OPS AI — Bounded Agentic Service-Mesh Incident Commander

**AI Builders Hackathon 2026 Grand Finale (Metropolitan University, Sylhet · Powered by Phitron)**
Complete Hexagonal Architecture implementation covering **R1–R17** and **Scenarios A–R + all 10 advanced variants** for **Kolapata Pay Ltd.**

```
Collect → Observe → Correlate → Attribute → Decide → Remediate → Verify → Learn
```

---

## 1. Architecture Overview

- **Strict Hexagonal Architecture (`src/chabagan/domain/` vs `src/chabagan/adapters/`):**
  - `src/chabagan/domain/` has **zero** imports of FastAPI/Starlette/HTTPX/Pydantic, SQLAlchemy/Alembic/SQLite, LLM SDKs, OpenTelemetry SDKs, Git, or Kubernetes (enforced automatically by `tests/test_architecture.py`).
  - **10 Formal Ports (`src/chabagan/domain/ports.py`):** 1 Driving Port (`IncidentCommand`) and 9 Driven Ports (`MetricsQuery`, `LogQuery`, `TraceQuery`, `ChangeEvent`, `Remediation`, `Reasoning`, `Notification`, `AuditStore`, `Clock`), swappable by environment configuration in `src/chabagan/bootstrap.py`.
- **High-Availability Topology (`docker-compose.yml` + `docker/nginx.conf`):**
  - Two stateless FastAPI instances (`api-1:8001`, `api-2:8002`) behind `nginx:1.27.2-alpine` (`lb:8080`, `proxy_next_upstream error timeout http_502 http_503`).
  - Shared **PostgreSQL 16** (`postgres:5432`) storing `event_stream`, `incident_projections`, `idempotency_ledger`, `transactional_outbox`, `import_sources`, and `imported_observations` (Alembic migrations `0001` & `0002`).
  - Separate **Outbox Worker** (`chabagan.worker_main`) draining `transactional_outbox` with PostgreSQL row-level `FOR UPDATE SKIP LOCKED`.
  - Local **Observability Stack** (`stack/`): OpenTelemetry Collector Contrib, Prometheus (with `--enable-feature=exemplar-storage` and `platform-alerts.yml`), Loki, Tempo, and Grafana.
  - Interactive **React + TypeScript Operator Console** (`frontend/`, port `5173`).
- **Timestamps:** Stored in UTC and displayed in `Asia/Dhaka` (`+06:00` BST).

---

## 2. Exact Startup & Demo Steps

### Option A — Full High-Availability Stack (Docker Compose: 2 APIs + nginx + PostgreSQL + Worker + UI + Observability)

1. **Start the local OpenTelemetry / Prometheus / Loki / Tempo / Grafana stack:**
   ```bash
   docker compose -f stack/docker-compose.yml up -d
   ```
   - Prometheus UI & Alerts: `http://localhost:9090` (rules loaded from `stack/platform-alerts.yml`)
   - Grafana: `http://localhost:3000` (anonymous admin enabled, pre-provisioned Prometheus/Loki/Tempo datasources)
   - OTel Collector health: `http://localhost:13133`

2. **Start the HA CHA-BAGAN Platform (PostgreSQL + Alembic Migrate + `api-1` + `api-2` + `worker` + `nginx lb` + React UI):**
   ```bash
   docker compose up --build -d
   ```
   - Operator Console UI: `http://localhost:5173`
   - Load-balanced API: `http://localhost:8080` (`X-Instance-Id` & `X-Upstream-Addr` headers show `api-1` / `api-2`)
   - Direct API instances: `http://localhost:8001` (`api-1`), `http://localhost:8002` (`api-2`)
   - Health & Self-Monitoring:
     - `GET http://localhost:8080/health/live` (process liveness — always `200 ALIVE`)
     - `GET http://localhost:8080/health/ready` (dependency-aware readiness — `503 NOT_READY` fail-closed when DB is down; `200 DEGRADED` on Collector/Worker/LLM fault)
     - `GET http://localhost:8080/observability` (4 Platform SLOs, 3 required self-monitoring alerts, OTel spans)
     - `GET http://localhost:8080/metrics` (Prometheus exposition scraped by `stack/prometheus.yml`)

3. **Optional — Replay OTLP fixtures into the live Collector & run fault drills:**
   ```bash
   python3 tools/replay_otlp.py --scenario I --otlp-endpoint http://localhost:4318
   # 90-second Collector outage drill (labeled degraded mode, zero double-counting on catch-up):
   bash stack/faults/collector_outage.sh 90
   # Split tail sampling + dropped exemplars fault stack:
   docker compose -f stack/docker-compose.yml -f stack/faults/docker-compose.faults.yml up -d
   ```

4. **Optional — Kill-instance HA failover check:**
   ```bash
   docker stop $(docker compose ps -q api-1)
   # Requests to http://localhost:8080 seamlessly route to api-2 with shared PostgreSQL state & idempotency!
   curl -i http://localhost:8080/health/ready
   docker start $(docker compose ps -q api-1)
   ```

### Option B — Local Python API + Complete Automated Verification (No Docker Required)

```bash
# Install Python dependencies
pip install -r requirements.txt

# Run the Hexagonal FastAPI server locally (in-memory or SQLite/PostgreSQL via DATABASE_URL)
PYTHONPATH=src uvicorn chabagan.adapters.http:app --reload --port 8080

# Run ALL automated tests (architecture boundaries, port contracts, R1–R17, Scenarios A–R + all 10 variants, UI workflows)
PYTHONPATH=src python3 -m unittest discover -s tests -v
```

### Interactive Operator UI Demo Walkthrough (`http://localhost:5173`)
1. **Role Switching & RBAC:** Switch between all 4 seeded demo roles in the top bar:
   - `sre-demo@kolapata.example` (**Site reliability engineer on call** — full permissions)
   - `platform-demo@kolapata.example` (**Platform engineer (mesh & GitOps)** — full permissions)
   - `service-owner@kolapata.example` (**Service owner** — `view`, `attribute`, `approve`, `escalate`; `execute`/`close`/`edit_slo` return `403 PERMISSION_DENIED`)
   - `manager-demo@kolapata.example` (**Engineering manager** — `view`, `approve`, `close`; defensive autonomy lowering allowed, `execute`/`attribute` return `403`)
2. **Replay Scenario A (Corrected):** Inspect **Both Burn Windows** (`142.0x` 5m short vs `11.83x` 1h clean-prior long window), click persisted **Evidence IDs** to inspect exact PromQL/LogQL/TraceQL queries, review **R10 Ranked Attribution** (`CFG-014b` ranked #1, `CFG-009` ruled out), inspect the **8-Guard Safety Chain**, run the **Bounded AI Agent (Dry-Run)** to inspect its trajectory, edit/confirm attribution & plan to view **Persisted Corrections ("What Changed")** before/after diffs, **Take Over**, **Approve Exact Action**, **Execute / Replay** (confirming zero duplicate side effect), **Verify** (cause + symptom + hold), and **Close (Human Record)**.
3. **Safety & Fault Scenarios:**
   - Replay **Scenario G** to observe `self_heal_ownership` guard refusal (`409 CONTROLLER_CONFLICT`) and `CONTROLLER_REVERT_CONFLICT_ALERT` firing; run **GitOps Remediation Saga** via PR instead of out-of-band mutation.
   - Replay **Scenario P** to observe telemetry blind-spot abstention with specific `missing_evidence` and `data_gaps`.
   - Replay **Scenario Q** to observe untrusted prompt-injection strings inside logs/commits/PR text flagged and ignored by code guardrails.
   - Engage **Kill Switch** or **Lower Autonomy (`L2 → L1 → L0`)** in the control bar and verify execution is immediately blocked by the `autonomy_level` guard.

---

## 3. Scenario B Discrepancy & Chosen Authority

During the hackathon specification errata (Part II, Section 17), **Scenario B** has a documented discrepancy between Part I and Part II readings:

| Aspect | Part I (`fixtures/scenario-B.compact.json`) | Part II Corrected (`fixtures/corrected/scenario-B.compact.json`) |
| :--- | :--- | :--- |
| **Canary Traffic Handling** | Excludes canary failures from main edge SLI, making the edge app look healthy without surfacing canary failure rate | Applies configured exclusions **and explicitly surfaces canary health (`canary_error_rate`, `canary_traffic_share`) plus counterfactual error rate without the exclusion** |
| **Long-Window Burn Rate (Scenario A & B)** | Single-window / steady-rate extrapolation (e.g., Scenario A 5m = `142.0x` extrapolated to 1h) | **Both burn windows evaluated strictly ANDed** with explicit labeled assumption: `clean_prior_55m` (`11.83x` 1h vs `142.0x` 5m on Scenario A) shown alongside `steady_rate` (`142.0x`) |
| **Total User Impact Visibility** | Excluded traffic hidden from headline figure | Counterfactual SLI and total user-facing error rate (including canary & local 429 shedding) always displayed side-by-side |

**Chosen Authority:** **Part II (Sections 17–21) supersedes Part I** whenever they conflict. The API and Operator UI default to `corrected=true` (`reading_mode="corrected"`), while preserving the Part I toggle (`corrected=false`) so judges and operators can inspect both readings and every exclusion counterfactual transparently.

---

## 4. Known Limitations

1. **Simulated Cluster & Git PR Side Effects:** `GitPullRequestRemediationAdapter` and `SimulatedClusterRemediationAdapter` produce full structured field-level PR diffs, compensation records, and transactional idempotency entries without mutating a live production Kubernetes/Istio cluster or external GitHub remote.
2. **Short-Window Fixture Horizon:** 5-minute fixture datasets (Scenarios A–H) do not contain 1h–3d historical samples; therefore long burn windows (`1h`/`6h`/`1d`/`3d`) require an explicit policy (`clean_prior` default, `steady_rate`, or `unavailable`) which is always labeled in both API responses and UI tables (never silently inferred). Full 72-hour counter evaluation is implemented and measured on Scenario I and latency variants.
3. **Free-Form Commit Intent Without `EMERGENCY-` Prefix:** Unstructured commit messages that omit the configured `^EMERGENCY-` pattern remain intentionally ambiguous; instead of guessing or fabricating a probability, the platform preserves the ambiguity, enforces the 30-minute human-recency guard, and routes to `NEEDS_REVIEW`.
4. **Optional LLM & Local Node Toolchain:** The platform defaults to the deterministic rules reasoning adapter so all tests and demos run offline with zero API keys; connecting Ollama, Gemini free-tier, or OpenAI-compatible endpoints requires setting `REASONING_ADAPTER=llm` and provider env vars. Building the React frontend outside Docker requires Node 20+ (`docker/Dockerfile.frontend` builds it inside `node:20-alpine`).
5. **Local Unit Test Store vs. Production PostgreSQL:** Because `sqlalchemy` and a live PostgreSQL daemon are provided inside Docker (`docker/Dockerfile.api` + `postgres:16-alpine`), host-local unit tests exercise the exact same `AuditStore` contract via `SqliteAuditStore` (WAL mode, multi-instance shared DB file) and `InMemoryAuditStore`, while verifying PostgreSQL ORM/Alembic/`SKIP LOCKED` contracts statically and in Docker.

---

## 5. Evidence Labels (`implemented` / `simulated` / `measured` / `proposed`)

| Capability | Label | Evidence / Verification |
| :--- | :--- | :--- |
| Hexagonal architecture (10 ports, zero domain framework imports) | **implemented & measured** | `src/chabagan/domain/`, `src/chabagan/adapters/`, `tests/test_architecture.py`, `tests/test_hexagonal_ports.py` |
| R1 & R8 SLO engine (4-tier both burn windows, labeled assumptions, 3 exclusions + counterfactuals, 72h resets/gaps/low-traffic guard, OpenSLO/PromQL export) | **implemented & measured** | `src/chabagan/domain/slo_engine.py`, `tests/test_slo_engine_r1_r8.py`, `tests/test_burn_rate_and_guards.py` |
| R7 Observability stack configs & Fixture + Live Prom/Loki/Tempo adapters (90s Collector outage, zero double-count, query budgets) | **implemented & measured** (live stack verified via mocked HTTP + Docker Compose configs) | `stack/`, `src/chabagan/domain/telemetry_diagnostics.py`, `src/chabagan/adapters/telemetry.py`, `tests/test_telemetry_stack_and_adapters.py` |
| R9 7-signal correlation, persisted evidence IDs/queries, explicit failed joins, orphan spans, Mermaid Evidence Graph | **implemented & measured** | `src/chabagan/domain/correlation_engine.py`, `tests/test_r9_correlation_and_evidence_graph.py` |
| R10 Mechanism attribution (`response_flags × reporter`, 8 mechanisms, 4 change sources, authorship, `fx-rates-service` vs `fx-rates-cache`, sidecar vs ambient waypoint, abstention) | **implemented & measured** | `src/chabagan/domain/attribution_engine.py`, `tests/test_r10_mechanism_attribution.py` |
| R3 Blast radius, internal vs user-visible separation, counter-based retry amplification, alert-storm grouping, non-log-count severity | **implemented & measured** | `src/chabagan/domain/blast_radius.py`, `tests/test_r3_blast_radius_and_alert_storm.py` |
| R15/R16 Typed Reasoning port (Rules + Ollama/Gemini LLM + Scenario R fault adapter), 8 allowlisted tools, 5-layer code guardrails, Scenario Q injection defense, budgets/CB/bulkhead | **implemented & measured** | `src/chabagan/domain/reasoning_contract.py`, `src/chabagan/domain/agent_loop.py`, `tests/test_reasoning_port_and_scenario_r.py`, `tests/test_r15_r16_bounded_agent_loop.py` |
| R4 & R11 7-rung Recovery Ladder, exact 8-guard Chain of Responsibility, Argo CD vs Flux timing, 6-step GitOps Remediation Saga with reverse compensations | **implemented & measured** (PR/cluster side effects **simulated**) | `src/chabagan/domain/recovery_ladder.py`, `src/chabagan/domain/gitops_saga.py`, `tests/test_r11_recovery_ladder_and_guards.py`, `tests/test_r11_gitops_saga.py` |
| R5/R6/R12 Shared transactional idempotency, outbox, R8 cause+symptom+hold verification, metastable retry-storm held load-shedding, human-only closure with error budget | **implemented & measured** | `src/chabagan/domain/verification_engine.py`, `src/chabagan/adapters/persistence.py`, `tests/test_r5_r12_transactional_verification_closure.py` |
| Interactive React + TS Operator UI (4 demo roles, live SLO/exclusions, both burn windows, data gaps, evidence links, diffs, controls, takeover, kill switch) | **implemented & measured** (Docker `tsc && vite build`; API workflows & static TS route integrity verified in tests) | `frontend/src/`, `tests/test_operator_ui_workflows.py` |
| R13/R17 OTel self-instrumentation, `/metrics`, 4 Platform SLOs, 3 self-monitoring alerts, dependency-aware `/health/live` & `/health/ready`, 2 APIs + nginx LB + PostgreSQL + separate worker | **implemented & measured** (multi-instance HA verified with 2 FastAPI instances + shared WAL DB + separate worker; Docker Compose & PostgreSQL `SKIP LOCKED` configured) | `src/chabagan/domain/platform_observability.py`, `src/chabagan/adapters/otel_instrumentation.py`, `src/chabagan/worker_main.py`, `docker-compose.yml`, `docker/nginx.conf`, `stack/platform-alerts.yml`, `tests/test_r13_r17_ha_observability_and_replay.py` |
| Live production Kubernetes / Istio / Argo CD webhook execution | **proposed** (intentionally scoped out per hackathon sandbox; modeled via `Remediation` port) | `src/chabagan/adapters/remediation.py` |

---

## 6. Final Requirements Matrix (R1–R17 & Scenarios A–R + Variants)

| Requirement | Summary | Key Modules & Endpoints | Automated Tests |
| :--- | :--- | :--- | :--- |
| **R1** | Edge SLI, 3 exclusions + counterfactuals, live recompute, dual readings | `domain/slo_engine.py`, `GET/PATCH /slo/{service}` | `test_slo_engine_r1_r8.py`, `test_r1_to_r6.py` |
| **R2** | Cause attribution naming object/field/old/new/commit/author & ruled-out revisions | `domain/attribution_engine.py`, `POST /incidents/{id}/attribution` | `test_r10_mechanism_attribution.py`, `test_r1_to_r6.py` |
| **R3** | Dependency-graph blast radius, retry amplification, alert-storm grouping, measured severity | `domain/blast_radius.py`, `GET /incidents/{id}/blast-radius` | `test_r3_blast_radius_and_alert_storm.py` |
| **R4** | 7-rung ordered recovery ladder & 8-guard Chain of Responsibility safety gates | `domain/recovery_ladder.py`, `GET /recovery-ladder`, `GET /incidents/{id}/safety-check` | `test_r11_recovery_ladder_and_guards.py` |
| **R5** | Transactional action state, shared idempotency keys, replay suppression, outbox | `adapters/persistence.py`, `POST /incidents/{id}/actions`, `GET /outbox` | `test_r5_r12_transactional_verification_closure.py` |
| **R6** | Verification-before-closure, human-only closure, error budget accounting | `domain/verification_engine.py`, `POST /incidents/{id}/verification`, `POST /incidents/{id}/closure` | `test_r5_r12_transactional_verification_closure.py` |
| **R7** | OTel Collector/Prom/Loki/Tempo stack, semconv normalization, fault detection, 90s Collector outage, query bounds | `stack/`, `domain/telemetry_diagnostics.py`, `adapters/telemetry.py`, `GET /observations` | `test_telemetry_stack_and_adapters.py` |
| **R8** | 4-tier ANDed burn-rate ladder, 72h counter resets/scrape gaps/no-data, low-traffic guard, gray failure, OpenSLO/PromQL | `domain/slo_engine.py` | `test_slo_engine_r1_r8.py`, `test_burn_rate_and_guards.py` |
| **R9** | 7-signal correlation, persisted evidence IDs + queries, failed-join gaps, orphan spans, Evidence Graph + Mermaid | `domain/correlation_engine.py`, `GET /incidents/{id}/evidence-graph` | `test_r9_correlation_and_evidence_graph.py` |
| **R10** | Mechanism attribution (`response_flags × reporter`), 4 change sources, authorship, entity & waypoint distinction, abstention | `domain/attribution_engine.py`, `GET /incidents/{id}/attribution` | `test_r10_mechanism_attribution.py` |
| **R11** | 6-step GitOps Remediation Saga via Git PR, reverse compensations, revert conflict / sync window / Flux timing | `domain/gitops_saga.py`, `POST/GET /incidents/{id}/saga` | `test_r11_gitops_saga.py` |
| **R12** | Separate cause & symptom verification with hold period, metastable retry-storm held load-shedding without loops | `domain/verification_engine.py`, `POST /incidents/{id}/load-shed` | `test_r5_r12_transactional_verification_closure.py` |
| **R13** | OTel self-instrumentation of stages/tools/LLM, `/metrics`, 4 Platform SLOs, 3 self-monitoring alerts, `/health/live` & `/health/ready` | `domain/platform_observability.py`, `adapters/otel_instrumentation.py`, `stack/platform-alerts.yml` | `test_r13_r17_ha_observability_and_replay.py` |
| **R14** | Interactive Operator UI, 4 demo roles RBAC, confirm/correct attribution, edit/reject plan, exact approval, takeover, autonomy/kill switch, persisted diffs | `frontend/src/`, `POST /controls`, `POST /incidents/{id}/takeover`, `PATCH /incidents/{id}/plans` | `test_operator_ui_workflows.py` |
| **R15** | Bounded agent loop, exact 8 allowlisted typed tools, budgets, hourly rate limit, circuit breaker, bulkhead, retry budget, trajectory | `domain/agent_loop.py`, `POST /incidents/{id}/agent/run`, `GET /incidents/{id}/trajectory` | `test_r15_r16_bounded_agent_loop.py` |
| **R16** | Typed Reasoning port (Rules/LLM/Fault), schema + evidence ID validation, Scenario Q prompt-injection defense, Scenario R fault rejection | `domain/reasoning_contract.py`, `adapters/reasoning.py` | `test_reasoning_port_and_scenario_r.py`, `test_r15_r16_bounded_agent_loop.py` |
| **R17** | 2 API instances behind nginx LB, separate PostgreSQL `SKIP LOCKED` outbox worker, shared idempotency, Alembic migrations, zero-loss failover | `docker-compose.yml`, `docker/nginx.conf`, `worker_main.py`, `alembic/` | `test_r13_r17_ha_observability_and_replay.py` |
| **Scenarios A–R & 10 Variants** | Dynamic zero-hardcoded-ID replay across Part I (`A–H`), Corrected (`A–H`), Advanced (`I–Q`), all 10 `variants/*.json`, and all 9 Scenario `R` LLM faults | `adapters/telemetry.py`, `adapters/reasoning.py`, `POST /scenarios/replay` | `test_r13_r17_ha_observability_and_replay.py` |

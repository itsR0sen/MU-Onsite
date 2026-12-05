# PulseOps — Backend Development Notes (Sprint 2)

## 1. Repository Audit & Module Mapping (Phase 0)

| Target Layer / Module | Existing File(s) Reused | Planned Sprint 2 Additions / Updates |
|---|---|---|
| `api/server.js`, `api/dev.js` | `api/server.js` (resolved merge conflict, default port `8080`) | Added `api/dev.js` (`npm run dev` on `:8080` + PG + worker loop) |
| `api/container.js` | `api/container.js` (sole composition root) | Inject structured logger, evidence storage, cache, evaluation service |
| `api/app.js`, routes, controllers | `api/app.js`, `api/incidentService.js` | Add `api/evaluationService.js`, `api/serializers/`, `api/routes/`, `api/controllers/`, `api/middleware/` while preserving legacy incident routes |
| `core/` (Pure JS ESM, zero I/O) | `fsm.js`, `safetyChain.js`, `saga.js`, `slo.js`, `evaluator72h.js`, `attribution.js`, `blastRadius.js`, `learning.js`, `config.js`, `events.js` | Reconcile evaluation decision FSM in `fsm.js`; add `core/evidence/` (`detectFormat.js`, `envelope.js`, `errata.js`, `validate.js`, `normalizers/`) |
| `ports/index.js` | `ports/index.js` | Extend with `EvidenceStorage`, `EvaluationCommand`, and cache contracts as phases unlock |
| `adapters/` | `pgStore.js`, `memoryStore.js`, `fixtureTelemetry.js`, `livePrometheus.js`, `liveLoki.js`, `liveTempo.js`, `reasoningRules.js`, `reasoningLlm.js`, `reasoningFault.js`, `remediationSim.js`, `remediationGit.js`, `queryBudget.js`, `selfTelemetry.js`, `notification.js` | Add `evidenceStorage.js`, `evidenceParser.js` (multipart/YAML/CSV/ZIP), `cacheAdapter.js`; extend `pgStore.js` & `memoryStore.js` with evaluation repositories |
| `agent/` | `loop.js`, `guardrails.js`, `toolRegistry.js` | Wire advisory agent trajectory into Phase 5 evaluation runs |
| `worker/` | `worker/main.js` | Add `worker/outboxWorker.js` & `worker/executionWorker.js` (`FOR UPDATE SKIP LOCKED`, hold verification) |
| `db/` | `db/init.sql` | Incremental SQL migrations in `db/migrations/` + `db/repositories/` per phase |
| `stack/` | `stack/docker-compose.yml`, `otel-collector.yaml`, `prometheus.yml`, `tempo.yaml` | Wire OTel trace propagation + Sprint 2 metrics in Phase 8 |
| `tests/` | `tests/unit/`, `tests/integration/`, `tests/system/` | Added `tests/contract/` and `tests/security/`; `npm test` runs all suites |

## 2. Decisions & Deviations

- **Pre-existing merge conflicts resolved (Phase 0):** Cleaned conflict markers in `api/server.js`, `api/incidentService.js`, `adapters/reasoningLlm.js`, and `agent/loop.js` preserving env loading, safety recomputation, fail-closed `assertStoreReachable()`, and LLM guardrail checks.
- **PostgreSQL setup:** `docker-compose.yml` defines `postgres:16-alpine` on `:5432`. On the local macOS dev host, Docker Desktop is stopped while local Homebrew PostgreSQL (`127.0.0.1:5432`) is active; provisioned `pulseops` and `pulseops_test` databases (`postgres://pulseops:pulseops@127.0.0.1:5432/pulseops`) and applied `db/init.sql`. Note: avoid PL/pgSQL `DO $$` blocks in migrations on this host due to a Homebrew minor-version dylib mismatch (`18.4` daemon vs `18.7` `plpgsql.dylib`); use standard SQL DDL and `LANGUAGE sql` rules/functions so migrations work identically on PostgreSQL 16 (Docker) and local PostgreSQL.
- **Frontend boundary:** `pulseops/ui/` remains untouched except for the single swap point `pulseops/ui/src/api/evaluationService.js` in Phase 2. Note on macOS dev host: `rollup.darwin-arm64.node` / `esbuild` native binaries in `pulseops/ui/node_modules` are blocked by macOS code-signing policy under the cached Node runtime (`ERR_DLOPEN_FAILED`), so UI JS syntax is verified via `node --check pulseops/ui/src/api/evaluationService.js` alongside backend integration checks.
- **Errata policy default:** Configured `sloConfig.errataPolicy = "apply_errata"` (`core/config.js` & `core/evidence/errata.js`) vs `"use_original"` (selectable via `profileKey: "use_original"` or `errataPolicy`), explicitly recording `errataPolicyUsed` and `normalizerVersion: "1.0.0"` on every validation report and evaluation run.
- **Structured logging:** Added `api/middleware/requestLogger.js` propagating/generating `X-Request-Id` and emitting newline-delimited JSON logs (`LOG_LEVEL=silent` during automated test runs).

## 3. Phase Status & Open Issues

- **Phase 0:** Complete (`5686727` — 4 merge conflicts resolved, `npm run dev` on `:8080`, PostgreSQL `pulseops` & `pulseops_test` verified, structured request-ID logging wired, 4 test suites green).
- **Phase 1:** Complete (`8ad41a0` — AJV schemas, DTO serializers, middleware, modular routes/controllers, `evaluationService.js` contract lock, and §5 Groups A–E contract suite green).
- **Phase 2:** Complete (`235ad83` — Incremental migration `db/migrations/002_walking_skeleton.sql` + `db/migrate.js`, `EvidenceStorage` port + `adapters/evidenceStorage.js`, `db/repositories/evaluationRepository.js` + `memoryStore.js` parity, `worker/outboxWorker.js`, live swap of `pulseops/ui/src/api/evaluationService.js`, and `walking-skeleton.test.js`).
- **Phase 3:** Complete (`0a035f3` — Evaluation authority FSM, policy-computed `evaluateEvaluationSafetyChain`, 4-boundary persistent kill switch, normalized authority tables + DB-level append-only trigger on `audit_events`, fail-closed `saveApprovalTx`, and `tests/security/authority-layer.test.js` green).
- **Phase 4:** Complete (`01d86df` — Pure §5A normalizers under `core/evidence/`, deterministic `core/evaluationPipeline.js`, multi-format `adapters/evidenceParser.js`, `adapters/cacheAdapter.js`, real `POST /api/evidence/validate` & worker pipeline, `evidence-normalizers.test.js` & `evidence-pipeline.test.js`).
- **Phase 5:** Complete (`b3922b5` — `db/migrations/004_agent_trajectories.sql`, bounded retry + Anthropic Messages API in `adapters/reasoningLlm.js`, advisory `runBoundedAgent` integration in `worker/outboxWorker.js`, `GET /api/incidents/:id/trajectory`, and `agent-llm-guardrails.test.js`).
- **Phase 6:** Complete (`7039fb9` — `db/migrations/005_remediation_and_saga.sql` (`idempotency_keys` + `executed_actions`), atomic enqueue & race-safe `23505` replay in `evaluationService.js` / `evaluationRepository.js` / `memoryStore.js`, durable `worker/executionWorker.js` running stepwise Saga (`check_safety -> dry_run -> apply_remediation -> await_sync`) with Boundary 4 kill switch and reverse `compensate()` across `remediationSim` and `remediationGit`, and `tests/integration/remediation-saga.test.js` green).
- **Phase 7:** Complete — `db/migrations/006_verification_and_learning.sql` (`learning_records` + hold columns on `verifications`), pure `core/verificationHold.js` (`evaluateVerificationHold`), cache-bypassed `verificationTelemetry` in `api/container.js`, durable `runVerificationWorkerTick` (`evaluation.verify_hold`) in `worker/outboxWorker.js` / `worker/main.js`, human closure + `generateEvaluationPirMarkdown` PIR persistence, `GET /api/evaluations/:id/pir` & `POST /api/evaluations/:id/corrections`, and `tests/integration/verification-and-learning.test.js` green (77/77 Node tests across all suites).
- **Open issues:** Phase 8 wires live Prometheus/Loki/Tempo cache bypass, unified platform health/readiness across incidents + evaluations, and W3C `traceparent` / expanded OpenMetrics telemetry.

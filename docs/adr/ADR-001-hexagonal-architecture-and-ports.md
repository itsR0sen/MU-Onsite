# ADR-001: Hexagonal Architecture (Ports and Adapters) & Config-Driven Adapter Swapping

- **Status:** Accepted
- **Date:** 2026-12-04

## Context
CHA-BAGAN OPS AI must run cleanly against supplied local fixtures without paid APIs or a real Kubernetes cluster, while also supporting live Prometheus/Loki/Tempo backends, live LLMs, a fault-injection reasoning adapter (Scenario R), and GitOps PR remediation — and allow judges to swap adapters by configuration only without editing domain logic.

## Decision
We isolate the pure domain core under `src/chabagan/domain/` (models, SLO arithmetic, lifecycle FSM, 8-guard safety chain, 5-layer code guardrails, and `IncidentCommandService`) behind **10 explicit Protocol ports**:
- **Driven (9):** `MetricsQuery`, `LogQuery`, `TraceQuery`, `ChangeEvent`, `Remediation`, `Reasoning`, `Notification`, `AuditStore`, `Clock`.
- **Driving (1):** `IncidentCommand`.

All HTTP (`FastAPI`), persistence (`SQLAlchemy`/`Alembic`/`PostgreSQL`), telemetry (`httpx`), reasoning (`Ollama`/`OpenAI`/`Fault`), and remediation (`SimulatedCluster`/`GitPR`) code lives in `src/chabagan/adapters/` and is wired solely in `src/chabagan/bootstrap.py` via environment/config flags.

## Enforcement & Consequences
- **Automated build gate:** `tests/test_architecture.py` parses AST imports of every file in `src/chabagan/domain/` and fails CI if any forbidden framework, DB, HTTP, LLM, telemetry, Git, Kubernetes, or adapter module is imported.
- **Benefit:** Swapping `REASONING_ADAPTER=rules|llm|fault`, `TELEMETRY_ADAPTER=fixture|live`, or `REMEDIATION_ADAPTER=git_pr|simulated` requires zero code changes.
- **Trade-off:** Extra mapping boilerplate at the Anti-Corruption Layer boundary (`adapters/`).

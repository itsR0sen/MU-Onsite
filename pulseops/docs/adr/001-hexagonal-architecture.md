# ADR-001: Hexagonal Architecture (Pure Domain Core + Config-Swappable Ports & Adapters)

- **Status:** Accepted
- **Date:** 2026-12-04

## Context
PulseOps must evaluate 18+ incident scenarios across both fixture files and live OpenTelemetry/Prometheus/Loki/Tempo/PostgreSQL/Git/LLM infrastructure, and allow judges to swap an adapter by configuration alone without rewriting domain math or safety rules.

## Decision
We enforce strict **Hexagonal Architecture (Ports & Adapters)** in plain JavaScript ESM (`"type": "module"`):
1. `pulseops/core/` contains pure domain modules (`slo.js`, `evaluator72h.js`, `attribution.js`, `blastRadius.js`, `safetyChain.js`, `fsm.js`, `saga.js`, `learning.js`, `events.js`, `config.js`) with **zero** imports of Express, PostgreSQL, HTTP clients, `ajv`, `js-yaml`, Node built-ins, or LLM SDKs.
2. `pulseops/ports/index.js` defines explicit contracts (`MetricsQuery`, `LogQuery`, `TraceQuery`, `ChangeEventPort`, `ReasoningPort`, `RemediationPort`, `NotificationPort`, `AuditStore`, `Clock`, `IncidentCommand`) verified at startup via `assertPortContract`.
3. `pulseops/api/container.js` acts as the single composition root wiring adapters from `config/*.yaml` and environment variables (`REASONING_ADAPTER`, `REMEDIATION_ADAPTER`, `TELEMETRY_ADAPTER`, `DATABASE_URL`).
4. `pulseops/tests/unit/architecture.test.js` statically scans every `.js` file under `core/` and fails CI if any external or outer-layer import appears.

## Alternatives Rejected
- **Coupled Express controllers calling `pg` and LLM APIs inline:** Fast to prototype, but impossible to unit-test deterministically or swap adapters via config.
- **TypeScript build pipeline inside `core/`:** Adds compilation overhead and type-only friction inside a 24-hour window; JSDoc + `ajv` schemas give strict runtime contract guarantees with zero build step.

## Consequences
- Every domain rule runs in <2 seconds in `node --test` with zero database or network dependencies.
- Swapping `reasoningRules` ↔ `reasoningLlm` ↔ `reasoningFault`, `remediationSim` ↔ `remediationGit`, or `fixture` ↔ `livePrometheus/Loki/Tempo` requires zero edits to `core/`.

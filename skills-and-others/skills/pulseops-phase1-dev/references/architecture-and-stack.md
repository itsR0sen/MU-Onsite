# Architecture, Port Contracts, Schema & Infra Reference (Node.js + Express.js JS)

## 1. Repository Directory Layout (`pulseops/`)
```text
pulseops/
├── package.json               # "type": "module" (Node.js 20+ plain JavaScript ESM, no TypeScript)
├── core/                      # PURE DOMAIN (zero Express/DB/HTTP/LLM/OTel imports)
│   ├── models.js              # Factory helpers & JSDoc typedefs: Service, RequestObs, Incident, EvidenceRef
│   ├── slo.js                 # SLI calculation, 3 exclusion specs, 4-tier burn ladder
│   ├── evaluator72h.js        # R8: 1m counters, resets, scrape gaps, latency/merchant SLI
│   ├── attribution.js         # R2/R10: response_flags x reporter, mechanism ranking, ruled-out
│   ├── blastRadius.js         # R3: edge-path graph traversal, retry amplification, severity
│   ├── safetyChain.js         # R4: Chain of Responsibility guards
│   ├── fsm.js                 # R6: Incident lifecycle state machine
│   ├── saga.js                # R11: GitOps remediation saga & compensations
│   └── events.js              # Domain event builders (append-only)
├── ports/                     # Port contracts (JSDoc + runtime method validators)
│   ├── driven.js              # MetricsQuery, LogQuery, TraceQuery, ChangeEvent, Remediation, Reasoning, Notification, AuditStore, Clock
│   └── driving.js             # IncidentCommand
├── adapters/                  # Swappable by config only
│   ├── fixtureTelemetry.js    # Implements MetricsQuery, LogQuery, TraceQuery, ChangeEvent
│   ├── livePrometheus.js      # PromQL adapter (R9)
│   ├── liveLoki.js            # LogQL adapter (R9)
│   ├── liveTempo.js           # TraceQL adapter (R9)
│   ├── reasoningRules.js      # Deterministic fallback
│   ├── reasoningLlm.js        # Hosted/Ollama LLM with Circuit Breaker
│   ├── reasoningFault.js      # Replays fixtures/agentic/llm-faults.json (Scenario R)
│   ├── remediationSim.js      # Simulated cluster adapter
│   ├── remediationGit.js      # Local bare Git repo PR adapter (R11)
│   ├── pgStore.js             # Postgres AuditStore + projections + outbox
│   └── clock.js               # SystemClock / ReplayClock
├── agent/                     # R15/R16: Bounded agent loop, ToolRegistry, Guardrails, TrajectoryRecorder
├── api/                       # Express.js REST API (stateless, runs as api-1 and api-2)
│   ├── server.js              # Express app entrypoint
│   ├── container.js           # Composition root (wires adapters from config/*.yaml)
│   └── routes/                # services.js, slo.js, incidents.js, scenarios.js, history.js
├── worker/                    # Separate outbox dispatcher + async analysis runner (`worker/main.js`)
├── ui/                        # React + Vite + plain JS (.jsx) + Tailwind operator dashboard
├── config/                    # slo.yaml, agent.yaml, policy.yaml, alerts.yaml (+ *.example.yaml)
├── fixtures/                  # Copied from pset_final/fixtures/
├── stack/                     # Copied from pset_final/stack/ (OTel, Prom, Loki, Tempo, Grafana, nginx)
├── docs/                      # 5 ADRs, C4 diagrams, rules-of-evidence.md, examples/
├── tests/                     # architecture.test.js, port-contracts.test.js, scenarios-part1.test.js, chaos.test.js
└── docker-compose.yml
```

---

## 2. Hexagonal Port Contracts (`ports/driven.js`)
```js
export const PORT_METHODS = {
  MetricsQuery: ["queryRange", "listSeries"],
  LogQuery: ["queryLogs"],
  TraceQuery: ["getTrace", "searchTraces"],
  ChangeEventPort: ["listChanges"], // returns { events, sourcesSearched }
  ReasoningPort: ["classifyAndExplain"],
  RemediationPort: ["dryRun", "execute", "compensate"],
  AuditStore: ["appendEvent", "getHistory"],
  Clock: ["nowUtc"],
};

export function assertPortContract(portName, adapter) {
  const required = PORT_METHODS[portName] || [];
  for (const method of required) {
    if (typeof adapter?.[method] !== "function") {
      throw new Error(`Adapter missing required method ${portName}.${method}()`);
    }
  }
  return adapter;
}
```

---

## 3. Core PostgreSQL Schema (Phase 1 Ready + Phase 2/3 Extensible)
```sql
CREATE TABLE events (
    seq            BIGSERIAL PRIMARY KEY,
    entity_id      TEXT NOT NULL,
    event_type     TEXT NOT NULL,
    actor          TEXT NOT NULL,
    occurred_at    TIMESTAMPTZ NOT NULL, -- stored UTC
    payload        JSONB NOT NULL
);
CREATE INDEX idx_events_entity ON events (entity_id, seq);

CREATE TABLE incidents (
    id                  TEXT PRIMARY KEY,
    scenario_id         TEXT,
    reading_mode        TEXT NOT NULL DEFAULT 'corrected', -- 'part1' | 'corrected'
    status              TEXT NOT NULL, -- DETECTED, ATTRIBUTING, ATTRIBUTED, NEEDS_REVIEW, PLANNING, AWAITING_APPROVAL, EXECUTING, VERIFYING, RESOLVED, ESCALATED
    severity            TEXT NOT NULL, -- SEV-1, SEV-2, SEV-3, UNATTRIBUTED
    severity_reason     TEXT NOT NULL,
    autonomy_level      TEXT NOT NULL DEFAULT 'L1',
    sli_snapshot        JSONB,
    attribution         JSONB,
    blast_radius        JSONB,
    cause_removed_at    TIMESTAMPTZ,
    symptom_resolved_at TIMESTAMPTZ,
    budget_consumed_pct DOUBLE PRECISION DEFAULT 0.0,
    created_at          TIMESTAMPTZ NOT NULL,
    updated_at          TIMESTAMPTZ NOT NULL
);

CREATE TABLE request_observations (
    id            BIGSERIAL PRIMARY KEY,
    scenario_id   TEXT NOT NULL,
    reading_mode  TEXT NOT NULL,
    req_id        TEXT NOT NULL,
    ts            TIMESTAMPTZ NOT NULL,
    route         TEXT NOT NULL,
    service       TEXT NOT NULL,
    outcome       TEXT NOT NULL,
    attempt_num   INT NOT NULL,
    is_canary     BOOLEAN NOT NULL,
    mesh_rejected BOOLEAN NOT NULL,
    latency_ms    DOUBLE PRECISION
);
CREATE INDEX idx_req_obs_scenario ON request_observations (scenario_id, reading_mode, ts);

CREATE TABLE actions (
    id              TEXT PRIMARY KEY,
    incident_id     TEXT NOT NULL REFERENCES incidents(id),
    plan_id         TEXT,
    action_type     TEXT NOT NULL,
    target          TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    status          TEXT NOT NULL, -- PENDING, APPROVED, EXECUTED, REFUSED, FAILED, COMPENSATED
    outcome         JSONB,
    created_at      TIMESTAMPTZ NOT NULL,
    UNIQUE (incident_id, idempotency_key)
);

CREATE TABLE outbox (
    id           BIGSERIAL PRIMARY KEY,
    topic        TEXT NOT NULL,
    payload      JSONB NOT NULL,
    status       TEXT NOT NULL DEFAULT 'PENDING', -- PENDING, PROCESSING, DONE, FAILED
    attempts     INT NOT NULL DEFAULT 0,
    created_at   TIMESTAMPTZ NOT NULL,
    processed_at TIMESTAMPTZ
);

CREATE TABLE corrections (
    id          BIGSERIAL PRIMARY KEY,
    incident_id TEXT NOT NULL,
    field       TEXT NOT NULL,
    old_value   JSONB,
    new_value   JSONB,
    rationale   TEXT NOT NULL,
    actor       TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL
);
```

---

## 4. Docker Compose Topology (Phase 0 + R17)
- `postgres`: `postgres:16-alpine` on `:5432` with healthcheck (`pg_isready`).
- `api-1`: Express.js REST API container on internal `:8001` (`INSTANCE_ID=api-1`, `PORT=8001`).
- `api-2`: Express.js REST API container on internal `:8002` (`INSTANCE_ID=api-2`, `PORT=8002`).
- `nginx`: `nginx:1.27.2-alpine` on `:8080`, upstream `api-1:8001` + `api-2:8002` with `max_fails=2 fail_timeout=5s` and `proxy_next_upstream error timeout http_502 http_503 http_504`.
- `worker`: Separate container running `node worker/main.js` against the same `DATABASE_URL`.
- `ui`: Vite dev/build container on `:5173` proxying `/api` to `http://nginx:8080`.

---

## 5. Express.js REST API Validation Order (Mandatory for Phase 2+)
For write endpoints (especially `POST /incidents/:id/actions`):
1. **Field presence & types** → `400` / `422`
2. **Identifier resolution** (incident, plan, service, revision) → `404` (never substitute)
3. **Idempotency key check** → if `(incident_id, idempotency_key)` exists, log `action_replayed` and return `200` with original outcome
4. **Authorisation & Approval** → `403` / `409 APPROVAL_REQUIRED`
5. **State & Safety preconditions** → `409 INVALID_STATE_TRANSITION` / `409 RECENT_HUMAN_CHANGE` / `409 VERIFICATION_REQUIRED`

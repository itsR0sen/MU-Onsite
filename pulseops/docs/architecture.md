# PulseOps Architecture — C4 Context & Container Diagrams

## 1. C4 Level 1: System Context

```mermaid
flowchart LR
    OP["SRE / Platform Engineer / Manager<br/>(Human Operator)"] -->|"Investigates, confirms, approves,<br/>controls Kill Switch, closes incidents"| PO["PulseOps Incident Commander<br/>(Bounded Agentic SRE Platform)"]
    PO -->|"Reads metrics, logs, traces (PromQL / LogQL / TraceQL)<br/>& emits own self-telemetry (R13)"| TEL["Observability Stack<br/>(OTel Collector, Prometheus, Loki, Tempo)"]
    PO -->|"Queries change events & opens<br/>field-level revert PRs (R10, R11)"| GIT["Git / GitOps / K8s Audit / Flagd<br/>(infra/mesh repo + Argo CD / Flux)"]
    PO -->|"Bounded semantic reasoning<br/>with Circuit Breaker fallback"| LLM["Hosted / Local LLM Provider<br/>(Ollama / OpenAI-compatible)"]
```

---

## 2. C4 Level 2: Container Diagram

```mermaid
flowchart TB
    UI["Operator Console UI<br/>React 18 + Vite + Tailwind<br/>(pulseops/ui :5173)"] -->|"/api/*"| LB["nginx Load Balancer (:8080)<br/>Passive /readyz checks + retry"]

    LB --> API1["Express REST API 1 (:8001)<br/>Stateless + /metrics"]
    LB --> API2["Express REST API 2 (:8002)<br/>Stateless + /metrics"]

    API1 --> CORE["Hexagonal Domain Core (pulseops/core)<br/>Zero external imports: SLI, 72h, Attribution,<br/>BlastRadius, SafetyChain, FSM, Saga, Learning"]
    API2 --> CORE

    API1 --> PG[("PostgreSQL 16 (:5432)<br/>events, incidents, actions (UNIQUE idemp key),<br/>outbox, trajectories, corrections, observations")]
    API2 --> PG

    WRK["Outbox & Agent Worker<br/>(worker/main.js)<br/>FOR UPDATE SKIP LOCKED + Heartbeat"] <--> PG

    WRK --> REM["RemediationPort<br/>(remediationSim | remediationGit)"]
    API1 --> RSN["ReasoningPort<br/>(reasoningRules | reasoningLlm | reasoningFault)"]
    API1 --> TELP["Telemetry Ports<br/>(fixtureTelemetry | livePrometheus/Loki/Tempo)"]
    OTEL["OTel Collector (:4317/:4318)"] --> PROM["Prometheus (:9090)"] & LOKI["Loki (:3100)"] & TEMPO["Tempo (:3200)"]
    TELP --> PROM & LOKI & TEMPO
```

---

## 3. Port-to-Adapter Mapping (Config-Swappable)

| Port (`ports/index.js`) | Default Adapter | Alternative Adapter(s) | Swap Mechanism |
|---|---|---|---|
| `MetricsQuery` / `LogQuery` / `TraceQuery` | `fixtureTelemetry.js` | `livePrometheus.js`, `liveLoki.js`, `liveTempo.js` | `TELEMETRY_ADAPTER=fixture\|live` |
| `ChangeEventPort` | `fixtureTelemetry.js` | Multi-source live queries | `TELEMETRY_ADAPTER` |
| `ReasoningPort` | `reasoningRules.js` | `reasoningLlm.js` (Circuit Breaker), `reasoningFault.js` | `REASONING_ADAPTER=rules\|llm\|fault` or `agent.yaml` |
| `RemediationPort` | `remediationSim.js` | `remediationGit.js` (local bare repo PR) | `REMEDIATION_ADAPTER=sim\|git` |
| `AuditStore` | `memoryStore.js` (dev/unit) / `pgStore.js` (Compose) | PostgreSQL 16 | `DATABASE_URL` |
| `NotificationPort` | `notification.js` | Same port interface | Composition root (`api/container.js`) |
| `Clock` | `createSystemClock()` | `createReplayClock(iso)` | Injection in tests / container |

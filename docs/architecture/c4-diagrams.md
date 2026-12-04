# C4 Architecture Diagrams — CHA-BAGAN OPS AI

## 1. C4 System Context Diagram

```mermaid
flowchart TB
    sre["Site Reliability Engineer (On-Call)"]
    plat["Platform Engineer (Mesh & GitOps)"]
    owner["Service Owner (Affected Team)"]
    mgr["Engineering Manager"]

    sys["CHA-BAGAN OPS AI Platform<br/>(Bounded Agentic Incident Commander)"]

    tel["Telemetry Stack / Fixtures<br/>(OTel Collector, Prometheus, Loki, Tempo)"]
    git["Git & GitOps Controllers<br/>(infra/mesh, ArgoCD / Flux)"]
    llm["Reasoning Provider<br/>(Local Ollama / Hosted LLM / Rules / Fault)"]

    sre -->|"Reviews incidents, approves, verifies, closes"| sys
    plat -->|"Inspects mesh diffs, confirms GitOps safety"| sys
    owner -->|"Validates or corrects service attribution"| sys
    mgr -->|"Tracks 30-day error budget & SEV-1 impact"| sys

    sys -->|"Queries metrics, logs, traces (Ports)"| tel
    sys -->|"Reads change events & opens revert PRs"| git
    sys -->|"Bounded reasoning inside 5-layer code guardrails"| llm
```

---

## 2. C4 Container Diagram

```mermaid
flowchart TB
    operator["Human Operator (Browser)"]

    subgraph platform["CHA-BAGAN OPS AI (Docker Compose)"]
        ui["Operator Console UI<br/>(React + TypeScript + Vite :5173)"]
        lb["Load Balancer<br/>(Nginx :8080, passive healthchecks)"]
        api1["Platform API Instance 1<br/>(Python 3.11 + FastAPI :8001)"]
        api2["Platform API Instance 2<br/>(Python 3.11 + FastAPI :8002)"]
        worker["Outbox & Analysis Worker<br/>(Python 3.11 worker_main)"]
        pg["Shared State & Event Store<br/>(PostgreSQL 16 + Alembic)<br/>event_stream · projections · idempotency · outbox"]
    end

    subgraph hexcore["Inside Each API Instance (Hexagonal Architecture)"]
        driving["Driving Adapter: FastAPI HTTP"]
        core["Pure Domain Core (Zero Framework Imports)<br/>IncidentCommand · FSM · 8-Guard Safety Chain · 5-Layer Guardrails"]
        driven["Driven Adapters (Swappable via Config)<br/>Telemetry · ChangeEvent · Remediation · Reasoning · AuditStore"]
        driving --> core --> driven
    end

    fixtures["Supplied Fixtures / Free Local Stack<br/>(fixtures/ or OTel + Prom + Loki + Tempo)"]
    gitops["GitOps Repo / Simulated Cluster<br/>(GitPullRequestAdapter / SimulatedClusterAdapter)"]
    reasoning["Reasoning Backend<br/>(DeterministicRules / Ollama LLM / FaultAdapter)"]

    operator -->|"HTTPS / HTTP"| ui
    ui -->|"/api/*"| lb
    lb --> api1
    lb --> api2

    api1 --> pg
    api2 --> pg
    worker -->|"Polls transactional_outbox"| pg

    api1 --> fixtures
    api2 --> fixtures
    api1 --> gitops
    api2 --> gitops
    api1 --> reasoning
    api2 --> reasoning
```

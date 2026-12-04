# PulseOps — Frontend Design & Development Plan

> **Stack:** React 18 + Vite + Plain JavaScript (`.jsx`, no TypeScript) + Tailwind CSS + Lucide Icons + Recharts (for 72h & exclusion charts)
> **Location:** `pulseops/ui/` · **Proxy:** Vite `/api/*` → `http://nginx:8080` (2× Express.js REST API)
> **Design North Star:** Datadog / Grafana / Linear dark-mode SRE Command Center — zero generic AI-slop, scannable in 3 seconds at 02:05 AM, answering **What's burning · What's broken · What to do · What's already handled**.

---

## 1. Visual Design System (Lock First)

### Palette & Typography
- **Surface Hierarchy:** Canvas `#0B0F17` · Panel `#111827` · Elevated Card `#161F30` · Subtle Border `rgba(148, 163, 184, 0.14)`.
- **Text:** Primary `#F1F5F9` · Secondary `#94A3B8` · Muted `#64748B`.
- **Semantic Status Colors (Strict — Never Decorative):**
  - Healthy / `LIVE` / `RESOLVED` / Pass: `#10B981` (Emerald)
  - Warning / `DEGRADED` / `AWAITING_APPROVAL` / `SEV-2` / `NEEDS_REVIEW`: `#F59E0B` (Amber)
  - Critical / `SEV-1` / `REFUSED` / `ESCALATED` / `KILL_SWITCH`: `#EF4444` (Red)
  - Active Stage / `ATTRIBUTING` / `VERIFYING` / Info: `#38BDF8` (Sky)
- **Typography:** Clean sans (`Inter` or `IBM Plex Sans`) for labels; **Monospace** (`JetBrains Mono`) for all numbers, SLI %, burn factors, IDs, commit SHAs, YAML diffs, PromQL/LogQL/TraceQL queries, and timestamps.
- **Time Rule:** Display every timestamp in **BST (`UTC+06:00`)** with exact UTC ISO-8601 in the tooltip.
- **Honesty Rule:** Never display invented confidence percentages (e.g., "94%"). Display concrete evidence counts (`1 metric · 2 logs · 1 span`) or explicit missing-evidence badges.

---

## 2. Information Architecture & Screen Layout

### Persistent Top Command Bar (Always Visible)
| Control | Purpose & Backend Call |
|---|---|
| **System Health Pill** | Polls `GET /api/readyz` every 5s → shows `LIVE` (green), `DEGRADED — LLM down, rules fallback` (amber), or `READ-ONLY — DB unreachable` (red) + active instance (`api-1` / `api-2`). |
| **Scenario Replay Bar** | Dropdown (`A–H`, `I–Q`, `Variants`, `R: LLM Faults`) + Reading toggle (`Corrected (Part II)` vs `Part I`) + **"Run Scenario"** button → `POST /api/scenarios/:id/replay`. |
| **Role Switcher** | `SRE` · `Platform Engineer` · `Service Owner` · `Manager` (sets `X-Actor-Role` header & highlights allowed actions). |
| **Global Kill Switch** | Red toggle with confirm popover → `POST /api/agent/kill-switch` (drops all incidents to `L0` immediately). |

### Main Workspace (4 Clean Tabs, Default = Incident Command Center)

#### Tab 1: Incident Command Center *(Default — Single-Pane SRE View)*
Left rail (260px): **Incident List** (filterable by status/severity, shows active badge + scenario tag).
Main 2-column grid for the selected incident:

1. **Observe Card (R1 & R8 — "What's Burning?")**
   - **Live SLO Objective Switcher:** Quick presets (`99.9%`, `99.5%`, `99.0%`) + custom input → `PATCH /api/slo` → immediately recomputes SLI, burn rate, and paging verdict from Postgres without re-ingesting.
   - **Exclusion Waterfall:** Visual bar/step breakdown:
     `Raw Errors → − Canary Route (with separate Canary Health pill) → − Mesh 429/RL (with separate Shed Rate pill) → − Retries (with Load Amplification 1.08× pill) → User-Visible SLI`.
   - **Dual-Window Burn Matrix:** 4-tier ladder (`1h/5m @ 14.4×`, `6h/30m @ 6×`, `1d/2h @ 3×`, `3d/6h @ 1×`) showing Long & Short windows side-by-side + explicit note when 5m fixtures assume clean prior 55m.
   - **Part II 72h Signals Strip (for I–Q):** Badges for Counter Resets, Scrape Gap (`NO_DATA`), Merchant `M-1007` (100% failing), Latency p99 alert, Low-Traffic Guard (`/v1/payments/payout`), and **"Export OpenSLO / Prom Rules"** button (`GET /api/slo/export`).

2. **Attribute & Correlate Card (R2, R9, R10 — "What's Broken?")**
   - **Root Cause Box:** `object_kind/object_name`, `field`, red/green YAML diff (`200 → 20`), `commit_sha`, `Principal` badge (`human` / `merger` / `bot` / `service_account`), and age.
   - **Sources Searched Strip:** Shows all 4 sources (`git`, `gitops`, `k8s_audit`, `feature_flag`) with hit counts — even `0` hits.
   - **Evidence Drawer:** Clickable Metric / Log / Span chips revealing the exact `PromQL` / `LogQL` / `TraceQL` query, **Orphan CLIENT Span** badge, and explicit **Join Gaps**.
   - **Ruled-Out Alternatives & Injection Alert:** Dedicated list of ruled-out causes + red **"Prompt Injection Flagged (Treated as Data)"** callout for Scenario Q.
   - **Human Checkpoints:** `Confirm Attribution` or `Correct Attribution` modal (`POST /api/incidents/:id/attribution`, saves correction for R14).

3. **Decide, Safety Chain & Remediate Card (R3, R4, R5, R11, R12 — "What Should We Do?")**
   - **Blast Radius & Severity Header:** Severity badge (`SEV-1/2/3`, `UNATTRIBUTED`) + `severity_reason` + affected edge routes (off-path services explicitly excluded).
   - **Safety Chain Inspector:** Horizontal/vertical pill chain showing each guard (`HumanRecency`, `Emergency`, `SelfHeal`, `SyncWindow`, `Idempotency`, `BlastRadius`, `Autonomy`, `Approval`) as `PASS` or `REFUSED` with the exact reason.
   - **Ordered Recovery Ladder:** Actions listed least→most invasive with tags (`idempotent`, `reversible`, `L0–L3`, `requires_approval`).
   - **Action Controls:**
     - `Approve` / `Edit Plan` (records correction) / `Reject` (`POST /api/incidents/:id/approvals`)
     - `Execute Action` + **"Replay Same Idempotency Key"** demo button (`POST /api/incidents/:id/actions` → displays `200 Replayed — 1 effect, 2 audit records` toast)
     - **Autonomy Selector (`L0–L3`)** per incident (`PATCH /api/incidents/:id`)
   - **Two-Stage Verification & Closure Footer (R6, R12):**
     - Separate timestamps for `cause_removed_at` and `symptom_resolved_at` + hold-period indicator + Scenario M *"Cause removed, symptom persists → Held Load-Shed Step"* banner.
     - `Record Verification` (`POST /api/incidents/:id/verification`) and `Close Incident` (`POST /api/incidents/:id/closure` — displays distinct `409 VERIFICATION_REQUIRED` error if attempted early).

4. **Audit & Event Stream Panel ("What's Already Handled?")**
   - Live append-only timeline from `GET /api/history/:entityId` (BST timestamps, actor, event type, before/after payload diff).

#### Tab 2: Agent Trajectory & Guardrails (R15, R16)
- Step-by-step playback controls (`Prev` / `Next` / `Auto-Play`) over `GET /api/incidents/:id/trajectory`.
- Each step card shows: `Observe → Plan → Tool Call (name + JSON args) → Guardrail Verdict (named guardrail pass/reject) → Reflect`, plus `duration_ms` and `tokens`.
- Clear visual callouts for Scenario R's 5 rejected faults (`malformed_json`, `invented_evidence_id`, `out_of_policy_action`, `autonomy_escalation`, `repeated_plan`).

#### Tab 3: Platform Self-Observability & Learning (R13, R14)
- **Health Grid:** `api-1` & `api-2` status, Worker queue age, Dead-Man's Switch heartbeat age, Queries-per-analysis-cycle counter.
- **3 Platform Alerts Panel:** Fire & Clear history for `IndicatorPageBurnAlert`, `WorkerStallAlert`, and `SelfHealRevertAlert`.
- **Pipeline Faults Panel (R7):** Status badges for `broken_traceparent`, `split_tail_sampler`, `dropped_exemplars`, and `collector_outage`.
- **Learning & Calibration (R14):** Attribution precision, abstention rate, evidence validity, Corrections table (highlighting which later decision changed), and **"Generate PIR Markdown"** viewer (`GET /api/incidents/:id/pir`).

#### Tab 4: Services & Config Directory (R1)
- Read-only directory (`GET /api/services`) clearly separating **On Edge Path** (`gateway-edge`, `payments-api`, `ledger-service`, `kyc-service`, `fx-rates-service`) vs **Off Path** (`settlement-service`, `notification-service`, `fx-rates-cache`), plus active `slo.yaml` & `agent.yaml` viewer.

---

## 3. Folder Structure (`pulseops/ui/`)
```text
ui/
├── index.html
├── vite.config.js             # proxies /api -> http://localhost:8080 (or nginx)
├── package.json
└── src/
    ├── main.jsx
    ├── App.jsx                # Top bar, tab routing, global polling (readyz + kill switch)
    ├── api/client.js          # Fetch wrapper (X-Actor-Role header, structured error parsing)
    ├── utils/time.js          # UTC ISO -> BST (+06:00) formatter
    ├── components/
    │   ├── TopCommandBar.jsx
    │   ├── IncidentList.jsx
    │   ├── ObserveCard.jsx        # SLI, live objective control, exclusion waterfall, 2-window burn
    │   ├── AttributeCard.jsx      # Diff box, 4 sources, evidence chips, ruled-out, Q injection
    │   ├── DecideRemediateCard.jsx# Blast radius, Safety Chain, ladder, approve/edit/execute/replay
    │   ├── VerifyCloseBar.jsx     # cause_removed vs symptom_resolved, hold period, close button
    │   ├── AuditTimeline.jsx      # Append-only event stream
    │   ├── TrajectoryViewer.jsx   # R15/R16 step-by-step agent replay
    │   ├── PlatformHealthTab.jsx  # R13 self-obs, 3 alerts, R7 pipeline faults, R14 calibration & PIR
    │   └── ServicesTab.jsx        # Edge vs off-path directory + config viewer
    └── styles/index.css           # Tailwind + dark SRE tokens
```

---

## 4. Phased Frontend Build Order

| Phase | Hours | Deliverables | Connects To Backend |
|---|---|---|---|
| **F0** | 0–1 | Vite + React + Tailwind dark theme + `api/client.js` + `TopCommandBar` polling `/api/readyz` | `GET /healthz`, `GET /readyz` |
| **F1** | 1–5 | `IncidentList` + `ObserveCard` (exclusion waterfall + live SLO switcher) + `AttributeCard` + `AuditTimeline` | `POST /scenarios/:id/replay`, `GET/PATCH /slo`, `GET /incidents`, `GET /history/:id` |
| **F2** | 5–9 | `DecideRemediateCard` (Safety Chain inspector, Approve/Edit/Reject, Execute + Replay Same Key) + `VerifyCloseBar` + distinct `409` error toasts | `POST /plans`, `/approvals`, `/actions`, `/verification`, `/closure` |
| **F3** | 9–13 | `TrajectoryViewer` (R15/R16 step replay, Kill Switch, Autonomy L0–L3, Scenario Q/R callouts) | `GET /trajectory`, `POST /agent/kill-switch`, `PATCH /incidents/:id` |
| **F4** | 13–17 | `PlatformHealthTab` (R13 alerts, R7 faults, R8 72h signals, R14 corrections & PIR) + `ServicesTab` | `GET /meta/health`, `GET /slo/export`, `GET /incidents/:id/pir`, `GET /services` |
| **F5** | 17–19 | **Impeccable Polish Pass:** Run `impeccable` `critique`, `audit`, `polish`, `harden` on the live UI; verify Scenario H (monitored service down) & `api-1` kill resilience. | Full stack |

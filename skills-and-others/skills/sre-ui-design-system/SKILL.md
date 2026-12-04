---
name: sre-ui-design-system
description: Industry-standard SRE Incident Commander UI/UX design system and component guidelines for PulseOps (React + Vite + Tailwind). Use this skill whenever building, styling, or reviewing any frontend page, dashboard card, chart, incident timeline, approval modal, trajectory viewer, or health banner for the operator UI — even if the user just asks to "build the frontend", "make the dashboard look good", or "add an incident view".
---

# SRE Command Center UI Design System

Design an operator UI that feels like **Datadog / Linear / Grafana** — calm, high-signal, scannable in 3 seconds at 02:05 AM, and completely free of generic dashboard clutter.

## Core Design Principles
1. **Answer 4 Questions Above the Fold:** Every incident screen must immediately answer:
   - *What's burning?* (User-visible SLI, 2-window burn rate, error budget remaining, exclusion waterfall)
   - *What's broken?* (Exact object + field + old → new value + commit + concrete metric/log/span evidence links + ruled-out alternatives)
   - *What should we do?* (Ordered recovery ladder, Safety Chain verdict with named guard, Approve / Edit / Reject / Escalate controls)
   - *What's already handled?* (Audit trail, idempotency replay badge, `cause_removed_at` vs `symptom_resolved_at`, hold-period progress)
2. **Dark-First High-Contrast Palette (Semantic Colors Only):**
   - Canvas: `#0B0F17` (deep slate), Surface: `#111827`, Elevated Card: `#161F30`, Border: `rgba(148,163,184,0.14)`.
   - Text: Primary `#F1F5F9`, Secondary `#94A3B8`, Muted `#64748B`.
   - Status semantics (never use purely decorative rainbow gradients):
     - Healthy / `LIVE` / `RESOLVED`: `#10B981` (emerald)
     - Warning / `DEGRADED` / `AWAITING_APPROVAL` / `SEV-2`: `#F59E0B` (amber)
     - Critical / `SEV-1` / `REFUSED` / `KILL_SWITCH`: `#EF4444` (red)
     - Info / `ATTRIBUTING` / `VERIFYING`: `#38BDF8` (sky)
   - Monospace (`JetBrains Mono` / `ui-monospace`) for all numbers, IDs, commit SHAs, PromQL/LogQL/TraceQL queries, YAML diffs, and timestamps.
3. **Zero Fake Precision & Honest Uncertainty:**
   - Never render invented confidence percentages (e.g., "94% confident"). Show concrete evidence counts (`1 metric · 2 logs · 1 span`) or explicit missing-evidence badges (`NEEDS_REVIEW`).
   - Always display timestamps in **BST (`+06:00`)** with UTC on hover/tooltip.

## Required Layout & Interactive Controls
- **Top Command Bar (Persistent):**
  - System Mode Banner: `LIVE` (green) | `DEGRADED — LLM down, rules fallback` (amber) | `READ-ONLY — store unreachable` (red).
  - **Scenario Replay Selector:** Dropdown for `A–H` (with `Part I` vs `Corrected` toggle) + `I–Q` + `Variants` + `R (LLM Faults)` + **"Replay"** button.
  - **Role Switcher:** `SRE` | `Platform Engineer` | `Service Owner` | `Manager` (filters/highlights relevant actions and approval permissions).
  - **Global Kill Switch:** Red toggle button with confirmation that drops all incidents to `L0` immediately and updates the banner.
- **Observe Panel (R1/R8):**
  - Live **SLO Objective Control** (`99.9%` ↔ `99.0%` or custom input) that triggers `PATCH /slo` and visually recomputes SLI, burn rate, and paging status from stored data without re-ingesting.
  - **Exclusion Waterfall:** Raw error rate → subtract Canary (with separate *Canary Health* callout) → subtract Mesh 429/RL (with separate *Shed Rate* callout) → subtract Retries (with *Load Amplification* callout) → **User-Visible SLI**.
  - **Dual-Window Burn Card:** Long window vs Short window side-by-side against the 4-tier ladder, plus explicit note when 5m fixtures assume a clean prior 55m.
- **Attribute & Correlate Panel (R2/R9/R10):**
  - Clean YAML-style diff box (`maxConnections: 200 → 20`) with commit SHA, author/merger/bot badge, and **every change source searched** (`git`, `gitops`, `k8s_audit`, `feature_flag`).
  - Clickable **Evidence Chips** that expand the exact query (`PromQL`/`LogQL`/`TraceQL`) or highlight **Join Gaps** and **Orphan CLIENT Spans**.
  - Dedicated **"Ruled-Out Alternatives"** list and **"Prompt Injection Flagged"** callout (Scenario Q).
- **Decide, Remediate & Verify Panel (R4/R5/R6/R11/R12):**
  - Ordered Recovery Ladder with badges for `idempotent`, `reversible`, `autonomy (L0–L3)`, and `requires_approval`.
  - **Safety Chain Inspector:** Shows each guard (`HumanRecency`, `Emergency`, `SelfHeal`, `SyncWindow`, `Idempotency`, `BlastRadius`, `Autonomy`, `Approval`) as pass/refuse with exact refusal reason.
  - **Action Controls:** `Approve`, `Edit Plan` (records correction for R14), `Reject`, `Execute`, `Replay Same Key` (demo button to prove 1 effect + 2 audit records), `Verify`, and `Close Incident` (disabled or shows `409` feedback if not in `VERIFYING`).
- **Agent Trajectory & Self-Observability Tabs (R13/R15/R16):**
  - **Trajectory Stepper:** Step-by-step playback of Observe → Plan → Tool Call → Guardrail Verdict → Reflect, with tokens and duration per step.
  - **Platform Health Tab:** Live API instance badge (`api-1` / `api-2`), worker queue age, dead-man's switch heartbeat, 3 alert fire/clear timelines, and calibration metrics (R14).

## UI Resilience Rule (Scenario H)
The UI must **only** read from our own backend API/DB. Even when the monitored service is 100% down or one API instance is killed, the dashboard must remain interactive and readable without crashing or blank-screening.

# Sprint 1 Notes — PulseOps UI Update

## Phase 0 — Recon & Baseline
- **Scope:** Frontend-only Sprint 1 (`pulseops/ui/**` and `SPRINT1_NOTES.md`). Backend files (`pulseops/api/`, `core/`, `adapters/`, `agent/`, `worker/`, `ports/`, `db/`) are left untouched.
- **Conflict Markers Resolved (UI only):**
  - `pulseops/ui/src/api/client.js`: preserved `timeoutMs = 4000` parameter in `tryLiveFetch` alongside doc comment.
  - `pulseops/ui/src/components/AttributeCard.jsx`: preserved `incident.llmReasoning` analysis block alongside prompt-injection alert comment.
  - `pulseops/ui/src/components/DecideRemediateCard.jsx`: preserved `overrideKey = null` parameter in `handleExecute` alongside doc comment.
- **Baseline Verification:** `npm --prefix pulseops/ui run build` passed cleanly after conflict resolution; zero conflict markers remain in `pulseops/ui/src`.
- **Dependencies:** Zero new npm packages added. Existing React 18, Vite 6, Tailwind CSS 3, and `lucide-react` suffice.

## Component Reuse Table
| Existing Component | Data Contract / Responsibility | Treatment | Sprint 1 Target |
|---|---|---|---|
| `App.jsx` | Global polling (`readyz`, `metaHealth`, `services`, `sloConfig`), feedback toast, 4-tab shell | **Update** | `src/App.jsx` (wraps `EvaluationProvider`, routes `evaluation`, `trajectory`, `health`, `services`) |
| `TopCommandBar.jsx` | Sticky header with scenario dropdown, Execute button, role switcher, L0 kill switch | **Redesign** | `src/components/TopCommandBar.jsx` (remove scenario-first controls; add Evidence Evaluation nav & persistent Demo badge) |
| `IncidentList.jsx` | Sidebar list of incidents with severity/status filter | **Adapt** | `src/components/results/EvaluationHistoryList.jsx` (displays past/demo `EvaluationRun` history) |
| `LifecycleTimeline.jsx` | 8-node horizontal stepper for incident status | **Adapt** | `src/components/evaluation/PipelineStage.jsx` & `EvaluationProgress.jsx` (8 lifecycle stages with `pending`/`running`/`done`/`failed`/`skipped`) |
| `ObserveCard.jsx` | Edge SLI KPIs, exclusion counterfactuals, dual-window burn gauge, 4-tier ladder | **Adapt** | `src/components/results/FindingsPanel.jsx` (structured `Finding[]` linked to `EvidenceRecord[]` + SLI/burn diagnostics) |
| `AttributeCard.jsx` | YAML diff, 4 change sources, evidence query drawer, ruled-out list, injection alert | **Adapt** | `src/components/results/AttributionPanel.jsx` (ranked `Hypothesis[]`, confidence bar, evidence chips, unknowns/NEEDS_REVIEW) |
| `DecideRemediateCard.jsx` | Blast radius, Safety Chain verdicts, ordered recovery ladder, action controls | **Adapt / Split** | `src/components/results/DecisionPanel.jsx` & `src/components/results/SafetyPanel.jsx` (read-only safety policy & blocked actions; zero bypass controls) |
| `VerifyCloseBar.jsx` | Cause removed / symptom resolved timestamps, hold verification, human closure | **Adapt** | `src/components/results/VerificationPanel.jsx` (5-state verification track: Proposed, Approved, Executed, Recovery Verified, Recovery Not Verified) |
| `AuditTimeline.jsx` | Chronological expandable JSON event log (`seq`, `eventType`, `actor`, `occurredAt`) | **Reuse** | `src/components/AuditTimeline.jsx` wrapped by `src/components/results/AuditTimeline.jsx` |
| `TrajectoryViewer.jsx` | Step-by-step agent trajectory replay (`step`, `phase`, `tool`, `guardrail`, `tokens`, `durationMs`) | **Retain** | `src/components/TrajectoryViewer.jsx` (also accepts active evaluation trajectory) |
| `PlatformHealthTab.jsx` | HA instances, worker heartbeat, query budget, R13 alerts, R7 faults, R14 PIR | **Retain** | `src/components/PlatformHealthTab.jsx` |
| `ServicesTab.jsx` | Edge vs off-path services & active SLO/policy config JSON | **Retain** | `src/components/ServicesTab.jsx` |

## Architecture & Design Decisions
- **Dark SRE Workbench Palette:** Default dark mode (`#0B1220` canvas, `#111A2B` surfaces, `#16213A` raised cards, `#23304A` borders, `#2DD4BF` electric teal accent, `#6366F1` indigo focus/selection, `#A78BFA` violet-amber dashed Demo markers), with preserved light theme toggle.
- **Strict Service Isolation:** UI components import only `src/api/evaluationService.js` (and `src/api/client.js` for retained platform views), never `src/mock/evaluationData.js`.

# Sprint 1 Notes — PulseOps UI Update

## Phase 0 — Recon & Baseline
- **Scope:** Frontend-only Sprint 1 (`pulseops/ui/**` and `SPRINT1_NOTES.md`). Backend files (`pulseops/api/`, `core/`, `adapters/`, `agent/`, `worker/`, `ports/`, `db/`) are untouched.
- **Conflict Markers Resolved (UI only):**
  - `pulseops/ui/src/api/client.js`: preserved `timeoutMs = 4000` parameter in `tryLiveFetch` alongside doc comment.
  - `pulseops/ui/src/components/AttributeCard.jsx` (later superseded in Phase 6): preserved `incident.llmReasoning` analysis block alongside prompt-injection alert comment.
  - `pulseops/ui/src/components/DecideRemediateCard.jsx` (later superseded in Phase 6): preserved `overrideKey = null` parameter in `handleExecute` alongside doc comment.
- **Baseline Verification:** `npm --prefix pulseops/ui run build` passed cleanly after conflict resolution; zero conflict markers remain in `pulseops/ui/src`.
- **Dependencies:** Zero new npm packages added. Existing React 18, Vite 6, Tailwind CSS 3, and `lucide-react` suffice.

## Component Reuse & Cleanup Table
| Existing Component | Data Contract / Responsibility | Treatment | Sprint 1 Target / Status |
|---|---|---|---|
| `App.jsx` | Global polling (`readyz`, `metaHealth`, `services`, `sloConfig`), feedback toast, 4-tab shell | **Updated** | `src/App.jsx` (wraps `EvaluationProvider`, routes `evaluation`, `trajectory`, `health`, `services`) |
| `TopCommandBar.jsx` | Sticky header with scenario dropdown, Execute button, role switcher, L0 kill switch | **Redesigned** | `src/components/TopCommandBar.jsx` (removed scenario selector/Execute; added Evidence Evaluation nav & persistent Demo badge) |
| `IncidentList.jsx` | Sidebar list of predefined scenario incidents | **Adapted & Removed** | Replaced by `src/components/results/EvaluationHistoryList.jsx` |
| `LifecycleTimeline.jsx` | 8-node horizontal stepper for incident status | **Adapted & Removed** | Replaced by `src/components/evaluation/PipelineStage.jsx` & `EvaluationProgress.jsx` |
| `ObserveCard.jsx` | Edge SLI KPIs, exclusion counterfactuals, dual-window burn gauge, 4-tier ladder | **Adapted & Removed** | Replaced by `src/components/results/FindingsPanel.jsx` |
| `AttributeCard.jsx` | YAML diff, 4 change sources, evidence query drawer, ruled-out list, injection alert | **Adapted & Removed** | Replaced by `src/components/results/AttributionPanel.jsx` |
| `DecideRemediateCard.jsx` | Blast radius, Safety Chain verdicts, ordered recovery ladder, action controls | **Adapted & Removed** | Split into `src/components/results/DecisionPanel.jsx` & `src/components/results/SafetyPanel.jsx` (read-only safety; zero bypass controls) |
| `VerifyCloseBar.jsx` | Cause removed / symptom resolved timestamps, hold verification, human closure | **Adapted & Removed** | Replaced by `src/components/results/VerificationPanel.jsx` (5-state track) |
| `AuditTimeline.jsx` | Chronological expandable JSON event log (`seq`, `eventType`, `actor`, `occurredAt`) | **Reused** | `src/components/AuditTimeline.jsx` wrapped by `src/components/results/AuditTimeline.jsx` |
| `TrajectoryViewer.jsx` | Step-by-step agent trajectory replay (`step`, `phase`, `tool`, `guardrail`, `tokens`, `durationMs`) | **Retained** | `src/components/TrajectoryViewer.jsx` (supports active `EvaluationRun` or retained API trajectory) |
| `PlatformHealthTab.jsx` | HA instances, worker heartbeat, query budget, R13 alerts, R7 faults, R14 PIR | **Retained** | `src/components/PlatformHealthTab.jsx` |
| `ServicesTab.jsx` | Edge vs off-path services & active SLO/policy config JSON | **Retained** | `src/components/ServicesTab.jsx` |
| `api/client.js` & `api/mockStore.js` | Live `/api` readiness, kill-switch, and platform telemetry fallback | **Retained** | Powers `readyz`, `killSwitch`, `ServicesTab`, `PlatformHealthTab`, and fallback `TrajectoryViewer` |

## Architecture, Honesty & Accessibility Summary
- **Dark SRE Workbench Palette:** Default dark mode (`#0B1220` canvas, `#111A2B` surfaces, `#16213A` raised cards, `#23304A` borders, `#2DD4BF` electric teal accent, `#6366F1` indigo focus/selection, `#A78BFA` violet-amber dashed Demo markers), with preserved light theme toggle.
- **Strict Service Isolation:** UI components import only `src/api/evaluationService.js` (never `src/mock/evaluationData.js`).
- **Honesty Guardrails:** Local validation explicitly warns it is client-side only and not backend compatibility; ZIPs record filename + size only without claiming unpacked parsing; mock evaluation banners and `Demo data` badges appear wherever mock data is shown.
- **Phase 6 QA Notes:** Added roving `tabIndex` + arrow-key navigation across all `role="tablist"` widgets, a 5-state mock verification preview strip, 4-tier burn ladder table in `FindingsPanel`, and removed the 6 superseded scenario-flow components. Production `vite build` passes cleanly; live Chrome DevTools inspection was deferred because local Chrome remote debugging (`DevToolsActivePort`) was unavailable in this environment.

## Sprint 2 Handoff — `evaluationService` Contract (§10)
Replace the mock store inside `pulseops/ui/src/api/evaluationService.js` with real REST calls against the Sprint 2 backend while preserving these method signatures and response shapes:

| Method | Expected Sprint 2 Endpoint | Request Shape | Response Contract (`evaluationContracts.js`) |
|---|---|---|---|
| `validate(files)` | Optional local pre-check + `POST /api/evidence/validate` (or keep local slice check before upload) | `files: EvidenceFile[]` (or `FormData` multipart files) | `{ files: EvidenceFile[], results: Record<fileId, ValidationResult>, summary: { total, validCount, warningCount, invalidCount, unsupportedCount, localOnly, disclaimer } }` |
| `start(files, options)` | `POST /api/evaluations` | `Multipart FormData` containing raw files (`rawFile` blobs) + JSON metadata `{ profileKey?, actorRole? }` | `{ runId: string, isMock: false }` |
| `getProgress(id)` | `GET /api/evaluations/:id/progress` | Path param `id` (`runId`) | `{ runId: string, status: "running" \| "completed" \| "halted", stages: PipelineStageState[8], executionLog: Array<{ id, timestamp, stageId, level, message }>, completedStages: number, totalStages: 8, completedAt: string \| null, isMock: false }` |
| `getResults(id)` | `GET /api/evaluations/:id` | Path param `id` (`runId`) | `EvaluationRun` (`{ id, title, severity, status, createdAt, completedAt, submittedFiles, stages, executionLog, findings: Finding[], sliSummary, evidence: EvidenceRecord[], hypotheses: Hypothesis[], sourcesSearched, promptInjections, unknowns, decision: Decision \| null, safetyChecks: SafetyCheck[], verification: VerificationState \| null, auditEvents: AuditEvent[], trajectorySteps, isMock: false }`) |
| `listRuns()` | `GET /api/evaluations` | None | `Array<{ id, title, severity, status, createdAt, completedAt, fileCount, findingCount, verificationState, isMock: false }>` |
| `approvePlan(runId, body)` | `POST /api/evaluations/:id/approvals` | `{ decision: "approved" \| "rejected" \| "escalated", role, rationale }` | Updated `EvaluationRun` (refuses `SAFETY_CHAIN_BLOCKED` if any `SafetyCheck` is `blocked`) |
| `executeAction(runId, body)` | `POST /api/evaluations/:id/actions` | `{ step, idempotencyKey, role, killSwitchActive }` | `{ run: EvaluationRun, replayed: boolean, action, isMock: false }` (enforces `KILL_SWITCH_ACTIVE`, `SAFETY_CHAIN_BLOCKED`, `APPROVAL_REQUIRED`, and exact-once idempotency replay) |
| `verifyRecovery(runId, body)` | `POST /api/evaluations/:id/verification` | `{ recovered: boolean, role, note }` | Updated `EvaluationRun` transitioning `executed` → `recovery_verified` or `recovery_not_verified` |

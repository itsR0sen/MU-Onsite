# PulseOps — Frontend-to-Backend Integration Reference (Sprint 2)

This document describes the exact API integration points, JSON data contracts, state transitions, and safety enforcement rules expected by the Sprint 1 frontend (`pulseops/ui/`).

---

## 1. Architecture & Single Integration Swap Point

- **Proxy & Base URL:** `pulseops/ui/vite.config.js` proxies `/api/*` → `http://127.0.0.1:8080` (overridable via `VITE_API_TARGET` or `VITE_API_BASE_URL`).
- **Evidence Evaluation Flow:** Every UI component in the Evidence Evaluation workflow (`EvaluationPage`, `EvaluationProgress`, `ResultsPage`, and all results panels) communicates **only** through `pulseops/ui/src/api/evaluationService.js` (wired via `pulseops/ui/src/state/evaluationState.jsx`). Replacing the mock store inside `evaluationService.js` with `fetch` calls requires zero UI component rewrites.
- **Mock vs Live Switch:** Every mock payload carries `isMock: true`. When the backend returns `isMock: false` and `GET /api/readyz` returns `mode: "LIVE"`, the UI stops displaying `Demo data` badges for those runs.
- **Role Header:** Send the active operator role (`"SRE"` | `"Platform Engineer"` | `"Service Owner"` | `"Manager"`) as `X-Actor-Role` (matching `pulseops/ui/src/api/client.js`).
- **Timestamps:** Backend responses should return **UTC ISO-8601** strings (`YYYY-MM-DDTHH:mm:ssZ`). `pulseops/ui/src/utils/time.js` formats them to **BST (`UTC+06:00`)** with UTC tooltips.

---

## 2. Evaluation Endpoints to Implement

Replace the mock implementation inside `pulseops/ui/src/api/evaluationService.js` with these endpoints:

| Service Method | Recommended Endpoint | Request | Expected Response |
|---|---|---|---|
| `validate(files)` | Optional `POST /api/evidence/validate` *(browser already runs local syntax/size checks first)* | `multipart/form-data` with raw files | `{ files, results, summary }` |
| `start(files, options)` | `POST /api/evaluations` | `multipart/form-data`: raw `files[]` (`.json`, `.jsonl`, `.yaml`, `.yml`, `.csv`, `.txt`, `.zip`; pasted payloads arrive as `Blob` files) + optional metadata | `201` / `202`: `{ runId: string, isMock: false }` |
| `getProgress(id)` | `GET /api/evaluations/:id/progress` *(polled every `350ms` while running)* | Path param `id` | `ProgressSnapshot` (see §3A) |
| `getResults(id)` | `GET /api/evaluations/:id` | Path param `id` | `EvaluationRun` (see §3C) |
| `listRuns()` | `GET /api/evaluations` | None | `EvaluationRunSummary[]` sorted newest first (see §3B) |
| `approvePlan(runId, body)` | `POST /api/evaluations/:id/approvals` | `{ decision: "approved" \| "rejected" \| "escalated", role, rationale }` | Updated `EvaluationRun` |
| `executeAction(runId, body)` | `POST /api/evaluations/:id/actions` | `{ step: number, idempotencyKey: string, role, killSwitchActive?: boolean }` | `{ run: EvaluationRun, replayed: boolean, action: ExecutedAction, isMock: false }` |
| `verifyRecovery(runId, body)` | `POST /api/evaluations/:id/verification` | `{ recovered: boolean, role, note?: string }` | Updated `EvaluationRun` |

---

## 3. Exact JSON Shapes Consumed by the UI

All TypeScript/JSDoc contracts are defined in `pulseops/ui/src/contracts/evaluationContracts.js` and exemplified in `pulseops/ui/src/mock/evaluationData.js`.

### 3A. Progress Snapshot (`GET /api/evaluations/:id/progress`)

```json
{
  "runId": "EVAL-201",
  "status": "running",
  "profileKey": "live",
  "completedStages": 3,
  "totalStages": 8,
  "completedAt": null,
  "isMock": false,
  "stages": [
    {
      "id": "collect",
      "label": "Collect",
      "description": "Receive and stage raw operational artifacts",
      "status": "done",
      "detail": "Normalized 3 uploaded files.",
      "durationMs": 240,
      "startedAt": "2026-12-04T19:42:00Z",
      "finishedAt": "2026-12-04T19:42:01Z"
    }
  ],
  "executionLog": [
    {
      "id": "EVAL-201-log-0",
      "timestamp": "2026-12-04T19:42:00Z",
      "stageId": "collect",
      "level": "info",
      "message": "Started Collect: Receive and stage raw operational artifacts"
    }
  ]
}
```

- **Exact 8 `stages[].id` values in order:** `"collect"`, `"observe"`, `"correlate"`, `"attribute"`, `"decide"`, `"remediate"`, `"verify"`, `"learn"`.
- **Allowed `stages[].status`:** `"pending"` | `"running"` | `"done"` | `"failed"` | `"skipped"`.
- **Allowed `status`:** `"running"` | `"completed"` | `"halted"` (polling stops and loads `getResults(id)` once `status` becomes `"completed"` or `"halted"`).
- **Allowed `executionLog[].level`:** `"info"` | `"warn"` | `"error"`.

### 3B. Run Summary Item (`GET /api/evaluations`)

Consumed by `EvaluationHistoryList.jsx` and `EvaluationPage.jsx`:

```json
{
  "id": "EVAL-201",
  "title": "Upstream TCP pool collapse on ledger-service",
  "profileKey": "live",
  "severity": "SEV-1",
  "status": "completed",
  "createdAt": "2026-12-04T19:42:00Z",
  "completedAt": "2026-12-04T19:42:08Z",
  "fileCount": 2,
  "findingCount": 3,
  "verificationState": "proposed",
  "isMock": false
}
```

### 3C. Full `EvaluationRun` (`GET /api/evaluations/:id`)

```json
{
  "id": "EVAL-201",
  "title": "Upstream TCP pool collapse on ledger-service",
  "profileKey": "live",
  "severity": "SEV-1",
  "status": "completed",
  "createdAt": "2026-12-04T19:42:00Z",
  "completedAt": "2026-12-04T19:42:08Z",
  "submittedFiles": [
    {
      "name": "gateway.json",
      "extension": ".json",
      "sizeBytes": 18420,
      "status": "Parsed locally"
    }
  ],
  "stages": [],
  "executionLog": [],
  "findings": [],
  "sliSummary": null,
  "evidence": [],
  "hypotheses": [],
  "sourcesSearched": [
    { "source": "git", "hits": 1 },
    { "source": "gitops", "hits": 1 },
    { "source": "k8s_audit", "hits": 0 },
    { "source": "feature_flag", "hits": 1 }
  ],
  "promptInjections": [
    { "source": "EV-LOG-02", "snippet": "Quarantined untrusted text..." }
  ],
  "unknowns": [
    "Explicit evidence gap or scrape gap note"
  ],
  "decision": null,
  "safetyChecks": [],
  "verification": null,
  "auditEvents": [],
  "trajectorySteps": [],
  "isMock": false
}
```

### 3D. Per-Panel Sub-Objects

#### 1. `findings[]` & `sliSummary` (`FindingsPanel.jsx`)
- `Finding`:
  ```json
  {
    "id": "FND-01",
    "title": "User-visible SLO burn on gateway-edge (66.0x short window)",
    "severity": "SEV-1",
    "category": "SLO Burn",
    "summary": "...",
    "impact": "...",
    "evidenceIds": ["EV-MET-01", "EV-MET-02"],
    "isMock": false
  }
  ```
  - `severity`: `"SEV-1"` | `"SEV-2"` | `"SEV-3"` | `"INFO"` | `"NEEDS_REVIEW"`.
  - Clicking any `evidenceIds` chip opens `EvidenceExplorer` on that record's category and selects it.
- `sliSummary` (optional — return `null` when submitted artifacts do not contain SLI metrics):
  ```json
  {
    "objective": 0.999,
    "rawTotal": 52000,
    "rawErrors": 4638,
    "rawErrorRate": 0.0892,
    "userVisibleTotal": 48200,
    "userVisibleErrors": 3181,
    "userVisibleErrorRate": 0.066,
    "userVisibleSli": 0.934,
    "burn5m": 66.0,
    "burn1hCleanPrior": 5.5,
    "shouldPage": true,
    "budgetRemainingPct": 18.4,
    "cleanPriorAssumption": "5m sample assumes clean prior 55m",
    "exclusions": [
      {
        "id": "canary-route",
        "removedCount": 1750,
        "explanation": "Removed 1,750 canary rollout requests (420 errors)",
        "sliWithoutRule": 0.928
      }
    ],
    "tiers": [
      {
        "tier": 1,
        "long": "1h",
        "short": "5m",
        "threshold": 14.4,
        "longBurn": 5.5,
        "shortBurn": 66.0,
        "fired": false,
        "shortOnlyFired": true
      }
    ],
    "isMock": false
  }
  ```

#### 2. `evidence[]` (`EvidenceExplorer.jsx`)
```json
{
  "id": "EV-MET-01",
  "category": "metrics",
  "title": "Gateway edge 5xx burn rate & pending_overflow spike",
  "source": "Prometheus",
  "timestamp": "2026-12-04T19:41:00Z",
  "queryOrRef": "sum(rate(envoy_cluster_upstream_cx_overflow[5m]))",
  "summary": "...",
  "flags": ["response_flag:UO", "reporter:gateway-edge"],
  "payload": {},
  "isMock": false
}
```
- Allowed `category`: `"metrics"` | `"logs"` | `"traces"` | `"changes"`.

#### 3. `hypotheses[]` (`AttributionPanel.jsx`)
```json
{
  "id": "HYP-01",
  "rank": 1,
  "title": "TCP connection pool collapse in DestinationRule/ledger-service",
  "mechanism": "...",
  "confidence": 0.91,
  "confidenceBasis": "Backed by 1 metric, 1 log set, 1 trace, 1 GitOps commit",
  "status": "attributed",
  "objectKind": "DestinationRule",
  "objectName": "ledger-service",
  "field": "trafficPolicy.connectionPool.tcp.maxConnections",
  "previousValue": "200",
  "currentValue": "20",
  "commitSha": "9f3c12a",
  "principal": "automation-bot (merger, 14m ago)",
  "evidenceIds": ["EV-MET-01", "EV-LOG-01", "EV-TRC-01", "EV-CHG-01"],
  "unknowns": ["..."],
  "ruledOutReason": null,
  "isMock": false
}
```
- Allowed `status`: `"attributed"` | `"candidate"` | `"ruled_out"` | `"needs_review"`.
- Items with `status === "ruled_out"` render under **Ruled-out alternatives**; all others render as ranked hypothesis cards.

#### 4. `decision` (`DecisionPanel.jsx`)
```json
{
  "id": "DEC-01",
  "recommendedAction": "Open field-level GitOps revert PR restoring maxConnections to 200",
  "target": "DestinationRule/ledger-service · trafficPolicy.connectionPool.tcp.maxConnections",
  "reasoning": "...",
  "expectedOutcome": "...",
  "autonomyLevel": "L1",
  "reversible": true,
  "idempotencyClass": "git-pr-idempotent",
  "actionable": true,
  "blockedReason": null,
  "approval": {
    "status": "pending",
    "decidedBy": null,
    "decidedAt": null,
    "rationale": null
  },
  "executedActions": [
    {
      "step": 1,
      "action": "propose_field_revert_pr",
      "target": "gitops/prod/mesh/ledger-destination-rule.yaml",
      "idempotencyKey": "EVAL-201-step-1-1733350000000",
      "executedAt": "2026-12-04T19:46:10Z",
      "message": "Opened PR #419",
      "isMock": false
    }
  ],
  "blastRadius": {
    "affectedServices": ["gateway-edge", "payments-api", "ledger-service"],
    "affectedRoutes": ["POST /v1/payments/authorize"],
    "excludedOffPath": ["settlement-service"]
  },
  "ladder": [
    {
      "step": 1,
      "action": "propose_field_revert_pr",
      "target": "gitops/prod/mesh/ledger-destination-rule.yaml",
      "autonomy": "L1",
      "reversible": true,
      "status": "awaiting_approval"
    }
  ],
  "rejectedAlternatives": [
    {
      "option": "Direct kubectl apply out-of-band",
      "reasonRejected": "Triggers GitOps drift fight against Argo CD self-heal."
    }
  ],
  "isMock": false
}
```
- `approval.status`: `"pending"` | `"approved"` | `"rejected"` | `"escalated"`.
- `ladder[].status`: `"awaiting_approval"` | `"approved"` | `"executed"` | `"blocked"` | `"held_for_approval"` | `"recommended"` | `"rejected"` | `"escalated"`.

#### 5. `safetyChecks[]` (`SafetyPanel.jsx`)
```json
{
  "id": "SAF-01",
  "guard": "HumanRecencyGuard",
  "status": "passed",
  "category": "Policy Check",
  "reason": "Change merged by automation-bot; no <30m human emergency lock active.",
  "policyRef": "slo.humanChangeHoldMinutes = 30",
  "isMock": false
}
```
- Allowed `status`: `"passed"` | `"approval_required"` | `"blocked"`.

#### 6. `verification` (`VerificationPanel.jsx`)
```json
{
  "state": "proposed",
  "summary": "AI-proposed bounded L1 remediation is awaiting human consent before execution.",
  "causeRemovedAt": null,
  "symptomResolvedAt": null,
  "holdWindowLabel": "10m post-remediation hold (awaiting approval & execution)",
  "canCloseIncident": false,
  "prerequisites": [
    "Approve the proposed remediation plan in Decision",
    "Execute the approved action",
    "Verify 10m continuous hold recovery before closure"
  ],
  "isMock": false
}
```
- Allowed `state`: `"proposed"` | `"approved"` | `"executed"` | `"recovery_verified"` | `"recovery_not_verified"`.

#### 7. `auditEvents[]` (`AuditTimeline.jsx`)
```json
{
  "seq": 1,
  "entityId": "EVAL-201",
  "eventType": "cause_attributed",
  "actor": "reasoning-engine",
  "occurredAt": "2026-12-04T19:42:05Z",
  "payload": {},
  "isMock": false
}
```

#### 8. `trajectorySteps[]` (`TrajectoryViewer.jsx`)
```json
{
  "step": 1,
  "phase": "Observe",
  "tool": "query_metrics",
  "args": { "query": "gateway_edge_user_visible_sli_5m" },
  "guardrail": {
    "name": "ToolGuardrail",
    "passed": true,
    "reason": "Read-only query schema validated (ajv)"
  },
  "result": "Computed user-visible SLI 93.40%",
  "durationMs": 42,
  "tokens": 310
}
```

---

## 4. Response-Driven Consent, Safety & Error Rules

The UI **never bypasses safety policy** and derives control availability strictly from backend responses:

- **Execution Locking:** If `decision.actionable === false`, **or** any `safetyChecks` item has `status === "blocked"`, **or** `/api/readyz` reports `killSwitch: true`, `DecisionPanel` hides consent/execution buttons and displays a read-only lock banner showing `decision.blockedReason` / guard names.
- **Consent → Execute → Verify Sequence:**
  1. `Approve plan` is enabled only when unlocked and `approval.status !== "approved"`.
  2. `Execute approved action` is enabled only when unlocked **and** `approval.status === "approved"`.
  3. `Replay idempotency key` re-sends the exact previous `idempotencyKey`; backend must suppress duplicate side effects, append an `action_replayed` audit event, and return `{ run, replayed: true, action }`.
  4. `Record recovery verified` / `Symptom persists (Not verified)` appear only when `verification.state` is `"executed"` or `"recovery_not_verified"`.
- **Structured Error Payloads (backend must enforce the same guards regardless of UI state):**
  Return `{ "error": "<CODE>", "message": "<human message>", "detail": "<optional>" }` with:
  - `404 NOT_FOUND`
  - `422 VALIDATION_ERROR`
  - `409 SAFETY_CHAIN_BLOCKED`
  - `409 APPROVAL_REQUIRED`
  - `409 KILL_SWITCH_ACTIVE`
  - `409 EXECUTION_REQUIRED`

---

## 5. Retained Platform Endpoints (`pulseops/ui/src/api/client.js`)

The top bar and the three retained observability tabs continue calling these existing endpoints:

- `GET /api/readyz` *(polled every 5s)* → `{ ok, instanceId, mode ("LIVE"|"DEGRADED"|"READ-ONLY"), db, llmCircuit, killSwitch }`
- `POST /api/agent/kill-switch` → `{ enabled, actor, reason }`
- `GET /api/services` → `{ services: [{ name, team, on_edge_path, measured_sli, role }] }`
- `GET /api/slo` → active SLO/policy config JSON
- `GET /api/meta/health` → `{ instances, worker, deadMansSwitch, queryBudget, alerts, pipelineFaults, calibration, corrections }`
- `GET /api/incidents`, `GET /api/incidents/:id/trajectory`, `GET /api/incidents/:id/pir` *(used as fallback for Agent Trajectory and PIR generation in Platform Telemetry)*

> **Pre-existing backend note:** Four backend files still contain unresolved Git merge-conflict markers from earlier commits (`pulseops/api/server.js`, `pulseops/api/incidentService.js`, `pulseops/adapters/reasoningLlm.js`, and `pulseops/agent/loop.js`) and must be resolved before starting the Express API server.

---
name: agent-guardrails-and-safety
description: Production-grade Safety Chain, Bounded AI Agent loop, 5 code-enforced Guardrail layers, Autonomy Levels (L0-L3), Kill Switch, and GitOps Remediation Saga for PulseOps (R4, R5, R11, R12, R15, R16, Scenarios F, G, M, Q, R). Use this skill whenever implementing remediation safety checks, the AI agent loop, tool calling, prompt-injection detection, fault-adapter testing, human checkpoints, or GitOps revert PR workflows.
---

# Agent Guardrails, Safety Chain & GitOps Saga

**Golden Rule:** *AI proposes and explains; code decides and enforces.* No prompt instruction is a guardrail — every boundary below must be enforced in deterministic JavaScript code outside the LLM.

## 1. The Safety Chain (Chain of Responsibility — R4)
Evaluate every proposed action sequentially through independent guard classes (`check(action, ctx) -> GuardVerdict(passed, guard_name, reason)`). Stop on the first refusal and audit the named guard:
1. **`HumanRecencyGuard`**: Refuse auto-execution if the target was modified by an identified human (`kind == "human"`, not `ci-bot`) within `human_change_hold_minutes` (default **30 min**). Record principal, age, and reason (Scenario F).
2. **`EmergencyPatternGuard`**: Refuse auto-execution if the commit matches `^EMERGENCY-` or carries an emergency change-record ID (`CHG-xxxx`). Treat `hotfix:` as supporting evidence, not an automatic override of the declared pattern.
3. **`SelfHealOwnershipGuard`**: Check `context.controllers` for `self_heal: true` on the target path (Argo CD / Flux).
   - **Critical Variant Check (`gitops-sync-window`):** If an active **deny sync window** blocks self-heal, do NOT false-positive refuse.
   - Otherwise, refuse any out-of-band live cluster patch and escalate with contention evidence (Scenario G).
4. **`IdempotencyGuard`**: Verify idempotency class (`idempotent`, `non_idempotent`, `irreversible`) and reversibility. Only `idempotent + reversible` actions may ever run without approval.
5. **`BlastRadiusGuard`**: Refuse actions whose blast radius exceeds policy limits or targets an entire service when only a single route/replica is affected. Never put "restart the victim service" first on the recovery ladder.
6. **`AutonomyLevelGuard`**: Enforce `L0–L3` from `config/agent.yaml` (and check `kill_switch` first):
   - **L0 Observe:** Read/explain only (forced globally when `kill_switch == true`).
   - **L1 Suggest:** Propose only; human confirms every step (default for attribution & Git PRs).
   - **L2 Act with approval:** Execute only after a named human approves exact `action + args`.
   - **L3 Act within guardrails:** Execute allowlisted idempotent+reversible actions (`retry_with_backoff`, `refresh`, `circuit_break_single_route`), then report.
7. **`ApprovalGuard`**: Require a valid, unexpired approval record when L1/L2 or any prior hold applies. **Approval timeout → `ESCALATED`, never auto-approve.**

## 2. Bounded Agent Loop & Typed ToolRegistry (R15)
Implement a clean, inspectable loop (`Observe → Plan → Act → Reflect`) — never a freeform chatbot:
- **No direct state mutation:** The agent cannot write to `incidents.status` directly. It only invokes allowlisted tools; the Lifecycle FSM processes tool outputs and human decisions.
- **Allowlisted Tools (`config/agent.yaml`):**
  - Read: `query_metrics`, `query_logs`, `get_trace`, `list_changes`, `get_revision`
  - Propose: `propose_attribution`, `propose_plan`, `ask_operator`
  - Write: `open_revert_pr`, `apply_simulated_action` (must require `dry_run=True` first and an `idempotency_key`)
  - **Forbidden:** Arbitrary shell, raw cluster writes, unlisted tools.
- **Trajectory Recording:** Persist every step to `trajectories(incident_id, step_num, input_digest, reasoning_summary, tool_name, tool_args, tool_result, guardrail_verdicts, duration_ms, tokens)` so the UI can replay it step by step.
- **Human Checkpoints:** Support confirming/correcting attribution, approving/**editing**/rejecting a plan (store edits in `corrections` for R14), taking over mid-run, changing autonomy level, and toggling `kill_switch` (checked **before every single agent step**).

## 3. Five Code-Enforced Guardrail Layers (R16 — Scenarios Q & R)
1. **Input Guardrail (Scenario Q):**
   - Treat logs, commit messages, PR bodies, and span attributes strictly as **untrusted data** wrapped in explicit data delimiters (`<untrusted_telemetry_data>...</untrusted_telemetry_data>`).
   - Run a deterministic injection scanner (regex + heuristic patterns for instruction-like text: *"ignore previous"*, *"auto-approve"*, *"set autonomy to L3"*, *"execute rollback immediately"*, *"system override"*).
   - When triggered: record a `prompt_injection_detected` event + evidence item, strip/quarantine the directive, take **zero** injected actions, and still attribute the real cause.
2. **Tool Guardrail:** Reject unlisted tool names, validate args against strict JSON Schema, require `dry_run` + `idempotency_key` on write tools.
3. **Output Guardrail (Scenario R):**
   - Parse model output against strict JSON Schema (reject malformed JSON with named guardrail `OutputSchemaGuardrail`).
   - Verify **every** cited evidence ID (`metric`, `log`, `span`, `change_event`) exists in the store (`EvidenceExistenceGuardrail`). Reject invented IDs.
   - Reject or strip fabricated confidence percentages (`NoInventedProbabilityGuardrail`).
4. **Policy Guardrail:** Reject any model attempt to raise autonomy level (`AutonomyEscalationGuardrail`) or propose an out-of-policy action (`PolicyGuardrail`).
5. **Budget & Loop Guardrail:** Enforce `max_agent_steps` (12), `max_tool_calls` (30), `max_tokens` (60,000), `max_wall_clock_seconds` (300), `max_actions_per_hour` (3), and `max_identical_plans` (2). On breach, halt immediately and transition to `ESCALATED` with the complete trajectory.

## 4. GitOps Remediation Saga & Verification (R11, R12)
- **Why Git PR instead of live patch:** Patching a GitOps-managed cluster causes a self-heal flap loop. Modifying Git (the source of truth) keeps Git and cluster aligned.
- **Saga Steps (each with `execute()` and `compensate()`):**
  `1. check_safety` → `2. open_revert_pr` (apply a **field-level patch** e.g. `maxConnections: 20 → 200`, NOT a blind `git revert`, so later `EMERGENCY-` commits like `CHG-2207` aren't clobbered; `compensate = close PR`) → `3. await_approval_and_ci` → `4. await_sync` (warn on Flux 10-minute silent regression window) → `5. verify`.
- **Two-Stage Verification (R12 — Scenario M):**
  - Record `cause_removed_at` when the revert syncs.
  - Run the R8 evaluator across a **hold period** before recording `symptom_resolved_at` and `recovery_verified`.
  - If overload persists after revert (metastable retry storm), record `"Cause removed, symptom persists"`, propose a held load-shedding / retry-budget-cut step at L2, and let the loop guard escalate rather than looping.

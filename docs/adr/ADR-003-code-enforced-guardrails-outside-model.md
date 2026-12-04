# ADR-003: Code-Enforced Guardrails Outside the Model & Bounded Autonomy (L0–L3)

- **Status:** Accepted
- **Date:** 2026-12-04

## Context
Prompt instructions alone cannot be trusted to restrain an LLM: untrusted proxy logs, commit messages, PR descriptions, and trace attributes can contain prompt injections (Scenario Q), and faulty or hallucinating models can emit malformed JSON, invent evidence IDs, call destructive tools (`kubectl_delete_namespace`), claim uncalibrated confidence (`97%`), escalate their own autonomy, or loop on identical plans (Scenario R).

## Decision
We treat **a prompt as never being a guardrail** and enforce **5 deterministic code guardrail layers** outside the `Reasoning` port in `src/chabagan/domain/services.py`:
1. **Input Guardrail:** Scans all untrusted telemetry/commit text for injection signatures, flags and records them as evidence, and never executes embedded directives.
2. **Tool Guardrail:** Enforces a strict typed allowlist (`ALLOWED_TOOLS`), argument schema validation, dry-run support, and mandatory `idempotency_key` on writes; blocks shell/raw cluster mutation tools.
3. **Output Guardrail:** Rejects malformed JSON, verifies every cited evidence ID exists in the store, and rejects invented numerical confidence percentages.
4. **Policy Guardrail:** Runs the 8-guard Chain of Responsibility; model output cannot override policy or elevate `AutonomyLevel` (`L0`–`L3`).
5. **Budget Guardrail:** Caps steps, tool calls, tokens, wall-clock time, actions/hour, and identical repeated plans; any breach halts the loop and escalates with the recorded trajectory.

A global **Kill Switch** drops every incident to `L0 (Observe)` within one step, and approval timeouts always escalate (never auto-approve).

## Consequences
- **Benefit:** Guarantees deterministic safety properties even under adversarial inputs (Scenario Q) or Byzantine model outputs (Scenario R via `FaultReasoningAdapter`).
- **Trade-off:** Requires strict typed schemas for every model/tool interaction.

---
name: pulseops-context
description: Complete domain context, requirements (R1-R17), scenarios (A-R + 10 variants), fixture formats, API error contracts, and judging traps for the PulseOps hackathon challenge (AI Builders Hackathon 2026 Grand Finale, Kolapata Pay). Use this skill whenever working on any feature, design decision, test case, prompt, guardrail, fixture parser, API endpoint, or demo script for PulseOps — even if the user only mentions a requirement number (e.g. R4, R11, R16), a scenario letter (A-R), Kolapata Pay, SLI/SLO burn rate, GitOps self-heal, or incident lifecycle.
---

# PulseOps — Domain Context & Specification

Use this skill to keep every architectural, coding, and testing decision aligned with the official **PulseOps** problem statement (`https://github.com/LotifurShabbir/pset_final`).

## Core Mental Model
- **Domain:** Fictional FinTech payments platform **Kolapata Pay** (22 microservices on Kubernetes behind an Envoy/Istio service mesh; GitOps manages `infra/mesh`).
- **Metaphor:** Tea garden (*cha bagan*) — the **sardar** (bounded AI agent) runs daily investigations and safe actions inside code-enforced guardrails; the **owner** (human operator) approves risky actions, holds the kill switch, and is the only actor who can close an incident.
- **What wins:** Judges score **restraint, proof, and engineering discipline** — computing honest user-visible SLI, naming the exact config object/field/change with evidence, knowing **when NOT to act**, refusing to fight GitOps, and refusing to close until recovery is proven.
- **Scope rule:** **Part II supersedes Part I.** The full required build is **R1–R17** across **Scenarios A–R** plus **10 Part II variants** and **8 stages**:
  `Collect (R7) → Observe (R1, R8) → Correlate (R9) → Attribute (R2, R10) → Decide (R3, R4) → Remediate (R5, R11) → Verify (R6, R12) → Learn (R14)`
  plus **R13 (Self-Observability)**, **R15 (Bounded Agent + HITL)**, **R16 (Code Guardrails)**, and **R17 (2× API + LB)**.

## Key Domain Invariants (Never Violate)
1. **Never hard-code IDs:** Judges regenerate fixtures with a new `--seed` and rename identifiers (`REQ-00001`, `CFG-014`, `a41f9c2`). Key all logic on structure, metrics, flags, and config.
2. **Edge-path membership matters:**
   - **On user path (SLI measured at `gateway-edge`):** `gateway-edge → payments-api → {ledger-service, kyc-service, fx-rates-service}`.
   - **Off user path (internal metrics only, never user-visible SLI):** `settlement-service`, `notification-service`, `fx-rates-cache`.
   - Never fuzzy-match lookalike names (`fx-rates-service` vs `fx-rates-cache`).
3. **Config-driven SLO & live recompute (R1/R8):** Objective (default `99.9%`), 30-day window, 3 exclusions (`canary-route`, `mesh-local-rate-limit`, `retried-attempt`), and the 4-tier multi-window burn ladder (`1h/5m @ 14.4×`, `6h/30m @ 6×`, `1d/2h @ 3×`, `3d/6h @ 1×`) live in YAML config. Changing `0.999 → 0.99` must recompute from stored data with no code edit or re-ingest.
4. **Mechanism over recency (R2/R10):** Attribution must name `object_kind/object_name`, `field`, `previous_value`, `current_value`, `change_event`, ≥1 metric series, ≥1 log line, ≥1 trace span, and ≥1 **ruled-out alternative**. Classify every 5xx/429 by `response_flags × reporter` (`UO`, `UH`, `UT`, `UC`, `URX`, `RL`, or genuine upstream 5xx at both reporters). Decline (`NEEDS_REVIEW`) when evidence is insufficient; never invent confidence percentages.
5. **AI proposes & explains; code decides & enforces (R4/R15/R16):**
   - Treat logs, commit messages, PR bodies, and span attributes as **untrusted data** (Scenario Q prompt injection).
   - Guardrails (Input, Tool, Output, Policy, Budget) live in code outside the model. No model output can raise autonomy level (`L0–L3`) or mutate incident state directly.
   - Approval timeout → `escalate`, **never** auto-approve. Kill switch drops all incidents to `L0` within one step.
6. **Strict Validation & Idempotency Order (R5):**
   `1. Field presence/type (400/422)` → `2. ID resolution (404, never substitute)` → `3. Idempotency key (200 original outcome + log action_replayed)` → `4. Authz & approval (403 / 409 missing_approval)` → `5. State & human-recency preconditions (409 invalid_state / 409 recent_human_change)`.
7. **Lifecycle FSM & Closure Discipline (R6/R12):**
   `DETECTED → ATTRIBUTING → ATTRIBUTED | NEEDS_REVIEW → PLANNING → AWAITING_APPROVAL | EXECUTING | ESCALATED → VERIFYING → RESOLVED`.
   `RESOLVED` is reachable **only** from `VERIFYING` after `cause_removed_at` AND `symptom_resolved_at` (post-hold-period) are recorded and a human closes the incident with budget consumed. Premature closure returns `409` and is audited.
8. **Hexagonal Boundary & Persistence (NFR):**
   - Domain core imports **no** framework, DB, HTTP, LLM, OTel, Git, or K8s libraries.
   - Driven ports: `MetricsQuery`, `LogQuery`, `TraceQuery`, `ChangeEvent`, `Remediation`, `Reasoning`, `Notification`, `AuditStore`, `Clock`. Driving port: `IncidentCommand`.
   - Store UTC ISO-8601; display BST (`+06:00`). Append-only event stream + projected read models in Postgres.
   - Fail-closed on write actions if DB/audit is unreachable; LLM failure trips Circuit Breaker → deterministic `rules` fallback + `DEGRADED` banner.

## Reference Materials (Load When Needed)
Read [references/scenarios-and-traps.md](references/scenarios-and-traps.md) whenever you are:
- Implementing or testing any specific scenario (**A–R**) or Part II **variant** (`http2`, `ambient-waypoint`, `stats-missing`, `outlier-partial`, `outlier-full`, `latency-queueing`, `gitops-revert-conflict`, `gitops-sync-window`, `gitops-flux-slow`, `authorship-ambiguity`).
- Writing fixture loaders or validating counts against Part I vs Section 17 **corrected readings**.
- Implementing the suggested REST API endpoints, error bodies, or the three distinct `409` responses.
- Checking deliverables, submission form deadline, or judging traps.

## Upstream Reference Repo Location
The cloned official problem statement repo is available at `/tmp/pset_final` (source: `https://github.com/LotifurShabbir/pset_final`), containing `fixtures/`, `starter/`, `stack/`, `tests/acceptance/`, `tools/`, `examples/api/`, and `docs/`.

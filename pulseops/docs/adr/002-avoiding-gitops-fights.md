# ADR-002: Avoiding GitOps Contention via Field-Level Revert PR Saga & Sync-Window Awareness

- **Status:** Accepted
- **Date:** 2026-12-04

## Context
In Kolapata Pay, `infra/mesh` is continuously reconciled by a GitOps controller (Argo CD with `self_heal: true` in Scenario G, or Flux `Kustomization` with a `10m` reconciliation interval in `gitops-flux-slow`). An out-of-band `kubectl patch` / live rollback reduces errors briefly, then the controller detects drift against Git and reverts the cluster back to the broken value — creating a 0.7% ↔ 14% flap loop with growing backoff. Conversely, when a `deny` sync window is active (`gitops-sync-window`), self-heal is paused and does not fight.

## Decision
1. **Never patch live cluster objects when an active `self_heal: true` controller owns the path.** `SelfHealOwnershipGuard` (`core/safetyChain.js`) blocks live cluster rollbacks (`409 SELF_HEAL_CONFLICT`), fires `SelfHealRevertAlert`, and routes remediation through Git.
2. **Respect active `deny` sync windows (`gitops-sync-window`):** `SelfHealOwnershipGuard` inspects `context.sync_windows` first; when an active `deny` window blocks self-heal, it does **not** false-positive refuse.
3. **Remediate via Field-Level Git Revert PR Saga (`core/saga.js`, `adapters/remediationGit.js`):**
   - `check_safety` → `open_revert_pr` (dry-run first) → `await_approval_and_ci` → `await_sync` → `verify_hold_period`.
   - Apply a **field-level patch** (`maxConnections: 20 → 200`) rather than a blind `git revert`, preserving later legitimate `EMERGENCY-` commits (`CHG-2207` in `gitops-revert-conflict`) on the same file.
   - Surface explicit `fluxWarning` whenever Flux `10m` intervals create a silent regression window.
   - Every Saga step has a reverse-order `compensate()` handler (`close_revert_pr`, `restore_previous_revision`).

## Alternatives Rejected
- **Out-of-band cluster patching (`kubectl apply`):** Causes an infinite flap loop against Argo CD / Flux self-heal.
- **Blind `git revert <sha>`:** Clobbers subsequent `EMERGENCY-` commits touching sibling fields in `destinationrules/ledger-service.yaml`.

## Consequences
- Git and cluster state stay aligned without controller fights.
- Requires human approval + CI merge latency before `causeRemovedAt` is recorded, which is surfaced clearly in the operator console.

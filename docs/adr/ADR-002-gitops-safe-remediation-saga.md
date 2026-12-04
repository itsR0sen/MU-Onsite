# ADR-002: GitOps-Safe Remediation via Saga & Field-Level Revert PRs

- **Status:** Accepted
- **Date:** 2026-12-04

## Context
In a GitOps-managed service mesh (`infra/mesh` synced by ArgoCD or Flux), applying an out-of-band fix directly to the live cluster causes a self-healing controller to revert it within 30 seconds (ArgoCD) or silently after 10 minutes (Flux), producing an oscillating error-rate flap (`~0.7% <-> 14%`) worse than the original incident. Furthermore, a naive `git revert` on a shared `DestinationRule` can accidentally undo a later `EMERGENCY-` commit (e.g., `CHG-2207`).

## Decision
1. **Default to GitOps-native remediation (`GitPullRequestRemediationAdapter`):** Remediations execute as a compensable **Saga** (`safety chain -> field-level revert PR -> human approval & CI -> controller sync confirmed -> R8/R12 verification`).
2. **Safety Chain Guards 3 & 4 (`self-heal-ownership` + `sync-window`):** Out-of-band mutations are **refused and escalated** whenever a self-healing controller owns the target path, unless a verified **deny sync window** is active.
3. **Field-level conflict resolution:** When a later `EMERGENCY-` commit touched the same file, the PR patches only the offending field rather than reverting the entire commit.
4. **Reverse compensation:** If CI, sync confirmation, or post-sync verification fails, completed Saga steps compensate in reverse (e.g., closing the PR or escalating without infinite retries).

## Consequences
- **Benefit:** Eliminates controller contention loops and preserves Git as the single source of truth.
- **Trade-off:** Recovery takes one GitOps sync cycle plus human approval time, which is safer and explicitly auditable.

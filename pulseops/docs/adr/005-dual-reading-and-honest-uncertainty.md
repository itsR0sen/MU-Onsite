# ADR-005: Dual Specification Readings, Explicit Window Assumptions & Calibrated Abstention

- **Status:** Accepted
- **Date:** 2026-12-04

## Context
The challenge specifies both Part I original figures and Section 17 `fixtures/corrected/` errata (e.g., Scenario B: `4,080` excluded / `7.0×` burn in Part I vs `4,242` excluded / `0.7×` burn in corrected; Scenario D: `1.08×` load amplification vs `3×` attempts/failed req). In addition, 5-minute Part I fixtures lack a full 1-hour history for the Tier-1 `1h/5m @ 14.4×` dual-window check, and Scenario P presents a telemetry blind spot where traces, logs, and Git history are missing.

## Decision
1. **Explicit Dual-Reading Support:** `fixtureTelemetry.js` and the UI `readingMode` toggle support both `"corrected"` and `"part1"` readings, labeling the active specification reading on every incident card and API response.
2. **Explicit 5-Minute Clean-Prior Assumption (`core/slo.js`):** When evaluating 5-minute Part I fixtures against the `1h` long window, we assume a clean prior 55 minutes (`14.2% × (5/60) ÷ 0.1% ≈ 11.8×`) and display that formula explicitly on screen (`cleanPriorAssumption`).
3. **Calibrated Uncertainty & Zero Fake Probabilities:**
   - Never generate or render invented confidence percentages (e.g., `94%`). `NoInventedProbabilityGuardrail` rejects any LLM output containing fabricated confidence scores.
   - When evidence is insufficient (Scenario P) or authorship/data gaps block causal proof, `core/attribution.js` declines with `status: "NEEDS_REVIEW"`, populates `missingEvidence[]`, and sets severity to `UNATTRIBUTED`.
4. **R14 Operator Corrections Without History Mutation:** Operator confirmations, attribution corrections, and plan edits append immutable events to `events` and save records to `corrections` so subsequent runs visibly adapt (e.g., treating `hotfix:` patterns as emergency holds when instructed) without altering historical records.

## Alternatives Rejected
- **Silently patching `part1` numbers or guessing probabilities in Scenario P:** Violates judge rules on honesty, auditability, and calibrated abstention.

## Consequences
- Judges can inspect either specification reading live via UI or API and verify exact agreement with `cases-part1.json` and `cases-part2.json`.

# ADR-005: Dual-Reading SLO Transparency (Part I vs. Section 17 Corrected) & Calibrated Uncertainty

- **Status:** Accepted
- **Date:** 2026-12-04

## Context
Section 17 identifies mathematical and technical errata in Part I (notably Scenario B where Part I's `0.7%` stable error rate is actually a `7x` burn outside `99.9%`, corrected to `4,242` canary + `18 / 25,758 = 0.07%` = `0.7x` burn; Scenario A's `http1MaxPendingRequests` + `upstream_rq_pending_overflow`; and Scenario D's `11.1%` failed-attempt rate and `1.08x` load amplification). Part II checks evaluate the corrected readings while Part I checks accept either if declared.

## Decision
1. **Explicit `reading_mode`:** Every replay explicitly declares `corrected` (default for Part II) or `part1`, loads from `fixtures/corrected/` or `fixtures/`, and records the mode in the incident projection and audit stream.
2. **Supplemental transparency metrics:** Even when canary traffic or local rate-limiter `429` rejections are excluded from application SLI, the platform also reports **canary failure rate** and **shed rate** so real user impact is never hidden.
3. **No invented confidence probabilities:** Model/rules narratives never display synthetic percentages (`92% confident`); instead, missing signals, sampling blind spots (Scenario P), and 5-minute window assumptions are listed plainly under `unresolved_items`.

## Consequences
- **Benefit:** Satisfies both Part I and Part II judges transparently without hidden assumptions or contradictory math.
- **Trade-off:** UI and API payloads carry both Part I and Section 17 supplemental fields.

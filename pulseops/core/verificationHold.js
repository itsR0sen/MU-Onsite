/**
 * Pure Phase 7 Recovery Verification Hold-Window Evaluator.
 * Zero external imports.
 *
 * Guarantees:
 * - Operator claim (`recovered: true`) alone NEVER satisfies verification.
 * - Cached telemetry (`fromCache === true`) NEVER establishes recovery.
 * - Pre-remediation samples (`observedAt <= causeRemovedAt`) NEVER satisfy verification.
 * - Any regression / unhealthy sample interrupts and resets the hold window.
 * - `RECOVERY_VERIFIED` is reached only after fresh continuous hold duration >= `holdSeconds`.
 */
export function evaluateVerificationHold({
  currentVerification = {},
  sample = null,
  operatorReported = false,
  note = "",
  holdSeconds = 600,
  nowUtc,
}) {
  const causeRemovedAt = currentVerification?.cause_removed_at || null;
  const causeMs = causeRemovedAt ? Date.parse(causeRemovedAt) : NaN;
  const effectiveHoldSec = Number(currentVerification?.hold_seconds ?? holdSeconds ?? 600);
  const holdLabelMinutes = Math.max(1, Math.round(effectiveHoldSec / 60));

  // 1. Reject cached telemetry outright
  if (sample && (sample.fromCache === true || sample.metadata?.fromCache === true)) {
    return {
      accepted: false,
      reasonCode: "CACHED_TELEMETRY_REJECTED",
      verification: {
        ...currentVerification,
        domain_state: "RECOVERY_NOT_VERIFIED",
        state: "recovery_not_verified",
        operator_reported_recovery: Boolean(operatorReported || currentVerification?.operator_reported_recovery),
        independently_observed: false,
        hold_window_satisfied: false,
        symptom_resolved_at: null,
        can_close_incident: false,
        hold_started_at: null,
        fresh_samples_ok: 0,
        hold_seconds: effectiveHoldSec,
        hold_window_label: `${holdLabelMinutes}m hold rejected cached telemetry — fresh sample required`,
        summary: "Verification refused: cached telemetry cannot establish recovery; cache bypass required.",
        prerequisites: [
          "Query fresh telemetry with cache bypass enabled",
          `Sustain clean edge SLI for ${holdLabelMinutes}m hold window`,
        ],
        updated_at: nowUtc,
      },
    };
  }

  // 2. No fresh telemetry sample available -> operator claim alone never verifies
  if (!sample || !sample.hasFreshSample) {
    return {
      accepted: false,
      reasonCode: "NO_FRESH_TELEMETRY",
      verification: {
        ...currentVerification,
        domain_state: "RECOVERY_NOT_VERIFIED",
        state: "recovery_not_verified",
        operator_reported_recovery: Boolean(operatorReported || currentVerification?.operator_reported_recovery),
        independently_observed: false,
        hold_window_satisfied: false,
        symptom_resolved_at: null,
        can_close_incident: false,
        hold_seconds: effectiveHoldSec,
        hold_window_label: `${holdLabelMinutes}m continuous hold awaiting independent telemetry`,
        summary: operatorReported
          ? "Operator reported recovery, but fresh independent telemetry across the continuous hold window has not yet been observed."
          : note || "Recovery not verified; awaiting fresh post-remediation telemetry.",
        prerequisites: [
          "Collect fresh post-remediation telemetry sample (cache bypassed)",
          `Complete ${holdLabelMinutes}m continuous hold window before human closure`,
        ],
        updated_at: nowUtc,
      },
    };
  }

  const sampleTimeIso = sample.observedAt || nowUtc;
  const sampleMs = Date.parse(sampleTimeIso);

  // 3. Reject stale pre-remediation samples
  if (Number.isFinite(causeMs) && Number.isFinite(sampleMs) && sampleMs <= causeMs) {
    return {
      accepted: false,
      reasonCode: "PRE_REMEDIATION_SAMPLE",
      verification: {
        ...currentVerification,
        domain_state: "RECOVERY_NOT_VERIFIED",
        state: "recovery_not_verified",
        operator_reported_recovery: Boolean(operatorReported || currentVerification?.operator_reported_recovery),
        independently_observed: false,
        hold_window_satisfied: false,
        symptom_resolved_at: null,
        can_close_incident: false,
        hold_started_at: null,
        fresh_samples_ok: 0,
        hold_seconds: effectiveHoldSec,
        hold_window_label: `${holdLabelMinutes}m hold rejected pre-remediation sample`,
        summary: "Verification refused: telemetry sample precedes cause removal timestamp.",
        prerequisites: ["Observe fresh telemetry strictly after causeRemovedAt"],
        updated_at: nowUtc,
      },
    };
  }

  // 4. Symptom regression / unhealthy sample interrupts and resets hold window
  if (sample.healthy === false) {
    return {
      accepted: false,
      reasonCode: "HOLD_WINDOW_INTERRUPTED",
      verification: {
        ...currentVerification,
        domain_state: "RECOVERY_NOT_VERIFIED",
        state: "recovery_not_verified",
        operator_reported_recovery: Boolean(operatorReported || currentVerification?.operator_reported_recovery),
        independently_observed: false,
        hold_window_satisfied: false,
        symptom_resolved_at: null,
        can_close_incident: false,
        hold_started_at: null,
        fresh_samples_ok: 0,
        interrupted_at: sampleTimeIso,
        last_fresh_sample_at: sampleTimeIso,
        hold_seconds: effectiveHoldSec,
        hold_window_label: `${holdLabelMinutes}m hold window interrupted — symptom persists`,
        summary:
          note ||
          sample.detail ||
          "Fresh telemetry showed ongoing symptom / regression during hold window; hold reset and closure remains locked.",
        prerequisites: [
          "Mitigate residual error or retry storm",
          `Restart ${holdLabelMinutes}m continuous clean hold window`,
        ],
        updated_at: nowUtc,
      },
    };
  }

  // 5. Healthy fresh post-remediation sample: advance or complete hold window
  const holdStartedAt = currentVerification?.hold_started_at || sampleTimeIso;
  const holdStartMs = Date.parse(holdStartedAt);
  const elapsedMs = Number.isFinite(sampleMs) && Number.isFinite(holdStartMs) ? Math.max(0, sampleMs - holdStartMs) : 0;
  const samplesOk = Number(currentVerification?.fresh_samples_ok ?? 0) + 1;
  const holdElapsed = elapsedMs >= effectiveHoldSec * 1000;

  if (holdElapsed) {
    return {
      accepted: true,
      reasonCode: "HOLD_WINDOW_SATISFIED",
      verification: {
        ...currentVerification,
        domain_state: "RECOVERY_VERIFIED",
        state: "recovery_verified",
        operator_reported_recovery: Boolean(operatorReported || currentVerification?.operator_reported_recovery),
        independently_observed: true,
        hold_window_satisfied: true,
        symptom_resolved_at: sampleTimeIso,
        can_close_incident: true,
        hold_started_at: holdStartedAt,
        hold_seconds: effectiveHoldSec,
        last_fresh_sample_at: sampleTimeIso,
        fresh_samples_ok: samplesOk,
        interrupted_at: currentVerification?.interrupted_at || null,
        hold_window_label: `${holdLabelMinutes}m continuous hold verified (fresh cache-bypassed telemetry)`,
        summary:
          note ||
          `Cause removed and ${holdLabelMinutes}m continuous hold window verified via fresh cache-bypassed telemetry; awaiting human closure.`,
        prerequisites: ["Human operator closure sign-off ready"],
        updated_at: nowUtc,
      },
    };
  }

  const remainingSec = Math.max(1, Math.ceil((effectiveHoldSec * 1000 - elapsedMs) / 1000));
  return {
    accepted: false,
    reasonCode: "HOLD_IN_PROGRESS",
    verification: {
      ...currentVerification,
      domain_state: "VERIFYING",
      state: "executed",
      operator_reported_recovery: Boolean(operatorReported || currentVerification?.operator_reported_recovery),
      independently_observed: true,
      hold_window_satisfied: false,
      symptom_resolved_at: null,
      can_close_incident: false,
      hold_started_at: holdStartedAt,
      hold_seconds: effectiveHoldSec,
      last_fresh_sample_at: sampleTimeIso,
      fresh_samples_ok: samplesOk,
      hold_window_label: `Hold window observing (${remainingSec}s remaining of ${effectiveHoldSec}s)`,
      summary: `Fresh telemetry clean (${samplesOk} sample(s)); continuing continuous hold observation (${remainingSec}s remaining).`,
      prerequisites: [`Complete remaining ${remainingSec}s continuous hold observation`],
      updated_at: nowUtc,
    },
  };
}

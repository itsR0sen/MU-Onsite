import React, { useEffect, useState } from "react";
import { AlertCircle, Check, CheckCircle2, Clock, ShieldCheck } from "lucide-react";
import { VERIFICATION_STATES } from "../../contracts/evaluationContracts.js";
import { formatBst } from "../../utils/time.js";
import DemoBadge from "../layout/DemoBadge.jsx";
import EmptyState from "../layout/EmptyState.jsx";
import StatusPill from "../layout/StatusPill.jsx";

const MOCK_STATE_PREVIEWS = {
  proposed: {
    summary: "Remediation action was proposed and queued; awaiting human approval before any cluster or GitOps change.",
    holdWindowLabel: "10m post-remediation hold (not started)",
    causeRemovedAt: null,
    symptomResolvedAt: null,
    canCloseIncident: false,
    prerequisites: ["Approve remediation plan before execution", "Verify hold period after remediation"],
  },
  approved: {
    summary: "Human operator approved the remediation proposal; execution is staged.",
    holdWindowLabel: "10m post-remediation hold (awaiting execution)",
    causeRemovedAt: null,
    symptomResolvedAt: null,
    canCloseIncident: false,
    prerequisites: ["Execute approved remediation action", "Verify hold period after cause removal"],
  },
  executed: {
    summary: "Remediation applied and cause removed; hold-period telemetry observation is underway.",
    holdWindowLabel: "10m post-remediation hold (observing edge SLI)",
    causeRemovedAt: "2026-12-04T19:46:10Z",
    symptomResolvedAt: null,
    canCloseIncident: false,
    prerequisites: ["Complete 10m continuous hold observation before closure"],
  },
  recovery_verified: {
    summary: "Cause removed and 10-minute edge SLI hold window passed cleanly with zero 503 UO overflows.",
    holdWindowLabel: "10m continuous hold verified (SLI 99.96%)",
    causeRemovedAt: "2026-12-04T19:46:10Z",
    symptomResolvedAt: "2026-12-04T19:56:15Z",
    canCloseIncident: true,
    prerequisites: ["Human operator closure sign-off ready"],
  },
  recovery_not_verified: {
    summary:
      "Cause was removed via GitOps PR #419, but edge retry amplification tail keeps error rate above target during hold inspection.",
    holdWindowLabel: "10m hold window incomplete — symptom tail persists",
    causeRemovedAt: "2026-12-04T19:46:10Z",
    symptomResolvedAt: null,
    canCloseIncident: false,
    prerequisites: [
      "Wait for retry backlog drain or approve Step 2 load-shedding guard",
      "Confirm 10m continuous edge SLI recovery before closing",
    ],
  },
};

const PROGRESSION_ORDER = ["proposed", "approved", "executed"];

/**
 * Displays the 5-state verification track (Proposed, Approved, Executed,
 * Recovery Verified, Recovery Not Verified) adapted from VerifyCloseBar.
 */
export default function VerificationPanel({
  verification = null,
  role = "SRE",
  onVerifyRecovery = null,
  isMock = false,
}) {
  const [previewState, setPreviewState] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPreviewState(null);
  }, [verification]);

  if (!verification) {
    return (
      <EmptyState
        icon={ShieldCheck}
        title="No verification status available"
        description="Post-remediation hold verification and closure eligibility appear here."
      />
    );
  }

  const activeVerification =
    isMock && previewState && MOCK_STATE_PREVIEWS[previewState]
      ? { ...verification, ...MOCK_STATE_PREVIEWS[previewState], state: previewState }
      : verification;

  const current = activeVerification.state;
  const isNotVerified = current === "recovery_not_verified";
  const isVerified = current === "recovery_verified";
  const canRecordHold =
    !previewState &&
    onVerifyRecovery &&
    ["executed", "recovery_not_verified"].includes(verification.state);

  const handleRecordHold = async (recovered) => {
    if (!onVerifyRecovery || busy) return;
    setBusy(true);
    try {
      await onVerifyRecovery({ recovered, role });
    } catch {
      // Handled via evaluationState toast
    } finally {
      setBusy(false);
    }
  };

  const reachedCount =
    current === "proposed"
      ? 0
      : current === "approved"
      ? 1
      : current === "executed"
      ? 2
      : 3;

  const activePill = isVerified
    ? { tone: "success", label: "Recovery Verified" }
    : isNotVerified
    ? { tone: "warning", label: "Recovery Not Verified" }
    : current === "executed"
    ? { tone: "info", label: "Executed" }
    : current === "approved"
    ? { tone: "info", label: "Approved" }
    : { tone: "neutral", label: "Proposed" };

  return (
    <section className="card">
      <header className="card-header flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
          <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
            Verification &amp; Hold-Period Proof
          </h2>
          {isMock && <DemoBadge compact />}
        </div>
        <StatusPill tone={activePill.tone} label={activePill.label} />
      </header>

      <div className="p-4 space-y-4">
        {/* 5-State Horizontal Track */}
        <ol className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
          {VERIFICATION_STATES.map((st, idx) => {
            const isActive = st.id === current;
            const notVerifiedActive = isActive && st.id === "recovery_not_verified";
            const verifiedActive = isActive && st.id === "recovery_verified";
            const priorOrderIdx = PROGRESSION_ORDER.indexOf(st.id);
            const isReachedPrior = !isActive && priorOrderIdx !== -1 && priorOrderIdx < reachedCount;

            let boxStyle = {
              backgroundColor: "var(--surface-inset)",
              borderColor: "var(--border)",
              color: "var(--text-secondary)",
            };
            if (verifiedActive) {
              boxStyle = {
                backgroundColor: "var(--status-success-bg)",
                borderColor: "var(--status-success-border)",
                color: "var(--status-success)",
              };
            } else if (notVerifiedActive) {
              boxStyle = {
                backgroundColor: "var(--status-warning-bg)",
                borderColor: "var(--status-warning-border)",
                borderStyle: "dashed",
                color: "var(--status-warning)",
              };
            } else if (isActive) {
              boxStyle = {
                backgroundColor: "var(--accent-soft)",
                borderColor: "var(--accent-border)",
                color: "var(--accent)",
              };
            } else if (isReachedPrior) {
              boxStyle = {
                backgroundColor: "var(--surface-raised)",
                borderColor: "var(--status-success-border)",
                color: "var(--status-success)",
              };
            }

            return (
              <li
                key={st.id}
                aria-current={isActive ? "step" : undefined}
                className="rounded-lg border px-3 py-2.5 space-y-1"
                style={boxStyle}
              >
                <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider">
                  <span>State {idx + 1}</span>
                  {isActive ? (
                    notVerifiedActive ? (
                      <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : verifiedActive ? (
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                    )
                  ) : isReachedPrior ? (
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : null}
                </div>
                <div
                  className="text-[13px] font-semibold"
                  style={{ color: isActive || isReachedPrior ? boxStyle.color : "var(--text-primary)" }}
                >
                  {st.label}
                </div>
              </li>
            );
          })}
        </ol>

        {isMock && (
          <div
            className="rounded-lg border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[12.5px]"
            style={{
              backgroundColor: "var(--mock-bg)",
              borderColor: "var(--mock-border)",
              borderStyle: "dashed",
            }}
          >
            <span className="font-medium" style={{ color: "var(--text-primary)" }}>
              Inspect all 5 verification states (mock):
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {VERIFICATION_STATES.map((st) => {
                const activePreview = current === st.id;
                return (
                  <button
                    key={st.id}
                    type="button"
                    aria-pressed={activePreview}
                    onClick={() => setPreviewState(st.id === verification.state ? null : st.id)}
                    className="focus-ring rounded-md border px-2.5 py-1 text-[12px] font-medium transition-colors"
                    style={
                      activePreview
                        ? {
                            backgroundColor: "var(--accent-soft)",
                            borderColor: "var(--accent-border)",
                            color: "var(--accent)",
                          }
                        : {
                            backgroundColor: "var(--surface)",
                            borderColor: "var(--border)",
                            color: "var(--text-secondary)",
                          }
                    }
                  >
                    {st.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div
          className="rounded-lg border p-3.5 text-sm"
          style={{
            backgroundColor: isNotVerified ? "var(--status-warning-bg)" : "var(--surface-inset)",
            borderColor: isNotVerified ? "var(--status-warning-border)" : "var(--border)",
            borderStyle: isNotVerified ? "dashed" : "solid",
          }}
        >
          <div className="font-semibold" style={{ color: "var(--text-primary)" }}>
            {activeVerification.holdWindowLabel}
          </div>
          <p className="mt-1" style={{ color: "var(--text-secondary)" }}>
            {activeVerification.summary}
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm tabular-nums">
          <div
            className="rounded-lg border px-3.5 py-2.5"
            style={{ backgroundColor: "var(--surface-raised)", borderColor: "var(--border)" }}
          >
            <div className="text-[12px] font-medium" style={{ color: "var(--text-secondary)" }}>
              Cause Removed
            </div>
            <div
              className="mt-1 font-semibold"
              style={{ color: activeVerification.causeRemovedAt ? "var(--status-success)" : "var(--text-muted)" }}
            >
              {activeVerification.causeRemovedAt ? formatBst(activeVerification.causeRemovedAt) : "Not executed"}
            </div>
          </div>
          <div
            className="rounded-lg border px-3.5 py-2.5"
            style={{ backgroundColor: "var(--surface-raised)", borderColor: "var(--border)" }}
          >
            <div className="text-[12px] font-medium" style={{ color: "var(--text-secondary)" }}>
              Symptom Resolved (Hold Verified)
            </div>
            <div
              className="mt-1 font-semibold"
              style={{
                color: activeVerification.symptomResolvedAt
                  ? "var(--status-success)"
                  : "var(--status-warning)",
              }}
            >
              {activeVerification.symptomResolvedAt
                ? formatBst(activeVerification.symptomResolvedAt)
                : "Not verified — closure locked"}
            </div>
          </div>
        </div>

        {activeVerification.prerequisites?.length > 0 && (
          <div className="space-y-1.5 text-sm">
            <div className="font-semibold" style={{ color: "var(--text-primary)" }}>
              {activeVerification.canCloseIncident ? "Closure readiness" : "Closure prerequisites"}
            </div>
            <ul className="list-disc list-inside space-y-1 text-[13px]" style={{ color: "var(--text-secondary)" }}>
              {activeVerification.prerequisites.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          </div>
        )}

        {canRecordHold && (
          <div
            className="rounded-lg border px-3.5 py-3 flex flex-wrap items-center justify-between gap-2.5"
            style={{ backgroundColor: "var(--surface-raised)", borderColor: "var(--border)" }}
          >
            <div className="text-[13px]" style={{ color: "var(--text-secondary)" }}>
              Record post-remediation hold verification ({role}):
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => handleRecordHold(true)}
                className="btn-primary focus-ring inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm disabled:opacity-45"
              >
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                Record recovery verified
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => handleRecordHold(false)}
                className="btn-secondary focus-ring inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm disabled:opacity-45"
              >
                <AlertCircle className="h-4 w-4" aria-hidden="true" />
                Symptom persists (Not verified)
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

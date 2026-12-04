import React from "react";
import { AlertCircle, CheckCircle2, Clock, ShieldCheck } from "lucide-react";
import { VERIFICATION_STATES } from "../../contracts/evaluationContracts.js";
import { formatBst } from "../../utils/time.js";
import DemoBadge from "../layout/DemoBadge.jsx";
import EmptyState from "../layout/EmptyState.jsx";
import StatusPill from "../layout/StatusPill.jsx";

/**
 * Displays the 5-state verification track (Proposed, Approved, Executed,
 * Recovery Verified, Recovery Not Verified) adapted from VerifyCloseBar.
 */
export default function VerificationPanel({ verification = null, isMock = false }) {
  if (!verification) {
    return (
      <EmptyState
        icon={ShieldCheck}
        title="No verification status available"
        description="Post-remediation hold verification and closure eligibility appear here."
      />
    );
  }

  const current = verification.state;
  const isNotVerified = current === "recovery_not_verified";
  const isVerified = current === "recovery_verified";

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
                  {isActive &&
                    (notVerifiedActive ? (
                      <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : verifiedActive ? (
                      <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : (
                      <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                    ))}
                </div>
                <div
                  className="text-[13px] font-semibold"
                  style={{ color: isActive ? boxStyle.color : "var(--text-primary)" }}
                >
                  {st.label}
                </div>
              </li>
            );
          })}
        </ol>

        <div
          className="rounded-lg border p-3.5 text-sm"
          style={{
            backgroundColor: isNotVerified ? "var(--status-warning-bg)" : "var(--surface-inset)",
            borderColor: isNotVerified ? "var(--status-warning-border)" : "var(--border)",
            borderStyle: isNotVerified ? "dashed" : "solid",
          }}
        >
          <div className="font-semibold" style={{ color: "var(--text-primary)" }}>
            {verification.holdWindowLabel}
          </div>
          <p className="mt-1" style={{ color: "var(--text-secondary)" }}>
            {verification.summary}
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
              style={{ color: verification.causeRemovedAt ? "var(--status-success)" : "var(--text-muted)" }}
            >
              {verification.causeRemovedAt ? formatBst(verification.causeRemovedAt) : "Not executed"}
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
              style={{ color: verification.symptomResolvedAt ? "var(--status-success)" : "var(--status-warning)" }}
            >
              {verification.symptomResolvedAt
                ? formatBst(verification.symptomResolvedAt)
                : "Not verified — closure locked"}
            </div>
          </div>
        </div>

        {verification.prerequisites?.length > 0 && (
          <div className="space-y-1.5 text-sm">
            <div className="font-semibold" style={{ color: "var(--text-primary)" }}>
              {verification.canCloseIncident ? "Closure readiness" : "Closure prerequisites"}
            </div>
            <ul className="list-disc list-inside space-y-1 text-[13px]" style={{ color: "var(--text-secondary)" }}>
              {verification.prerequisites.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}

import React, { useEffect, useState } from "react";
import {
  CheckCircle2,
  GitBranch,
  Lock,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { formatBstTime } from "../../utils/time.js";
import DemoBadge from "../layout/DemoBadge.jsx";
import EmptyState from "../layout/EmptyState.jsx";
import StatusPill from "../layout/StatusPill.jsx";

/**
 * Displays AI-proposed remediation plan, reasoning, expected outcome, blast radius,
 * ordered recovery ladder, rejected alternatives, and response-driven human-consent
 * + bounded execution controls.
 */
export default function DecisionPanel({
  runId,
  decision = null,
  safetyChecks = [],
  role = "SRE",
  killSwitchActive = false,
  onApprovePlan,
  onExecuteAction,
  isMock = false,
}) {
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setRationale("");
  }, [runId]);

  if (!decision) {
    return (
      <EmptyState
        icon={GitBranch}
        title="No remediation decision generated"
        description="Decision plans and blast-radius scoping appear here once attribution concludes."
      />
    );
  }

  const blockedGuards = safetyChecks.filter((c) => c.status === "blocked");
  const isBlockedByPolicy = !decision.actionable || blockedGuards.length > 0;
  const isLocked = isBlockedByPolicy || killSwitchActive;
  const approvalStatus = decision.approval?.status || "pending";
  const isApproved = approvalStatus === "approved";
  const executedActions = decision.executedActions || [];

  const handleConsent = async (consentDecision) => {
    if (!onApprovePlan || busy) return;
    setBusy(true);
    try {
      await onApprovePlan({ decision: consentDecision, role, rationale });
      setRationale("");
    } catch {
      // Handled via evaluationState toast + audit update
    } finally {
      setBusy(false);
    }
  };

  const handleExecute = async (stepNumber, overrideKey = null) => {
    if (!onExecuteAction || busy) return;
    setBusy(true);
    try {
      await onExecuteAction({
        step: stepNumber,
        idempotencyKey: overrideKey || `${runId}-step-${stepNumber}-${Date.now()}`,
        role,
        killSwitchActive,
      });
    } catch {
      // Handled via evaluationState toast + audit update
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <section className="card">
        <header className="card-header flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
            <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
              Proposed Response &amp; Blast Radius
            </h2>
            {isMock && <DemoBadge compact />}
          </div>
          <div className="flex items-center gap-2">
            <StatusPill tone="info" label={`Autonomy ${decision.autonomyLevel}`} />
            <StatusPill
              tone={decision.reversible ? "success" : "warning"}
              label={decision.reversible ? "Reversible" : "Irreversible"}
            />
          </div>
        </header>

        <div className="p-4 space-y-4">
          <div
            className="rounded-xl border p-4 space-y-2.5"
            style={{ backgroundColor: "var(--surface-raised)", borderColor: "var(--border)" }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[12px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
                AI-proposed action
              </div>
              <StatusPill
                tone={
                  approvalStatus === "approved"
                    ? "success"
                    : approvalStatus === "rejected"
                    ? "error"
                    : approvalStatus === "escalated"
                    ? "warning"
                    : "info"
                }
                label={
                  approvalStatus === "approved"
                    ? `Approved by ${decision.approval?.decidedBy || role}`
                    : approvalStatus === "rejected"
                    ? `Rejected by ${decision.approval?.decidedBy || role}`
                    : approvalStatus === "escalated"
                    ? `Escalated by ${decision.approval?.decidedBy || role}`
                    : "Awaiting human consent"
                }
              />
            </div>

            <div className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
              {decision.recommendedAction}
            </div>
            <div className="code-inline text-[13px]" style={{ color: "var(--accent)" }}>
              {decision.target}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 text-sm">
              <div
                className="rounded-lg border p-3"
                style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border-subtle)" }}
              >
                <div className="font-semibold text-[12.5px] mb-1" style={{ color: "var(--text-secondary)" }}>
                  Causal reasoning
                </div>
                <p style={{ color: "var(--text-primary)" }}>{decision.reasoning}</p>
              </div>
              <div
                className="rounded-lg border p-3"
                style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border-subtle)" }}
              >
                <div className="font-semibold text-[12.5px] mb-1" style={{ color: "var(--text-secondary)" }}>
                  Expected outcome
                </div>
                <p style={{ color: "var(--text-primary)" }}>{decision.expectedOutcome}</p>
              </div>
            </div>
          </div>

          {/* Response-Driven Human Consent & Execution Gate */}
          {isLocked ? (
            <div
              role="region"
              aria-label="Automation locked by safety policy"
              className="rounded-xl border p-4 flex items-start gap-3 text-sm"
              style={{
                backgroundColor: "var(--status-error-bg)",
                borderColor: "var(--status-error-border)",
              }}
            >
              <Lock
                className="h-4 w-4 shrink-0 mt-0.5"
                style={{ color: "var(--status-error)" }}
                aria-hidden="true"
              />
              <div className="space-y-1">
                <div className="font-semibold" style={{ color: "var(--status-error)" }}>
                  {killSwitchActive
                    ? "Execution locked — Emergency Halt (L0) is active"
                    : "Automated remediation locked by Safety Chain response"}
                </div>
                <p style={{ color: "var(--text-primary)" }}>
                  {killSwitchActive
                    ? "Resume autonomy in the top command bar to permit bounded execution."
                    : decision.blockedReason ||
                      `Blocked by ${blockedGuards.map((g) => g.guard).join(", ")}.`}
                </p>
              </div>
            </div>
          ) : (
            onApprovePlan && (
              <div
                className="rounded-xl border p-4 space-y-3"
                style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                      Human Consent Gate (Role: {role})
                    </div>
                    <p className="text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                      Execution stays locked until the service response records human approval.
                    </p>
                  </div>
                  {isMock && <DemoBadge label="Mock consent · Response-driven" compact />}
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    aria-label="Consent rationale"
                    value={rationale}
                    onChange={(e) => setRationale(e.target.value)}
                    placeholder="Optional approval or escalation rationale..."
                    className="focus-ring flex-1 rounded-lg border px-3 py-1.5 text-sm"
                    style={{
                      backgroundColor: "var(--surface)",
                      borderColor: "var(--border)",
                      color: "var(--text-primary)",
                    }}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busy || isApproved}
                      onClick={() => handleConsent("approved")}
                      className="btn-primary focus-ring inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm disabled:opacity-45"
                    >
                      <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                      {isApproved ? "Approved" : "Approve plan"}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleConsent("escalated")}
                      className="btn-secondary focus-ring inline-flex items-center gap-1.5 px-3 py-1.5 text-sm disabled:opacity-45"
                    >
                      <ShieldAlert className="h-4 w-4" aria-hidden="true" />
                      Escalate
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleConsent("rejected")}
                      className="focus-ring inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-semibold disabled:opacity-45"
                      style={{
                        backgroundColor: "var(--status-error-bg)",
                        borderColor: "var(--status-error-border)",
                        color: "var(--status-error)",
                      }}
                    >
                      <XCircle className="h-4 w-4" aria-hidden="true" />
                      Reject
                    </button>
                  </div>
                </div>
              </div>
            )
          )}

          {decision.blastRadius && (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-sm">
              <div
                className="rounded-lg border p-3"
                style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
              >
                <div className="font-semibold mb-2" style={{ color: "var(--text-secondary)" }}>
                  Affected edge services
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {decision.blastRadius.affectedServices.map((s) => (
                    <span key={s} className="badge sev1 code-inline">
                      {s}
                    </span>
                  ))}
                </div>
              </div>
              <div
                className="rounded-lg border p-3"
                style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
              >
                <div className="font-semibold mb-2" style={{ color: "var(--text-secondary)" }}>
                  Affected routes
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {decision.blastRadius.affectedRoutes.map((r) => (
                    <span key={r} className="badge sev3 code-inline">
                      {r}
                    </span>
                  ))}
                </div>
              </div>
              <div
                className="rounded-lg border p-3"
                style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
              >
                <div className="font-semibold mb-2" style={{ color: "var(--text-secondary)" }}>
                  Excluded off-path services
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {decision.blastRadius.excludedOffPath.map((s) => (
                    <span key={s} className="badge degraded code-inline">
                      {s}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )}

          {decision.ladder?.length > 0 && (
            <div className="space-y-2">
              <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                Ordered Recovery Ladder
              </div>
              <div className="divide-y rounded-lg border" style={{ borderColor: "var(--border)" }}>
                {decision.ladder.map((step) => {
                  const lastExec = [...executedActions]
                    .reverse()
                    .find((a) => a.step === step.step);
                  const stepCanExecute =
                    !isLocked && isApproved && step.status !== "blocked" && onExecuteAction;

                  return (
                    <div
                      key={step.step}
                      className="px-3.5 py-3 flex flex-wrap items-center justify-between gap-2 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold tabular-nums" style={{ color: "var(--text-secondary)" }}>
                          Step {step.step}
                        </span>
                        <span className="code-inline font-semibold" style={{ color: "var(--text-primary)" }}>
                          {step.action}
                        </span>
                        <span className="code-inline text-[12px]" style={{ color: "var(--text-secondary)" }}>
                          {step.target}
                        </span>
                        <StatusPill
                          tone={
                            step.status === "executed"
                              ? "success"
                              : step.status === "blocked"
                              ? "error"
                              : step.status === "approved"
                              ? "info"
                              : "warning"
                          }
                          label={`${step.autonomy} · ${step.status}`}
                        />
                      </div>

                      {!isLocked && onExecuteAction && step.status !== "blocked" && (
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            disabled={busy || !stepCanExecute}
                            onClick={() => handleExecute(step.step)}
                            title={
                              !isApproved
                                ? "Approve plan before executing"
                                : "Execute bounded recovery step"
                            }
                            className="btn-primary focus-ring inline-flex items-center gap-1.5 px-3 py-1 text-[12.5px] disabled:opacity-40"
                          >
                            <Play className="h-3.5 w-3.5" aria-hidden="true" />
                            Execute approved action
                          </button>

                          {lastExec && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => handleExecute(step.step, lastExec.idempotencyKey)}
                              title={`Replay idempotencyKey: ${lastExec.idempotencyKey}`}
                              className="btn-secondary focus-ring inline-flex items-center gap-1.5 px-3 py-1 text-[12.5px] disabled:opacity-40"
                            >
                              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                              Replay idempotency key
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {executedActions.length > 0 && (
            <div
              className="rounded-lg border p-3.5 space-y-1.5 text-sm"
              style={{
                backgroundColor: "var(--status-success-bg)",
                borderColor: "var(--status-success-border)",
              }}
            >
              <div className="font-semibold flex items-center gap-2" style={{ color: "var(--status-success)" }}>
                <span>Executed Actions ({executedActions.length})</span>
                {isMock && <DemoBadge compact />}
              </div>
              {executedActions.map((act) => (
                <div
                  key={act.idempotencyKey}
                  className="flex flex-wrap items-center justify-between gap-2 text-[13px]"
                >
                  <span className="code-inline" style={{ color: "var(--text-primary)" }}>
                    Step {act.step} · {act.action} · key={act.idempotencyKey}
                  </span>
                  <span className="tabular-nums" style={{ color: "var(--text-secondary)" }}>
                    {formatBstTime(act.executedAt)} — {act.message}
                  </span>
                </div>
              ))}
            </div>
          )}

          {decision.rejectedAlternatives?.length > 0 && (
            <div className="space-y-2">
              <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                Rejected Alternatives
              </div>
              <div className="divide-y rounded-lg border" style={{ borderColor: "var(--border)" }}>
                {decision.rejectedAlternatives.map((alt, i) => (
                  <div key={i} className="px-3.5 py-2.5 text-sm space-y-0.5">
                    <div className="font-semibold" style={{ color: "var(--text-primary)" }}>
                      {alt.option}
                    </div>
                    <div style={{ color: "var(--text-secondary)" }}>{alt.reasonRejected}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

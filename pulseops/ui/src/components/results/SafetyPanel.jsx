import React from "react";
import { Lock, ShieldAlert, ShieldCheck, ShieldX } from "lucide-react";
import DemoBadge from "../layout/DemoBadge.jsx";
import EmptyState from "../layout/EmptyState.jsx";
import StatusPill from "../layout/StatusPill.jsx";

function checkTone(status) {
  if (status === "passed") return "success";
  if (status === "approval_required") return "warning";
  return "error";
}

function checkLabel(status) {
  if (status === "passed") return "Passed";
  if (status === "approval_required") return "Approval needed";
  return "Blocked";
}

/**
 * Displays deterministic Safety Chain policy checks, autonomy limits,
 * approval gates, and blocked actions. Intentionally provides ZERO bypass controls.
 */
export default function SafetyPanel({ safetyChecks = [], autonomyLevel = "L1", isMock = false }) {
  if (safetyChecks.length === 0) {
    return (
      <EmptyState
        icon={ShieldCheck}
        title="No safety policy verdicts recorded"
        description="Deterministic guardrail checks, autonomy limits, and blocked actions appear here."
      />
    );
  }

  const blocked = safetyChecks.filter((c) => c.status === "blocked");
  const approvals = safetyChecks.filter((c) => c.status === "approval_required");

  return (
    <section className="card">
      <header className="card-header flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Lock className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
          <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
            Safety &amp; Policy Enforcement
          </h2>
          {isMock && <DemoBadge compact />}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone="info" label={`Bounded autonomy ceiling: ${autonomyLevel}`} />
          {blocked.length > 0 && (
            <StatusPill tone="error" label={`${blocked.length} blocked`} />
          )}
          {approvals.length > 0 && (
            <StatusPill tone="warning" label={`${approvals.length} approval gate`} />
          )}
        </div>
      </header>

      <div className="p-4 space-y-3">
        <p className="text-[13px]" style={{ color: "var(--text-secondary)" }}>
          All safety guards are enforced deterministically outside the model. No UI control can override blocked actions or raise autonomy.
        </p>

        <ul className="divide-y rounded-lg border" style={{ borderColor: "var(--border)" }}>
          {safetyChecks.map((check) => {
            const Icon =
              check.status === "passed"
                ? ShieldCheck
                : check.status === "approval_required"
                ? ShieldAlert
                : ShieldX;
            return (
              <li
                key={check.id}
                className="p-3.5 flex flex-wrap items-start justify-between gap-3 text-sm"
              >
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="code-inline font-semibold" style={{ color: "var(--text-primary)" }}>
                      {check.guard}
                    </span>
                    <span
                      className="rounded px-2 py-0.5 text-[11px] font-medium"
                      style={{
                        backgroundColor: "var(--surface-raised)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      {check.category}
                    </span>
                    {check.policyRef && (
                      <span className="code-inline text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {check.policyRef}
                      </span>
                    )}
                  </div>
                  <div style={{ color: "var(--text-secondary)" }}>{check.reason}</div>
                </div>
                <StatusPill
                  tone={checkTone(check.status)}
                  label={checkLabel(check.status)}
                  icon={Icon}
                />
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

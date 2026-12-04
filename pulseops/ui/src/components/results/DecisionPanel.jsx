import React from "react";
import { GitBranch, ShieldCheck } from "lucide-react";
import DemoBadge from "../layout/DemoBadge.jsx";
import EmptyState from "../layout/EmptyState.jsx";
import StatusPill from "../layout/StatusPill.jsx";

/**
 * Displays proposed remediation plan, reasoning, expected outcome, blast radius,
 * ordered recovery ladder, and rejected alternatives adapted from DecideRemediateCard.
 */
export default function DecisionPanel({ decision = null, isMock = false }) {
  if (!decision) {
    return (
      <EmptyState
        icon={GitBranch}
        title="No remediation decision generated"
        description="Decision plans and blast-radius scoping appear here once attribution concludes."
      />
    );
  }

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
            <div className="text-[12px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
              Recommended action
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
                {decision.ladder.map((step) => (
                  <div
                    key={step.step}
                    className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-sm"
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
                    </div>
                    <StatusPill
                      tone={
                        step.status === "executed"
                          ? "success"
                          : step.status === "blocked"
                          ? "error"
                          : "warning"
                      }
                      label={`${step.autonomy} · ${step.status}`}
                    />
                  </div>
                ))}
              </div>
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

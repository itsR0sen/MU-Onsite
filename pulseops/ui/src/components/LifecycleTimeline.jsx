import React from "react";
import { Check, GitBranch } from "lucide-react";

// Ordered main lifecycle progression shown in the horizontal stepper
const STAGES = [
  { id: "DETECTED", label: "Detected" },
  { id: "ATTRIBUTING", label: "Attributing" },
  { id: "ATTRIBUTED", label: "Attributed" },
  { id: "PLANNING", label: "Planning" },
  { id: "AWAITING_APPROVAL", label: "Awaiting Approval" },
  { id: "EXECUTING", label: "Executing" },
  { id: "VERIFYING", label: "Verifying" },
  { id: "RESOLVED", label: "Resolved" },
];

// Visualizes the incident FSM progress and early-stop branch badges
export default function LifecycleTimeline({ incident }) {
  if (!incident) return null;

  const current = incident.status;
  const isBranch = current === "NEEDS_REVIEW" || current === "ESCALATED";
  const currentIdx = isBranch
    ? current === "NEEDS_REVIEW"
      ? 2
      : 4
    : STAGES.findIndex((s) => s.id === current);

  return (
    <section className="card">
      <header className="card-header flex flex-wrap items-center justify-between gap-2">
        <span className="text-base font-semibold text-brand-800 flex items-center gap-2">
          <GitBranch className="h-4 w-4 text-brand-700" />
          Incident Lifecycle ({incident.id})
        </span>
        {current === "NEEDS_REVIEW" && (
          <span className="badge unknown">NEEDS_REVIEW — Abstained, human review required</span>
        )}
        {current === "ESCALATED" && (
          <span className="badge refused">ESCALATED — Guardrail or controller contention halt</span>
        )}
        {current === "AWAITING_APPROVAL" && (
          <span className="badge hold">AWAITING_APPROVAL — Held at human checkpoint</span>
        )}
        {current === "RESOLVED" && (
          <span className="badge ok">RESOLVED — Recovery verified &amp; closed</span>
        )}
      </header>

      <div className="px-4 py-3.5 overflow-x-auto">
        <ol className="flex items-center justify-between min-w-[740px] gap-1.5">
          {STAGES.map((stage, idx) => {
            const done = !isBranch && idx < currentIdx;
            const active = !isBranch && idx === currentIdx;
            return (
              <li key={stage.id} className="flex items-center flex-1 last:flex-none">
                <div className="flex items-center gap-2">
                  <span
                    className={`h-6 w-6 rounded-full inline-flex items-center justify-center text-[13px] font-semibold tabular-nums shrink-0 ${
                      done
                        ? "bg-brand-500 text-white"
                        : active
                        ? "bg-brand-700 text-white ring-2 ring-brand-400 ring-offset-1"
                        : "bg-[#E2E8F0] text-[#334155]"
                    }`}
                  >
                    {done ? <Check className="h-3.5 w-3.5" /> : idx + 1}
                  </span>
                  <span
                    className={`text-[13px] whitespace-nowrap ${
                      active
                        ? "font-semibold text-brand-800"
                        : done
                        ? "font-medium text-[#0B2540]"
                        : "text-[#334155]"
                    }`}
                  >
                    {stage.label}
                  </span>
                </div>
                {idx < STAGES.length - 1 && (
                  <div
                    className={`mx-2 h-[2px] flex-1 ${
                      done ? "bg-brand-500" : "bg-brand-200"
                    }`}
                  />
                )}
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}

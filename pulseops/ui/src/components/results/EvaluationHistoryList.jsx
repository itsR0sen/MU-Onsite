import React from "react";
import { Clock, History } from "lucide-react";
import { formatBstTime } from "../../utils/time.js";
import DemoBadge from "../layout/DemoBadge.jsx";
import EmptyState from "../layout/EmptyState.jsx";
import StatusPill from "../layout/StatusPill.jsx";

/**
 * Adapted from IncidentList.jsx: lists session and pre-seeded demonstration
 * evaluation runs so judges can switch between runs inside ResultsPage.
 */
export default function EvaluationHistoryList({ runs = [], selectedRunId, onSelectRun }) {
  return (
    <section
      aria-label="Evaluation history"
      className="card flex flex-col overflow-hidden"
    >
      <header className="card-header flex items-center justify-between gap-2">
        <span className="text-sm font-semibold inline-flex items-center gap-2" style={{ color: "var(--text-primary)" }}>
          <History className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
          Evaluation History ({runs.length})
        </span>
        <DemoBadge compact />
      </header>

      {runs.length === 0 ? (
        <div className="p-3">
          <EmptyState
            icon={History}
            title="No evaluations yet"
            description="Run an evaluation to populate history."
          />
        </div>
      ) : (
        <div className="divide-y max-h-[340px] overflow-y-auto" style={{ borderColor: "var(--border-subtle)" }}>
          {runs.map((run) => {
            const active = run.id === selectedRunId;
            return (
              <button
                key={run.id}
                type="button"
                onClick={() => onSelectRun(run.id)}
                className="focus-ring w-full text-left px-3.5 py-3 space-y-1.5 transition-colors"
                style={{
                  backgroundColor: active ? "var(--surface-raised)" : "transparent",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="code-inline text-[13px] font-semibold" style={{ color: active ? "var(--accent)" : "var(--text-primary)" }}>
                    {run.id}
                  </span>
                  <StatusPill
                    tone={run.severity === "SEV-1" ? "error" : "warning"}
                    label={run.severity}
                  />
                </div>
                <div className="text-[13px] font-medium line-clamp-2" style={{ color: "var(--text-primary)" }}>
                  {run.title}
                </div>
                <div className="flex items-center justify-between gap-2 text-[11.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                  <span className="inline-flex items-center gap-1">
                    <Clock className="h-3 w-3" aria-hidden="true" />
                    {formatBstTime(run.createdAt)}
                  </span>
                  <span>{run.verificationState}</span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

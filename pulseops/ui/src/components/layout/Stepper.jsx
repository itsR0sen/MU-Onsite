import React from "react";
import { Check, Loader2 } from "lucide-react";

const STEPS = [
  { id: "submit", number: 1, label: "Submit evidence", hint: "Upload files or paste raw telemetry" },
  { id: "review", number: 2, label: "Review and evaluate", hint: "Verify local inspection and run" },
  { id: "results", number: 3, label: "Results", hint: "Inspect findings, safety, and audit" },
];

/**
 * Persistent 3-step evaluation flow indicator shown across Submit -> Review -> Results.
 */
export default function Stepper({ currentStep, hasValidFiles, hasResult, onSelectStep }) {
  const activeIdx =
    currentStep === "submit"
      ? 0
      : currentStep === "review" || currentStep === "evaluating"
      ? 1
      : 2;

  const canJumpTo = (stepId) => {
    if (currentStep === "evaluating") return false;
    if (stepId === "submit") return true;
    if (stepId === "review") return hasValidFiles;
    if (stepId === "results") return hasResult;
    return false;
  };

  return (
    <nav
      aria-label="Evaluation workflow progress"
      className="rounded-xl border px-4 py-3"
      style={{
        backgroundColor: "var(--surface)",
        borderColor: "var(--border)",
      }}
    >
      <ol className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        {STEPS.map((step, idx) => {
          const isCurrent = idx === activeIdx;
          const isEvaluating = currentStep === "evaluating" && step.id === "review";
          const isDone = idx < activeIdx || (step.id === "results" && currentStep === "results");
          const clickable = canJumpTo(step.id) && !isCurrent;

          const badgeStyle = isCurrent
            ? {
                backgroundColor: "var(--accent)",
                color: "var(--accent-ink)",
                borderColor: "var(--accent)",
              }
            : isDone
            ? {
                backgroundColor: "var(--status-success-bg)",
                color: "var(--status-success)",
                borderColor: "var(--status-success-border)",
              }
            : {
                backgroundColor: "var(--surface-raised)",
                color: "var(--text-secondary)",
                borderColor: "var(--border)",
              };

          const content = (
            <div className="flex items-center gap-3 text-left min-w-0">
              <span
                className="h-7 w-7 rounded-full border inline-flex items-center justify-center text-[13px] font-semibold tabular-nums shrink-0"
                style={badgeStyle}
              >
                {isEvaluating ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : isDone && !isCurrent ? (
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  step.number
                )}
              </span>
              <div className="min-w-0">
                <div
                  className="text-[13px] font-semibold truncate"
                  style={{
                    color: isCurrent ? "var(--text-primary)" : "var(--text-secondary)",
                  }}
                >
                  {isEvaluating ? "Evaluating 8 stages" : step.label}
                </div>
                <div className="text-[12px] truncate" style={{ color: "var(--text-muted)" }}>
                  {step.hint}
                </div>
              </div>
            </div>
          );

          return (
            <li
              key={step.id}
              aria-current={isCurrent ? "step" : undefined}
              className="rounded-lg border px-3 py-2 transition-colors"
              style={{
                backgroundColor: isCurrent ? "var(--surface-raised)" : "transparent",
                borderColor: isCurrent ? "var(--accent-border)" : "var(--border-subtle)",
              }}
            >
              {clickable ? (
                <button
                  type="button"
                  onClick={() => onSelectStep(step.id)}
                  className="focus-ring w-full rounded text-left"
                >
                  {content}
                </button>
              ) : (
                content
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

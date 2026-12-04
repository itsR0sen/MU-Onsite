import React from "react";
import Stepper from "../components/layout/Stepper.jsx";
import DemoBadge from "../components/layout/DemoBadge.jsx";
import { useEvaluation } from "../state/evaluationState.jsx";

/**
 * Phase 2 placeholder shell for ResultsPage (filled in Phase 5).
 */
export default function ResultsPage() {
  const { flowStep, validationSummary, currentResult, setFlowStep, startNewEvaluation } =
    useEvaluation();

  return (
    <div className="space-y-4">
      <Stepper
        currentStep={flowStep}
        hasValidFiles={validationSummary.validCount > 0}
        hasResult={Boolean(currentResult)}
        onSelectStep={setFlowStep}
      />

      <section className="card p-6 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-semibold" style={{ color: "var(--text-primary)" }}>
            Evaluation Results
          </h1>
          <div className="flex items-center gap-2">
            <DemoBadge />
            <button
              type="button"
              onClick={startNewEvaluation}
              className="btn-secondary focus-ring px-3 py-1.5 text-sm"
            >
              Start new evaluation
            </button>
          </div>
        </div>
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
          Results panels attach here in Phase 5.
        </p>
      </section>
    </div>
  );
}

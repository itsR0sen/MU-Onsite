import React from "react";
import Stepper from "../components/layout/Stepper.jsx";
import DemoBadge from "../components/layout/DemoBadge.jsx";
import { useEvaluation } from "../state/evaluationState.jsx";

/**
 * Phase 2 placeholder shell for Evidence Evaluation (filled in Phases 3 & 4).
 */
export default function EvaluationPage() {
  const { flowStep, validationSummary, currentResult, setFlowStep } = useEvaluation();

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
            Submit raw operational evidence
          </h1>
          <DemoBadge />
        </div>
        <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
          Stage 1 &amp; 2 submission workspace (Phase 3 &amp; 4 components attach here).
        </p>
      </section>
    </div>
  );
}

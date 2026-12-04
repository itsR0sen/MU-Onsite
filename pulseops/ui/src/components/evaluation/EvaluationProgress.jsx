import React, { useEffect, useId, useState } from "react";
import { ArrowRight, FlaskConical, Play, RotateCcw } from "lucide-react";
import { formatBstTime } from "../../utils/time.js";
import DemoBadge from "../layout/DemoBadge.jsx";
import StatusPill from "../layout/StatusPill.jsx";
import PipelineStage from "./PipelineStage.jsx";

/**
 * 8-stage evaluation execution view driven by evaluationService.getProgress(id).
 * Shows horizontal desktop grid -> vertical mobile list, native <progress>,
 * execution log, failed/skipped states, and auto-advance + manual View results.
 */
export default function EvaluationProgress({
  runId,
  progress,
  hasResult,
  onViewResults,
  onRunProfile,
  onBackToReview,
}) {
  const [autoAdvance, setAutoAdvance] = useState(true);
  const progressLabelId = useId();

  const stages = progress?.stages || [];
  const executionLog = progress?.executionLog || [];
  const completedStages = progress?.completedStages ?? 0;
  const totalStages = progress?.totalStages ?? 8;
  const isFinished = progress?.status === "completed" || progress?.status === "halted";

  useEffect(() => {
    if (!isFinished || !hasResult || !autoAdvance) return undefined;
    const timer = setTimeout(() => {
      onViewResults();
    }, 1100);
    return () => clearTimeout(timer);
  }, [isFinished, hasResult, autoAdvance, onViewResults]);

  const activeStage = stages.find((s) => s.status === "running");

  return (
    <div className="space-y-4">
      {/* Mandatory Mock Evaluation Banner */}
      <div
        role="region"
        aria-label="Mock evaluation notice"
        className="rounded-xl border px-4 py-3 flex flex-wrap items-center justify-between gap-3"
        style={{
          backgroundColor: "var(--mock-bg)",
          borderColor: "var(--mock-border)",
          borderStyle: "dashed",
        }}
      >
        <div className="flex items-center gap-2.5 text-sm font-medium" style={{ color: "var(--text-primary)" }}>
          <FlaskConical className="h-4 w-4 shrink-0" style={{ color: "var(--mock-text)" }} aria-hidden="true" />
          <span>Mock evaluation — not processed by the PulseOps backend.</span>
        </div>
        <DemoBadge label={`Run ${runId || "staging"}`} />
      </div>

      {/* Overall Progress & Controls */}
      <section className="card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 id={progressLabelId} className="text-xl font-semibold" style={{ color: "var(--text-primary)" }}>
              {isFinished
                ? progress?.status === "halted"
                  ? "Evaluation completed with halted stage"
                  : "Evaluation completed"
                : "Evaluating submitted evidence"}
            </h1>
            <p aria-live="polite" className="text-sm mt-0.5 tabular-nums" style={{ color: "var(--text-secondary)" }}>
              {isFinished
                ? `Completed ${completedStages} of ${totalStages} stages (${progress?.profileKey || "standard"} profile).`
                : activeStage
                ? `Stage: ${activeStage.label} — ${activeStage.description}`
                : "Initializing mock evaluation pipeline..."}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-2 text-[13px] cursor-pointer" style={{ color: "var(--text-secondary)" }}>
              <input
                type="checkbox"
                checked={autoAdvance}
                onChange={(e) => setAutoAdvance(e.target.checked)}
                className="accent-[#2DD4BF]"
              />
              Auto-advance on completion
            </label>

            <button
              type="button"
              onClick={onBackToReview}
              className="btn-secondary focus-ring inline-flex items-center gap-1.5 px-3 py-1.5 text-sm"
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              Edit inputs
            </button>

            <button
              type="button"
              disabled={!isFinished || !hasResult}
              onClick={onViewResults}
              className="btn-primary focus-ring inline-flex items-center gap-1.5 px-4 py-1.5 text-sm disabled:opacity-45"
            >
              <span>View results</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[12px] tabular-nums" style={{ color: "var(--text-secondary)" }}>
            <span>Pipeline progress</span>
            <span>
              {completedStages} / {totalStages} stages
            </span>
          </div>
          <progress
            aria-labelledby={progressLabelId}
            className="pulse-progress"
            max={totalStages}
            value={completedStages}
          />
        </div>

        {/* 8-node responsive grid: vertical list on small screens, 4-col tablet, 8-col wide */}
        <ol className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-8 gap-3">
          {stages.map((stage, idx) => (
            <PipelineStage key={stage.id} stage={stage} index={idx} />
          ))}
        </ol>

        {isFinished && progress?.profileKey !== "stage_halt" && (
          <div
            className="rounded-lg border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[13px]"
            style={{
              backgroundColor: "var(--surface-inset)",
              borderColor: "var(--border)",
              color: "var(--text-secondary)",
            }}
          >
            <span>Want to inspect a failed + skipped stage path?</span>
            <button
              type="button"
              onClick={() => {
                setAutoAdvance(false);
                onRunProfile("stage_halt");
              }}
              className="btn-secondary focus-ring inline-flex items-center gap-1.5 px-3 py-1 text-[12.5px]"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              Simulate failed Remediate + skipped Verify
            </button>
          </div>
        )}
      </section>

      {/* Execution History Log */}
      <section className="card">
        <header className="card-header flex items-center justify-between">
          <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            Stage Execution History
          </h2>
          <span className="text-[12px] tabular-nums" style={{ color: "var(--text-secondary)" }}>
            {executionLog.length} events · BST (UTC+06:00)
          </span>
        </header>
        <ul
          aria-live="polite"
          className="divide-y max-h-64 overflow-y-auto"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {executionLog.map((entry) => (
            <li
              key={entry.id}
              className="px-4 py-2.5 text-[13px] flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <StatusPill
                  tone={
                    entry.level === "error"
                      ? "error"
                      : entry.level === "warn"
                      ? "warning"
                      : "info"
                  }
                  label={entry.stageId}
                />
                <span style={{ color: "var(--text-primary)" }}>{entry.message}</span>
              </div>
              <span className="text-[12px] tabular-nums shrink-0" style={{ color: "var(--text-muted)" }}>
                {formatBstTime(entry.timestamp)}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

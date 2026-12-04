import React, { useId } from "react";
import { ArrowLeft, CheckCircle2, History, Play, Trash2, XCircle } from "lucide-react";
import { LOCAL_VALIDATION_DISCLAIMER } from "../contracts/evaluationContracts.js";
import { useEvaluation } from "../state/evaluationState.jsx";
import DemoBadge from "../components/layout/DemoBadge.jsx";
import StatusPill from "../components/layout/StatusPill.jsx";
import Stepper from "../components/layout/Stepper.jsx";
import EvidenceUploader from "../components/evidence/EvidenceUploader.jsx";
import ValidationReport from "../components/evidence/ValidationReport.jsx";
import EvidenceFileList from "../components/evidence/EvidenceFileList.jsx";
import EvidencePreview from "../components/evidence/EvidencePreview.jsx";
import { formatBytes } from "../components/evidence/FormatDetector.jsx";
import { formatBst } from "../utils/time.js";

/**
 * Primary Sprint 1 Evidence Evaluation workspace covering:
 * - Stage 1 (submit): raw file upload/paste, local validation, split manifest/preview
 * - Stage 2 (review): pre-flight verification & mock run profile selection
 * - Stage 2->3 (evaluating): 8-stage evaluation progress (attached in Phase 4)
 */
export default function EvaluationPage() {
  const {
    flowStep,
    setFlowStep,
    files,
    validationResults,
    validationSummary,
    validating,
    selectedFileId,
    selectFile,
    addFiles,
    addPastedText,
    removeFile,
    clearFiles,
    mockProfile,
    setMockProfile,
    profiles,
    startEvaluation,
    currentResult,
    historyRuns,
    openResultRun,
  } = useEvaluation();

  const submitReasonId = useId();
  const selectedFile = files.find((f) => f.id === selectedFileId) || null;
  const selectedValidation = selectedFile ? validationResults[selectedFile.id] : null;
  const hasValidFiles = validationSummary.validCount > 0;
  const validFiles = files.filter((f) => validationResults[f.id]?.isValidForSubmit);
  const excludedFiles = files.filter((f) => !validationResults[f.id]?.isValidForSubmit);

  const disabledReason =
    files.length === 0
      ? "Upload or paste at least one supported evidence artifact to continue."
      : !hasValidFiles
      ? "All staged files failed local checks or are unsupported. Add a valid artifact first."
      : "";

  return (
    <div className="space-y-4 pb-24">
      <Stepper
        currentStep={flowStep}
        hasValidFiles={hasValidFiles}
        hasResult={Boolean(currentResult)}
        onSelectStep={setFlowStep}
      />

      {flowStep === "submit" && (
        <>
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 className="text-xl font-semibold tracking-tight" style={{ color: "var(--text-primary)" }}>
                Submit Raw Operational Evidence
              </h1>
              <p className="text-sm mt-0.5" style={{ color: "var(--text-secondary)" }}>
                Provide raw metrics, logs, traces, or config changes. PulseOps discovers what happened from your evidence.
              </p>
            </div>
            <DemoBadge label="Sprint 1 · Mock evaluation backend" />
          </div>

          <EvidenceUploader
            onAddFiles={addFiles}
            onAddPastedText={addPastedText}
            validating={validating}
          />

          <ValidationReport
            files={files}
            validationResults={validationResults}
            summary={validationSummary}
          />

          {/* Side-by-side manifest + truncated preview split pane */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
            <div className="xl:col-span-7">
              <EvidenceFileList
                files={files}
                validationResults={validationResults}
                selectedFileId={selectedFileId}
                onSelectFile={selectFile}
                onRemoveFile={removeFile}
              />
            </div>
            <div className="xl:col-span-5">
              <EvidencePreview
                file={selectedFile}
                validation={selectedValidation}
                validating={validating}
              />
            </div>
          </div>

          {/* Pre-seeded demo history access without replacing upload-first flow */}
          {historyRuns.length > 0 && (
            <details className="card">
              <summary
                className="card-header cursor-pointer list-none flex flex-wrap items-center justify-between gap-2 text-sm font-semibold"
                style={{ color: "var(--text-primary)" }}
              >
                <span className="inline-flex items-center gap-2">
                  <History className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
                  Pre-seeded Demonstration Evaluations ({historyRuns.length})
                </span>
                <DemoBadge compact />
              </summary>
              <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                {historyRuns.map((run) => (
                  <div
                    key={run.id}
                    className="px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-sm"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="code-inline font-semibold" style={{ color: "var(--text-primary)" }}>
                          {run.id}
                        </span>
                        <StatusPill
                          tone={run.status === "halted" ? "error" : "info"}
                          label={run.severity}
                        />
                        <span className="text-[12px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                          {formatBst(run.createdAt)}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate" style={{ color: "var(--text-secondary)" }}>
                        {run.title}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => openResultRun(run.id)}
                      className="btn-secondary focus-ring px-3 py-1.5 text-[13px]"
                    >
                      Inspect mock results
                    </button>
                  </div>
                ))}
              </div>
            </details>
          )}

          {/* Sticky bottom action bar */}
          <div
            className="sticky bottom-3 z-20 rounded-xl border px-4 py-3 flex flex-wrap items-center justify-between gap-3 shadow-lg backdrop-blur-md"
            style={{
              backgroundColor: "var(--surface)",
              borderColor: "var(--border)",
            }}
          >
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={files.length === 0 || validating}
                onClick={clearFiles}
                className="btn-secondary focus-ring inline-flex items-center gap-1.5 px-3 py-2 text-sm disabled:opacity-40"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                Clear all
              </button>
              <span
                id={submitReasonId}
                className="text-[13px]"
                style={{ color: hasValidFiles ? "var(--text-secondary)" : "var(--status-warning)" }}
              >
                {hasValidFiles
                  ? `${validationSummary.validCount} valid artifact(s) ready for review.`
                  : disabledReason}
              </span>
            </div>

            <button
              type="button"
              disabled={!hasValidFiles || validating}
              aria-describedby={!hasValidFiles ? submitReasonId : undefined}
              onClick={() => setFlowStep("review")}
              className="btn-primary focus-ring inline-flex items-center gap-2 px-4 py-2 text-sm disabled:opacity-45"
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              Review and evaluate
            </button>
          </div>
        </>
      )}

      {flowStep === "review" && (
        <section className="card p-5 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h1 className="text-xl font-semibold" style={{ color: "var(--text-primary)" }}>
                Review Staged Evidence Before Evaluation
              </h1>
              <p className="text-sm mt-0.5" style={{ color: "var(--text-secondary)" }}>
                {LOCAL_VALIDATION_DISCLAIMER}
              </p>
            </div>
            <DemoBadge label="Mock evaluation mode" />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div
              className="rounded-lg border p-4 space-y-2.5"
              style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
            >
              <div className="flex items-center gap-2 text-sm font-semibold" style={{ color: "var(--status-success)" }}>
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                Included in evaluation ({validFiles.length})
              </div>
              <ul className="space-y-1.5 text-sm">
                {validFiles.map((f) => (
                  <li key={f.id} className="flex items-center justify-between gap-2">
                    <span className="code-inline truncate" style={{ color: "var(--text-primary)" }}>
                      {f.name}
                    </span>
                    <span className="text-[12px] tabular-nums shrink-0" style={{ color: "var(--text-secondary)" }}>
                      {formatBytes(f.sizeBytes)} · {validationResults[f.id]?.status}
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            <div
              className="rounded-lg border p-4 space-y-2.5"
              style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
            >
              <div className="flex items-center gap-2 text-sm font-semibold" style={{ color: "var(--text-secondary)" }}>
                <XCircle className="h-4 w-4" aria-hidden="true" />
                Excluded locally ({excludedFiles.length})
              </div>
              {excludedFiles.length === 0 ? (
                <p className="text-[13px]" style={{ color: "var(--text-muted)" }}>
                  No excluded files. All staged artifacts passed local syntax checks.
                </p>
              ) : (
                <ul className="space-y-1.5 text-sm">
                  {excludedFiles.map((f) => (
                    <li key={f.id} className="flex items-center justify-between gap-2">
                      <span className="code-inline truncate" style={{ color: "var(--text-secondary)" }}>
                        {f.name}
                      </span>
                      <span className="text-[12px] shrink-0" style={{ color: "var(--status-error)" }}>
                        {validationResults[f.id]?.status}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
              Sprint 1 mock evaluation outcome profile
            </legend>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {profiles.map((p) => {
                const selected = mockProfile === p.key;
                return (
                  <label
                    key={p.key}
                    className="rounded-lg border p-3 cursor-pointer flex items-start gap-2.5 transition-colors"
                    style={{
                      backgroundColor: selected ? "var(--surface-raised)" : "var(--surface-inset)",
                      borderColor: selected ? "var(--accent-border)" : "var(--border)",
                    }}
                  >
                    <input
                      type="radio"
                      name="mockProfile"
                      value={p.key}
                      checked={selected}
                      onChange={() => setMockProfile(p.key)}
                      className="mt-1 accent-[#2DD4BF]"
                    />
                    <div className="space-y-1">
                      <div className="text-[13px] font-semibold" style={{ color: "var(--text-primary)" }}>
                        {p.label}
                      </div>
                      <div className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
                        {p.description}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t" style={{ borderColor: "var(--border)" }}>
            <button
              type="button"
              onClick={() => setFlowStep("submit")}
              className="btn-secondary focus-ring inline-flex items-center gap-1.5 px-3.5 py-2 text-sm"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              Back to evidence
            </button>
            <button
              type="button"
              disabled={!hasValidFiles}
              onClick={() => startEvaluation()}
              className="btn-primary focus-ring inline-flex items-center gap-2 px-4 py-2 text-sm disabled:opacity-45"
            >
              <Play className="h-4 w-4" aria-hidden="true" />
              Evaluate evidence
            </button>
          </div>
        </section>
      )}

      {flowStep === "evaluating" && (
        <section className="card p-6 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-lg font-semibold" style={{ color: "var(--text-primary)" }}>
              Mock evaluation running
            </h1>
            <DemoBadge label="Mock evaluation — not processed by the PulseOps backend" />
          </div>
          <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
            8-stage pipeline view attaches here in Phase 4.
          </p>
        </section>
      )}
    </div>
  );
}

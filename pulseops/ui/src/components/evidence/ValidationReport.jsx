import React from "react";
import { AlertTriangle, CheckCircle2, Info, XCircle } from "lucide-react";
import { LOCAL_VALIDATION_DISCLAIMER } from "../../contracts/evaluationContracts.js";

/**
 * Summarizes lightweight client-side syntax and file checks without claiming
 * backend schema compatibility or inventing record counts.
 */
export default function ValidationReport({ files = [], validationResults = {}, summary }) {
  if (files.length === 0) return null;

  const issues = [];
  for (const file of files) {
    const res = validationResults[file.id];
    if (!res) continue;
    for (const err of res.errors || []) {
      issues.push({ id: `${file.id}-err-${issues.length}`, name: file.name, level: "error", text: err });
    }
    for (const warn of res.warnings || []) {
      issues.push({ id: `${file.id}-warn-${issues.length}`, name: file.name, level: "warning", text: warn });
    }
  }

  return (
    <section
      aria-label="Local validation summary"
      className="card p-4 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Info className="h-4 w-4 shrink-0" style={{ color: "var(--accent)" }} aria-hidden="true" />
          <h2 className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
            Local Validation Report (Client-Side Only)
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[12px] tabular-nums">
          <span className="badge ok">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            {summary.validCount} ready
          </span>
          {summary.warningCount > 0 && (
            <span className="badge hold">
              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
              {summary.warningCount} warning
            </span>
          )}
          {summary.invalidCount > 0 && (
            <span className="badge refused">
              <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
              {summary.invalidCount} invalid
            </span>
          )}
          {summary.unsupportedCount > 0 && (
            <span className="badge degraded">
              {summary.unsupportedCount} unsupported
            </span>
          )}
        </div>
      </div>

      <p
        className="rounded-lg border px-3 py-2 text-[12.5px]"
        style={{
          backgroundColor: "var(--surface-inset)",
          borderColor: "var(--border-subtle)",
          color: "var(--text-secondary)",
        }}
      >
        {summary.disclaimer || LOCAL_VALIDATION_DISCLAIMER}
      </p>

      <div aria-live="polite">
        {issues.length > 0 && (
          <ul className="space-y-1.5">
            {issues.map((issue) => (
              <li
                key={issue.id}
                className="rounded-lg border px-3 py-2 text-[13px] flex items-start gap-2"
                style={
                  issue.level === "error"
                    ? {
                        backgroundColor: "var(--status-error-bg)",
                        borderColor: "var(--status-error-border)",
                        color: "var(--status-error)",
                      }
                    : {
                        backgroundColor: "var(--status-warning-bg)",
                        borderColor: "var(--status-warning-border)",
                        color: "var(--status-warning)",
                      }
                }
              >
                {issue.level === "error" ? (
                  <XCircle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                )}
                <div>
                  <span className="code-inline font-semibold mr-2">{issue.name}</span>
                  <span style={{ color: "var(--text-primary)" }}>{issue.text}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

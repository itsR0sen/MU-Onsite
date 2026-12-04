import React from "react";
import { Archive, FileCode2, FileWarning, Scissors } from "lucide-react";
import { FILE_STATUSES } from "../../contracts/evaluationContracts.js";
import EmptyState from "../layout/EmptyState.jsx";
import StatusPill from "../layout/StatusPill.jsx";
import { formatBytes } from "./FormatDetector.jsx";

/**
 * Line-numbered async preview pane with safe truncation for large text files,
 * archive-only notice for ZIPs, and skeleton loading state during Processing.
 */
export default function EvidencePreview({ file, validation, validating }) {
  if (!file) {
    return (
      <EmptyState
        icon={FileCode2}
        title="Select an artifact to inspect"
        description="Choose any staged file in the manifest to view local detection details and truncated raw content."
      />
    );
  }

  const status = validation?.status || file.status || FILE_STATUSES.PROCESSING;
  const isLoading = validating && status === FILE_STATUSES.PROCESSING;

  return (
    <section
      aria-label={`Preview of ${file.name}`}
      className="card flex flex-col h-full min-h-[340px]"
    >
      <header className="card-header flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3
              className="code-inline text-sm font-semibold truncate"
              style={{ color: "var(--text-primary)" }}
              title={file.name}
            >
              {file.name}
            </h3>
            <span className="text-[12px] tabular-nums" style={{ color: "var(--text-secondary)" }}>
              {formatBytes(file.sizeBytes)}
            </span>
          </div>
          <p className="text-[12px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
            {validation?.note || "Local inspection in progress"}
          </p>
        </div>

        <StatusPill
          tone={
            status === FILE_STATUSES.PARSED_LOCALLY
              ? "success"
              : status === FILE_STATUSES.READY
              ? "info"
              : status === FILE_STATUSES.WARNING
              ? "warning"
              : status === FILE_STATUSES.INVALID
              ? "error"
              : "neutral"
          }
          label={status}
        />
      </header>

      <div className="p-4 flex-1 flex flex-col gap-3">
        {isLoading ? (
          <div className="space-y-2.5 animate-pulse" aria-label="Loading file preview">
            <div className="h-4 w-3/4 rounded" style={{ backgroundColor: "var(--surface-raised)" }} />
            <div className="h-4 w-full rounded" style={{ backgroundColor: "var(--surface-raised)" }} />
            <div className="h-4 w-5/6 rounded" style={{ backgroundColor: "var(--surface-raised)" }} />
            <div className="h-4 w-2/3 rounded" style={{ backgroundColor: "var(--surface-raised)" }} />
          </div>
        ) : validation?.isArchiveOnly ? (
          <div
            className="rounded-lg border p-4 flex items-start gap-3"
            style={{
              backgroundColor: "var(--surface-inset)",
              borderColor: "var(--border)",
            }}
          >
            <Archive className="h-5 w-5 shrink-0 mt-0.5" style={{ color: "var(--accent)" }} aria-hidden="true" />
            <div className="space-y-1 text-sm">
              <div className="font-semibold" style={{ color: "var(--text-primary)" }}>
                ZIP archive metadata only
              </div>
              <p style={{ color: "var(--text-secondary)" }}>
                Filename: <span className="code-inline">{file.name}</span> · Size:{" "}
                <span className="tabular-nums">{formatBytes(file.sizeBytes)}</span>
              </p>
              <p className="text-[13px]" style={{ color: "var(--text-muted)" }}>
                ZIP archive contents are not unpacked or parsed in the browser during Sprint 1.
              </p>
            </div>
          </div>
        ) : status === FILE_STATUSES.UNSUPPORTED ? (
          <div
            className="rounded-lg border p-4 flex items-start gap-3"
            style={{
              backgroundColor: "var(--status-error-bg)",
              borderColor: "var(--status-error-border)",
            }}
          >
            <FileWarning
              className="h-5 w-5 shrink-0 mt-0.5"
              style={{ color: "var(--status-error)" }}
              aria-hidden="true"
            />
            <div className="space-y-1 text-sm">
              <div className="font-semibold" style={{ color: "var(--status-error)" }}>
                Unsupported file format
              </div>
              <p style={{ color: "var(--text-primary)" }}>
                {(validation?.errors || []).join(" ") ||
                  "Remove this file or provide .json, .jsonl, .yaml, .yml, .csv, .txt, or .zip."}
              </p>
            </div>
          </div>
        ) : (
          <>
            {validation?.previewTruncated && (
              <div
                className="rounded-lg border px-3 py-2 text-[12.5px] flex items-center gap-2"
                style={{
                  backgroundColor: "var(--status-warning-bg)",
                  borderColor: "var(--status-warning-border)",
                  color: "var(--status-warning)",
                }}
              >
                <Scissors className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>
                  Preview truncated to the first {validation.previewLineCount} lines to keep the browser responsive.
                </span>
              </div>
            )}

            {validation?.previewText ? (
              <div
                className="rounded-lg border overflow-auto max-h-[380px] flex-1"
                style={{
                  backgroundColor: "var(--surface-inset)",
                  borderColor: "var(--border)",
                }}
              >
                <pre className="code-block p-3" style={{ color: "var(--text-primary)" }}>
                  {validation.previewText.split("\n").map((line, i) => (
                    <div key={i} className="flex gap-3">
                      <span
                        aria-hidden="true"
                        className="select-none w-8 text-right shrink-0 tabular-nums"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {i + 1}
                      </span>
                      <span className="whitespace-pre-wrap break-all">{line || " "}</span>
                    </div>
                  ))}
                </pre>
              </div>
            ) : (
              <EmptyState
                icon={FileWarning}
                title="No text preview available"
                description="File is empty (0 bytes) or contains no inspectable characters."
              />
            )}
          </>
        )}
      </div>
    </section>
  );
}

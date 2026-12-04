import React from "react";
import { Eye, FileUp, Trash2 } from "lucide-react";
import { FILE_STATUSES } from "../../contracts/evaluationContracts.js";
import StatusPill from "../layout/StatusPill.jsx";
import EmptyState from "../layout/EmptyState.jsx";
import FormatDetector, { formatBytes } from "./FormatDetector.jsx";

function mapStatusTone(status) {
  switch (status) {
    case FILE_STATUSES.PARSED_LOCALLY:
      return "success";
    case FILE_STATUSES.READY:
      return "info";
    case FILE_STATUSES.PROCESSING:
      return "running";
    case FILE_STATUSES.WARNING:
      return "warning";
    case FILE_STATUSES.INVALID:
      return "error";
    case FILE_STATUSES.UNSUPPORTED:
      return "neutral";
    default:
      return "neutral";
  }
}

/**
 * Evidence file manifest table with columns:
 * Filename, Type, Size, Detection Status, Preview, and Remove.
 */
export default function EvidenceFileList({
  files = [],
  validationResults = {},
  selectedFileId,
  onSelectFile,
  onRemoveFile,
}) {
  if (files.length === 0) {
    return (
      <EmptyState
        icon={FileUp}
        title="No evidence files staged yet"
        description="Drop files above or paste JSON, JSONL, YAML, CSV, or raw logs to begin local inspection."
      />
    );
  }

  return (
    <div
      tabIndex={0}
      role="region"
      aria-label="Staged evidence files"
      className="card overflow-x-auto focus-ring"
    >
      <table className="w-full text-left text-sm border-collapse">
        <caption className="visually-hidden">
          Staged evidence files with format, byte size, local detection status, preview, and remove controls
        </caption>
        <thead
          className="text-[12px] uppercase tracking-wider"
          style={{
            backgroundColor: "var(--surface-raised)",
            color: "var(--text-secondary)",
            borderBottom: "1px solid var(--border)",
          }}
        >
          <tr>
            <th scope="col" className="px-3.5 py-2.5 font-semibold">
              Filename
            </th>
            <th scope="col" className="px-3 py-2.5 font-semibold hidden sm:table-cell">
              Type
            </th>
            <th scope="col" className="px-3 py-2.5 font-semibold text-right">
              Size
            </th>
            <th scope="col" className="px-3 py-2.5 font-semibold">
              Detection Status
            </th>
            <th scope="col" className="px-3 py-2.5 font-semibold text-right">
              Preview
            </th>
            <th scope="col" className="px-3 py-2.5 font-semibold text-right">
              Remove
            </th>
          </tr>
        </thead>
        <tbody className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
          {files.map((file) => {
            const res = validationResults[file.id];
            const status = res?.status || file.status || FILE_STATUSES.PROCESSING;
            const format = res?.detectedFormat || file.detectedFormat || "unknown";
            const active = file.id === selectedFileId;

            return (
              <tr
                key={file.id}
                style={{
                  backgroundColor: active ? "var(--surface-raised)" : "transparent",
                }}
              >
                <td className="px-3.5 py-2.5 max-w-[220px]">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="code-inline font-medium truncate"
                      style={{ color: "var(--text-primary)" }}
                      title={file.name}
                    >
                      {file.name}
                    </span>
                    {file.source === "paste" && (
                      <span
                        className="rounded px-1.5 py-0.5 text-[11px] font-medium shrink-0"
                        style={{
                          backgroundColor: "var(--indigo-soft)",
                          color: "var(--text-primary)",
                        }}
                      >
                        Pasted
                      </span>
                    )}
                  </div>
                </td>
                <td className="px-3 py-2.5 hidden sm:table-cell">
                  <FormatDetector format={format} extension={file.extension} />
                </td>
                <td
                  className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {formatBytes(file.sizeBytes)}
                </td>
                <td className="px-3 py-2.5 whitespace-nowrap">
                  <StatusPill tone={mapStatusTone(status)} label={status} />
                </td>
                <td className="px-3 py-2.5 text-right whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => onSelectFile(file.id)}
                    aria-label={`Preview ${file.name}`}
                    aria-pressed={active}
                    className="focus-ring inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[12px] font-semibold transition-colors"
                    style={
                      active
                        ? {
                            backgroundColor: "var(--accent-soft)",
                            borderColor: "var(--accent-border)",
                            color: "var(--accent)",
                          }
                        : {
                            backgroundColor: "var(--surface-raised)",
                            borderColor: "var(--border)",
                            color: "var(--text-primary)",
                          }
                    }
                  >
                    <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{active ? "Viewing" : "Inspect"}</span>
                  </button>
                </td>
                <td className="px-3 py-2.5 text-right whitespace-nowrap">
                  <button
                    type="button"
                    onClick={() => onRemoveFile(file.id)}
                    aria-label={`Remove ${file.name}`}
                    className="focus-ring inline-flex items-center justify-center rounded-md border p-1.5 transition-colors hover:opacity-90"
                    style={{
                      backgroundColor: "var(--surface-raised)",
                      borderColor: "var(--border)",
                      color: "var(--status-error)",
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

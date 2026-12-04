import React, { useId, useRef, useState } from "react";
import { ClipboardPaste, FilePlus2, UploadCloud } from "lucide-react";
import { SUPPORTED_EXTENSIONS } from "../../contracts/evaluationContracts.js";

/**
 * Dual-mode evidence intake surface:
 * - Files tab: keyboard-accessible drag-and-drop zone + multi-file browser picker
 * - Paste tab: structured text intake that stages a virtual EvidenceFile
 */
export default function EvidenceUploader({ onAddFiles, onAddPastedText, validating }) {
  const [intakeTab, setIntakeTab] = useState("files");
  const [dragging, setDragging] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteLabel, setPasteLabel] = useState("");
  const fileInputRef = useRef(null);
  const baseId = useId();

  const filesTabId = `${baseId}-tab-files`;
  const pasteTabId = `${baseId}-tab-paste`;
  const filesPanelId = `${baseId}-panel-files`;
  const pastePanelId = `${baseId}-panel-paste`;
  const pasteTextareaId = `${baseId}-paste-input`;
  const pasteLabelId = `${baseId}-paste-label`;

  const handleDrop = async (e) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    if (e.dataTransfer?.files?.length) {
      await onAddFiles(e.dataTransfer.files);
    }
  };

  const handleBrowseChange = async (e) => {
    if (e.target.files?.length) {
      await onAddFiles(e.target.files);
      e.target.value = "";
    }
  };

  const handleDropzoneKeyDown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fileInputRef.current?.click();
    }
  };

  const handlePasteSubmit = async (e) => {
    e.preventDefault();
    if (!pasteText.trim()) return;
    await onAddPastedText(pasteText, pasteLabel);
    setPasteText("");
    setPasteLabel("");
  };

  const handleIntakeKeyDown = (e) => {
    const order = ["files", "paste"];
    const idx = order.indexOf(intakeTab);
    let next = null;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      next = order[(idx + 1) % order.length];
    } else if (e.key === "Home") {
      next = order[0];
    } else if (e.key === "End") {
      next = order[order.length - 1];
    }
    if (!next) return;
    e.preventDefault();
    setIntakeTab(next);
    document.getElementById(next === "files" ? filesTabId : pasteTabId)?.focus();
  };

  return (
    <section className="card">
      <header className="card-header flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
            Evidence Intake
          </h2>
          <p className="text-[12.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
            Supported locally: {SUPPORTED_EXTENSIONS.join("  ")}
          </p>
        </div>

        {/* Single-row accessible tablist: Files | Paste */}
        <div
          role="tablist"
          aria-label="Evidence intake method"
          onKeyDown={handleIntakeKeyDown}
          className="tablist-row rounded-lg border p-1"
          style={{
            backgroundColor: "var(--surface)",
            borderColor: "var(--border)",
          }}
        >
          <button
            id={filesTabId}
            type="button"
            role="tab"
            tabIndex={intakeTab === "files" ? 0 : -1}
            aria-selected={intakeTab === "files"}
            onClick={() => setIntakeTab("files")}
            className="focus-ring inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors"
            style={{
              color: intakeTab === "files" ? "var(--text-primary)" : "var(--text-secondary)",
              backgroundColor: intakeTab === "files" ? "var(--surface-raised)" : "transparent",
            }}
          >
            <UploadCloud className="h-4 w-4" aria-hidden="true" />
            <span>Files</span>
          </button>
          <button
            id={pasteTabId}
            type="button"
            role="tab"
            tabIndex={intakeTab === "paste" ? 0 : -1}
            aria-selected={intakeTab === "paste"}
            onClick={() => setIntakeTab("paste")}
            className="focus-ring inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors"
            style={{
              color: intakeTab === "paste" ? "var(--text-primary)" : "var(--text-secondary)",
              backgroundColor: intakeTab === "paste" ? "var(--surface-raised)" : "transparent",
            }}
          >
            <ClipboardPaste className="h-4 w-4" aria-hidden="true" />
            <span>Paste</span>
          </button>
        </div>
      </header>

      <div className="p-4">
        <div
          id={filesPanelId}
          role="tabpanel"
          aria-labelledby={filesTabId}
          hidden={intakeTab !== "files"}
        >
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept={SUPPORTED_EXTENSIONS.join(",")}
            onChange={handleBrowseChange}
            className="sr-only"
            aria-label="Choose evidence files to upload"
          />

          <div
            role="button"
            tabIndex={0}
            aria-label="Drop operational evidence files here or press Enter to browse"
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={handleDropzoneKeyDown}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className="focus-ring rounded-xl border-2 border-dashed px-6 py-9 text-center cursor-pointer transition-colors"
            style={{
              backgroundColor: dragging ? "var(--accent-soft)" : "var(--surface-inset)",
              borderColor: dragging ? "var(--accent)" : "var(--border)",
              boxShadow: dragging ? "0 0 0 3px rgba(45, 212, 191, 0.16)" : "none",
            }}
          >
            <div className="mx-auto flex flex-col items-center gap-2.5 max-w-lg">
              <span
                className="h-11 w-11 rounded-full border flex items-center justify-center"
                style={{
                  backgroundColor: "var(--surface-raised)",
                  borderColor: dragging ? "var(--accent)" : "var(--border)",
                  color: "var(--accent)",
                }}
              >
                <FilePlus2 className="h-5 w-5" aria-hidden="true" />
              </span>
              <div className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                {dragging
                  ? "Release files to inspect locally"
                  : "Drop raw metrics, logs, traces, or change events here"}
              </div>
              <p className="text-[13px]" style={{ color: "var(--text-secondary)" }}>
                Multi-file selection supported. Press Enter or click to browse files on disk.
              </p>
              <span className="btn-secondary inline-flex items-center gap-1.5 px-3.5 py-1.5 text-[13px] mt-1">
                {validating ? "Inspecting locally..." : "Browse files"}
              </span>
            </div>
          </div>
        </div>

        <div
          id={pastePanelId}
          role="tabpanel"
          aria-labelledby={pasteTabId}
          hidden={intakeTab !== "paste"}
        >
          <form onSubmit={handlePasteSubmit} className="space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label
                  htmlFor={pasteLabelId}
                  className="block text-[13px] font-medium mb-1"
                  style={{ color: "var(--text-secondary)" }}
                >
                  Artifact filename (optional)
                </label>
                <input
                  id={pasteLabelId}
                  type="text"
                  value={pasteLabel}
                  onChange={(e) => setPasteLabel(e.target.value)}
                  placeholder="e.g. gateway-503-sample.json or envoy-logs.jsonl"
                  className="focus-ring w-full rounded-lg border px-3 py-2 text-sm code-inline"
                  style={{
                    backgroundColor: "var(--surface-inset)",
                    borderColor: "var(--border)",
                    color: "var(--text-primary)",
                  }}
                />
              </div>
              <div className="flex items-end justify-end">
                <button
                  type="submit"
                  disabled={!pasteText.trim() || validating}
                  className="btn-primary focus-ring w-full sm:w-auto px-4 py-2 text-sm disabled:opacity-45"
                >
                  Add pasted evidence
                </button>
              </div>
            </div>

            <div>
              <label
                htmlFor={pasteTextareaId}
                className="block text-[13px] font-medium mb-1"
                style={{ color: "var(--text-secondary)" }}
              >
                Raw JSON, JSONL, YAML, CSV, or log lines
              </label>
              <textarea
                id={pasteTextareaId}
                rows={7}
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                placeholder='{"timestamp":"2026-12-04T19:41:12Z","response_code":503,"response_flags":"UO"}'
                className="focus-ring w-full rounded-lg border p-3 code-block resize-y"
                style={{
                  backgroundColor: "var(--surface-inset)",
                  borderColor: "var(--border)",
                  color: "var(--text-primary)",
                }}
              />
            </div>
          </form>
        </div>
      </div>
    </section>
  );
}

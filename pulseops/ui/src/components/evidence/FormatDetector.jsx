import React from "react";
import { Archive, FileCode2, FileSpreadsheet, FileText, FileWarning } from "lucide-react";

const FORMAT_META = {
  json: { label: "JSON", Icon: FileCode2, tone: "info" },
  jsonl: { label: "JSONL", Icon: FileCode2, tone: "info" },
  "jsonl-in-json": { label: "JSONL (.json)", Icon: FileWarning, tone: "warning" },
  yaml: { label: "YAML", Icon: FileCode2, tone: "info" },
  csv: { label: "CSV", Icon: FileSpreadsheet, tone: "info" },
  text: { label: "Text", Icon: FileText, tone: "neutral" },
  zip: { label: "ZIP Archive", Icon: Archive, tone: "neutral" },
  unsupported: { label: "Unsupported", Icon: FileWarning, tone: "error" },
  unknown: { label: "Unknown", Icon: FileWarning, tone: "neutral" },
};

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function getFormatMeta(format = "unknown") {
  return FORMAT_META[format] || FORMAT_META.unknown;
}

/**
 * Pure format badge displaying the locally detected artifact format and extension.
 */
export default function FormatDetector({ format = "unknown", extension = "" }) {
  const meta = getFormatMeta(format);
  const Icon = meta.Icon;

  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[12px] font-medium"
      style={{
        backgroundColor: "var(--surface-raised)",
        borderColor: "var(--border)",
        color: "var(--text-primary)",
      }}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} aria-hidden="true" />
      <span>{meta.label}</span>
      {extension && (
        <span className="code-inline text-[11px]" style={{ color: "var(--text-muted)" }}>
          {extension}
        </span>
      )}
    </span>
  );
}

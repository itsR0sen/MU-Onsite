import React from "react";
import { FlaskConical } from "lucide-react";

/**
 * Distinct violet-amber dashed marker indicating synthetic demonstration data
 * so mock evaluation output is never mistaken for live PulseOps backend results.
 */
export default function DemoBadge({ label = "Demo data", compact = false, title }) {
  return (
    <span
      title={title || "Synthetic demonstration data (Sprint 1 mock evaluation service)"}
      className={`inline-flex items-center gap-1.5 rounded-full font-semibold tracking-tight ${
        compact ? "px-2 py-0.5 text-[11px]" : "px-2.5 py-0.5 text-[12px]"
      }`}
      style={{
        color: "var(--mock-text)",
        backgroundColor: "var(--mock-bg)",
        border: "1px dashed var(--mock-border)",
      }}
    >
      <FlaskConical className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

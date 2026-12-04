import React from "react";
import { CheckCircle2, Clock, Loader2, SkipForward, XCircle } from "lucide-react";
import StatusPill from "../layout/StatusPill.jsx";

const STAGE_STYLE = {
  pending: {
    tone: "pending",
    label: "Pending",
    Icon: Clock,
    border: "var(--border)",
    bg: "var(--surface-inset)",
  },
  running: {
    tone: "running",
    label: "Running",
    Icon: Loader2,
    border: "var(--accent)",
    bg: "var(--accent-soft)",
  },
  done: {
    tone: "success",
    label: "Done",
    Icon: CheckCircle2,
    border: "var(--status-success-border)",
    bg: "var(--surface-raised)",
  },
  failed: {
    tone: "error",
    label: "Failed",
    Icon: XCircle,
    border: "var(--status-error-border)",
    bg: "var(--status-error-bg)",
  },
  skipped: {
    tone: "neutral",
    label: "Skipped",
    Icon: SkipForward,
    border: "var(--status-warning-border)",
    bg: "var(--surface-inset)",
  },
};

/**
 * Single lifecycle node for the 8-stage evaluation pipeline.
 */
export default function PipelineStage({ stage, index }) {
  const cfg = STAGE_STYLE[stage.status] || STAGE_STYLE.pending;
  const Icon = cfg.Icon;
  const isRunning = stage.status === "running";

  return (
    <li
      className={`rounded-xl border p-3.5 flex flex-col justify-between gap-2.5 transition-colors ${
        isRunning ? "motion-safe:animate-pulse" : ""
      }`}
      style={{
        backgroundColor: cfg.bg,
        borderColor: cfg.border,
      }}
    >
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span
            className="text-[11px] font-semibold uppercase tracking-wider tabular-nums"
            style={{ color: "var(--text-muted)" }}
          >
            Stage {index + 1}
          </span>
          <StatusPill tone={cfg.tone} label={cfg.label} icon={Icon} />
        </div>

        <div className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
          {stage.label}
        </div>
        <p className="text-[12.5px] leading-snug" style={{ color: "var(--text-secondary)" }}>
          {stage.description}
        </p>
      </div>

      <div
        className="pt-2 border-t flex flex-col gap-1 text-[12px]"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        {stage.detail && (
          <span
            className="leading-snug"
            style={{
              color:
                stage.status === "failed"
                  ? "var(--status-error)"
                  : stage.status === "skipped"
                  ? "var(--status-warning)"
                  : "var(--text-secondary)",
            }}
          >
            {stage.detail}
          </span>
        )}
        <span className="tabular-nums font-medium" style={{ color: "var(--text-muted)" }}>
          {stage.durationMs !== null && stage.durationMs !== undefined
            ? `${stage.durationMs} ms`
            : stage.status === "running"
            ? "In progress"
            : "Waiting"}
        </span>
      </div>
    </li>
  );
}

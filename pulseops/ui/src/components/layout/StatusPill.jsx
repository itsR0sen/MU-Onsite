import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Info,
  Loader2,
  MinusCircle,
  XCircle,
} from "lucide-react";

const TONE_MAP = {
  success: {
    color: "var(--status-success)",
    bg: "var(--status-success-bg)",
    border: "var(--status-success-border)",
    Icon: CheckCircle2,
  },
  warning: {
    color: "var(--status-warning)",
    bg: "var(--status-warning-bg)",
    border: "var(--status-warning-border)",
    Icon: AlertTriangle,
  },
  error: {
    color: "var(--status-error)",
    bg: "var(--status-error-bg)",
    border: "var(--status-error-border)",
    Icon: XCircle,
  },
  info: {
    color: "var(--status-info)",
    bg: "var(--status-info-bg)",
    border: "var(--status-info-border)",
    Icon: Info,
  },
  running: {
    color: "var(--accent)",
    bg: "var(--accent-soft)",
    border: "var(--accent-border)",
    Icon: Loader2,
    spin: true,
  },
  pending: {
    color: "var(--status-neutral)",
    bg: "var(--status-neutral-bg)",
    border: "var(--status-neutral-border)",
    Icon: Clock,
  },
  neutral: {
    color: "var(--status-neutral)",
    bg: "var(--status-neutral-bg)",
    border: "var(--status-neutral-border)",
    Icon: MinusCircle,
  },
  mock: {
    color: "var(--mock-text)",
    bg: "var(--mock-bg)",
    border: "var(--mock-border)",
    Icon: Info,
    dashed: true,
  },
};

/**
 * Accessible status pill pairing color, border, icon, and text label
 * so status is never communicated by color alone.
 */
export default function StatusPill({ tone = "neutral", label, icon: CustomIcon, className = "" }) {
  const cfg = TONE_MAP[tone] || TONE_MAP.neutral;
  const Icon = CustomIcon || cfg.Icon;

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[12px] font-semibold leading-tight tabular-nums ${className}`}
      style={{
        color: cfg.color,
        backgroundColor: cfg.bg,
        border: `1px ${cfg.dashed ? "dashed" : "solid"} ${cfg.border}`,
      }}
    >
      <Icon
        className={`h-3.5 w-3.5 shrink-0 ${cfg.spin ? "animate-spin" : ""}`}
        aria-hidden="true"
      />
      <span>{label}</span>
    </span>
  );
}

import React, { useState } from "react";
import {
  AlertOctagon,
  FileSearch,
  HeartPulse,
  Layers,
  Moon,
  Power,
  Server,
  ShieldAlert,
  Sun,
  Terminal,
} from "lucide-react";
import DemoBadge from "./layout/DemoBadge.jsx";

const ROLES = ["SRE", "Platform Engineer", "Service Owner", "Manager"];

const NAV_ITEMS = [
  { id: "evaluation", label: "Evidence Evaluation", icon: FileSearch },
  { id: "trajectory", label: "Agent Trajectory", icon: Terminal },
  { id: "health", label: "Platform Telemetry", icon: HeartPulse },
  { id: "services", label: "Service Catalog", icon: Layers },
];

/**
 * Persistent top command bar: navigation across Evidence Evaluation and retained
 * platform views, readiness status, demo data indicator, role context, and L0 kill switch.
 */
export default function TopCommandBar({
  readyz,
  activeTab,
  onTabChange,
  role,
  onRoleChange,
  onToggleKillSwitch,
  showDemoBadge,
  theme,
  onToggleTheme,
}) {
  const [confirmKill, setConfirmKill] = useState(false);

  const mode = readyz?.mode || "PREVIEW";
  const killActive = Boolean(readyz?.killSwitch);

  const modeStyle =
    mode === "LIVE"
      ? {
          color: "var(--status-success)",
          bg: "var(--status-success-bg)",
          border: "var(--status-success-border)",
          label: "LIVE",
        }
      : mode === "DEGRADED"
      ? {
          color: "var(--status-warning)",
          bg: "var(--status-warning-bg)",
          border: "var(--status-warning-border)",
          label: "DEGRADED · Rules fallback",
        }
      : mode === "READ-ONLY"
      ? {
          color: "var(--status-error)",
          bg: "var(--status-error-bg)",
          border: "var(--status-error-border)",
          label: "READ-ONLY · Store offline",
        }
      : {
          color: "var(--status-info)",
          bg: "var(--status-info-bg)",
          border: "var(--status-info-border)",
          label: "PREVIEW",
        };

  return (
    <header
      className="sticky top-0 z-30 border-b backdrop-blur-sm"
      style={{
        backgroundColor: "var(--surface)",
        borderColor: "var(--border)",
      }}
    >
      <div className="mx-auto max-w-[1560px] px-4 sm:px-5 py-2.5 flex flex-wrap items-center justify-between gap-3">
        {/* Identity, Readiness & Persistent Demo Marker */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <span
              className="h-8 w-8 rounded-lg flex items-center justify-center border"
              style={{
                backgroundColor: "var(--accent-soft)",
                borderColor: "var(--accent-border)",
                color: "var(--accent)",
              }}
            >
              <ShieldAlert className="h-4 w-4" aria-hidden="true" />
            </span>
            <div>
              <div
                className="font-semibold tracking-tight text-[15px] leading-none"
                style={{ color: "var(--text-primary)" }}
              >
                PulseOps
              </div>
              <div className="text-[11px] mt-0.5" style={{ color: "var(--text-muted)" }}>
                Evidence Evaluation Console
              </div>
            </div>
          </div>

          <span
            className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] font-semibold tabular-nums"
            style={{
              color: modeStyle.color,
              backgroundColor: modeStyle.bg,
              borderColor: modeStyle.border,
            }}
            title={`Store: ${readyz?.db || "unknown"} | Circuit: ${readyz?.llmCircuit || "unknown"}`}
          >
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: modeStyle.color }}
              aria-hidden="true"
            />
            {modeStyle.label}
          </span>

          <span
            className="hidden sm:inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] tabular-nums"
            style={{
              backgroundColor: "var(--surface-raised)",
              borderColor: "var(--border)",
              color: "var(--text-secondary)",
            }}
          >
            <Server className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} aria-hidden="true" />
            <span className="code-inline" style={{ color: "var(--text-primary)" }}>
              {readyz?.instanceId || "api-1"}
            </span>
          </span>

          {showDemoBadge && (
            <DemoBadge
              label="Demo data"
              title="Mock evaluation outputs and preview telemetry are synthetic demonstration data."
            />
          )}
        </div>

        {/* Protected Operations Role, Theme Toggle, and Emergency Halt */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <label
              htmlFor="operator-role-select"
              className="hidden md:inline text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              Protected role
            </label>
            <select
              id="operator-role-select"
              aria-label="Operator role for protected operations"
              value={role}
              onChange={(e) => onRoleChange(e.target.value)}
              className="focus-ring rounded-lg border px-2.5 py-1.5 text-[13px]"
              style={{
                backgroundColor: "var(--surface-raised)",
                borderColor: "var(--border)",
                color: "var(--text-primary)",
              }}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            className="focus-ring btn-secondary inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[13px]"
          >
            {theme === "dark" ? (
              <Sun className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Moon className="h-4 w-4" aria-hidden="true" />
            )}
            <span className="hidden xl:inline">{theme === "dark" ? "Light" : "Dark"}</span>
          </button>

          {!confirmKill ? (
            <button
              type="button"
              onClick={() => (killActive ? onToggleKillSwitch(false) : setConfirmKill(true))}
              className="focus-ring inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[13px] font-semibold transition-colors"
              style={
                killActive
                  ? {
                      backgroundColor: "var(--status-error)",
                      borderColor: "var(--status-error)",
                      color: "#0B1220",
                    }
                  : {
                      backgroundColor: "var(--status-error-bg)",
                      borderColor: "var(--status-error-border)",
                      color: "var(--status-error)",
                    }
              }
            >
              <Power className="h-4 w-4" aria-hidden="true" />
              <span>{killActive ? "Autonomy Halted (L0) — Resume" : "Emergency Halt (L0)"}</span>
            </button>
          ) : (
            <div
              className="inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-[13px]"
              style={{
                backgroundColor: "var(--status-error-bg)",
                borderColor: "var(--status-error-border)",
              }}
            >
              <AlertOctagon
                className="h-4 w-4 shrink-0"
                style={{ color: "var(--status-error)" }}
                aria-hidden="true"
              />
              <span className="font-semibold" style={{ color: "var(--status-error)" }}>
                Lock all autonomy at L0?
              </span>
              <button
                type="button"
                onClick={() => {
                  setConfirmKill(false);
                  onToggleKillSwitch(true);
                }}
                className="focus-ring rounded px-2.5 py-0.5 font-semibold"
                style={{
                  backgroundColor: "var(--status-error)",
                  color: "#0B1220",
                }}
              >
                Confirm
              </button>
              <button
                type="button"
                onClick={() => setConfirmKill(false)}
                className="focus-ring rounded px-1.5 py-0.5 font-medium hover:underline"
                style={{ color: "var(--text-primary)" }}
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Primary Section Navigation */}
      <nav
        aria-label="Primary"
        className="mx-auto max-w-[1560px] px-4 sm:px-5 flex items-center gap-1 overflow-x-auto border-t"
        style={{ borderColor: "var(--border-subtle)" }}
      >
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => onTabChange(item.id)}
              className="focus-ring relative inline-flex items-center gap-2 px-3.5 py-2.5 text-[13px] font-medium whitespace-nowrap transition-colors"
              style={{
                color: active ? "var(--text-primary)" : "var(--text-secondary)",
              }}
            >
              <Icon
                className="h-4 w-4 shrink-0"
                style={{ color: active ? "var(--accent)" : "var(--text-muted)" }}
                aria-hidden="true"
              />
              <span>{item.label}</span>
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-2 bottom-0 h-[2px] rounded-full"
                  style={{ backgroundColor: "var(--accent)" }}
                />
              )}
            </button>
          );
        })}
      </nav>
    </header>
  );
}

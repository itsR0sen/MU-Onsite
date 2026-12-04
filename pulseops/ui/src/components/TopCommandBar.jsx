import React, { useState } from "react";
import {
  Activity,
  AlertOctagon,
  Bot,
  HeartPulse,
  Layers,
  Play,
  Power,
  Server,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import { SCENARIO_OPTIONS } from "../api/mockStore.js";

// Supported operator roles governing RBAC permissions
const ROLES = ["SRE", "Platform Engineer", "Service Owner", "Manager"];

// Top-level console tabs across operations, trajectory, platform health, and services
const TABS = [
  { id: "command", label: "Incident Operations", icon: Activity },
  { id: "trajectory", label: "Agent Trajectory", icon: Terminal },
  { id: "health", label: "Platform Telemetry", icon: HeartPulse },
  { id: "services", label: "Service Catalog", icon: Layers },
];

// Sticky command bar for scenario replay, reading mode, role switching, and L0 kill switch
export default function TopCommandBar({
  readyz,
  activeTab,
  onTabChange,
  role,
  onRoleChange,
  onReplayScenario,
  replaying,
  onToggleKillSwitch,
}) {
  const [selectedScenario, setSelectedScenario] = useState("A");
  const [readingMode, setReadingMode] = useState("corrected");
  const [confirmKill, setConfirmKill] = useState(false);

  // Group scenario fixtures by Part I, Part II, Agentic, and Variants for optgroups
  const groupedScenarios = SCENARIO_OPTIONS.reduce((acc, opt) => {
    if (!acc[opt.group]) acc[opt.group] = [];
    acc[opt.group].push(opt);
    return acc;
  }, {});

  const mode = readyz?.mode || "PREVIEW";
  const killActive = Boolean(readyz?.killSwitch);
  const reasoningLabel =
    mode === "PREVIEW"
      ? "Preview"
      : readyz?.reasoningAdapter === "llm"
      ? mode === "DEGRADED"
        ? "LLM Fallback"
        : `LLM: ${readyz?.llmModel || "ollama"}`
      : "Rules";

  const modeBadgeClass =
    mode === "LIVE"
      ? "bg-[#DCFCE7] text-[#15803D]"
      : mode === "DEGRADED" || mode === "READ-ONLY"
      ? "bg-[#E2E8F0] text-[#334155]"
      : "bg-[#E0F2FE] text-[#0369A1]";

  const modeDotClass =
    mode === "LIVE"
      ? "bg-[#15803D]"
      : mode === "DEGRADED" || mode === "READ-ONLY"
      ? "bg-[#334155]"
      : "bg-[#0369A1]";

  const modeLabel =
    mode === "DEGRADED"
      ? "DEGRADED — Rules Fallback"
      : mode === "READ-ONLY"
      ? "READ-ONLY — Store Unreachable"
      : mode;

  return (
    <header className="sticky top-0 z-30 bg-brand-800 text-white border-b border-brand-900">
      <div className="mx-auto max-w-[1580px] px-5 py-3 flex flex-wrap items-center justify-between gap-3">
        {/* Identity & Operational Mode */}
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-5 w-5 text-brand-300" />
            <span className="font-semibold tracking-tight text-white text-base">
              PulseOps
            </span>
          </div>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[13px] tabular-nums font-semibold ${modeBadgeClass}`}
            title={`Store: ${readyz?.db || "unknown"} | Reasoning Circuit: ${readyz?.llmCircuit || "unknown"}`}
          >
            <span className={`h-2 w-2 rounded-full ${modeDotClass}`} />
            {modeLabel}
          </span>

          <span className="hidden sm:inline-flex items-center gap-1.5 rounded-md border border-brand-700 bg-brand-900/70 px-2.5 py-1 text-[13px] text-brand-100 tabular-nums">
            <Server className="h-3.5 w-3.5 text-brand-300" />
            <span className="code-inline text-white">{readyz?.instanceId || "api-1"}</span>
          </span>

          <span
            className="hidden md:inline-flex items-center gap-1.5 rounded-md border border-brand-700 bg-brand-900/70 px-2.5 py-1 text-[13px] text-brand-100 tabular-nums"
            title={readyz?.llmCircuit || "Reasoning engine"}
          >
            <Bot className="h-3.5 w-3.5 text-brand-300" />
            <span className="code-inline text-white">{reasoningLabel}</span>
          </span>
        </div>

        {/* Scenario Execution Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Scenario selector"
            value={selectedScenario}
            onChange={(e) => setSelectedScenario(e.target.value)}
            className="focus-ring rounded-lg border border-brand-700 bg-brand-900 px-3 py-1.5 text-sm text-white max-w-[320px]"
          >
            {Object.entries(groupedScenarios).map(([group, opts]) => (
              <optgroup key={group} label={group}>
                {opts.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>

          <div
            className="inline-flex rounded-lg border border-brand-700 bg-brand-900 p-0.5 text-[13px]"
            role="group"
            aria-label="Fixture specification reading"
          >
            <button
              type="button"
              onClick={() => setReadingMode("corrected")}
              className={`focus-ring rounded-md px-2.5 py-1 transition-colors duration-150 ${
                readingMode === "corrected"
                  ? "bg-brand-700 text-white font-semibold"
                  : "text-brand-100 hover:text-white"
              }`}
            >
              Corrected
            </button>
            <button
              type="button"
              onClick={() => setReadingMode("part1")}
              className={`focus-ring rounded-md px-2.5 py-1 transition-colors duration-150 ${
                readingMode === "part1"
                  ? "bg-brand-700 text-white font-semibold"
                  : "text-brand-100 hover:text-white"
              }`}
            >
              Part I
            </button>
          </div>

          <button
            type="button"
            disabled={replaying}
            onClick={() => onReplayScenario(selectedScenario, readingMode)}
            className="focus-ring inline-flex items-center gap-1.5 rounded-lg bg-brand-700 border border-brand-500/40 px-3.5 py-1.5 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50 transition-colors duration-150"
          >
            <Play className="h-4 w-4" />
            {replaying ? "Executing..." : "Execute Scenario"}
          </button>
        </div>

        {/* Role & Emergency Halt */}
        <div className="flex items-center gap-2">
          <select
            aria-label="Operator role"
            value={role}
            onChange={(e) => onRoleChange(e.target.value)}
            className="focus-ring rounded-lg border border-brand-700 bg-brand-900 px-3 py-1.5 text-sm text-white"
          >
            {ROLES.map((r) => (
              <option key={r} value={r}>
                Role: {r}
              </option>
            ))}
          </select>

          {!confirmKill ? (
            <button
              type="button"
              onClick={() => (killActive ? onToggleKillSwitch(false) : setConfirmKill(true))}
              className={`focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-semibold transition-colors duration-150 ${
                killActive
                  ? "bg-[#B91C1C] text-white hover:bg-[#991B1B]"
                  : "bg-[#FEE2E2] text-[#B91C1C] hover:bg-[#FECACA]"
              }`}
            >
              <Power className="h-4 w-4" />
              {killActive ? "Autonomy Halted (L0) — Resume" : "Emergency Halt (L0)"}
            </button>
          ) : (
            <div className="inline-flex items-center gap-2 rounded-lg border border-[#B91C1C]/40 bg-[#FEE2E2] px-3 py-1.5 text-[13px]">
              <AlertOctagon className="h-4 w-4 text-[#B91C1C]" />
              <span className="text-[#B91C1C] font-semibold">
                Lock all incidents at L0?
              </span>
              <button
                type="button"
                onClick={() => {
                  setConfirmKill(false);
                  onToggleKillSwitch(true);
                }}
                className="focus-ring rounded bg-[#B91C1C] px-2.5 py-0.5 font-semibold text-white hover:bg-[#991B1B]"
              >
                Confirm
              </button>
              <button
                type="button"
                onClick={() => setConfirmKill(false)}
                className="focus-ring rounded px-1.5 py-0.5 text-[#0B2540] font-medium hover:underline"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Section Navigation */}
      <nav className="mx-auto max-w-[1580px] px-5 flex items-center gap-3 border-t border-brand-700/60">
        {TABS.map((t) => {
          const Icon = t.icon;
          const active = activeTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => onTabChange(t.id)}
              className={`focus-ring inline-flex items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors duration-150 ${
                active
                  ? "border-brand-400 text-white"
                  : "border-transparent text-brand-100 hover:text-white"
              }`}
            >
              <Icon className={`h-4 w-4 ${active ? "text-brand-400" : "text-brand-200"}`} />
              {t.label}
            </button>
          );
        })}
      </nav>
    </header>
  );
}

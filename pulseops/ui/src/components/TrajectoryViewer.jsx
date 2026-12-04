import React, { useEffect, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  ShieldCheck,
  ShieldX,
  Terminal,
} from "lucide-react";
import DemoBadge from "./layout/DemoBadge.jsx";
import EmptyState from "./layout/EmptyState.jsx";

/**
 * Interactive step-by-step replay viewer for bounded agent tool calls and guardrails.
 * Uses active evaluation run trajectory when available, or retained backend trajectory.
 */
export default function TrajectoryViewer({ incident, steps: propSteps = [], activeRun = null }) {
  const steps = activeRun?.trajectorySteps?.length ? activeRun.trajectorySteps : propSteps;
  const label = activeRun
    ? `${activeRun.id} (${activeRun.profileKey})`
    : incident
    ? `${incident.id} (${incident.scenarioId})`
    : null;
  const isMock = Boolean(activeRun?.isMock || !incident);

  const [cursor, setCursor] = useState(0);
  const [autoPlaying, setAutoPlaying] = useState(false);

  useEffect(() => {
    setCursor(steps.length ? steps.length - 1 : 0);
    setAutoPlaying(false);
  }, [label, steps.length]);

  useEffect(() => {
    if (!autoPlaying || steps.length === 0) return undefined;
    const timer = setInterval(() => {
      setCursor((prev) => {
        if (prev + 1 >= steps.length) {
          setAutoPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, 900);
    return () => clearInterval(timer);
  }, [autoPlaying, steps.length]);

  if (!steps || steps.length === 0) {
    return (
      <EmptyState
        icon={Terminal}
        title="No agent trajectory loaded"
        description="Run an evidence evaluation or select a completed run in Results to inspect step-by-step guardrail verdicts."
      />
    );
  }

  const totalTokens = steps.reduce((sum, s) => sum + (s.tokens || 0), 0);
  const totalMs = steps.reduce((sum, s) => sum + (s.durationMs || 0), 0);
  const activeStep = steps[cursor] || steps[0];

  return (
    <div className="space-y-4">
      <div className="card">
        <header className="card-header flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2
                className="text-base font-semibold flex items-center gap-2"
                style={{ color: "var(--text-primary)" }}
              >
                <Terminal className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
                Bounded Agent Execution Trajectory — {label || "Preview"}
              </h2>
              {isMock && <DemoBadge compact />}
            </div>
            <p className="text-[13px] mt-0.5 tabular-nums" style={{ color: "var(--text-secondary)" }}>
              {steps.length} steps · {totalTokens.toLocaleString()} tokens · {totalMs} ms
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={cursor <= 0}
              onClick={() => setCursor((c) => Math.max(0, c - 1))}
              aria-label="Previous trajectory step"
              className="focus-ring btn-secondary px-2.5 py-1.5 text-sm disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            </button>
            <span
              className="text-sm font-medium tabular-nums px-2"
              style={{ color: "var(--text-primary)" }}
            >
              Step {steps.length ? cursor + 1 : 0} of {steps.length}
            </span>
            <button
              type="button"
              disabled={cursor + 1 >= steps.length}
              onClick={() => setCursor((c) => Math.min(steps.length - 1, c + 1))}
              aria-label="Next trajectory step"
              className="focus-ring btn-secondary px-2.5 py-1.5 text-sm disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => {
                if (!autoPlaying) setCursor(0);
                setAutoPlaying((a) => !a);
              }}
              className="btn-primary focus-ring inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm"
            >
              {autoPlaying ? (
                <Pause className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Play className="h-4 w-4" aria-hidden="true" />
              )}
              {autoPlaying ? "Pause" : "Replay sequence"}
            </button>
          </div>
        </header>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-5 card divide-y" style={{ borderColor: "var(--border)" }}>
          {steps.map((s, idx) => {
            const active = idx === cursor;
            const rejected = !s.guardrail?.passed;
            return (
              <button
                key={s.step}
                type="button"
                onClick={() => {
                  setAutoPlaying(false);
                  setCursor(idx);
                }}
                className="focus-ring w-full text-left px-4 py-3 text-sm transition-colors"
                style={{
                  backgroundColor: active ? "var(--surface-raised)" : "transparent",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-medium tabular-nums" style={{ color: "var(--text-secondary)" }}>
                      #{s.step}
                    </span>
                    <span className="badge sev3">{s.phase}</span>
                    <span className="code-inline font-semibold truncate" style={{ color: "var(--text-primary)" }}>
                      {s.tool}
                    </span>
                  </div>
                  {rejected ? (
                    <span className="badge refused shrink-0">
                      <ShieldX className="h-3.5 w-3.5" aria-hidden="true" />
                      BLOCKED
                    </span>
                  ) : (
                    <span className="badge ok shrink-0">
                      <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                      PASS
                    </span>
                  )}
                </div>
                <div className="mt-1.5 text-[13px] truncate" style={{ color: "var(--text-secondary)" }}>
                  {s.guardrail?.name}: {s.guardrail?.reason}
                </div>
              </button>
            );
          })}
        </div>

        <div className="lg:col-span-7 card">
          <header className="card-header flex flex-wrap items-center justify-between gap-2">
            {activeStep ? (
              <>
                <div className="text-sm" style={{ color: "var(--text-primary)" }}>
                  <span>Step #{activeStep.step} · {activeStep.phase} · </span>
                  <span className="code-inline font-semibold">{activeStep.tool}</span>
                </div>
                <div className="text-[13px] font-medium tabular-nums" style={{ color: "var(--text-secondary)" }}>
                  {activeStep.durationMs} ms · {activeStep.tokens} tokens
                </div>
              </>
            ) : (
              <span className="text-sm" style={{ color: "var(--text-secondary)" }}>Step Details</span>
            )}
          </header>

          <div className="p-4 space-y-3.5">
            {activeStep && (
              <>
                <div
                  className="rounded-lg border p-3.5 text-sm"
                  style={
                    activeStep.guardrail?.passed
                      ? {
                          backgroundColor: "var(--status-success-bg)",
                          borderColor: "var(--status-success-border)",
                          color: "var(--text-primary)",
                        }
                      : {
                          backgroundColor: "var(--status-error-bg)",
                          borderColor: "var(--status-error-border)",
                          color: "var(--status-error)",
                        }
                  }
                >
                  <div className="font-semibold flex items-center gap-1.5">
                    {activeStep.guardrail?.passed ? (
                      <ShieldCheck className="h-4 w-4" style={{ color: "var(--status-success)" }} aria-hidden="true" />
                    ) : (
                      <ShieldX className="h-4 w-4" style={{ color: "var(--status-error)" }} aria-hidden="true" />
                    )}
                    {activeStep.guardrail?.name}
                  </div>
                  <div className="mt-1" style={{ color: "var(--text-primary)" }}>
                    {activeStep.guardrail?.reason}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                    Tool invocation payload
                  </div>
                  <pre
                    className="rounded-lg border p-3 code-block overflow-x-auto"
                    style={{
                      backgroundColor: "var(--surface-inset)",
                      borderColor: "var(--border)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {typeof activeStep.args === "string"
                      ? activeStep.args
                      : JSON.stringify(activeStep.args, null, 2)}
                  </pre>
                </div>

                <div className="space-y-1.5">
                  <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                    Execution and guardrail outcome
                  </div>
                  <div
                    className="rounded-lg border px-3.5 py-2.5 text-sm font-medium"
                    style={{
                      backgroundColor: "var(--surface-raised)",
                      borderColor: "var(--border)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {activeStep.result}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

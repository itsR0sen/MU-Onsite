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

// Interactive step-by-step replay viewer for bounded agent tool calls and guardrails
export default function TrajectoryViewer({ incident, steps }) {
  const [cursor, setCursor] = useState(0);
  const [autoPlaying, setAutoPlaying] = useState(false);

  // Reset step cursor to latest step when switching incidents
  useEffect(() => {
    setCursor(steps.length ? steps.length - 1 : 0);
    setAutoPlaying(false);
  }, [incident?.id, steps.length]);

  // Auto-advance timer for live sequence playback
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

  if (!incident) {
    return (
      <div className="card p-6 text-sm text-[#334155]">
        Select or execute an incident scenario to inspect the bounded agent trajectory.
      </div>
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
            <h2 className="text-base font-semibold text-brand-800 flex items-center gap-2">
              <Terminal className="h-4 w-4 text-brand-700" />
              Bounded Agent Execution Trajectory — {incident.id} ({incident.scenarioId})
            </h2>
            <p className="text-[13px] text-[#334155] mt-0.5 tabular-nums">
              {steps.length} steps · {totalTokens.toLocaleString()} tokens · {totalMs} ms · Autonomy {incident.autonomyLevel}
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={cursor <= 0}
              onClick={() => setCursor((c) => Math.max(0, c - 1))}
              aria-label="Previous step"
              className="focus-ring rounded-lg border border-brand-200 bg-white px-2.5 py-1.5 text-sm text-brand-700 hover:bg-brand-50 disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="text-sm font-medium text-[#0B2540] tabular-nums px-2">
              Step {steps.length ? cursor + 1 : 0} of {steps.length}
            </span>
            <button
              type="button"
              disabled={cursor + 1 >= steps.length}
              onClick={() => setCursor((c) => Math.min(steps.length - 1, c + 1))}
              aria-label="Next step"
              className="focus-ring rounded-lg border border-brand-200 bg-white px-2.5 py-1.5 text-sm text-brand-700 hover:bg-brand-50 disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                if (!autoPlaying) setCursor(0);
                setAutoPlaying((a) => !a);
              }}
              className="btn-primary focus-ring inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm"
            >
              {autoPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              {autoPlaying ? "Pause" : "Replay Sequence"}
            </button>
          </div>
        </header>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-5 card divide-y divide-brand-100">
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
                className={`focus-ring w-full text-left px-4 py-3 text-sm transition-colors duration-150 ${
                  active ? "bg-brand-100/80" : "hover:bg-brand-50"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-[#334155] font-medium tabular-nums">#{s.step}</span>
                    <span className="rounded-full bg-brand-100 px-2.5 py-0.5 text-[13px] text-brand-700 font-semibold">
                      {s.phase}
                    </span>
                    <span className="code-inline font-semibold text-[#0B2540]">{s.tool}</span>
                  </div>
                  {rejected ? (
                    <span className="badge refused">
                      <ShieldX className="h-3.5 w-3.5" />
                      BLOCKED
                    </span>
                  ) : (
                    <span className="badge ok">
                      <ShieldCheck className="h-3.5 w-3.5" />
                      PASS
                    </span>
                  )}
                </div>
                <div className="mt-1.5 text-[13px] text-[#334155] truncate">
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
                <div className="text-sm text-brand-800">
                  <span>Step #{activeStep.step} · {activeStep.phase} · </span>
                  <span className="code-inline font-semibold">{activeStep.tool}</span>
                </div>
                <div className="text-[13px] font-medium text-brand-800 tabular-nums">
                  {activeStep.durationMs} ms · {activeStep.tokens} tokens
                </div>
              </>
            ) : (
              <span className="text-sm text-brand-800">Step Details</span>
            )}
          </header>

          <div className="p-4 space-y-3.5">
            {activeStep ? (
              <>
                <div
                  className={`rounded-lg border p-3.5 text-sm ${
                    activeStep.guardrail?.passed
                      ? "border-[#15803D]/30 bg-[#DCFCE7] text-[#0B2540]"
                      : "border-[#B91C1C]/35 bg-[#FEE2E2] text-[#B91C1C]"
                  }`}
                >
                  <div className="font-semibold flex items-center gap-1.5">
                    {activeStep.guardrail?.passed ? (
                      <ShieldCheck className="h-4 w-4 text-[#15803D]" />
                    ) : (
                      <ShieldX className="h-4 w-4 text-[#B91C1C]" />
                    )}
                    {activeStep.guardrail?.name}
                  </div>
                  <div className="mt-1 text-[#0B2540]">{activeStep.guardrail?.reason}</div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-sm font-semibold text-[#0B2540]">Tool Invocation Payload</div>
                  <pre className="rounded-lg border border-brand-200 bg-brand-50 p-3 code-block text-[#0B2540] overflow-x-auto">
                    {typeof activeStep.args === "string"
                      ? activeStep.args
                      : JSON.stringify(activeStep.args, null, 2)}
                  </pre>
                </div>

                <div className="space-y-1.5">
                  <div className="text-sm font-semibold text-[#0B2540]">Execution &amp; Guardrail Outcome</div>
                  <div className="rounded-lg border border-brand-200 bg-brand-50 px-3.5 py-2.5 text-sm font-medium text-[#0B2540]">
                    {activeStep.result}
                  </div>
                </div>
              </>
            ) : (
              <div className="text-sm text-[#334155]">No trajectory records available.</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

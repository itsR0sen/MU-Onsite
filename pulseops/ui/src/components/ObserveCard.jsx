import React, { useState, useEffect } from "react";
import { AlertCircle, Download, Flame, Info, SlidersHorizontal } from "lucide-react";
import { formatNumber, formatPct } from "../utils/time.js";

// Map burn rate relative to threshold to semantic gauge fill colors
function getBurnBarColor(burn, threshold) {
  if (burn >= threshold) return "bg-[#DC2626]";
  if (burn >= threshold * 0.7) return "bg-[#D97706]";
  return "bg-brand-500";
}

const EXCLUSION_LABELS = {
  "canary-route": "Canary rollout traffic",
  "mesh-local-rate-limit": "Mesh rate limit (HTTP 429)",
  "retried-attempt": "Internal retry attempts",
};

// Displays raw vs user-visible SLI, exclusion counterfactuals, burn gauge, and 72h signals
export default function ObserveCard({ incident, sloConfig, onUpdateObjective, onExportSlo }) {
  const sli = incident?.sli;
  const [objectiveInput, setObjectiveInput] = useState(String((sloConfig?.objective ?? 0.999) * 100));
  const [exportOutput, setExportOutput] = useState(null);
  const [updating, setUpdating] = useState(false);

  useEffect(() => {
    if (sloConfig?.objective) {
      setObjectiveInput(String(Number((sloConfig.objective * 100).toFixed(3))));
    }
  }, [sloConfig?.objective]);

  useEffect(() => {
    setExportOutput(null);
  }, [incident?.id]);

  if (!sli) return null;

  // Apply new SLO objective target and trigger server-side SLI recomputation
  const handleApplyObjective = async (pctValue) => {
    const numPct = Number(pctValue);
    if (!Number.isFinite(numPct) || numPct <= 0 || numPct >= 100) return;
    setUpdating(true);
    try {
      await onUpdateObjective(Number((numPct / 100).toFixed(6)));
    } finally {
      setUpdating(false);
    }
  };

  const handleExport = async (format) => {
    try {
      const content = await onExportSlo(format);
      setExportOutput({ format, content });
    } catch (err) {
      setExportOutput({ format, content: `Export failed: ${err?.message || "unknown error"}` });
    }
  };

  const tier1Threshold = 14.4;
  const gaugeMax = Math.max(tier1Threshold * 1.4, sli.burn5m * 1.1, 20);
  const thresholdPosPct = Math.min(95, (tier1Threshold / gaugeMax) * 100);
  const exclusionShades = ["bg-brand-200", "bg-brand-300", "bg-brand-400"];

  return (
    <section className="card">
      <header className="card-header flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-brand-800 flex items-center gap-2">
            <Flame className={`h-4 w-4 ${sli.shouldPage ? "text-[#DC2626]" : "text-brand-700"}`} />
            Service Level Indicator &amp; Burn Rate
          </h3>
          <p className="text-[13px] text-[#334155] mt-0.5">
            Measured at <span className="code-inline text-[#0B2540]">gateway-edge</span> · Specification reading:{" "}
            <span className="font-semibold text-[#0B2540]">{incident.readingMode}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[13px] text-brand-800 font-semibold">
            <SlidersHorizontal className="h-4 w-4" />
            SLO Target:
          </span>
          {[99.9, 99.5, 99.0].map((preset) => {
            const active = Math.abs(sli.objective * 100 - preset) < 0.005;
            return (
              <button
                key={preset}
                type="button"
                disabled={updating}
                onClick={() => handleApplyObjective(preset)}
                className={`focus-ring rounded-lg border px-2.5 py-1 text-sm tabular-nums transition-colors duration-150 ${
                  active
                    ? "border-brand-700 bg-brand-700 text-white font-semibold"
                    : "border-brand-200 bg-white text-brand-700 font-medium hover:bg-brand-50"
                }`}
              >
                {preset}%
              </button>
            );
          })}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              handleApplyObjective(objectiveInput);
            }}
            className="inline-flex items-center gap-1.5"
          >
            <input
              aria-label="Custom SLO percentage"
              type="number"
              step="0.01"
              min="50"
              max="99.999"
              value={objectiveInput}
              onChange={(e) => setObjectiveInput(e.target.value)}
              className="focus-ring w-20 rounded-lg border border-brand-200 bg-white px-2.5 py-1 text-sm text-[#0B2540] tabular-nums"
            />
            <button
              type="submit"
              disabled={updating}
              className="btn-primary focus-ring px-3 py-1.5 text-sm"
            >
              Recalculate
            </button>
          </form>
        </div>
      </header>

      <div className="p-4 space-y-5">
        {/* 4-Column KPI Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 border-b border-brand-200 pb-4">
          <div>
            <div className="text-[13px] font-medium text-[#334155]">Raw Error Rate</div>
            <div className="metric-value mt-1 text-2xl font-semibold">
              {formatPct(sli.rawErrorRate, 2)}
            </div>
            <div className="text-[13px] text-[#334155] tabular-nums mt-0.5">
              {formatNumber(sli.rawErrors)} of {formatNumber(sli.rawTotal)} requests
            </div>
          </div>

          <div>
            <div className="text-[13px] font-medium text-[#334155]">User-Visible Error Rate</div>
            <div
              className={`mt-1 text-2xl font-semibold tabular-nums ${
                sli.userVisibleErrorRate > 1 - sli.objective ? "text-[#B91C1C]" : "text-[#15803D]"
              }`}
            >
              {formatPct(sli.userVisibleErrorRate, 2)}
            </div>
            <div className="text-[13px] text-[#334155] tabular-nums mt-0.5">
              {formatNumber(sli.userVisibleErrors)} of {formatNumber(sli.userVisibleTotal)} evaluated
            </div>
          </div>

          <div>
            <div className="text-[13px] font-medium text-[#334155]">Burn Rate (5m / 1h prior)</div>
            <div className="metric-value mt-1 text-2xl font-semibold">
              {sli.burn5m}x{" "}
              <span className="text-base font-medium text-[#334155]">/ {sli.burn1hCleanPrior}x</span>
            </div>
            <div className="mt-1.5">
              {sli.shouldPage ? (
                <span className="badge sev1">Paging Threshold Exceeded</span>
              ) : (
                <span className="badge ok">Within Budget</span>
              )}
            </div>
          </div>

          <div>
            <div className="text-[13px] font-medium text-[#334155]">30-Day Budget Remaining</div>
            <div className="metric-value mt-1 text-2xl font-semibold">
              {sli.budgetRemainingPct}%
            </div>
            <div className="text-[13px] text-[#334155] tabular-nums mt-0.5">
              Objective {(sli.objective * 100).toFixed(2)}%
            </div>
          </div>
        </div>

        {/* Burn-Rate Gauge with Tier-1 Threshold Line */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold text-[#0B2540]">
              Dual-Window Burn-Rate Gauge (Tier 1 Threshold: 14.4x)
            </span>
            {sli.cleanPriorAssumption && (
              <span className="inline-flex items-center gap-1.5 text-[13px] text-[#334155] tabular-nums">
                <Info className="h-4 w-4 text-brand-700 shrink-0" />
                {sli.cleanPriorAssumption}
              </span>
            )}
          </div>

          <div className="rounded-lg border border-brand-200 bg-brand-50/70 p-3.5 space-y-3 text-sm tabular-nums">
            {[
              { label: "Short Window (5 minutes)", value: sli.burn5m },
              { label: "Long Window (1 hour, clean prior assumed)", value: sli.burn1hCleanPrior },
            ].map((w) => {
              const widthPct = Math.min(100, Math.max(2, (w.value / gaugeMax) * 100));
              return (
                <div key={w.label} className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[#0B2540] font-medium">{w.label}</span>
                    <span className="font-semibold text-[#0B2540]">{w.value}x</span>
                  </div>
                  <div className="relative h-3.5 rounded-full bg-white border border-brand-200 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-200 ${getBurnBarColor(w.value, tier1Threshold)}`}
                      style={{ width: `${widthPct}%` }}
                    />
                    <div
                      className="absolute top-0 bottom-0 w-0.5 bg-brand-800"
                      style={{ left: `${thresholdPosPct}%` }}
                      title="Tier 1 Threshold: 14.4x"
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* 4-Column Exclusion Waterfall Table */}
        <div className="space-y-2">
          <div className="text-sm font-semibold text-[#0B2540]">
            Exclusion Breakdown &amp; Counterfactual SLI
          </div>
          <div className="overflow-x-auto rounded-lg border border-brand-200">
            <table className="w-full text-left text-sm tabular-nums">
              <thead className="bg-brand-100 text-brand-800 text-[13px]">
                <tr>
                  <th className="px-3.5 py-2.5 font-semibold">Category / Exclusion Rule</th>
                  <th className="px-3.5 py-2.5 font-semibold hidden sm:table-cell">Traffic Share</th>
                  <th className="px-3.5 py-2.5 font-semibold text-right">Requests Removed</th>
                  <th className="px-3.5 py-2.5 font-semibold text-right">SLI Without Rule</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-brand-100 bg-white">
                <tr>
                  <td className="px-3.5 py-2.5">
                    <div className="flex items-center gap-2 font-semibold text-[#0B2540]">
                      <span className="h-3 w-3 rounded-sm bg-brand-800 shrink-0" />
                      Raw Gateway Requests
                    </div>
                  </td>
                  <td className="px-3.5 py-2.5 hidden sm:table-cell">
                    <div className="h-2.5 rounded bg-brand-800 w-full max-w-[180px]" />
                  </td>
                  <td className="px-3.5 py-2.5 text-right font-medium text-[#0B2540]">
                    {formatNumber(sli.rawTotal)} total
                  </td>
                  <td className="px-3.5 py-2.5 text-right font-medium text-[#0B2540]">
                    {formatPct(1 - sli.rawErrorRate, 2)} raw SLI
                  </td>
                </tr>

                {sli.exclusions.map((ex, idx) => {
                  const sharePct = Math.min(100, (ex.removedCount / Math.max(1, sli.rawTotal)) * 100);
                  return (
                    <tr key={ex.id}>
                      <td className="px-3.5 py-2.5">
                        <div className="flex items-start gap-2">
                          <span className={`mt-1 h-3 w-3 rounded-sm ${exclusionShades[idx % 3]} shrink-0`} />
                          <div>
                            <div className="font-medium text-[#0B2540]">
                              {EXCLUSION_LABELS[ex.id] || ex.id}
                            </div>
                            <div className="text-[13px] text-[#334155]">{ex.explanation}</div>
                          </div>
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 hidden sm:table-cell">
                        <div className="h-2.5 rounded bg-brand-50 border border-brand-100 overflow-hidden max-w-[180px]">
                          <div
                            className={`h-full ${exclusionShades[idx % 3]}`}
                            style={{ width: `${Math.max(ex.removedCount > 0 ? 5 : 0, sharePct)}%` }}
                          />
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-semibold">
                        <span className={ex.removedCount > 0 ? "text-brand-800" : "text-[#334155]"}>
                          {ex.removedCount > 0 ? `−${formatNumber(ex.removedCount)}` : "0"}
                        </span>
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-semibold text-[#0B2540]">
                        {formatPct(ex.sliWithoutRule, 2)}
                      </td>
                    </tr>
                  );
                })}

                <tr className="bg-brand-50/80">
                  <td className="px-3.5 py-2.5">
                    <div className="flex items-center gap-2 font-semibold text-brand-800">
                      <span className="h-3 w-3 rounded-sm bg-brand-500 shrink-0" />
                      Net User-Visible Requests
                    </div>
                  </td>
                  <td className="px-3.5 py-2.5 hidden sm:table-cell">
                    <div className="h-2.5 rounded bg-white border border-brand-200 overflow-hidden max-w-[180px]">
                      <div
                        className="h-full bg-brand-500"
                        style={{ width: `${(sli.userVisibleTotal / Math.max(1, sli.rawTotal)) * 100}%` }}
                      />
                    </div>
                  </td>
                  <td className="px-3.5 py-2.5 text-right font-semibold text-brand-800">
                    {formatNumber(sli.userVisibleTotal)} kept
                  </td>
                  <td className="px-3.5 py-2.5 text-right font-semibold text-brand-800">
                    {formatPct(sli.userVisibleSli, 2)} SLI
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          {(sli.canaryHealth || sli.shedRate > 0 || sli.retryStats) && (
            <div className="flex flex-wrap gap-2 pt-1 tabular-nums">
              {sli.canaryHealth && (
                <span className="badge sev2">
                  Canary Health: {formatPct(sli.canaryHealth.errorRate, 1)} failure ({formatNumber(sli.canaryHealth.errors)} of {formatNumber(sli.canaryHealth.total)})
                </span>
              )}
              {sli.shedRate > 0 && (
                <span className="badge hold">
                  Mesh Shed Rate (429): {formatPct(sli.shedRate, 1)}
                </span>
              )}
              {sli.retryStats && (
                <span className="badge sev3">
                  Failed Attempt Rate: {formatPct(sli.retryStats.failedAttemptRate, 1)} · {sli.retryStats.attemptsPerFailedRequest} attempts per request · Load Amplification: {sli.retryStats.loadAmplification}x
                </span>
              )}
            </div>
          )}
        </div>

        {/* 4-Tier Multi-Window Table */}
        <div className="space-y-2">
          <span className="text-sm font-semibold text-[#0B2540]">
            4-Tier Multi-Window Burn Ladder
          </span>
          <div className="overflow-x-auto rounded-lg border border-brand-200">
            <table className="w-full text-left text-sm tabular-nums">
              <thead className="bg-brand-100 text-brand-800 text-[13px]">
                <tr>
                  <th className="px-3.5 py-2 font-semibold">Tier</th>
                  <th className="px-3.5 py-2 font-semibold">Windows (Long &amp; Short)</th>
                  <th className="px-3.5 py-2 font-semibold">Threshold</th>
                  <th className="px-3.5 py-2 font-semibold">Long Burn</th>
                  <th className="px-3.5 py-2 font-semibold">Short Burn</th>
                  <th className="px-3.5 py-2 font-semibold">Evaluation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-brand-100 bg-white">
                {sli.tiers.map((t) => (
                  <tr key={t.tier}>
                    <td className="px-3.5 py-2 font-medium text-[#0B2540]">Tier {t.tier}</td>
                    <td className="px-3.5 py-2 text-[#334155]">{t.long} &amp; {t.short}</td>
                    <td className="px-3.5 py-2 text-[#334155]">{t.threshold}x</td>
                    <td className="px-3.5 py-2 font-medium text-[#0B2540]">{t.longBurn}x</td>
                    <td className="px-3.5 py-2 font-medium text-[#0B2540]">{t.shortBurn}x</td>
                    <td className="px-3.5 py-2">
                      {t.fired ? (
                        <span className="badge sev1">SEV-1 Paging</span>
                      ) : t.shortOnlyFired ? (
                        <span className="badge hold">Short Window Only</span>
                      ) : (
                        <span className="badge ok">In Target</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Part II 72h Evaluator Signals */}
        {incident.part2Signals && (
          <div className="border-t border-brand-200 pt-3.5 space-y-2.5">
            <span className="text-sm font-semibold text-[#0B2540]">
              72-Hour Continuous Counter Evaluation (R8)
            </span>
            <div className="flex flex-wrap gap-2">
              <span className="badge sev3">
                Counter Resets: {incident.part2Signals.counterResets} (Prometheus increase())
              </span>
              <span className="badge degraded">
                Scrape Gap: {incident.part2Signals.scrapeGapMinutes} min (NO_DATA alert)
              </span>
              <span className="badge sev1">
                <AlertCircle className="h-3.5 w-3.5" />
                Merchant Slice: {incident.part2Signals.merchantAlert}
              </span>
              <span className={incident.part2Signals.latencySliAlert ? "badge sev2" : "badge ok"}>
                Latency p99 SLI: {incident.part2Signals.latencySliAlert ? "Breached" : "In Target"}
              </span>
              <span className="badge degraded">
                Low-Traffic Guard: {incident.part2Signals.lowTrafficGuard}
              </span>
            </div>
          </div>
        )}

        {/* Always-available OpenSLO & Prometheus Export */}
        <div className="border-t border-brand-200 pt-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-semibold text-[#0B2540]">
              Policy &amp; Alerting Specification Export
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleExport("openslo")}
                className="focus-ring inline-flex items-center gap-1.5 rounded-lg border border-brand-700 px-3 py-1 text-[13px] font-medium text-brand-700 hover:bg-brand-50"
              >
                <Download className="h-3.5 w-3.5" />
                Export OpenSLO YAML
              </button>
              <button
                type="button"
                onClick={() => handleExport("prometheus")}
                className="focus-ring inline-flex items-center gap-1.5 rounded-lg border border-brand-700 px-3 py-1 text-[13px] font-medium text-brand-700 hover:bg-brand-50"
              >
                <Download className="h-3.5 w-3.5" />
                Export Prometheus Rules
              </button>
            </div>
          </div>

          {exportOutput && (
            <div className="rounded-lg border border-brand-200 bg-brand-50 p-3">
              <div className="flex items-center justify-between text-[13px] font-medium text-[#334155] mb-1.5">
                <span>Exported Specification ({exportOutput.format})</span>
                <button
                  type="button"
                  onClick={() => setExportOutput(null)}
                  className="text-brand-700 font-semibold hover:underline"
                >
                  Dismiss
                </button>
              </div>
              <pre className="code-block overflow-x-auto text-[#0B2540]">
                {exportOutput.content}
              </pre>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

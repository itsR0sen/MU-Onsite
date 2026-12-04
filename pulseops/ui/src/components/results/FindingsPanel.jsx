import React from "react";
import { Flame, Link2, Search } from "lucide-react";
import { formatNumber, formatPct } from "../../utils/time.js";
import DemoBadge from "../layout/DemoBadge.jsx";
import EmptyState from "../layout/EmptyState.jsx";
import StatusPill from "../layout/StatusPill.jsx";

const EXCLUSION_LABELS = {
  "canary-route": "Canary rollout traffic",
  "mesh-local-rate-limit": "Mesh rate limit (HTTP 429)",
  "retried-attempt": "Internal retry attempts",
};

function severityTone(sev) {
  if (sev === "SEV-1") return "error";
  if (sev === "SEV-2") return "warning";
  if (sev === "INFO") return "info";
  return "neutral";
}

/**
 * Displays discovered Finding[] cards linked to EvidenceExplorer records,
 * paired with user-visible SLI & exclusion waterfall diagnostics adapted from ObserveCard.
 */
export default function FindingsPanel({
  findings = [],
  sliSummary = null,
  evidenceMap = {},
  onInspectEvidence,
  isMock = false,
}) {
  if (findings.length === 0 && !sliSummary) {
    return (
      <EmptyState
        icon={Search}
        title="No findings generated"
        description="This evaluation run produced no structured findings or edge SLI observations."
      />
    );
  }

  const tier1Threshold = 14.4;
  const gaugeMax = sliSummary
    ? Math.max(tier1Threshold * 1.4, sliSummary.burn5m * 1.1, 20)
    : 20;
  const thresholdPosPct = Math.min(95, (tier1Threshold / gaugeMax) * 100);

  return (
    <div className="space-y-4">
      <section className="card">
        <header className="card-header flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
              Discovered Findings ({findings.length})
            </h2>
            {isMock && <DemoBadge compact />}
          </div>
          <span className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
            Click any evidence link to open its raw telemetry record
          </span>
        </header>

        {findings.length === 0 ? (
          <div className="p-4">
            <EmptyState
              icon={Search}
              title="No anomalies flagged"
              description="No user-visible SLO burn or causal anomalies were surfaced."
            />
          </div>
        ) : (
          <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
            {findings.map((finding) => (
              <article key={finding.id} className="p-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="code-inline font-semibold" style={{ color: "var(--accent)" }}>
                      {finding.id}
                    </span>
                    <StatusPill tone={severityTone(finding.severity)} label={finding.severity} />
                    <span
                      className="rounded-md border px-2 py-0.5 text-[12px] font-medium"
                      style={{
                        backgroundColor: "var(--surface-raised)",
                        borderColor: "var(--border)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      {finding.category}
                    </span>
                  </div>
                  {finding.isMock && <DemoBadge compact />}
                </div>

                <h3 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {finding.title}
                </h3>
                <p className="text-sm leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                  {finding.summary}
                </p>
                {finding.impact && (
                  <p className="text-[13px]" style={{ color: "var(--text-primary)" }}>
                    <span className="font-semibold" style={{ color: "var(--text-secondary)" }}>
                      Impact:{" "}
                    </span>
                    {finding.impact}
                  </p>
                )}

                {finding.evidenceIds?.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <span className="text-[12px] font-medium" style={{ color: "var(--text-muted)" }}>
                      Supporting records:
                    </span>
                    {finding.evidenceIds.map((evId) => {
                      const rec = evidenceMap[evId];
                      return (
                        <button
                          key={evId}
                          type="button"
                          onClick={() => onInspectEvidence(evId)}
                          className="focus-ring inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] font-medium transition-colors hover:opacity-90"
                          style={{
                            backgroundColor: "var(--accent-soft)",
                            borderColor: "var(--accent-border)",
                            color: "var(--accent)",
                          }}
                        >
                          <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span className="code-inline">{evId}</span>
                          {rec && (
                            <span style={{ color: "var(--text-primary)" }}>· {rec.category}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </section>

      {sliSummary && (
        <section className="card">
          <header className="card-header flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Flame
                className="h-4 w-4"
                style={{ color: sliSummary.shouldPage ? "var(--status-error)" : "var(--accent)" }}
                aria-hidden="true"
              />
              <h3 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
                Edge SLI &amp; Burn Diagnostics
              </h3>
              {sliSummary.isMock && <DemoBadge compact />}
            </div>
            <span className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
              Boundary: <span className="code-inline">gateway-edge</span> · Objective{" "}
              <span className="tabular-nums font-semibold">
                {(sliSummary.objective * 100).toFixed(2)}%
              </span>
            </span>
          </header>

          <div className="p-4 space-y-5">
            <div
              className="grid grid-cols-2 lg:grid-cols-4 gap-4 pb-4 border-b"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <div>
                <div className="text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                  Raw Error Rate
                </div>
                <div className="metric-value text-2xl font-semibold mt-1">
                  {formatPct(sliSummary.rawErrorRate, 2)}
                </div>
                <div className="text-[12px] tabular-nums mt-0.5" style={{ color: "var(--text-muted)" }}>
                  {formatNumber(sliSummary.rawErrors)} of {formatNumber(sliSummary.rawTotal)}
                </div>
              </div>

              <div>
                <div className="text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                  User-Visible Error Rate
                </div>
                <div
                  className="text-2xl font-semibold tabular-nums mt-1"
                  style={{
                    color:
                      sliSummary.userVisibleErrorRate > 1 - sliSummary.objective
                        ? "var(--status-error)"
                        : "var(--status-success)",
                  }}
                >
                  {formatPct(sliSummary.userVisibleErrorRate, 2)}
                </div>
                <div className="text-[12px] tabular-nums mt-0.5" style={{ color: "var(--text-muted)" }}>
                  {formatNumber(sliSummary.userVisibleErrors)} of{" "}
                  {formatNumber(sliSummary.userVisibleTotal)} net
                </div>
              </div>

              <div>
                <div className="text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                  Burn Rate (5m / 1h prior)
                </div>
                <div className="metric-value text-2xl font-semibold mt-1">
                  {sliSummary.burn5m}x{" "}
                  <span className="text-base font-medium" style={{ color: "var(--text-secondary)" }}>
                    / {sliSummary.burn1hCleanPrior}x
                  </span>
                </div>
                <div className="mt-1">
                  <StatusPill
                    tone={sliSummary.shouldPage ? "error" : "success"}
                    label={sliSummary.shouldPage ? "Paging threshold exceeded" : "Within budget"}
                  />
                </div>
              </div>

              <div>
                <div className="text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
                  30-Day Budget Remaining
                </div>
                <div className="metric-value text-2xl font-semibold mt-1">
                  {sliSummary.budgetRemainingPct}%
                </div>
                <div className="text-[12px] mt-0.5" style={{ color: "var(--text-muted)" }}>
                  {sliSummary.cleanPriorAssumption}
                </div>
              </div>
            </div>

            {/* Dual-window burn gauge */}
            <div
              className="rounded-lg border p-3.5 space-y-3 text-sm tabular-nums"
              style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
            >
              {[
                { label: "Short window (5m)", value: sliSummary.burn5m },
                { label: "Long window (1h clean prior)", value: sliSummary.burn1hCleanPrior },
              ].map((w) => {
                const widthPct = Math.min(100, Math.max(2, (w.value / gaugeMax) * 100));
                const barColor =
                  w.value >= tier1Threshold
                    ? "var(--status-error)"
                    : w.value >= tier1Threshold * 0.7
                    ? "var(--status-warning)"
                    : "var(--accent)";
                return (
                  <div key={w.label} className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span style={{ color: "var(--text-primary)" }}>{w.label}</span>
                      <span className="font-semibold" style={{ color: "var(--text-primary)" }}>
                        {w.value}x
                      </span>
                    </div>
                    <div
                      className="relative h-3 rounded-full border overflow-hidden"
                      style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                    >
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${widthPct}%`, backgroundColor: barColor }}
                      />
                      <div
                        className="absolute top-0 bottom-0 w-0.5"
                        style={{ left: `${thresholdPosPct}%`, backgroundColor: "var(--text-primary)" }}
                        title="Tier 1 Threshold: 14.4x"
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Exclusion Waterfall Table */}
            <div className="overflow-x-auto rounded-lg border" style={{ borderColor: "var(--border)" }}>
              <table className="w-full text-left text-sm tabular-nums">
                <caption className="visually-hidden">
                  Traffic exclusion breakdown and counterfactual SLI calculations
                </caption>
                <thead
                  className="text-[12px]"
                  style={{
                    backgroundColor: "var(--surface-raised)",
                    color: "var(--text-secondary)",
                    borderBottom: "1px solid var(--border)",
                  }}
                >
                  <tr>
                    <th scope="col" className="px-3.5 py-2.5 font-semibold">
                      Exclusion rule
                    </th>
                    <th scope="col" className="px-3.5 py-2.5 font-semibold text-right">
                      Requests removed
                    </th>
                    <th scope="col" className="px-3.5 py-2.5 font-semibold text-right">
                      SLI without rule
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                  {(sliSummary.exclusions || []).map((ex) => (
                    <tr key={ex.id}>
                      <td className="px-3.5 py-2.5">
                        <div className="font-medium" style={{ color: "var(--text-primary)" }}>
                          {EXCLUSION_LABELS[ex.id] || ex.id}
                        </div>
                        <div className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
                          {ex.explanation}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-semibold" style={{ color: "var(--text-primary)" }}>
                        {ex.removedCount > 0 ? `−${formatNumber(ex.removedCount)}` : "0"}
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-semibold" style={{ color: "var(--text-primary)" }}>
                        {formatPct(ex.sliWithoutRule, 2)}
                      </td>
                    </tr>
                  ))}
                  <tr style={{ backgroundColor: "var(--surface-raised)" }}>
                    <td className="px-3.5 py-2.5 font-semibold" style={{ color: "var(--accent)" }}>
                      Net User-Visible Requests
                    </td>
                    <td className="px-3.5 py-2.5 text-right font-semibold" style={{ color: "var(--accent)" }}>
                      {formatNumber(sliSummary.userVisibleTotal)} kept
                    </td>
                    <td className="px-3.5 py-2.5 text-right font-semibold" style={{ color: "var(--accent)" }}>
                      {formatPct(sliSummary.userVisibleSli, 2)} SLI
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* 4-Tier Multi-Window Burn Ladder */}
            {sliSummary.tiers?.length > 0 && (
              <div className="space-y-2">
                <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                  4-Tier Multi-Window Burn Ladder
                </div>
                <div className="overflow-x-auto rounded-lg border" style={{ borderColor: "var(--border)" }}>
                  <table className="w-full text-left text-sm tabular-nums">
                    <caption className="visually-hidden">
                      Four-tier multi-window burn rate thresholds and evaluation outcomes
                    </caption>
                    <thead
                      className="text-[12px]"
                      style={{
                        backgroundColor: "var(--surface-raised)",
                        color: "var(--text-secondary)",
                        borderBottom: "1px solid var(--border)",
                      }}
                    >
                      <tr>
                        <th scope="col" className="px-3.5 py-2 font-semibold">Tier</th>
                        <th scope="col" className="px-3.5 py-2 font-semibold">Windows</th>
                        <th scope="col" className="px-3.5 py-2 font-semibold text-right">Threshold</th>
                        <th scope="col" className="px-3.5 py-2 font-semibold text-right">Long Burn</th>
                        <th scope="col" className="px-3.5 py-2 font-semibold text-right">Short Burn</th>
                        <th scope="col" className="px-3.5 py-2 font-semibold">Evaluation</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
                      {sliSummary.tiers.map((t) => (
                        <tr key={t.tier}>
                          <td className="px-3.5 py-2 font-medium" style={{ color: "var(--text-primary)" }}>
                            Tier {t.tier}
                          </td>
                          <td className="px-3.5 py-2" style={{ color: "var(--text-secondary)" }}>
                            {t.long} &amp; {t.short}
                          </td>
                          <td className="px-3.5 py-2 text-right" style={{ color: "var(--text-secondary)" }}>
                            {t.threshold}x
                          </td>
                          <td className="px-3.5 py-2 text-right font-medium" style={{ color: "var(--text-primary)" }}>
                            {t.longBurn}x
                          </td>
                          <td className="px-3.5 py-2 text-right font-medium" style={{ color: "var(--text-primary)" }}>
                            {t.shortBurn}x
                          </td>
                          <td className="px-3.5 py-2">
                            {t.fired ? (
                              <StatusPill tone="error" label="Paging" />
                            ) : t.shortOnlyFired ? (
                              <StatusPill tone="warning" label="Short window only" />
                            ) : (
                              <StatusPill tone="success" label="In target" />
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}

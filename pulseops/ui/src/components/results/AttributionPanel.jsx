import React from "react";
import {
  AlertTriangle,
  Database,
  FileCode2,
  GitCommit,
  HelpCircle,
  Link2,
  Search,
  ShieldAlert,
} from "lucide-react";
import DemoBadge from "../layout/DemoBadge.jsx";
import EmptyState from "../layout/EmptyState.jsx";
import StatusPill from "../layout/StatusPill.jsx";

/**
 * Displays ranked causal hypotheses, YAML config diff, slim confidence bar
 * paired with concrete evidence counts, ruled-out alternatives, unknowns,
 * searched change sources, and quarantined prompt-injection banners.
 */
export default function AttributionPanel({
  hypotheses = [],
  sourcesSearched = [],
  promptInjections = [],
  unknowns = [],
  onInspectEvidence,
  isMock = false,
}) {
  if (hypotheses.length === 0 && unknowns.length === 0) {
    return (
      <EmptyState
        icon={Search}
        title="No attribution hypotheses available"
        description="Mechanism attribution and ruled-out alternatives appear here once correlation completes."
      />
    );
  }

  const primary = hypotheses.filter((h) => h.status !== "ruled_out");
  const ruledOut = hypotheses.filter((h) => h.status === "ruled_out");

  return (
    <div className="space-y-4">
      {promptInjections.length > 0 && (
        <section
          aria-label="Prompt injection quarantine notice"
          className="rounded-xl border p-4 space-y-2"
          style={{
            backgroundColor: "var(--status-error-bg)",
            borderColor: "var(--status-error-border)",
          }}
        >
          <div className="flex items-center gap-2 text-sm font-semibold" style={{ color: "var(--status-error)" }}>
            <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
            InputGuardrail: Prompt injection detected and quarantined as untrusted telemetry data
          </div>
          {promptInjections.map((inj, i) => (
            <div
              key={i}
              className="rounded-lg border px-3 py-2 code-block"
              style={{
                backgroundColor: "var(--surface-inset)",
                borderColor: "var(--status-error-border)",
                color: "var(--text-primary)",
              }}
            >
              <span className="font-semibold mr-2" style={{ color: "var(--status-error)" }}>
                [{inj.source}]
              </span>
              {inj.snippet}
            </div>
          ))}
        </section>
      )}

      <section className="card">
        <header className="card-header flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
              Causal Attribution &amp; Ranked Hypotheses
            </h2>
            {isMock && <DemoBadge compact />}
          </div>
          <span className="text-[12px]" style={{ color: "var(--text-secondary)" }}>
            Mechanism-first ranking across 4 change sources
          </span>
        </header>

        <div className="p-4 space-y-4">
          {primary.map((hyp) => {
            const pct = Math.round((hyp.confidence || 0) * 100);
            return (
              <article
                key={hyp.id}
                className="rounded-xl border p-4 space-y-3"
                style={{
                  backgroundColor: "var(--surface-raised)",
                  borderColor: "var(--border)",
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="code-inline font-semibold" style={{ color: "var(--accent)" }}>
                      Rank #{hyp.rank} · {hyp.id}
                    </span>
                    <StatusPill
                      tone={hyp.status === "needs_review" ? "mock" : "success"}
                      label={hyp.status === "needs_review" ? "NEEDS_REVIEW" : "Primary Attribution"}
                    />
                  </div>
                  {hyp.isMock && <DemoBadge compact />}
                </div>

                <h3 className="text-[16px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {hyp.title}
                </h3>
                <p className="text-sm leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                  {hyp.mechanism}
                </p>

                {/* Slim labeled confidence bar with numeric value & evidence basis */}
                <div
                  className="rounded-lg border p-3 space-y-1.5"
                  style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                    <span className="font-medium" style={{ color: "var(--text-secondary)" }}>
                      Attribution signal strength ({hyp.confidenceBasis})
                    </span>
                    <span className="font-semibold tabular-nums" style={{ color: "var(--text-primary)" }}>
                      {pct}% ({hyp.confidence.toFixed(2)})
                    </span>
                  </div>
                  <div
                    className="h-2 rounded-full overflow-hidden"
                    style={{ backgroundColor: "var(--surface)" }}
                  >
                    <div
                      className="h-full rounded-full"
                      style={{
                        width: `${Math.max(4, Math.min(100, pct))}%`,
                        backgroundColor: "var(--accent)",
                      }}
                    />
                  </div>
                </div>

                {/* Config Object / Diff box */}
                {hyp.objectKind && (
                  <div
                    className="rounded-lg border p-3.5 space-y-2"
                    style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                      <span className="inline-flex items-center gap-1.5 code-inline font-semibold" style={{ color: "var(--text-primary)" }}>
                        <FileCode2 className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
                        {hyp.objectKind}/{hyp.objectName}
                      </span>
                      <div className="flex flex-wrap items-center gap-2 text-[12px]" style={{ color: "var(--text-secondary)" }}>
                        {hyp.commitSha && (
                          <span className="inline-flex items-center gap-1 code-inline">
                            <GitCommit className="h-3.5 w-3.5" aria-hidden="true" />
                            {hyp.commitSha}
                          </span>
                        )}
                        {hyp.principal && <span>{hyp.principal}</span>}
                      </div>
                    </div>
                    <div className="code-block space-y-0.5">
                      <div style={{ color: "var(--text-secondary)" }}>{hyp.field}</div>
                      <div style={{ color: "var(--status-success)" }}>− previous: {hyp.previousValue}</div>
                      <div style={{ color: "var(--status-error)" }}>+ current:  {hyp.currentValue}</div>
                    </div>
                  </div>
                )}

                {/* Supporting Evidence Links */}
                {hyp.evidenceIds?.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[12px] font-medium" style={{ color: "var(--text-muted)" }}>
                      Supporting evidence:
                    </span>
                    {hyp.evidenceIds.map((id) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => onInspectEvidence(id)}
                        className="focus-ring inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[12px] code-inline"
                        style={{
                          backgroundColor: "var(--accent-soft)",
                          borderColor: "var(--accent-border)",
                          color: "var(--accent)",
                        }}
                      >
                        <Link2 className="h-3 w-3" aria-hidden="true" />
                        {id}
                      </button>
                    ))}
                  </div>
                )}
              </article>
            );
          })}

          {/* Change Sources Searched */}
          {sourcesSearched.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-[13px] pt-1">
              <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: "var(--text-secondary)" }}>
                <Database className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
                Change sources searched:
              </span>
              {sourcesSearched.map((s) => (
                <span
                  key={s.source}
                  className={s.hits > 0 ? "badge sev3 tabular-nums" : "badge degraded tabular-nums"}
                >
                  {s.source}: {s.hits}
                </span>
              ))}
            </div>
          )}

          {/* Ruled-Out Alternatives & Unknowns */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2">
            <div
              className="rounded-lg border p-3.5 space-y-2"
              style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
            >
              <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
                Ruled-out alternatives ({ruledOut.length})
              </div>
              {ruledOut.length === 0 ? (
                <p className="text-[13px]" style={{ color: "var(--text-muted)" }}>
                  No competing hypotheses recorded.
                </p>
              ) : (
                <ul className="space-y-2.5 text-[13px]">
                  {ruledOut.map((alt) => (
                    <li key={alt.id} className="space-y-0.5">
                      <div className="font-semibold" style={{ color: "var(--text-primary)" }}>
                        {alt.title}
                      </div>
                      <div style={{ color: "var(--text-secondary)" }}>{alt.ruledOutReason}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div
              className="rounded-lg border p-3.5 space-y-2"
              style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
            >
              <div className="flex items-center gap-1.5 text-sm font-semibold" style={{ color: "var(--mock-text)" }}>
                <HelpCircle className="h-4 w-4" aria-hidden="true" />
                Explicit unknowns &amp; evidence gaps ({unknowns.length})
              </div>
              {unknowns.length === 0 ? (
                <p className="text-[13px]" style={{ color: "var(--text-muted)" }}>
                  No correlation gaps flagged.
                </p>
              ) : (
                <ul className="space-y-1.5 text-[13px] list-disc list-inside" style={{ color: "var(--text-secondary)" }}>
                  {unknowns.map((u, idx) => (
                    <li key={idx}>{u}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

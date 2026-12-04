import React, { useEffect, useId, useState } from "react";
import { Activity, Database, FileText, GitCommit, Search } from "lucide-react";
import { formatBst } from "../../utils/time.js";
import DemoBadge from "../layout/DemoBadge.jsx";
import EmptyState from "../layout/EmptyState.jsx";

const CATEGORIES = [
  { id: "metrics", label: "Metrics", icon: Activity },
  { id: "logs", label: "Logs", icon: FileText },
  { id: "traces", label: "Traces", icon: Search },
  { id: "changes", label: "Change events", icon: GitCommit },
];

/**
 * Interactive telemetry & change evidence explorer across Metrics, Logs, Traces,
 * and Change events, supporting direct deep-linking from Findings and Hypotheses.
 */
export default function EvidenceExplorer({
  evidence = [],
  selectedEvidenceId = null,
  onSelectEvidence,
  isMock = false,
}) {
  const selectedRecord = evidence.find((e) => e.id === selectedEvidenceId) || null;
  const [activeCategory, setActiveCategory] = useState(
    selectedRecord?.category || "metrics"
  );
  const baseId = useId();

  useEffect(() => {
    if (selectedRecord && selectedRecord.category !== activeCategory) {
      setActiveCategory(selectedRecord.category);
    }
  }, [selectedRecord, activeCategory]);

  const filtered = evidence.filter((e) => e.category === activeCategory);
  const inspected =
    filtered.find((e) => e.id === selectedEvidenceId) || filtered[0] || null;

  const selectCategory = (catId) => {
    setActiveCategory(catId);
    const first = evidence.find((e) => e.category === catId);
    if (first) onSelectEvidence(first.id);
  };

  const handleCategoryKeyDown = (e) => {
    const idx = CATEGORIES.findIndex((c) => c.id === activeCategory);
    let nextIdx = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % CATEGORIES.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + CATEGORIES.length) % CATEGORIES.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = CATEGORIES.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextCat = CATEGORIES[nextIdx].id;
    selectCategory(nextCat);
    document.getElementById(`${baseId}-tab-${nextCat}`)?.focus();
  };

  if (evidence.length === 0) {
    return (
      <EmptyState
        icon={Database}
        title="No correlated evidence records"
        description="Metrics, logs, traces, and change events discovered during evaluation appear here."
      />
    );
  }

  return (
    <section className="card">
      <header className="card-header flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
            Evidence Explorer ({evidence.length} records)
          </h2>
          {isMock && <DemoBadge compact />}
        </div>

        <div
          role="tablist"
          aria-label="Evidence categories"
          onKeyDown={handleCategoryKeyDown}
          className="tablist-row rounded-lg border p-1"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
        >
          {CATEGORIES.map((cat) => {
            const Icon = cat.icon;
            const count = evidence.filter((e) => e.category === cat.id).length;
            const selected = activeCategory === cat.id;
            return (
              <button
                key={cat.id}
                id={`${baseId}-tab-${cat.id}`}
                type="button"
                role="tab"
                tabIndex={selected ? 0 : -1}
                aria-selected={selected}
                onClick={() => selectCategory(cat.id)}
                className="focus-ring inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-medium transition-colors"
                style={{
                  color: selected ? "var(--text-primary)" : "var(--text-secondary)",
                  backgroundColor: selected ? "var(--surface-raised)" : "transparent",
                }}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{cat.label}</span>
                <span className="tabular-nums text-[11px]" style={{ color: "var(--text-muted)" }}>
                  ({count})
                </span>
              </button>
            );
          })}
        </div>
      </header>

      <div
        role="tabpanel"
        aria-labelledby={`${baseId}-tab-${activeCategory}`}
        className="p-4"
      >
        {filtered.length === 0 ? (
          <EmptyState
            icon={Database}
            title={`No ${activeCategory} records in this run`}
            description="Switch tabs above to inspect other collected signal categories."
          />
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <div
              className="lg:col-span-5 rounded-lg border divide-y"
              style={{ borderColor: "var(--border)", backgroundColor: "var(--surface-inset)" }}
            >
              {filtered.map((rec) => {
                const active = inspected?.id === rec.id;
                return (
                  <button
                    key={rec.id}
                    type="button"
                    onClick={() => onSelectEvidence(rec.id)}
                    className="focus-ring w-full text-left p-3.5 space-y-1.5 transition-colors"
                    style={{
                      backgroundColor: active ? "var(--surface-raised)" : "transparent",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="code-inline font-semibold" style={{ color: "var(--accent)" }}>
                        {rec.id}
                      </span>
                      <span className="text-[11px] font-medium" style={{ color: "var(--text-muted)" }}>
                        {rec.source}
                      </span>
                    </div>
                    <div className="text-sm font-medium" style={{ color: "var(--text-primary)" }}>
                      {rec.title}
                    </div>
                    <div className="text-[12px] line-clamp-2" style={{ color: "var(--text-secondary)" }}>
                      {rec.summary}
                    </div>
                  </button>
                );
              })}
            </div>

            <div
              className="lg:col-span-7 rounded-lg border p-4 space-y-3"
              style={{ borderColor: "var(--border)", backgroundColor: "var(--surface-inset)" }}
            >
              {inspected && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="code-inline font-semibold" style={{ color: "var(--accent)" }}>
                          {inspected.id}
                        </span>
                        <span className="badge sev3">{inspected.source}</span>
                      </div>
                      <h3 className="text-[15px] font-semibold mt-1" style={{ color: "var(--text-primary)" }}>
                        {inspected.title}
                      </h3>
                    </div>
                    <span
                      className="text-[12px] tabular-nums"
                      style={{ color: "var(--text-muted)" }}
                      title={`UTC: ${inspected.timestamp}`}
                    >
                      {formatBst(inspected.timestamp)}
                    </span>
                  </div>

                  <p className="text-sm" style={{ color: "var(--text-secondary)" }}>
                    {inspected.summary}
                  </p>

                  {inspected.flags?.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {inspected.flags.map((flag) => (
                        <span key={flag} className="badge degraded code-inline">
                          {flag}
                        </span>
                      ))}
                    </div>
                  )}

                  <div className="space-y-1">
                    <div className="text-[12px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
                      Query / Artifact reference
                    </div>
                    <pre
                      className="rounded-lg border p-2.5 code-block overflow-x-auto"
                      style={{
                        backgroundColor: "var(--surface)",
                        borderColor: "var(--border)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {inspected.queryOrRef}
                    </pre>
                  </div>

                  <div className="space-y-1">
                    <div className="text-[12px] font-semibold uppercase tracking-wider" style={{ color: "var(--text-muted)" }}>
                      Structured payload
                    </div>
                    <pre
                      className="rounded-lg border p-3 code-block overflow-x-auto max-h-64"
                      style={{
                        backgroundColor: "var(--surface)",
                        borderColor: "var(--border)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {JSON.stringify(inspected.payload, null, 2)}
                    </pre>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

import React, { useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Bell,
  BookOpen,
  FileText,
  HeartPulse,
  Server,
} from "lucide-react";
import { formatBst } from "../utils/time.js";

/**
 * Displays HA instances, worker heartbeat, query budget, R13 alerts, R7 faults, and R14 PIR.
 */
export default function PlatformHealthTab({ metaHealth, selectedIncident, onLoadPir }) {
  const [pirMarkdown, setPirMarkdown] = useState(null);

  useEffect(() => {
    setPirMarkdown(null);
  }, [selectedIncident?.id]);

  if (!metaHealth) {
    return (
      <div className="card p-6 text-sm" style={{ color: "var(--text-secondary)" }}>
        Loading platform self-observability telemetry...
      </div>
    );
  }

  const handleGeneratePir = async () => {
    if (!selectedIncident) return;
    try {
      const md = await onLoadPir(selectedIncident.id);
      setPirMarkdown(md);
    } catch (err) {
      setPirMarkdown(`Failed to generate PIR: ${err?.message || "unknown error"}`);
    }
  };

  return (
    <div className="space-y-4">
      <div className="card">
        <header className="card-header flex flex-wrap items-center justify-between gap-2">
          <h2
            className="text-base font-semibold flex items-center gap-2"
            style={{ color: "var(--text-primary)" }}
          >
            <HeartPulse className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
            Platform Self-Observability &amp; High Availability (R13, R17)
          </h2>
          <span
            className="text-sm tabular-nums flex items-center gap-2"
            style={{ color: "var(--text-primary)" }}
          >
            Dead-Man’s Switch:
            <span className={metaHealth.deadMansSwitch?.healthy ? "badge ok" : "badge sev1"}>
              {metaHealth.deadMansSwitch?.healthy ? "HEARTBEAT ACTIVE" : "HEARTBEAT MISSED"}
            </span>
            <span style={{ color: "var(--text-secondary)" }}>
              ({metaHealth.deadMansSwitch?.lastHeartbeatSecondsAgo}s ago)
            </span>
          </span>
        </header>

        <div className="p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-sm tabular-nums">
          {(metaHealth.instances || []).map((inst) => (
            <div
              key={inst.id}
              className="rounded-lg border p-3.5"
              style={{
                backgroundColor: "var(--surface-raised)",
                borderColor: "var(--border)",
              }}
            >
              <div className="flex items-center justify-between" style={{ color: "var(--text-primary)" }}>
                <span className="inline-flex items-center gap-1.5 font-semibold">
                  <Server className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
                  {inst.id} (:{inst.port})
                </span>
                <span className="badge ok">{inst.status}</span>
              </div>
              <div className="mt-1.5 text-[13px]" style={{ color: "var(--text-secondary)" }}>
                Mode: {inst.mode}
              </div>
            </div>
          ))}

          <div
            className="rounded-lg border p-3.5"
            style={{ backgroundColor: "var(--surface-raised)", borderColor: "var(--border)" }}
          >
            <div className="flex items-center justify-between" style={{ color: "var(--text-primary)" }}>
              <span className="font-semibold">Outbox Dispatcher</span>
              <span className="badge ok">{metaHealth.worker?.status}</span>
            </div>
            <div className="mt-1.5 text-[13px]" style={{ color: "var(--text-secondary)" }}>
              Queue age: {metaHealth.worker?.queueAgeMs} ms · Pending: {metaHealth.worker?.outboxPending}
            </div>
          </div>

          <div
            className="rounded-lg border p-3.5"
            style={{ backgroundColor: "var(--surface-raised)", borderColor: "var(--border)" }}
          >
            <div className="flex items-center justify-between" style={{ color: "var(--text-primary)" }}>
              <span className="font-semibold">Query Budget (R9)</span>
              <span className="badge sev3">
                {metaHealth.queryBudget?.queriesPerCycle} / {metaHealth.queryBudget?.maxBudget}
              </span>
            </div>
            <div className="mt-1.5 text-[13px]" style={{ color: "var(--text-secondary)" }}>
              Cache hit ratio: {Math.round((metaHealth.queryBudget?.cacheHitRate || 0) * 100)}%
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="card">
          <header className="card-header">
            <h3
              className="text-base font-semibold flex items-center gap-2"
              style={{ color: "var(--text-primary)" }}
            >
              <Bell className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
              Platform Alert Lifecycle (Fire &amp; Clear — R13)
            </h3>
          </header>
          <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
            {(metaHealth.alerts || []).map((al) => (
              <div key={al.name} className="p-4 text-sm space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold" style={{ color: "var(--text-primary)" }}>
                    {al.name}
                  </span>
                  <span className={al.state === "FIRING" ? "badge sev1" : "badge ok"}>
                    {al.state}
                  </span>
                </div>
                <div style={{ color: "var(--text-secondary)" }}>{al.detail}</div>
                <div className="text-[13px] tabular-nums" style={{ color: "var(--text-muted)" }}>
                  Fired: {formatBst(al.firedAt)}
                  {al.clearedAt ? ` · Cleared: ${formatBst(al.clearedAt)}` : " · Active"}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="card">
          <header className="card-header">
            <h3
              className="text-base font-semibold flex items-center gap-2"
              style={{ color: "var(--text-primary)" }}
            >
              <Activity className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
              OpenTelemetry Collector Fault Detection (R7)
            </h3>
          </header>
          <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
            {(metaHealth.pipelineFaults || []).map((pf) => (
              <div key={pf.id} className="p-4 text-sm flex items-start justify-between gap-3">
                <div>
                  <div className="code-inline font-semibold" style={{ color: "var(--text-primary)" }}>
                    {pf.id}
                  </div>
                  <div className="mt-0.5" style={{ color: "var(--text-secondary)" }}>
                    {pf.detail}
                  </div>
                </div>
                <span className={`shrink-0 ${pf.detected ? "badge degraded" : "badge ok"}`}>
                  {pf.detected ? "DETECTED" : "NOMINAL"}
                </span>
              </div>
            ))}
          </div>
        </section>
      </div>

      <section className="card">
        <header className="card-header flex flex-wrap items-center justify-between gap-3">
          <h3
            className="text-base font-semibold flex items-center gap-2"
            style={{ color: "var(--text-primary)" }}
          >
            <BookOpen className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
            Calibration Metrics, Operator Corrections &amp; Post-Incident Review (R14)
          </h3>
          {selectedIncident && (
            <button
              type="button"
              onClick={handleGeneratePir}
              className="btn-primary focus-ring inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm"
            >
              <FileText className="h-4 w-4" aria-hidden="true" />
              Generate PIR ({selectedIncident.id})
            </button>
          )}
        </header>

        <div className="p-4 space-y-4">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm tabular-nums">
            <div
              className="rounded-lg border p-3"
              style={{ backgroundColor: "var(--surface-raised)", borderColor: "var(--border)" }}
            >
              <div className="text-[13px] font-medium" style={{ color: "var(--text-secondary)" }}>
                Incidents Evaluated
              </div>
              <div className="metric-value text-xl font-semibold mt-0.5">
                {metaHealth.calibration?.incidentsObserved}
              </div>
            </div>
            <div
              className="rounded-lg border p-3"
              style={{ backgroundColor: "var(--surface-raised)", borderColor: "var(--border)" }}
            >
              <div className="text-[13px] font-medium" style={{ color: "var(--text-secondary)" }}>
                Attributed
              </div>
              <div className="metric-value text-xl font-semibold mt-0.5">
                {metaHealth.calibration?.attributedCount}
              </div>
            </div>
            <div
              className="rounded-lg border p-3"
              style={{ backgroundColor: "var(--surface-raised)", borderColor: "var(--border)" }}
            >
              <div className="text-[13px] font-medium" style={{ color: "var(--text-secondary)" }}>
                Calibrated Abstentions
              </div>
              <div className="text-xl font-semibold mt-0.5" style={{ color: "var(--mock-text)" }}>
                {metaHealth.calibration?.abstainedCount}
              </div>
            </div>
            <div
              className="rounded-lg border p-3"
              style={{ backgroundColor: "var(--surface-raised)", borderColor: "var(--border)" }}
            >
              <div className="text-[13px] font-medium" style={{ color: "var(--text-secondary)" }}>
                Evidence Path Validity
              </div>
              <div className="text-xl font-semibold mt-0.5" style={{ color: "var(--status-success)" }}>
                {metaHealth.calibration?.evidencePathValidityPct}%
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-sm font-semibold" style={{ color: "var(--text-primary)" }}>
              Persisted Operator Corrections
            </div>
            <div
              className="divide-y rounded-lg border"
              style={{ borderColor: "var(--border)", backgroundColor: "var(--surface-inset)" }}
            >
              {(metaHealth.corrections || []).length === 0 ? (
                <div className="p-3.5 text-sm" style={{ color: "var(--text-secondary)" }}>
                  No operator corrections recorded yet.
                </div>
              ) : (
                (metaHealth.corrections || []).map((c) => (
                  <div key={c.id} className="p-3.5 text-sm space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold" style={{ color: "var(--text-primary)" }}>
                        {c.id} · {c.incidentId} · {c.field}
                      </span>
                      <span className="text-[13px] tabular-nums" style={{ color: "var(--text-secondary)" }}>
                        {formatBst(c.createdAt)} · By {c.actor}
                      </span>
                    </div>
                    <div className="code-inline" style={{ color: "var(--accent)" }}>
                      {String(c.oldValue)} → {String(c.newValue)}
                    </div>
                    <div style={{ color: "var(--text-secondary)" }}>{c.rationale}</div>
                    {c.laterImpact && (
                      <div
                        className="text-[13px] font-medium flex items-center gap-1.5"
                        style={{ color: "var(--status-success)" }}
                      >
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        Subsequent decision impact: {c.laterImpact}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          {pirMarkdown !== null && (
            <div
              className="rounded-lg border p-3.5 space-y-2"
              style={{ backgroundColor: "var(--surface-inset)", borderColor: "var(--border)" }}
            >
              <div
                className="flex items-center justify-between text-[13px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                <span>Post-Incident Review Document ({selectedIncident?.id})</span>
                <button
                  type="button"
                  onClick={() => setPirMarkdown(null)}
                  className="font-semibold hover:underline"
                  style={{ color: "var(--accent)" }}
                >
                  Dismiss
                </button>
              </div>
              <pre
                className="code-block whitespace-pre-wrap"
                style={{ color: "var(--text-primary)" }}
              >
                {pirMarkdown}
              </pre>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

import React, { useState } from "react";
import { ChevronDown, ChevronRight, History } from "lucide-react";
import { formatBst } from "../utils/time.js";
import DemoBadge from "./layout/DemoBadge.jsx";
import EmptyState from "./layout/EmptyState.jsx";

const EVENT_BADGE = {
  action_executed: "badge ok",
  action_replayed: "badge sev3",
  action_refused: "badge refused",
  closure_refused: "badge refused",
  prompt_injection_detected: "badge refused",
  incident_closed: "badge ok",
  recovery_verified: "badge ok",
  kill_switch_enabled: "badge refused",
  attribution_declined: "badge unknown",
  cause_attributed: "badge ai",
  evidence_staged: "badge sev3",
};

/**
 * Chronological append-only audit log with expandable JSON event payloads.
 */
export default function AuditTimeline({ events = [], entityId = "Run", isMock = false }) {
  const [expandedSeq, setExpandedSeq] = useState(null);

  return (
    <section className="card">
      <header className="card-header flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3
            className="text-base font-semibold flex items-center gap-2"
            style={{ color: "var(--text-primary)" }}
          >
            <History className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
            Audit Timeline ({entityId})
          </h3>
          {isMock && <DemoBadge compact />}
        </div>
        <span
          className="text-[12px] tabular-nums font-semibold"
          style={{ color: "var(--text-secondary)" }}
        >
          {events.length} records · BST (UTC+06:00)
        </span>
      </header>

      {events.length === 0 ? (
        <div className="p-4">
          <EmptyState
            icon={History}
            title="No audit events recorded"
            description="Evaluation stage transitions, safety verdicts, and approvals appear here chronologically."
          />
        </div>
      ) : (
        <div
          className="divide-y max-h-96 overflow-y-auto"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {events.map((ev) => {
            const open = expandedSeq === ev.seq;
            return (
              <div
                key={ev.seq}
                className="px-4 py-3 text-sm"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setExpandedSeq(open ? null : ev.seq)}
                  className="focus-ring w-full text-left flex flex-wrap items-center justify-between gap-2 rounded"
                >
                  <div className="flex flex-wrap items-center gap-2.5">
                    {open ? (
                      <ChevronDown
                        className="h-4 w-4"
                        style={{ color: "var(--accent)" }}
                        aria-hidden="true"
                      />
                    ) : (
                      <ChevronRight
                        className="h-4 w-4"
                        style={{ color: "var(--text-secondary)" }}
                        aria-hidden="true"
                      />
                    )}
                    <span
                      className="font-medium tabular-nums"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      #{ev.seq}
                    </span>
                    <span className={EVENT_BADGE[ev.eventType] || "badge sev3"}>
                      {ev.eventType}
                    </span>
                    <span style={{ color: "var(--text-secondary)" }}>By {ev.actor}</span>
                  </div>
                  <span
                    className="text-[12px] tabular-nums"
                    style={{ color: "var(--text-secondary)" }}
                    title={`UTC: ${ev.occurredAt}`}
                  >
                    {formatBst(ev.occurredAt)}
                  </span>
                </button>
                {open && (
                  <pre
                    className="mt-2.5 rounded-lg border p-3 code-block overflow-x-auto"
                    style={{
                      backgroundColor: "var(--surface-inset)",
                      borderColor: "var(--border)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {JSON.stringify(ev.payload, null, 2)}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

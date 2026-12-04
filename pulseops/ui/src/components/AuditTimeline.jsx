import React, { useState } from "react";
import { ChevronDown, ChevronRight, History } from "lucide-react";
import { formatBst } from "../utils/time.js";

// Semantic badge styles mapped to domain event types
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
};

// Chronological append-only audit log with expandable JSON event payloads
export default function AuditTimeline({ events, entityId }) {
  const [expandedSeq, setExpandedSeq] = useState(null);

  return (
    <section className="card">
      <header className="card-header flex items-center justify-between">
        <h3 className="text-base font-semibold text-brand-800 flex items-center gap-2">
          <History className="h-4 w-4 text-brand-700" />
          Audit Log ({entityId})
        </h3>
        <span className="text-[13px] text-brand-800 tabular-nums font-semibold">
          {events.length} records · BST (UTC+06:00)
        </span>
      </header>

      <div className="divide-y divide-brand-100 bg-white max-h-80 overflow-y-auto">
        {events.length === 0 ? (
          <div className="p-4 text-sm text-[#334155]">No audit records present.</div>
        ) : (
          events.map((ev) => {
            const open = expandedSeq === ev.seq;
            return (
              <div key={ev.seq} className="px-4 py-3 text-sm">
                <button
                  type="button"
                  onClick={() => setExpandedSeq(open ? null : ev.seq)}
                  className="focus-ring w-full text-left flex flex-wrap items-center justify-between gap-2"
                >
                  <div className="flex flex-wrap items-center gap-2.5">
                    {open ? (
                      <ChevronDown className="h-4 w-4 text-brand-700" />
                    ) : (
                      <ChevronRight className="h-4 w-4 text-brand-700" />
                    )}
                    <span className="text-[#334155] font-medium tabular-nums">#{ev.seq}</span>
                    <span className={EVENT_BADGE[ev.eventType] || "rounded-full bg-brand-100 px-2.5 py-0.5 text-[13px] font-semibold text-brand-700"}>
                      {ev.eventType}
                    </span>
                    <span className="text-[#334155]">By {ev.actor}</span>
                  </div>
                  <span
                    className="text-[13px] text-[#334155] tabular-nums"
                    title={`UTC: ${ev.occurredAt}`}
                  >
                    {formatBst(ev.occurredAt)}
                  </span>
                </button>
                {open && (
                  <pre className="mt-2.5 rounded-lg border border-brand-200 bg-brand-50 p-3 code-block text-[#0B2540] overflow-x-auto">
                    {JSON.stringify(ev.payload, null, 2)}
                  </pre>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}

import React, { useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, ShieldAlert } from "lucide-react";
import { formatBstTime, formatPct } from "../utils/time.js";

// Semantic severity and lifecycle badge color mappings
const SEVERITY_BADGE = {
  "SEV-1": "bg-[#FEE2E2] text-[#B91C1C]",
  "SEV-2": "bg-[#FFEDD5] text-[#C2410C]",
  "SEV-3": "bg-[#E0F2FE] text-[#0369A1]",
  UNATTRIBUTED: "bg-[#EDE9FE] text-[#6D28D9]",
};

const STATUS_BADGE = {
  RESOLVED: "bg-[#DCFCE7] text-[#15803D]",
  ESCALATED: "bg-[#FEE2E2] text-[#B91C1C]",
  NEEDS_REVIEW: "bg-[#EDE9FE] text-[#6D28D9]",
  AWAITING_APPROVAL: "bg-[#FEF3C7] text-[#B45309]",
  VERIFYING: "bg-[#E0F2FE] text-[#0369A1]",
};

// Left sidebar listing active incidents with status/severity filter
export default function IncidentList({ incidents, selectedId, onSelect }) {
  const [filter, setFilter] = useState("ALL");

  const filtered = incidents.filter((inc) => {
    if (filter === "ALL") return true;
    if (filter === "SEV-1") return inc.severity === "SEV-1";
    if (filter === "OPEN") return inc.status !== "RESOLVED";
    return inc.status === filter;
  });

  return (
    <aside className="rounded-[10px] border border-brand-800 bg-brand-900 text-white flex flex-col w-full lg:w-80 shrink-0 overflow-hidden">
      <div className="border-b border-brand-800 px-4 py-3 flex items-center justify-between bg-brand-950/40">
        <h2 className="text-sm font-semibold text-white">
          Incidents ({incidents.length})
        </h2>
        <select
          aria-label="Filter incidents"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="focus-ring rounded-md border border-brand-700 bg-brand-800 px-2.5 py-1 text-[13px] text-white"
        >
          <option value="ALL">All</option>
          <option value="OPEN">Open</option>
          <option value="SEV-1">SEV-1</option>
          <option value="NEEDS_REVIEW">Needs Review</option>
          <option value="ESCALATED">Escalated</option>
        </select>
      </div>

      {/* Scrollable incident selection list */}
      <div className="divide-y divide-brand-800 max-h-[460px] lg:max-h-[calc(100vh-190px)] overflow-y-auto">
        {filtered.length === 0 ? (
          <div className="p-4 text-sm text-brand-100">
            No incidents match the active filter. Select a scenario above and invoke{" "}
            <span className="font-semibold text-white">Execute Scenario</span>.
          </div>
        ) : (
          filtered.map((inc) => {
            const active = inc.id === selectedId;
            return (
              <button
                key={inc.id}
                type="button"
                onClick={() => onSelect(inc.id)}
                className={`focus-ring w-full text-left px-4 py-3.5 transition-colors duration-150 ${
                  active
                    ? "bg-brand-800 ring-1 ring-inset ring-brand-400"
                    : "hover:bg-brand-800/60"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="code-inline text-sm font-semibold text-white tabular-nums">
                      {inc.id}
                    </span>
                    <span className="rounded bg-brand-950/70 border border-brand-700 px-2 py-0.5 text-[13px] font-medium text-brand-100">
                      {inc.scenarioId}
                    </span>
                  </div>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[13px] font-semibold ${
                      SEVERITY_BADGE[inc.severity] || SEVERITY_BADGE["SEV-3"]
                    }`}
                  >
                    {inc.severity}
                  </span>
                </div>

                <p className="mt-1.5 text-sm text-white font-medium line-clamp-2 leading-snug">
                  {inc.title}
                </p>

                <div className="mt-2.5 flex items-center justify-between gap-2 text-[13px] tabular-nums">
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-semibold ${
                      STATUS_BADGE[inc.status] || "bg-brand-800 text-brand-100"
                    }`}
                  >
                    {inc.status === "RESOLVED" ? (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    ) : inc.status === "ESCALATED" ? (
                      <ShieldAlert className="h-3.5 w-3.5" />
                    ) : (
                      <AlertTriangle className="h-3.5 w-3.5" />
                    )}
                    {inc.status}
                  </span>
                  <span className="text-brand-100 font-medium">
                    {formatPct(inc.sli?.userVisibleErrorRate, 2)} user error
                  </span>
                </div>

                <div className="mt-2 flex items-center justify-between text-[13px] text-brand-100 tabular-nums">
                  <span className="inline-flex items-center gap-1.5">
                    <Clock className="h-3.5 w-3.5 text-brand-300" />
                    {formatBstTime(inc.updatedAt)}
                  </span>
                  <span className="font-semibold text-white">Autonomy {inc.autonomyLevel}</span>
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}

import React, { useState } from "react";
import { CheckCircle2, Lock, RotateCcw, ShieldCheck } from "lucide-react";
import { formatBst } from "../utils/time.js";

// Displays cause/symptom timestamps, hold-period verification, and human-only closure controls
export default function VerifyCloseBar({ incident, onVerifyRecovery, onCloseIncident }) {
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);

  if (!incident) return null;

  // Submit hold-period verification result (recovered vs revert to PLANNING)
  const handleVerify = async (recovered) => {
    setBusy(true);
    try {
      await onVerifyRecovery(incident.id, { recovered });
    } finally {
      setBusy(false);
    }
  };

  // Attempt human incident closure (FSM rejects if unverified)
  const handleClose = async () => {
    setBusy(true);
    try {
      await onCloseIncident(incident.id, { rationale });
      setRationale("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card">
      <header className="card-header flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-brand-800 flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-brand-700" />
            Recovery Verification &amp; Closure
          </h3>
          <p className="text-[13px] text-[#334155] mt-0.5">
            Closure (<span className="code-inline text-[#0B2540]">RESOLVED</span>) is permitted only from{" "}
            <span className="code-inline text-[#0B2540]">VERIFYING</span> after hold-period verification and human sign-off.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-sm tabular-nums">
          <span
            className={
              incident.status === "RESOLVED" || incident.holdPeriodVerified
                ? "badge ok"
                : incident.status === "PLANNING"
                ? "badge hold"
                : "badge sev3"
            }
          >
            {incident.status}
            {incident.holdPeriodVerified && incident.status !== "RESOLVED" ? " · Hold Verified" : ""}
          </span>
          <div>
            <span className="text-[#334155]">Error Budget Consumed: </span>
            <span className="text-[#0B2540] font-semibold">{incident.budgetConsumedPct ?? 0}%</span>
          </div>
        </div>
      </header>

      <div className="p-4 space-y-3.5">
        {incident.metastableStorm && !incident.symptomResolvedAt && (
          <div className="rounded-lg border border-[#B45309]/40 bg-[#FEF3C7] px-3.5 py-2.5 text-sm text-[#B45309] font-medium">
            Scenario M — Cause removed, symptom persists: Configuration revert synced, but retry amplification sustains overload. Authorize the held load-shedding mitigation or verify hold recovery before closure.
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm tabular-nums">
          <div className="rounded-lg border border-brand-200 bg-brand-50/70 px-3.5 py-2.5">
            <div className="text-[13px] font-medium text-[#334155]">Cause Removed</div>
            <div className={`mt-1 font-semibold ${incident.causeRemovedAt ? "text-[#15803D]" : "text-[#334155]"}`}>
              {incident.causeRemovedAt ? formatBst(incident.causeRemovedAt) : "Pending remediation synchronization"}
            </div>
          </div>

          <div className="rounded-lg border border-brand-200 bg-brand-50/70 px-3.5 py-2.5">
            <div className="text-[13px] font-medium text-[#334155]">Symptom Resolved (Hold Verified)</div>
            <div className={`mt-1 font-semibold ${incident.symptomResolvedAt ? "text-[#15803D]" : "text-[#334155]"}`}>
              {incident.symptomResolvedAt ? formatBst(incident.symptomResolvedAt) : "Awaiting hold-period verification"}
            </div>
          </div>
        </div>

        {!incident.causeRemovedAt && incident.status !== "RESOLVED" && (
          <div className="rounded-lg border border-brand-200 bg-brand-50 px-3.5 py-2 text-[13px] text-[#334155]">
            <span className="font-semibold text-[#0B2540]">Prerequisite:</span> Execute an approved remediation action above first so{" "}
            <span className="code-inline text-[#0B2540]">Cause Removed</span> is recorded, then click{" "}
            <span className="font-semibold text-[#0B2540]">Record Hold Verification</span> →{" "}
            <span className="font-semibold text-[#0B2540]">Close Incident</span>.
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy || incident.status === "RESOLVED"}
              onClick={() => handleVerify(true)}
              className="btn-primary focus-ring inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm disabled:opacity-50"
            >
              <CheckCircle2 className="h-4 w-4" />
              {incident.holdPeriodVerified ? "Hold Verified" : "Record Hold Verification"}
            </button>
            <button
              type="button"
              disabled={busy || incident.status === "RESOLVED"}
              onClick={() => handleVerify(false)}
              className="focus-ring inline-flex items-center gap-1.5 rounded-lg border border-brand-700 bg-white px-3.5 py-1.5 text-sm font-medium text-brand-700 hover:bg-brand-50 disabled:opacity-50"
            >
              <RotateCcw className="h-4 w-4" />
              Return to Planning
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              aria-label="Closure justification"
              value={rationale}
              onChange={(e) => setRationale(e.target.value)}
              placeholder="Closure justification (optional)"
              disabled={incident.status === "RESOLVED"}
              className="focus-ring rounded-lg border border-brand-200 bg-white px-3 py-1.5 text-sm text-[#0B2540] w-56"
            />
            <button
              type="button"
              disabled={busy || incident.status === "RESOLVED"}
              onClick={handleClose}
              title="Premature closure prior to verification returns 409 VERIFICATION_REQUIRED and appends an audit record"
              className="focus-ring inline-flex items-center gap-1.5 rounded-lg bg-[#16A34A] px-3.5 py-1.5 text-sm font-medium text-white hover:bg-[#15803D] disabled:opacity-50"
            >
              <Lock className="h-4 w-4" />
              {incident.status === "RESOLVED" ? "Incident Closed (RESOLVED)" : "Close Incident"}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

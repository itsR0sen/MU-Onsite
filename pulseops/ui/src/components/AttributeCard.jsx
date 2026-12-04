import React, { useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  Database,
  Edit3,
  FileCode2,
  GitCommit,
  Search,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import { formatBst } from "../utils/time.js";

// Renders mechanism attribution, 4 change-source hits, evidence queries, and correction form
export default function AttributeCard({ incident, onSubmitAttribution }) {
  const attr = incident?.attribution;
  const [expandedEvidence, setExpandedEvidence] = useState(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    objectKind: "",
    objectName: "",
    field: "",
    previousValue: "",
    currentValue: "",
    rationale: "",
  });

  if (!attr) return null;

  // Populate and open the R14 attribution correction form with current attribution fields
  const openCorrection = () => {
    setForm({
      objectKind: attr.objectKind || "DestinationRule",
      objectName: attr.objectName || "ledger-service",
      field: attr.field || "trafficPolicy.connectionPool.tcp.maxConnections",
      previousValue: attr.previousValue || "",
      currentValue: attr.currentValue || "",
      rationale: "",
    });
    setEditing(true);
  };

  const handleConfirm = async () => {
    setBusy(true);
    try {
      await onSubmitAttribution(incident.id, { isCorrection: false });
    } finally {
      setBusy(false);
    }
  };

  const handleDecline = async () => {
    setBusy(true);
    try {
      await onSubmitAttribution(incident.id, {
        decline: true,
        rationale: "Operator escalated attribution to manual review",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCorrection = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await onSubmitAttribution(incident.id, { ...form, isCorrection: true });
      setEditing(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card">
      <header className="card-header flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-brand-800 flex items-center gap-2">
              <Search className="h-4 w-4 text-brand-700" />
              Root-Cause Attribution &amp; Evidence
            </h3>
            {attr.status === "NEEDS_REVIEW" ? (
              <span className="badge unknown">UNATTRIBUTED / NEEDS_REVIEW</span>
            ) : attr.confirmedBy ? (
              <span className="badge ok">
                <Check className="h-3.5 w-3.5" />
                Confirmed by {attr.confirmedBy}
              </span>
            ) : (
              <span className="badge ai">
                <Bot className="h-3.5 w-3.5" />
                AI-Proposed
              </span>
            )}
          </div>
          <p className="text-[13px] text-[#334155] mt-0.5">{attr.failureMode}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={handleConfirm}
            className="focus-ring inline-flex items-center gap-1.5 rounded-lg bg-[#16A34A] px-3 py-1.5 text-sm font-medium text-white hover:bg-[#15803D] disabled:opacity-50"
          >
            <Check className="h-4 w-4" />
            {attr.confirmedBy ? "Confirmed" : "Confirm Attribution"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={openCorrection}
            className="focus-ring inline-flex items-center gap-1.5 rounded-lg border border-brand-700 bg-white px-3 py-1.5 text-sm font-medium text-brand-700 hover:bg-brand-50 disabled:opacity-50"
          >
            <Edit3 className="h-4 w-4" />
            Record Correction
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={handleDecline}
            className="focus-ring rounded-lg border border-[#6D28D9]/35 bg-[#EDE9FE] px-3 py-1.5 text-sm font-semibold text-[#6D28D9] hover:bg-[#DDD6FE] disabled:opacity-50"
          >
            Request Manual Review
          </button>
        </div>
      </header>

      <div className="p-4 space-y-4">
<<<<<<< HEAD
        {incident.llmReasoning && incident.llmReasoning.guardrailStatus !== "RULES_ONLY" && (
          <div className="space-y-2">
            {incident.llmReasoning.guardrailStatus === "ACCEPTED" && (
              <div className="rounded-lg border border-brand-300 bg-brand-50 p-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-brand-800">
                    <Bot className="h-4 w-4 text-brand-700" />
                    Live LLM Analysis
                    <span className="rounded-full bg-brand-100 px-2.5 py-0.5 text-[12px] font-semibold text-brand-800 code-inline">
                      {incident.llmReasoning.model || "ollama"}
                    </span>
                    <span className="rounded-full bg-[#DCFCE7] px-2.5 py-0.5 text-[12px] font-semibold text-[#15803D]">
                      5/5 Guardrails Passed
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-[12px] text-[#334155] tabular-nums">
                    {incident.llmReasoning.latencyMs != null && <span>{incident.llmReasoning.latencyMs} ms</span>}
                    {incident.llmReasoning.tokens != null && <span>· {incident.llmReasoning.tokens} tokens</span>}
                  </div>
                </div>
                {incident.llmReasoning.summary && (
                  <p className="text-sm text-[#0B2540] leading-relaxed">{incident.llmReasoning.summary}</p>
                )}
                {incident.llmReasoning.proposal && (
                  <div className="flex flex-wrap items-center gap-2 text-[12px] text-[#334155]">
                    {incident.llmReasoning.proposal.action && (
                      <span className="rounded bg-white border border-brand-200 px-2 py-0.5 code-inline text-[#0B2540]">
                        action: {incident.llmReasoning.proposal.action}
                      </span>
                    )}
                    {Array.isArray(incident.llmReasoning.proposal.evidence) &&
                      incident.llmReasoning.proposal.evidence.length > 0 && (
                        <span className="code-inline">
                          cited evidence: {incident.llmReasoning.proposal.evidence.join(", ")}
                        </span>
                      )}
                  </div>
                )}
              </div>
            )}

            {incident.llmReasoning.guardrailStatus === "REJECTED_FALLBACK" && (
              <div className="rounded-lg border border-[#B45309]/40 bg-[#FEF3C7] p-3.5 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm font-semibold text-[#B45309]">
                  <span className="inline-flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    LLM Output Rejected ({incident.llmReasoning.rejectedBy || "Guardrail"}) — Deterministic Rules Preserved
                  </span>
                  {incident.llmReasoning.model && (
                    <span className="code-inline text-[12px]">{incident.llmReasoning.model}</span>
                  )}
                </div>
                {incident.llmReasoning.guardrailReason && (
                  <p className="text-[13px] text-[#0B2540]">{incident.llmReasoning.guardrailReason}</p>
                )}
              </div>
            )}

            {incident.llmReasoning.guardrailStatus === "CIRCUIT_FALLBACK" && (
              <div className="rounded-lg border border-[#334155]/30 bg-[#E2E8F0] p-3.5 space-y-1">
                <div className="flex items-center gap-2 text-sm font-semibold text-[#334155]">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  LLM Unavailable (Circuit {incident.llmReasoning.circuitState}) — Deterministic Rules Active
                </div>
                <p className="text-[13px] text-[#334155]">
                  {incident.llmReasoning.degradedReason || incident.llmReasoning.guardrailReason}
                </p>
              </div>
            )}
          </div>
        )}

=======
        {/* Quarantined prompt-injection alert banner (Scenario Q) */}
>>>>>>> 9d842a8 (rosen's-update)
        {incident.promptInjectionDetected && (
          <div className="rounded-lg border border-[#B91C1C]/35 bg-[#FEE2E2] p-3.5 space-y-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#B91C1C]">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              InputGuardrail: Prompt Injection Detected (Quarantined as Untrusted Data)
            </div>
            {incident.promptInjectionDetected.map((inj, idx) => (
              <div
                key={idx}
                className="code-block text-[#0B2540] bg-white rounded-lg px-3 py-2 border border-[#B91C1C]/20"
              >
                <span className="text-[#B91C1C] font-semibold">[{inj.source}]</span> {inj.snippet}
              </div>
            ))}
          </div>
        )}

        {/* Inline R14 attribution correction form */}
        {editing && (
          <form onSubmit={handleSaveCorrection} className="rounded-lg border border-brand-300 bg-brand-50 p-3.5 space-y-3">
            <div className="text-sm font-semibold text-brand-800">
              Record Attribution Correction (saved for R14 learning retrieval)
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-sm">
              <input
                aria-label="Object kind"
                value={form.objectKind}
                onChange={(e) => setForm({ ...form, objectKind: e.target.value })}
                placeholder="Object kind"
                className="focus-ring rounded-lg border border-brand-200 bg-white px-3 py-1.5 code-inline text-[#0B2540]"
              />
              <input
                aria-label="Object name"
                value={form.objectName}
                onChange={(e) => setForm({ ...form, objectName: e.target.value })}
                placeholder="Object name"
                className="focus-ring rounded-lg border border-brand-200 bg-white px-3 py-1.5 code-inline text-[#0B2540]"
              />
              <input
                aria-label="Field path"
                value={form.field}
                onChange={(e) => setForm({ ...form, field: e.target.value })}
                placeholder="Field path"
                className="focus-ring sm:col-span-2 rounded-lg border border-brand-200 bg-white px-3 py-1.5 code-inline text-[#0B2540]"
              />
              <input
                aria-label="Previous value"
                value={form.previousValue}
                onChange={(e) => setForm({ ...form, previousValue: e.target.value })}
                placeholder="Previous value"
                className="focus-ring rounded-lg border border-brand-200 bg-white px-3 py-1.5 code-inline text-[#0B2540]"
              />
              <input
                aria-label="Current value"
                value={form.currentValue}
                onChange={(e) => setForm({ ...form, currentValue: e.target.value })}
                placeholder="Current value"
                className="focus-ring rounded-lg border border-brand-200 bg-white px-3 py-1.5 code-inline text-[#0B2540]"
              />
              <input
                aria-label="Correction rationale"
                required
                value={form.rationale}
                onChange={(e) => setForm({ ...form, rationale: e.target.value })}
                placeholder="Technical justification for correction (required)"
                className="focus-ring sm:col-span-2 rounded-lg border border-brand-200 bg-white px-3 py-1.5 text-sm text-[#0B2540]"
              />
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="focus-ring rounded px-3 py-1.5 text-sm text-[#334155] hover:text-[#0B2540]"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="btn-primary focus-ring px-3.5 py-1.5 text-sm"
              >
                Commit Correction
              </button>
            </div>
          </form>
        )}

        {/* Abstention state (NEEDS_REVIEW) vs attributed object/field diff */}
        {attr.status === "NEEDS_REVIEW" ? (
          <div className="rounded-lg border border-[#6D28D9]/35 bg-[#EDE9FE] p-4 space-y-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#6D28D9]">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              NEEDS_REVIEW — System Declined to Guess (Missing Evidence Listed Below)
            </div>
            <ul className="space-y-1.5 text-sm text-[#0B2540] list-disc list-inside">
              {(attr.missingEvidence || []).map((m, i) => (
                <li key={i}>{m}</li>
              ))}
            </ul>
          </div>
        ) : (
          <div className="rounded-lg border border-brand-200 bg-brand-50/70 p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FileCode2 className="h-4 w-4 text-brand-700" />
                <span className="code-inline text-sm font-semibold text-[#0B2540]">
                  {attr.objectKind}/{attr.objectName}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[13px] text-[#334155]">
                <span className="inline-flex items-center gap-1 code-inline">
                  <GitCommit className="h-3.5 w-3.5" />
                  {attr.changeEvent}
                </span>
                {attr.principal && (
                  <span className="rounded-full border border-brand-200 bg-white px-2.5 py-0.5 text-[13px] font-medium text-[#0B2540]">
                    {attr.principal.kind}: {attr.principal.id} ({attr.principal.ageMinutes} min ago)
                  </span>
                )}
              </div>
            </div>

            <div className="rounded-lg border border-brand-200 bg-white p-3 code-block space-y-1">
              <div className="text-[#334155]">{attr.field}</div>
              <div className="text-[#15803D]">− previous: {attr.previousValue}</div>
              <div className="text-[#B91C1C]">+ current:  {attr.currentValue}</div>
              {attr.companionField && (
                <div className="text-[#B45309] pt-1">
                  companion change in commit: {attr.companionField}
                </div>
              )}
            </div>

            {attr.commitMessage && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[13px] text-[#334155]">
                <span className="font-medium text-[#0B2540]">{attr.commitMessage}</span>
                {attr.commitTime && (
                  <span className="tabular-nums" title={`UTC: ${attr.commitTime}`}>
                    Committed {formatBst(attr.commitTime)}
                  </span>
                )}
              </div>
            )}
          </div>
        )}

        {/* 4 Change Sources Audited */}
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <span className="text-[#334155] font-medium inline-flex items-center gap-1.5 mr-1">
            <Database className="h-4 w-4 text-brand-700" />
            Change sources searched:
          </span>
          {(attr.sourcesSearched || []).map((s) => (
            <span
              key={s.source}
              className={`rounded-full px-3 py-0.5 tabular-nums font-semibold ${
                s.hits > 0
                  ? "bg-brand-100 text-brand-700"
                  : "bg-[#E2E8F0] text-[#334155]"
              }`}
            >
              {s.source}: {s.hits}
            </span>
          ))}
        </div>

        {/* Evidence Links */}
        <div className="space-y-2">
          <div className="text-sm font-semibold text-[#0B2540]">
            Linked Telemetry Evidence ({attr.evidence?.length || 0})
          </div>
          <div className="divide-y divide-brand-100 rounded-lg border border-brand-200 bg-white">
            {(attr.evidence || []).map((ev) => {
              const open = expandedEvidence === ev.id;
              return (
                <div key={ev.id} className="px-3.5 py-2.5 text-sm">
                  <button
                    type="button"
                    onClick={() => setExpandedEvidence(open ? null : ev.id)}
                    className="focus-ring w-full text-left flex flex-wrap items-center justify-between gap-2"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-brand-100 px-2.5 py-0.5 text-[13px] font-semibold uppercase text-brand-700">
                        {ev.kind}
                      </span>
                      <span className="code-inline text-brand-800">{ev.id}</span>
                      <span className="text-[#0B2540]">{ev.summary}</span>
                    </div>
                    <span className="inline-flex items-center gap-1.5 rounded-md bg-brand-100 px-2.5 py-1 text-[13px] font-semibold text-brand-700 hover:bg-brand-200/70">
                      <Terminal className="h-3.5 w-3.5" />
                      {open ? "Hide query" : `Query (${ev.backend})`}
                    </span>
                  </button>
                  {open && (
                    <pre className="mt-2.5 rounded-lg border border-brand-200 bg-brand-50 p-3 code-block text-[#0B2540] overflow-x-auto">
                      {ev.query}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Ruled-Out Hypotheses & Correlation Gaps */}
        {(attr.joinGaps?.length > 0 || attr.ruledOut?.length > 0) && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1 text-sm">
            <div className="space-y-1.5">
              <div className="font-semibold text-[#0B2540]">Ruled-Out Alternatives</div>
              <ul className="space-y-1.5 text-[#334155] list-disc list-inside leading-relaxed">
                {(attr.ruledOut || []).map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>
            {attr.joinGaps?.length > 0 && (
              <div className="space-y-1.5">
                <div className="font-semibold text-[#334155]">Reported Correlation Gaps (R9)</div>
                <div className="space-y-1.5">
                  {attr.joinGaps.map((g, i) => (
                    <div key={i} className="rounded-lg border border-[#334155]/25 bg-[#E2E8F0] px-3 py-1.5 text-[13px] font-medium text-[#334155]">
                      GAP: {g}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

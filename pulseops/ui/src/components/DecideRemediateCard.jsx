import React, { useEffect, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Edit3,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  XCircle,
} from "lucide-react";

const AUTONOMY_LEVELS = ["L0", "L1", "L2", "L3"];

// Displays edge blast radius, 7-guard Safety Chain verdicts, approval controls, and ladder actions
export default function DecideRemediateCard({
  incident,
  actions,
  onChangeAutonomy,
  onApprovePlan,
  onExecuteAction,
}) {
  const [editingPlan, setEditingPlan] = useState(false);
  const [editedTarget, setEditedTarget] = useState("");
  const [rationale, setRationale] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setEditingPlan(false);
    setEditedTarget("");
    setRationale("");
  }, [incident?.id]);

  if (!incident) return null;

  const primaryAction = incident.ladder?.[incident.ladder.length - 1] || incident.ladder?.[0];

  const handleOpenEdit = () => {
    setEditedTarget(primaryAction?.target || "");
    setRationale("");
    setEditingPlan(true);
  };

  // Record human plan approval, rejection, escalation, or edited target
  const handleApproval = async (decision, withEdit = false) => {
    setBusy(true);
    try {
      await onApprovePlan(incident.id, {
        decision,
        rationale: rationale || `${decision} via Operator Console`,
        editedTarget: withEdit ? editedTarget : null,
      });
      setEditingPlan(false);
    } finally {
      setBusy(false);
    }
  };

<<<<<<< HEAD
  const handleExecute = async (actionItem, overrideKey = null) => {
=======
  // Execute remediation action or replay previous idempotencyKey to verify exact-once semantics
  const handleExecute = async (actionItem, reuseKey = false) => {
>>>>>>> 9d842a8 (rosen's-update)
    setBusy(true);
    const key = overrideKey || `key-${incident.id}-${actionItem.action}-${Date.now()}`;
    try {
      await onExecuteAction(incident.id, {
        action: actionItem.action,
        target: actionItem.target,
        idempotencyKey: key,
      });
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
            Blast Radius, Safety Controls &amp; Remediation
          </h3>
          <p className="text-[13px] text-[#334155] mt-0.5">{incident.severityReason}</p>
        </div>

        <div className="flex items-center gap-2 text-sm">
          <span className="text-brand-800 font-semibold">Autonomy:</span>
          <div className="inline-flex rounded-lg border border-brand-200 bg-white p-0.5">
            {AUTONOMY_LEVELS.map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => onChangeAutonomy(incident.id, lvl)}
                className={`focus-ring rounded-md px-2.5 py-0.5 text-[13px] transition-colors duration-150 ${
                  incident.autonomyLevel === lvl
                    ? "bg-brand-700 text-white font-semibold"
                    : "text-[#334155] hover:text-brand-800"
                }`}
              >
                {lvl}
              </button>
            ))}
          </div>
        </div>
      </header>

      <div className="p-4 space-y-4">
        {incident.fluxWarning && (
          <div className="rounded-lg border border-[#B45309]/35 bg-[#FEF3C7] px-3.5 py-2.5 text-sm text-[#B45309] font-medium flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{incident.fluxWarning}</span>
          </div>
        )}

        {/* Blast Radius */}
        {incident.blastRadius && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm border-b border-brand-200 pb-4">
            <div>
              <div className="text-[#334155] mb-1.5 font-semibold">Affected Edge Services</div>
              <div className="flex flex-wrap gap-1.5">
                {incident.blastRadius.affectedServices.map((s) => (
                  <span key={s} className="badge sev1">
                    {s}
                  </span>
                ))}
              </div>
            </div>
            <div>
              <div className="text-[#334155] mb-1.5 font-semibold">Affected Routes</div>
              <div className="flex flex-wrap gap-1.5">
                {incident.blastRadius.affectedRoutes.map((r) => (
                  <span key={r} className="rounded-full border border-brand-200 bg-brand-100 px-3 py-0.5 text-[13px] text-brand-800 font-medium">
                    {r}
                  </span>
                ))}
              </div>
            </div>
            <div>
              <div className="text-[#334155] mb-1.5 font-semibold">Excluded Off-Path Services</div>
              <div className="flex flex-wrap gap-1.5">
                {incident.blastRadius.excludedOffPath.map((s) => (
                  <span key={s} className="badge degraded">
                    {s}
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Safety Chain Panel */}
        <div className="space-y-2">
          <div className="text-sm font-semibold text-[#0B2540]">
            Safety Chain Verdicts (Code-Enforced Outside the Model)
          </div>
          <div className="divide-y divide-brand-100 rounded-lg border border-brand-200 bg-white">
            {(incident.safetyChain || []).map((g, i) => (
              <div key={i} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-sm">
                <div className="flex items-center gap-2.5">
                  <span className={g.passed ? "badge ok" : "badge refused"}>
                    {g.passed ? (
                      <ShieldCheck className="h-3.5 w-3.5" />
                    ) : (
                      <ShieldX className="h-3.5 w-3.5" />
                    )}
                    {g.passed ? "PASS" : "REFUSED"}
                  </span>
                  <span className={g.passed ? "font-semibold text-[#0B2540]" : "font-semibold text-[#B91C1C]"}>
                    {g.guard}
                  </span>
                </div>
                <span className={g.passed ? "text-[#334155]" : "text-[#B91C1C] font-medium"}>
                  {g.reason}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Recovery Ladder & Human Checkpoints */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-[#0B2540]">
                Ordered Recovery Ladder
              </span>
              <span className="badge ai">
                <Bot className="h-3.5 w-3.5" />
                AI-Proposed Plan
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => handleApproval("approve")}
                className="focus-ring inline-flex items-center gap-1.5 rounded-lg bg-[#16A34A] px-3 py-1.5 text-sm font-medium text-white hover:bg-[#15803D] disabled:opacity-50"
              >
                <CheckCircle2 className="h-4 w-4" />
                {incident.approval?.decision === "approved" ? "Approved" : "Approve"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleOpenEdit}
                className="focus-ring inline-flex items-center gap-1.5 rounded-lg border border-brand-700 bg-white px-3 py-1.5 text-sm font-medium text-brand-700 hover:bg-brand-50"
              >
                <Edit3 className="h-4 w-4" />
                Edit Plan
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => handleApproval("escalate")}
                className="focus-ring inline-flex items-center gap-1.5 rounded-lg border border-brand-700 bg-white px-3 py-1.5 text-sm font-medium text-brand-700 hover:bg-brand-50"
              >
                <ShieldAlert className="h-4 w-4" />
                Escalate
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => handleApproval("reject")}
                className="focus-ring inline-flex items-center gap-1.5 rounded-lg bg-[#DC2626] px-3 py-1.5 text-sm font-medium text-white hover:bg-[#B91C1C]"
              >
                <XCircle className="h-4 w-4" />
                Reject
              </button>
            </div>
          </div>

          {editingPlan && (
            <div className="rounded-lg border border-brand-300 bg-brand-50 p-3.5 space-y-2.5 text-sm">
              <div className="font-semibold text-brand-800">
                Modify Remediation Target (logged as R14 operator correction)
              </div>
              <input
                aria-label="Edited target"
                value={editedTarget}
                onChange={(e) => setEditedTarget(e.target.value)}
                className="focus-ring w-full rounded-lg border border-brand-200 bg-white px-3 py-1.5 code-inline text-[#0B2540]"
              />
              <input
                aria-label="Edit rationale"
                value={rationale}
                onChange={(e) => setRationale(e.target.value)}
                placeholder="Technical justification for modification"
                className="focus-ring w-full rounded-lg border border-brand-200 bg-white px-3 py-1.5 text-sm text-[#0B2540]"
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingPlan(false)}
                  className="px-3 py-1.5 text-[#334155] hover:text-[#0B2540]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => handleApproval("approve", true)}
                  className="btn-primary px-3.5 py-1.5"
                >
                  Save &amp; Approve
                </button>
              </div>
            </div>
          )}

          <div className="divide-y divide-brand-100 rounded-lg border border-brand-200 bg-white">
            {(incident.ladder || []).map((item) => {
              const executedAction = [...(actions || [])]
                .reverse()
                .find((a) => a.action === item.action && a.idempotencyKey);
              return (
                <div key={item.id} className="p-3.5 flex flex-wrap items-center justify-between gap-3 text-sm">
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[#334155]">Step {item.step}</span>
                      <span className="code-inline font-semibold text-[#0B2540]">{item.action}</span>
                      <span className="rounded-full bg-brand-100 px-2.5 py-0.5 text-[13px] text-brand-700 font-medium">
                        {item.idempotencyClass}
                      </span>
                      <span className="rounded-full bg-brand-100 px-2.5 py-0.5 text-[13px] text-brand-700 font-medium">
                        {item.reversible ? "Reversible" : "Irreversible"}
                      </span>
                      <span className={item.requiresApproval ? "badge hold" : "badge ok"}>
                        {item.autonomy} · {item.requiresApproval ? "Held for Approval" : "Guardrail Safe"}
                      </span>
                    </div>
                    <div className="code-inline text-[#334155]">{item.target}</div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleExecute(item)}
                      className="btn-primary focus-ring inline-flex items-center gap-1.5 px-3.5 py-1.5 text-sm disabled:opacity-50"
                    >
                      <Play className="h-3.5 w-3.5" />
                      Execute
                    </button>
                    {executedAction && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleExecute(item, executedAction.idempotencyKey)}
                        title={`Replay idempotencyKey: ${executedAction.idempotencyKey}`}
                        className="focus-ring inline-flex items-center gap-1.5 rounded-lg border border-[#B45309]/40 bg-[#FEF3C7] px-3 py-1.5 text-sm font-semibold text-[#B45309] hover:bg-[#FDE68A] disabled:opacity-50"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        Replay Idempotency Key
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {actions?.length > 0 && (
            <div className="rounded-lg border border-[#15803D]/35 bg-[#DCFCE7] px-3.5 py-2.5 text-sm space-y-1">
              <div className="text-[#15803D] font-semibold">Executed Actions ({actions.length})</div>
              {actions.map((a) => (
                <div key={a.id} className="text-[#0B2540] flex flex-wrap justify-between gap-2">
                  <span className="code-inline">
                    {a.id} · {a.action} · key={a.idempotencyKey}
                  </span>
                  <span className="text-[#15803D] font-medium">{a.outcome?.message}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

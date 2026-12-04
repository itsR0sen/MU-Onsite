import React, { useState } from "react";
import type { IncidentDetail } from "../types";

interface Props {
  incident: IncidentDetail;
  onApproveExact: (decision: "approve" | "reject" | "escalate", note: string) => Promise<void>;
  onTakeover: (note: string) => Promise<void>;
  onExecute: (idempotencyKey: string, dryRun: boolean) => Promise<void>;
  onRunSaga: (idempotencyKey: string) => Promise<void>;
  onLoadShed: (idempotencyKey: string, shedPct: number, holdSeconds: number) => Promise<void>;
  onVerify: (payload: {
    cause_removed: boolean;
    symptom_resolved: boolean;
    hold_period_seconds: number;
    observed_hold_seconds: number;
    use_r8_evaluator: boolean;
    reason: string;
  }) => Promise<void>;
  onClose: (note: string) => Promise<void>;
  onRunAgent: (dryRun: boolean) => Promise<void>;
}

export function ExecutionVerificationAndTimelinePanel({
  incident,
  onApproveExact,
  onTakeover,
  onExecute,
  onRunSaga,
  onLoadShed,
  onVerify,
  onClose,
  onRunAgent,
}: Props) {
  const act = incident.plan?.actions?.[0];
  const [approvalNote, setApprovalNote] = useState("");
  const [idemKey, setIdemKey] = useState(`idem-${incident.id}-act1`);
  const [verifyCause, setVerifyCause] = useState(true);
  const [verifySymptom, setVerifySymptom] = useState(true);
  const [holdSec, setHoldSec] = useState(300);
  const [observedHoldSec, setObservedHoldSec] = useState(300);
  const [useR8, setUseR8] = useState(false);
  const [verifyReason, setVerifyReason] = useState("Post-remediation cause and symptom verified");
  const [closureNote, setClosureNote] = useState("Verified recovered; closing incident with human record.");
  const [shedPct, setShedPct] = useState(30);
  const [shedHold, setShedHold] = useState(120);

  const ver = incident.verification;
  const closure = incident.closure_record;
  const trajectories = incident.agent_trajectories ?? [];
  const latestTraj = trajectories[trajectories.length - 1] ?? null;
  const sagas = incident.gitops_sagas ?? [];
  const latestSaga = sagas[sagas.length - 1] ?? null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* Exact Action Approval, Takeover & Execution */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Approve Exact Action, Human Takeover & Remediation Execution</h3>
          <div className="control-group">
            <span className="badge badge-info">Owner: {incident.owner}</span>
            {incident.taken_over_by && (
              <span className="badge badge-purple">
                Taken Over by {incident.taken_over_by} ({incident.taken_over_at_bst})
              </span>
            )}
            {incident.approved_action && (
              <span className="badge badge-ok">
                Approved: {incident.approved_action.plan_id}/{incident.approved_action.action_id} by{" "}
                {incident.approved_action.approved_by}
              </span>
            )}
          </div>
        </div>

        <div className="diff-card" style={{ borderLeftColor: "#38bdf8" }}>
          <strong>Exact Target Action:</strong>{" "}
          <code>
            {incident.plan.plan_id} / {act?.action_id ?? "ACT-1"}
          </code>{" "}
          · Ladder: <code>{act?.ladder_level ?? "roll_back"}</code> · Target:{" "}
          <code>{act?.target ?? "unattributed"}</code> · Field: <code>{act?.field ?? "—"}</code> (
          <span className="diff-before">{act?.from_value ?? "—"}</span> →{" "}
          <span className="diff-after">{act?.to_value ?? "—"}</span>)
        </div>

        <div className="form-grid">
          <label className="field-label">
            Approval / Takeover Note
            <input
              className="input"
              value={approvalNote}
              onChange={(e) => setApprovalNote(e.target.value)}
              placeholder="Operator decision note"
            />
          </label>
          <label className="field-label">
            Idempotency Key (Shared Across Retries / Replays)
            <input className="input" value={idemKey} onChange={(e) => setIdemKey(e.target.value)} />
          </label>
        </div>

        <div className="control-group" style={{ marginBottom: 10 }}>
          <button
            className="btn btn-ok"
            onClick={() => onApproveExact("approve", approvalNote || "Approved exact remediation action")}
          >
            Approve Exact Action ({act?.action_id ?? "ACT-1"})
          </button>
          <button
            className="btn btn-danger"
            onClick={() => onApproveExact("reject", approvalNote || "Rejected proposed action")}
          >
            Reject Action
          </button>
          <button
            className="btn btn-warn"
            onClick={() => onApproveExact("escalate", approvalNote || "Escalated to senior on-call")}
          >
            Escalate
          </button>
          <button
            className="btn btn-primary"
            onClick={() => onTakeover(approvalNote || "Human operator taking over incident command")}
          >
            Human Take Over
          </button>
        </div>

        <div className="control-group">
          <button className="btn" onClick={() => onExecute(idemKey, true)}>
            Dry-Run Action
          </button>
          <button className="btn btn-primary" onClick={() => onExecute(idemKey, false)}>
            Execute / Idempotent Replay
          </button>
          <button className="btn btn-primary" onClick={() => onRunSaga(`saga-${idemKey}`)}>
            Run GitOps Remediation Saga (PR)
          </button>
        </div>

        {latestSaga && (
          <div style={{ marginTop: 12 }}>
            <div className="xs muted" style={{ marginBottom: 4 }}>
              <strong>Latest GitOps Saga ({latestSaga.saga_id}):</strong> Status{" "}
              <span className={`badge ${latestSaga.status === "COMPLETED" ? "badge-ok" : "badge-warn"}`}>
                {latestSaga.status}
              </span>{" "}
              · Out-of-band cluster write: <code>{String(latestSaga.out_of_band_cluster_write)}</code>
              {latestSaga.escalation_reason ? ` · ${latestSaga.escalation_reason}` : ""}
            </div>
            <div className="table-wrap">
              <table className="ops-table">
                <thead>
                  <tr>
                    <th>Step</th>
                    <th>Name</th>
                    <th>Actor</th>
                    <th>Outcome</th>
                    <th>Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {latestSaga.steps.map((st) => (
                    <tr key={st.step_number}>
                      <td>#{st.step_number}</td>
                      <td><code>{st.step_name}</code></td>
                      <td className="xs">{st.actor}</td>
                      <td>
                        <span className={`badge ${st.outcome === "SUCCEEDED" ? "badge-ok" : "badge-danger"}`}>
                          {st.outcome}
                        </span>
                      </td>
                      <td className="xs">{st.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>

      {/* Verification State, Held Load-Shedding & Human Closure */}
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <h3 className="card-title">Verification State (R8 Cause, Symptom & Hold)</h3>
            <span className={`badge ${incident.verified ? "badge-ok" : "badge-warn"}`}>
              {incident.verified ? "VERIFIED" : "UNVERIFIED"}
            </span>
          </div>

          {ver && (
            <div className="diff-card" style={{ borderLeftColor: ver.recovered ? "#22c55e" : "#f59e0b" }}>
              <div>
                Cause Removed: <span className={`badge ${ver.cause_removed ? "badge-ok" : "badge-danger"}`}>{String(ver.cause_removed)}</span>{" "}
                Symptom Resolved: <span className={`badge ${ver.symptom_resolved ? "badge-ok" : "badge-danger"}`}>{String(ver.symptom_resolved)}</span>{" "}
                Hold: <code>{ver.observed_hold_seconds}s / {ver.hold_period_seconds}s</code>{" "}
                ({ver.hold_period_satisfied ? "SATISFIED" : "INCOMPLETE"})
              </div>
              <div className="xs" style={{ marginTop: 4 }}>{ver.summary}</div>
              {ver.metastable_storm?.detected && (
                <div className="xs" style={{ marginTop: 6, color: "#fde68a" }}>
                  <strong>Metastable Retry Storm Detected:</strong> {ver.metastable_storm.rationale}
                </div>
              )}
            </div>
          )}

          <div className="form-grid">
            <label className="field-label">
              Required Hold (s)
              <input className="input" type="number" value={holdSec} onChange={(e) => setHoldSec(Number(e.target.value))} />
            </label>
            <label className="field-label">
              Observed Hold (s)
              <input
                className="input"
                type="number"
                value={observedHoldSec}
                onChange={(e) => setObservedHoldSec(Number(e.target.value))}
              />
            </label>
          </div>
          <div className="control-group small" style={{ marginBottom: 8 }}>
            <label>
              <input type="checkbox" checked={verifyCause} onChange={(e) => setVerifyCause(e.target.checked)} /> Cause Removed
            </label>
            <label>
              <input type="checkbox" checked={verifySymptom} onChange={(e) => setVerifySymptom(e.target.checked)} /> Symptom Resolved
            </label>
            <label>
              <input type="checkbox" checked={useR8} onChange={(e) => setUseR8(e.target.checked)} /> Evaluate via R8 Counters
            </label>
          </div>
          <input
            className="input"
            style={{ width: "100%", marginBottom: 8 }}
            value={verifyReason}
            onChange={(e) => setVerifyReason(e.target.value)}
            placeholder="Verification summary"
          />
          <button
            className="btn btn-ok"
            onClick={() =>
              onVerify({
                cause_removed: verifyCause,
                symptom_resolved: verifySymptom,
                hold_period_seconds: holdSec,
                observed_hold_seconds: observedHoldSec,
                use_r8_evaluator: useR8,
                reason: verifyReason,
              })
            }
          >
            Record Verification Check
          </button>

          <hr style={{ borderColor: "#1f3050", margin: "12px 0" }} />
          <div className="xs muted" style={{ marginBottom: 6 }}>
            <strong>Metastable Retry Storm Relief (Single Held Load-Shedding Step — No Loops):</strong>
          </div>
          <div className="control-group">
            <input
              className="input"
              style={{ width: 70 }}
              type="number"
              value={shedPct}
              onChange={(e) => setShedPct(Number(e.target.value))}
              title="Shed %"
            />
            <span className="xs muted">% for</span>
            <input
              className="input"
              style={{ width: 70 }}
              type="number"
              value={shedHold}
              onChange={(e) => setShedHold(Number(e.target.value))}
              title="Hold seconds"
            />
            <span className="xs muted">s</span>
            <button
              className="btn btn-warn"
              onClick={() => onLoadShed(`shed-${incident.id}-${shedPct}`, shedPct, shedHold)}
            >
              Apply Held Load-Shedding
            </button>
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <h3 className="card-title">Human Incident Closure & Error Budget</h3>
            <span className={`badge ${incident.closed ? "badge-ok" : "badge-info"}`}>
              {incident.closed ? "CLOSED" : "OPEN"}
            </span>
          </div>

          {closure ? (
            <div className="diff-card" style={{ borderLeftColor: "#22c55e" }}>
              <strong>Closed by {closure.closed_by}</strong> at <code>{closure.closed_at_dhaka}</code>
              <div className="xs" style={{ marginTop: 4 }}>{closure.note}</div>
              <div className="xs" style={{ marginTop: 4 }}>
                Error Budget Consumed: <strong>{closure.error_budget_consumed_pct.toFixed(4)}%</strong> (
                {closure.error_budget_consumed_failures} failures) · Remaining:{" "}
                <strong>{closure.error_budget_remaining_pct.toFixed(4)}%</strong>
              </div>
            </div>
          ) : (
            <>
              <p className="xs muted" style={{ marginTop: 0 }}>
                Incident cannot be closed until cause-removed + symptom-resolved + hold-period verification succeeds.
                Automated/bot actors are strictly refused (human closure record required).
              </p>
              <label className="field-label" style={{ marginBottom: 10 }}>
                Human Closure Record Note
                <input
                  className="input"
                  value={closureNote}
                  onChange={(e) => setClosureNote(e.target.value)}
                />
              </label>
              <button className="btn btn-ok" onClick={() => onClose(closureNote)}>
                Close Incident (Human Record)
              </button>
            </>
          )}
        </section>
      </div>

      {/* AI Reasoning & Bounded R15/R16 Agent Trajectory */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">AI Reasoning & Bounded Agent Trajectory (R15 / R16)</h3>
          <div className="control-group">
            <span className={`badge ${incident.processing_state === "COMPLETED" ? "badge-ok" : "badge-danger"}`}>
              Reasoning: {incident.reasoning.adapter} · {incident.processing_state}
            </span>
            <button className="btn btn-primary" onClick={() => onRunAgent(true)}>
              Run Bounded Agent (Dry-Run)
            </button>
          </div>
        </div>

        <p className="small" style={{ marginTop: 0 }}>
          {incident.reasoning.narrative}{" "}
          <span className="xs muted">
            (Calibrated probability: <code>{String(Boolean(incident.reasoning.confidence_is_calibrated_probability))}</code>)
          </span>
        </p>

        {incident.reasoning.processing_failure && (
          <div className="diff-card" style={{ borderLeftColor: "#ef4444" }}>
            <strong>Reasoning Processing Failure ({incident.reasoning.processing_failure.code}):</strong>{" "}
            {incident.reasoning.processing_failure.message} —{" "}
            <span className="xs muted">{incident.reasoning.processing_failure.detail}</span>
          </div>
        )}

        {incident.reasoning.injection_flags.length > 0 && (
          <div className="diff-card" style={{ borderLeftColor: "#ef4444" }}>
            <strong>Prompt Injection Flagged & Ignored (Scenario Q):</strong>{" "}
            <code className="xs">{JSON.stringify(incident.reasoning.injection_flags)}</code>
          </div>
        )}

        {incident.reasoning.guardrail_rejections.length > 0 && (
          <div className="diff-card" style={{ borderLeftColor: "#f59e0b" }}>
            <strong>Code Guardrail Rejections:</strong>{" "}
            <code className="xs">{JSON.stringify(incident.reasoning.guardrail_rejections)}</code>
          </div>
        )}

        {latestTraj ? (
          <>
            <div className="xs muted" style={{ margin: "8px 0" }}>
              Outcome: <strong>{latestTraj.final_outcome}</strong> · Steps: {latestTraj.total_steps} · Tool calls:{" "}
              {latestTraj.tool_calls_executed} · Tokens: {latestTraj.tokens_used} · Elapsed:{" "}
              {latestTraj.elapsed_seconds.toFixed(3)}s · Autonomy Unchanged:{" "}
              <code>{String(latestTraj.autonomy_unchanged)}</code> · Direct State Mutated:{" "}
              <code>{String(latestTraj.direct_state_mutated)}</code>
            </div>
            <div className="table-wrap">
              <table className="ops-table">
                <thead>
                  <tr>
                    <th>Step</th>
                    <th>Time (BST)</th>
                    <th>Phase / Tool</th>
                    <th>Status</th>
                    <th>Guardrail / Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {latestTraj.steps.map((st) => (
                    <tr key={st.step_number}>
                      <td>#{st.step_number}</td>
                      <td className="xs"><code>{st.timestamp_dhaka}</code></td>
                      <td className="xs">
                        <strong>{st.phase}</strong> {st.tool_name ? `· ${st.tool_name}` : ""}
                      </td>
                      <td>
                        <span className={`badge ${st.status === "OK" ? "badge-ok" : "badge-danger"}`}>
                          {st.status}
                        </span>
                      </td>
                      <td className="xs">
                        {st.guardrail_layer ? <span className="badge badge-warn">{st.guardrail_layer}</span> : null}{" "}
                        {st.reason}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p className="xs muted" style={{ margin: 0 }}>
            Click &ldquo;Run Bounded Agent (Dry-Run)&rdquo; to execute the allowlisted 8-tool agent loop and inspect
            its step-by-step trajectory.
          </p>
        )}
      </section>

      {/* Audit Timeline */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Event-Sourced Audit Timeline (Asia/Dhaka UTC+06:00)</h3>
          <span className="badge badge-info">{(incident.history ?? []).length} events</span>
        </div>
        <div className="table-wrap">
          <table className="ops-table">
            <thead>
              <tr>
                <th>Timestamp (BST)</th>
                <th>Event Type</th>
                <th>Actor</th>
                <th>Note</th>
              </tr>
            </thead>
            <tbody>
              {(incident.history ?? []).map((ev, i) => (
                <tr key={i}>
                  <td className="xs"><code>{ev.timestamp_bst}</code></td>
                  <td><code>{ev.event_type}</code></td>
                  <td className="xs">{ev.actor}</td>
                  <td className="xs">{ev.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

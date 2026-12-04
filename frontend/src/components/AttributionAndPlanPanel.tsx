import React, { useEffect, useState } from "react";
import type {
  AttributionCandidate,
  IncidentDetail,
  RecoveryLadderRung,
  SafetyCheckResponse,
} from "../types";

interface Props {
  incident: IncidentDetail;
  ladder: RecoveryLadderRung[];
  safetyCheck: SafetyCheckResponse | null;
  safetyMode: "out_of_band" | "gitops_pr";
  safetyLadder: string;
  onChangeSafetyParams: (mode: "out_of_band" | "gitops_pr", ladderLevel: string) => void;
  onSubmitAttribution: (payload: {
    decline?: boolean;
    mode?: "confirm" | "correct" | "decline";
    reason?: string;
    object_kind?: string;
    object_name?: string;
    field?: string;
    previous_value?: string;
    current_value?: string;
    change_event?: string;
    ruled_out?: string[];
  }) => Promise<void>;
  onEditOrRejectPlan: (payload: {
    ladder_level?: string;
    target?: string;
    field?: string;
    to_value?: string;
    note?: string;
    reject?: boolean;
  }) => Promise<void>;
}

export function AttributionAndPlanPanel({
  incident,
  ladder,
  safetyCheck,
  safetyMode,
  safetyLadder,
  onChangeSafetyParams,
  onSubmitAttribution,
  onEditOrRejectPlan,
}: Props) {
  const r10 = incident.r10_attribution;
  const r2 = incident.r2;
  const currentAction = incident.plan?.actions?.[0];

  const [objKind, setObjKind] = useState(r2.object_kind ?? "DestinationRule");
  const [objName, setObjName] = useState(r2.object_name ?? "");
  const [attrField, setAttrField] = useState(r2.field ?? "");
  const [prevVal, setPrevVal] = useState(r2.previous_value ?? "");
  const [currVal, setCurrVal] = useState(r2.current_value ?? "");
  const [changeEv, setChangeEv] = useState(r2.change_event ?? "");
  const [attrReason, setAttrReason] = useState("");

  const [planLadder, setPlanLadder] = useState(currentAction?.ladder_level ?? "roll_back");
  const [planTarget, setPlanTarget] = useState(currentAction?.target ?? "");
  const [planField, setPlanField] = useState(currentAction?.field ?? "");
  const [planToValue, setPlanToValue] = useState(currentAction?.to_value ?? "");
  const [planNote, setPlanNote] = useState("");

  useEffect(() => {
    setObjKind(r2.object_kind ?? "DestinationRule");
    setObjName(r2.object_name ?? "");
    setAttrField(r2.field ?? "");
    setPrevVal(r2.previous_value ?? "");
    setCurrVal(r2.current_value ?? "");
    setChangeEv(r2.change_event ?? "");
  }, [incident.id, r2.object_kind, r2.object_name, r2.field, r2.previous_value, r2.current_value, r2.change_event]);

  useEffect(() => {
    setPlanLadder(currentAction?.ladder_level ?? "roll_back");
    setPlanTarget(currentAction?.target ?? "");
    setPlanField(currentAction?.field ?? "");
    setPlanToValue(currentAction?.to_value ?? "");
  }, [incident.id, currentAction?.ladder_level, currentAction?.target, currentAction?.field, currentAction?.to_value]);

  const loadCandidateIntoForm = (c: AttributionCandidate) => {
    setObjKind(c.object_kind ?? "DestinationRule");
    setObjName(c.object_name ?? "");
    setAttrField(c.field ?? "");
    setPrevVal(c.previous_value ?? "");
    setCurrVal(c.current_value ?? "");
    setChangeEv(c.commit_sha ?? c.change_event_id);
    setAttrReason(`Selected ranked candidate #${c.rank} (${c.change_event_id})`);
  };

  const corrections = incident.corrections ?? [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* R10 Ranked Attribution + Ruled-Out Alternatives */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Mechanism Attribution & Ruled-Out Alternatives (R10)</h3>
          <div className="control-group">
            <span className={`badge ${r10?.abstained ? "badge-warn" : "badge-ok"}`}>
              {r10?.abstained ? "ABSTAINED" : r10?.status ?? "ATTRIBUTED"}
            </span>
            {r10?.classification && (
              <span className="badge badge-info">
                Mechanism: {r10.classification.primary_mechanism}
              </span>
            )}
            {r10?.mesh_topology?.mode && (
              <span className="badge badge-purple">
                Mesh: {r10.mesh_topology.mode}
                {r10.mesh_topology.waypoint_proxy ? ` (${r10.mesh_topology.waypoint_proxy})` : ""}
              </span>
            )}
          </div>
        </div>

        {r10 ? (
          <>
            <p className="xs muted" style={{ marginTop: 0 }}>
              Change sources searched: <code>{r10.sources_searched.join(", ")}</code> · Counts:{" "}
              <code>{JSON.stringify(r10.source_event_counts)}</code>
            </p>

            {r10.abstained && (
              <div className="diff-card" style={{ borderLeftColor: "#f59e0b" }}>
                <strong>Attribution Abstained:</strong> {r10.abstention_reason}
                {r10.missing_evidence.length > 0 && (
                  <ul className="xs" style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                    {r10.missing_evidence.map((m, idx) => (
                      <li key={idx}>{m}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {r10.ranked_candidates.length > 0 && (
              <>
                <h4 className="xs muted" style={{ margin: "8px 0 6px" }}>RANKED CANDIDATES</h4>
                <div className="table-wrap">
                  <table className="ops-table">
                    <thead>
                      <tr>
                        <th>Rank</th>
                        <th>Object & Field Diff</th>
                        <th>Event & Source</th>
                        <th>Author / Merger / Bot</th>
                        <th>Evidence & Rationale</th>
                        <th>Select</th>
                      </tr>
                    </thead>
                    <tbody>
                      {r10.ranked_candidates.map((c) => (
                        <tr key={c.change_event_id}>
                          <td>
                            <strong>#{c.rank}</strong>
                            <div className="xs muted">{c.score.toFixed(1)} ({c.mechanism_match})</div>
                          </td>
                          <td>
                            <strong>
                              {c.object_kind}/{c.object_name}
                            </strong>
                            <div className="xs">
                              <code>{c.field}</code>:{" "}
                              <span className="diff-before">{c.previous_value ?? "—"}</span> →{" "}
                              <span className="diff-after">{c.current_value ?? "—"}</span>
                            </div>
                          </td>
                          <td className="xs">
                            <code>{c.change_event_id}</code> ({c.change_source})
                            <div>SHA: <code>{c.commit_sha ?? "—"}</code></div>
                          </td>
                          <td className="xs">
                            Author: <code>{c.author ?? "—"}</code>
                            <div>Merger: <code>{c.merger ?? "—"}</code></div>
                            <div>Bot/SA: <code>{c.bot_or_service_account ?? "—"}</code></div>
                          </td>
                          <td className="xs">
                            {c.rationale}
                            <div className="muted">Evidence: {c.supporting_evidence_ids.join(", ")}</div>
                          </td>
                          <td>
                            <button className="btn" onClick={() => loadCandidateIntoForm(c)}>
                              Load
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}

            <h4 className="xs muted" style={{ margin: "12px 0 6px" }}>
              RULED-OUT ALTERNATIVES ({r10.ruled_out_candidates.length})
            </h4>
            {r10.ruled_out_candidates.length === 0 ? (
              <p className="xs muted" style={{ margin: 0 }}>No alternative changes ruled out.</p>
            ) : (
              <div className="table-wrap">
                <table className="ops-table">
                  <thead>
                    <tr>
                      <th>Candidate</th>
                      <th>Field Change</th>
                      <th>Author / Source</th>
                      <th>Why Ruled Out</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r10.ruled_out_candidates.map((rc) => (
                      <tr key={rc.change_event_id}>
                        <td>
                          <code>{rc.change_event_id}</code> · {rc.object_kind}/{rc.object_name}
                        </td>
                        <td className="xs">
                          <code>{rc.field}</code> ({rc.previous_value ?? "—"} → {rc.current_value ?? "—"})
                        </td>
                        <td className="xs">
                          {rc.author ?? "—"} ({rc.change_source})
                        </td>
                        <td className="xs muted">{rc.rationale}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : (
          <p className="small muted">No R10 attribution record available.</p>
        )}
      </section>

      {/* Human Confirm / Correct / Decline Attribution */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Confirm, Correct, or Decline Attribution</h3>
          <span className="badge badge-info">Human Decision: {incident.human_decision_state}</span>
        </div>
        <div className="form-grid">
          <label className="field-label">
            Object Kind
            <input className="input" value={objKind} onChange={(e) => setObjKind(e.target.value)} />
          </label>
          <label className="field-label">
            Object Name
            <input className="input" value={objName} onChange={(e) => setObjName(e.target.value)} />
          </label>
          <label className="field-label">
            Field
            <input className="input" value={attrField} onChange={(e) => setAttrField(e.target.value)} />
          </label>
          <label className="field-label">
            Previous Value
            <input className="input" value={prevVal} onChange={(e) => setPrevVal(e.target.value)} />
          </label>
          <label className="field-label">
            Current Value
            <input className="input" value={currVal} onChange={(e) => setCurrVal(e.target.value)} />
          </label>
          <label className="field-label">
            Change Event / Commit
            <input className="input" value={changeEv} onChange={(e) => setChangeEv(e.target.value)} />
          </label>
        </div>
        <label className="field-label" style={{ marginBottom: 10 }}>
          Operator Rationale / Correction Note
          <input
            className="input"
            value={attrReason}
            onChange={(e) => setAttrReason(e.target.value)}
            placeholder="Explain why you confirmed, corrected, or declined this attribution"
          />
        </label>
        <div className="control-group">
          <button
            className="btn btn-ok"
            onClick={() =>
              onSubmitAttribution({
                mode: "confirm",
                reason: attrReason || "Confirmed attribution",
                object_kind: objKind,
                object_name: objName,
                field: attrField,
                previous_value: prevVal,
                current_value: currVal,
                change_event: changeEv,
                ruled_out: (r10?.ruled_out_candidates ?? []).map((x) => x.change_event_id),
              })
            }
          >
            Confirm Attribution
          </button>
          <button
            className="btn btn-primary"
            onClick={() =>
              onSubmitAttribution({
                mode: "correct",
                reason: attrReason || "Corrected attribution fields",
                object_kind: objKind,
                object_name: objName,
                field: attrField,
                previous_value: prevVal,
                current_value: currVal,
                change_event: changeEv,
                ruled_out: (r10?.ruled_out_candidates ?? []).map((x) => x.change_event_id),
              })
            }
          >
            Save Attribution Correction
          </button>
          <button
            className="btn btn-warn"
            onClick={() =>
              onSubmitAttribution({
                decline: true,
                mode: "decline",
                reason: attrReason || "Insufficient evidence; declining attribution for manual review",
              })
            }
          >
            Decline Attribution (UNATTRIBUTED)
          </button>
        </div>
      </section>

      {/* Edit / Reject Plan + Safety Chain Trace */}
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <h3 className="card-title">Edit or Reject Remediation Plan</h3>
            <span className="badge badge-info">
              {incident.plan.plan_id} · {incident.plan.status ?? "PROPOSED"}
            </span>
          </div>
          <div className="form-grid">
            <label className="field-label">
              Recovery Ladder Rung
              <select className="select" value={planLadder} onChange={(e) => setPlanLadder(e.target.value)}>
                {ladder.map((r) => (
                  <option key={r.ladder_level} value={r.ladder_level}>
                    #{r.rank} {r.ladder_level} ({r.blast_radius_level})
                  </option>
                ))}
              </select>
            </label>
            <label className="field-label">
              Target Object
              <input className="input" value={planTarget} onChange={(e) => setPlanTarget(e.target.value)} />
            </label>
            <label className="field-label">
              Field
              <input className="input" value={planField} onChange={(e) => setPlanField(e.target.value)} />
            </label>
            <label className="field-label">
              Target Value (To)
              <input className="input" value={planToValue} onChange={(e) => setPlanToValue(e.target.value)} />
            </label>
          </div>
          <label className="field-label" style={{ marginBottom: 10 }}>
            Edit / Rejection Note
            <input
              className="input"
              value={planNote}
              onChange={(e) => setPlanNote(e.target.value)}
              placeholder="Explain plan modification or rejection"
            />
          </label>
          <div className="control-group">
            <button
              className="btn btn-primary"
              onClick={() =>
                onEditOrRejectPlan({
                  ladder_level: planLadder,
                  target: planTarget,
                  field: planField,
                  to_value: planToValue,
                  note: planNote || "Operator edited remediation plan",
                  reject: false,
                })
              }
            >
              Save Plan Edit
            </button>
            <button
              className="btn btn-danger"
              onClick={() =>
                onEditOrRejectPlan({
                  reject: true,
                  note: planNote || "Operator rejected remediation plan",
                })
              }
            >
              Reject Plan (Return to Review)
            </button>
          </div>
        </section>

        <section className="card">
          <div className="card-header">
            <h3 className="card-title">Safety & Approval Reasons (8-Guard Chain)</h3>
            <div className="control-group">
              <select
                className="select"
                value={safetyMode}
                onChange={(e) =>
                  onChangeSafetyParams(e.target.value as "out_of_band" | "gitops_pr", safetyLadder)
                }
              >
                <option value="out_of_band">Mode: out_of_band</option>
                <option value="gitops_pr">Mode: gitops_pr</option>
              </select>
              <select
                className="select"
                value={safetyLadder}
                onChange={(e) => onChangeSafetyParams(safetyMode, e.target.value)}
              >
                {ladder.map((r) => (
                  <option key={r.ladder_level} value={r.ladder_level}>
                    {r.ladder_level}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {safetyCheck ? (
            <>
              <div
                className="diff-card"
                style={{ borderLeftColor: safetyCheck.safety_chain.allowed ? "#22c55e" : "#ef4444" }}
              >
                <strong>
                  {safetyCheck.safety_chain.allowed
                    ? "ALLOWED — All 8 safety guards passed"
                    : `REFUSED by guard '${safetyCheck.safety_chain.blocking_guard}'`}
                </strong>
                <div className="xs" style={{ marginTop: 3 }}>{safetyCheck.safety_chain.reason}</div>
                {safetyCheck.safety_chain.recommended_alternative && (
                  <div className="xs muted" style={{ marginTop: 3 }}>
                    Recommended: {safetyCheck.safety_chain.recommended_alternative}
                  </div>
                )}
              </div>
              <div className="table-wrap">
                <table className="ops-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Guard</th>
                      <th>Result</th>
                      <th>Reason & Evidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {safetyCheck.safety_chain.trace.map((g) => (
                      <tr key={g.guard_name}>
                        <td>{g.order}</td>
                        <td><code>{g.guard_name}</code></td>
                        <td>
                          <span className={`badge ${g.passed ? "badge-ok" : "badge-danger"}`}>
                            {g.passed ? "PASS" : "REFUSE"}
                          </span>
                        </td>
                        <td className="xs">
                          {g.reason}
                          {Object.keys(g.evidence || {}).length > 0 && (
                            <div className="muted"><code>{JSON.stringify(g.evidence)}</code></div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <p className="small muted">Loading safety guard trace...</p>
          )}
        </section>
      </div>

      {/* Ordered 7-Rung Recovery Ladder */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Ordered Recovery Ladder (7 Rungs)</h3>
        </div>
        <div className="table-wrap">
          <table className="ops-table">
            <thead>
              <tr>
                <th>Rank</th>
                <th>Rung</th>
                <th>Idempotency</th>
                <th>Reversible</th>
                <th>Blast Radius</th>
                <th>Approval Need</th>
                <th>Preconditions</th>
              </tr>
            </thead>
            <tbody>
              {ladder.map((r) => (
                <tr key={r.ladder_level}>
                  <td>#{r.rank}</td>
                  <td>
                    <code>{r.ladder_level}</code>
                    <div className="xs muted">{r.description}</div>
                  </td>
                  <td className="xs">{r.idempotency_class}</td>
                  <td className="xs">{r.reversible ? "Yes" : "No"}</td>
                  <td>
                    <span className={`badge ${r.blast_radius_level === "HIGH" ? "badge-danger" : r.blast_radius_level === "MEDIUM" ? "badge-warn" : "badge-ok"}`}>
                      {r.blast_radius_level}
                    </span>
                  </td>
                  <td className="xs"><code>{r.approval_need}</code></td>
                  <td className="xs muted">{r.preconditions.join("; ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Persisted Corrections ("What Changed") */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Persisted Corrections — What Changed ({corrections.length})</h3>
        </div>
        {corrections.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>
            No operator corrections recorded on this incident yet. Confirm/correct attribution, edit/reject the plan,
            take over ownership, or update SLO config to see persisted Before → After diffs here.
          </p>
        ) : (
          corrections
            .slice()
            .reverse()
            .map((c) => (
              <div key={c.id} className="diff-card">
                <div>
                  <strong>{c.id}</strong> · <span className="badge badge-purple">{c.entity}:{c.action}</span> ·{" "}
                  <code>{c.timestamp_bst}</code> · <strong>{c.actor}</strong>
                </div>
                {c.reason && <div className="xs muted" style={{ marginTop: 2 }}>{c.reason}</div>}
                {c.changed_fields.length > 0 ? (
                  <div className="xs" style={{ marginTop: 5 }}>
                    {c.changed_fields.map((cf, i) => (
                      <div key={i}>
                        <code>{cf.field}</code>:{" "}
                        <span className="diff-before">{JSON.stringify(cf.before)}</span> →{" "}
                        <span className="diff-after">{JSON.stringify(cf.after)}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="xs muted" style={{ marginTop: 4 }}>
                    Confirmed existing values with no field delta.
                  </div>
                )}
              </div>
            ))
        )}
      </section>
    </div>
  );
}

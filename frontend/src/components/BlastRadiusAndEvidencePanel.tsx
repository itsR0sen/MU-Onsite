import React, { useState } from "react";
import type { EvidenceRef, IncidentDetail } from "../types";

interface Props {
  incident: IncidentDetail;
}

export function BlastRadiusAndEvidencePanel({ incident }: Props) {
  const r3 = incident.r3_blast_radius;
  const r9 = incident.r9_correlation;
  const [selectedEvidence, setSelectedEvidence] = useState<EvidenceRef | null>(null);
  const [showMermaid, setShowMermaid] = useState(false);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {/* R3 Blast Radius */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Blast Radius & Impact Isolation (R3)</h3>
          <div className="control-group">
            <span className={`badge ${incident.severity === "SEV-1" ? "badge-sev-1" : incident.severity === "SEV-2" ? "badge-sev-2" : "badge-info"}`}>
              {incident.severity}
            </span>
            <span className={`badge ${r3?.on_edge_request_path ? "badge-danger" : "badge-ok"}`}>
              {r3?.on_edge_request_path ? "On Edge Request Path" : "Off-Edge Path"}
            </span>
            {r3?.single_pod_isolated && <span className="badge badge-warn">Single-Pod Isolated</span>}
          </div>
        </div>

        {r3 ? (
          <>
            <p className="small" style={{ marginTop: 0 }}>
              <strong>Severity Basis:</strong> {r3.severity_reason}{" "}
              <span className="xs muted">
                (Used raw log count? <code>{String(r3.severity_used_raw_log_count)}</code>; raw logs observed:{" "}
                {r3.raw_log_count_observed})
              </span>
            </p>

            <div className="grid-3" style={{ marginBottom: 12 }}>
              <div className="kpi-box">
                <div className="kpi-label">User-Visible vs Internal Attempts</div>
                <div className="kpi-value">
                  {(r3.retry_amplification.user_visible_error_rate * 100).toFixed(2)}% vs{" "}
                  {(r3.retry_amplification.internal_attempt_error_rate * 100).toFixed(2)}%
                </div>
                <div className="kpi-sub">
                  UV: {r3.retry_amplification.user_visible_errors}/{r3.retry_amplification.user_visible_requests} ·
                  Internal: {r3.retry_amplification.internal_failed_attempts}/
                  {r3.retry_amplification.internal_total_attempts}
                </div>
              </div>

              <div className="kpi-box">
                <div className="kpi-label">Retry Amplification (Counters)</div>
                <div className="kpi-value">
                  {r3.retry_amplification.overall_amplification_factor.toFixed(2)}x
                </div>
                <div className="kpi-sub">
                  Retry attempts: {r3.retry_amplification.internal_retry_attempts} · Failed-req amp:{" "}
                  {r3.retry_amplification.failed_request_amplification_factor.toFixed(2)}x
                </div>
              </div>

              <div className="kpi-box">
                <div className="kpi-label">Alert-Storm Grouping</div>
                <div className="kpi-value">
                  {r3.alert_storm.is_alert_storm ? `Grouped (${r3.alert_storm.alert_count} alerts)` : "Single Incident"}
                </div>
                <div className="kpi-sub">
                  Key: <code>{r3.alert_storm.incident_group_key}</code>
                </div>
              </div>
            </div>

            <div className="grid-2 small">
              <div>
                <strong>Affected Edge Journeys:</strong>{" "}
                {r3.affected_edge_journeys.length ? r3.affected_edge_journeys.join(" → ") : "None"}
                <br />
                <strong>Affected Routes:</strong>{" "}
                {r3.affected_routes.length ? r3.affected_routes.join(", ") : "None"}
                <br />
                <strong>Affected Pods:</strong>{" "}
                {r3.affected_pods.length ? r3.affected_pods.join(", ") : "None / fleet-wide"}
                <br />
                <strong>Affected Merchants:</strong>{" "}
                {r3.affected_merchants.length ? r3.affected_merchants.join(", ") : "None isolated"}
              </div>
              <div>
                <strong>Unaffected Services:</strong>{" "}
                <span className="muted">
                  {r3.unaffected_services.length ? r3.unaffected_services.join(", ") : "None"}
                </span>
                <br />
                <strong>Unaffected Routes:</strong>{" "}
                <span className="muted">
                  {r3.unaffected_routes.length ? r3.unaffected_routes.join(", ") : "None"}
                </span>
                <br />
                <strong>Unaffected Merchants:</strong>{" "}
                <span className="muted">
                  {r3.unaffected_merchants.length ? r3.unaffected_merchants.join(", ") : "None"}
                </span>
                <br />
                <strong>Replicas:</strong>{" "}
                {r3.healthy_replicas !== null && r3.desired_replicas !== null
                  ? `${r3.healthy_replicas} / ${r3.desired_replicas} healthy`
                  : "Not pod-scoped"}
              </div>
            </div>
          </>
        ) : (
          <p className="small muted">No blast-radius analysis attached.</p>
        )}
      </section>

      {/* R9 Evidence Links, Queries & Evidence Graph */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Evidence Links, Queries & Correlation Graph (R9)</h3>
          {r9 && (
            <div className="control-group">
              <span className="badge badge-info">
                Claims: {r9.claims.length} · Nodes: {r9.evidence_graph.nodes.length} · Edges:{" "}
                {r9.evidence_graph.edges.length}
              </span>
              <button className="btn" onClick={() => setShowMermaid((v) => !v)}>
                {showMermaid ? "Hide Mermaid Graph" : "Show Mermaid Graph"}
              </button>
            </div>
          )}
        </div>

        {r9 ? (
          <>
            <p className="xs muted" style={{ marginTop: 0 }}>
              Source: <code>{r9.source_location}</code> · Click any Evidence ID below to inspect its exact PromQL /
              LogQL / TraceQL / change query and normalized labels.
            </p>

            {selectedEvidence && (
              <div className="diff-card" style={{ borderLeftColor: "#38bdf8", marginBottom: 12 }}>
                <div className="card-header" style={{ marginBottom: 6 }}>
                  <strong>
                    Evidence Inspector · <code>{selectedEvidence.evidence_id}</code> ({selectedEvidence.kind})
                  </strong>
                  <button className="btn" onClick={() => setSelectedEvidence(null)}>
                    Close
                  </button>
                </div>
                <div className="query-pill">{selectedEvidence.query_or_source}</div>
                <div className="xs muted" style={{ marginTop: 6 }}>
                  Normalized Labels: <code>{JSON.stringify(selectedEvidence.normalized_labels)}</code>
                </div>
              </div>
            )}

            <div className="table-wrap">
              <table className="ops-table">
                <thead>
                  <tr>
                    <th>Claim</th>
                    <th>Status</th>
                    <th>Supporting Evidence Links</th>
                    <th>Contradicting Evidence Links</th>
                  </tr>
                </thead>
                <tbody>
                  {r9.claims.map((cl) => (
                    <tr key={cl.claim_id}>
                      <td>
                        <strong>{cl.claim_id}</strong>: {cl.statement}
                        <div className="xs muted">{cl.notes}</div>
                      </td>
                      <td>
                        <span className={`badge ${cl.status === "SUPPORTED" ? "badge-ok" : "badge-warn"}`}>
                          {cl.status}
                        </span>
                      </td>
                      <td>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                          {cl.supporting_evidence.map((ev) => (
                            <button
                              key={ev.evidence_id}
                              className="btn"
                              style={{ padding: "2px 6px", fontSize: 11 }}
                              onClick={() => setSelectedEvidence(ev)}
                              title={ev.query_or_source}
                            >
                              {ev.evidence_id} ({ev.kind})
                            </button>
                          ))}
                        </div>
                      </td>
                      <td>
                        {cl.contradicting_evidence.length === 0 ? (
                          <span className="xs muted">None</span>
                        ) : (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                            {cl.contradicting_evidence.map((ev) => (
                              <button
                                key={ev.evidence_id}
                                className="btn btn-danger"
                                style={{ padding: "2px 6px", fontSize: 11 }}
                                onClick={() => setSelectedEvidence(ev)}
                                title={ev.query_or_source}
                              >
                                {ev.evidence_id} ({ev.kind})
                              </button>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {r9.span_topology_assessments && r9.span_topology_assessments.length > 0 && (
              <div style={{ marginTop: 10 }}>
                <strong className="xs muted">ORPHAN / MISSING SPAN ASSESSMENTS (Evidence, Not Proof of Failure):</strong>
                {r9.span_topology_assessments.map((s, i) => (
                  <div key={i} className="xs" style={{ marginTop: 4 }}>
                    <code>{s.trace_id}</code> · <span className="badge badge-warn">{s.pattern}</span> · proves failure:{" "}
                    <code>{String(s.proves_service_failure)}</code> — {s.explanation}
                  </div>
                ))}
              </div>
            )}

            {showMermaid && (
              <pre
                style={{
                  marginTop: 10,
                  background: "#07101f",
                  padding: 10,
                  borderRadius: 8,
                  overflowX: "auto",
                  fontSize: 11,
                  border: "1px solid #1e3459",
                }}
              >
                {r9.evidence_graph.mermaid}
              </pre>
            )}
          </>
        ) : (
          <p className="small muted">No R9 correlation graph available.</p>
        )}
      </section>
    </div>
  );
}

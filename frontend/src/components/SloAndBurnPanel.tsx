import React, { useEffect, useState } from "react";
import type { IncidentDetail, SloConfigResponse } from "../types";

interface Props {
  incident: IncidentDetail;
  sloConfig: SloConfigResponse | null;
  canEditSlo: boolean;
  onPatchSlo: (
    service: string,
    payload: { objective?: number; window_days?: number; exclusions?: Record<string, boolean> }
  ) => Promise<void>;
}

export function SloAndBurnPanel({ incident, sloConfig, canEditSlo, onPatchSlo }: Props) {
  const slo = incident.slo_summary;
  const defaultExcl = sloConfig?.slo_defaults?.exclusions ?? {
    exclude_canary: true,
    exclude_mesh_rejected: true,
    exclude_retries: true,
  };
  const svcExcl = sloConfig?.service_slos?.[incident.service]?.exclusions ?? {};
  const mergedExcl = { ...defaultExcl, ...svcExcl };

  const [objective, setObjective] = useState(String(incident.r1.objective ?? 0.999));
  const [windowDays, setWindowDays] = useState(String(slo?.window_days ?? 30));
  const [excludeCanary, setExcludeCanary] = useState(Boolean(mergedExcl.exclude_canary ?? true));
  const [excludeMesh, setExcludeMesh] = useState(Boolean(mergedExcl.exclude_mesh_rejected ?? true));
  const [excludeRetries, setExcludeRetries] = useState(Boolean(mergedExcl.exclude_retries ?? true));

  useEffect(() => {
    setObjective(String(incident.r1.objective ?? 0.999));
    setWindowDays(String(slo?.window_days ?? 30));
    setExcludeCanary(Boolean(mergedExcl.exclude_canary ?? true));
    setExcludeMesh(Boolean(mergedExcl.exclude_mesh_rejected ?? true));
    setExcludeRetries(Boolean(mergedExcl.exclude_retries ?? true));
  }, [incident.id, incident.r1.objective, slo?.window_days, mergedExcl.exclude_canary, mergedExcl.exclude_mesh_rejected, mergedExcl.exclude_retries]);

  const dataGaps = incident.data_gaps ?? [];
  const pipeHealth = incident.pipeline_health;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div className="grid-3">
        <div className="kpi-box">
          <div className="kpi-label">User-Visible SLI ({incident.service})</div>
          <div className="kpi-value">
            {((1 - incident.r1.user_visible_error_rate) * 100).toFixed(3)}%
          </div>
          <div className="kpi-sub">
            {incident.r1.user_visible_errors} / {incident.r1.user_visible_total} errors (Raw:{" "}
            {incident.r1.raw_errors} / {incident.r1.raw_total})
          </div>
        </div>

        <div className="kpi-box">
          <div className="kpi-label">Short Window Burn (5m)</div>
          <div className="kpi-value" style={{ color: "#f87171" }}>
            {slo?.burn_rate?.short_window_rate ?? incident.r1.short_burn_rate_5m ?? incident.r1.burn_rate}x
          </div>
          <div className="kpi-sub">Objective {(incident.r1.objective * 100).toFixed(2)}%</div>
        </div>

        <div className="kpi-box">
          <div className="kpi-label">Long Window Burn (1h · Clean Prior)</div>
          <div className="kpi-value" style={{ color: "#fbbf24" }}>
            {slo?.burn_rate?.clean_prior_55m_1h_rate ?? incident.r1.long_burn_rate_1h_clean_prior ?? "N/A"}x
          </div>
          <div className="kpi-sub">
            Steady-rate extrapolation: {slo?.burn_rate?.steady_rate_1h_rate ?? incident.r1.long_burn_rate_1h_steady ?? "N/A"}x
          </div>
        </div>

        <div className="kpi-box">
          <div className="kpi-label">Error Budget Remaining ({slo?.error_budget?.window_days ?? 30}d)</div>
          <div className="kpi-value" style={{ color: "#86efac" }}>
            {slo?.error_budget ? `${slo.error_budget.budget_remaining_pct.toFixed(2)}%` : "N/A"}
          </div>
          <div className="kpi-sub">
            Consumed: {slo?.error_budget?.budget_consumed_pct.toFixed(2) ?? 0}% (
            {slo?.error_budget?.budget_consumed_failures ?? 0} failures)
          </div>
        </div>
      </div>

      {/* Both Burn Windows Table */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Both Burn Windows (R1 / R8 Four-Tier Multi-Window Ladder)</h3>
          <span className="badge badge-info">
            Assumption: {slo?.burn_rate?.assumption_mode ?? "clean_prior"} · Traffic Tier:{" "}
            {slo?.traffic_tier ?? "HIGH"}
          </span>
        </div>
        {slo?.burn_rate ? (
          <>
            <p className="xs muted" style={{ marginTop: 0 }}>
              Long-window assumption explicitly labeled: <code>{slo.burn_rate.long_window_assumption}</code>
            </p>
            <div className="table-wrap">
              <table className="ops-table">
                <thead>
                  <tr>
                    <th>Tier</th>
                    <th>Long / Short</th>
                    <th>Threshold</th>
                    <th>Short Window Burn</th>
                    <th>Long Window Burn</th>
                    <th>Long-Window Assumption</th>
                    <th>ANDed Alert</th>
                  </tr>
                </thead>
                <tbody>
                  {slo.burn_rate.tiers.map((t) => (
                    <tr key={t.tier}>
                      <td>Tier {t.tier}</td>
                      <td>
                        <code>
                          {t.long_window} / {t.short_window}
                        </code>
                      </td>
                      <td>{t.threshold}x</td>
                      <td>
                        <strong>{t.short_burn_rate !== null ? `${t.short_burn_rate}x` : "N/A"}</strong>{" "}
                        <span className={`badge ${t.short_window_firing ? "badge-danger" : "badge-ok"}`}>
                          {t.short_window_firing ? "OVER" : "OK"}
                        </span>
                      </td>
                      <td>
                        <strong>{t.long_burn_rate !== null ? `${t.long_burn_rate}x` : "N/A"}</strong>{" "}
                        <span className={`badge ${t.long_window_firing ? "badge-danger" : "badge-ok"}`}>
                          {t.long_window_firing ? "OVER" : "OK"}
                        </span>
                      </td>
                      <td className="xs muted">{t.long_window_assumption}</td>
                      <td>
                        <span className={`badge ${t.firing ? "badge-danger" : "badge-ok"}`}>
                          {t.firing ? `FIRING (${t.action})` : t.suppressed_by_low_traffic_guard ? "GUARDED" : "NOT FIRING"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <p className="small muted">No stored SLO burn-window summary attached to this incident.</p>
        )}
      </section>

      {/* SLO Config Editor + Exclusions & Counterfactuals */}
      <div className="grid-2">
        <section className="card">
          <div className="card-header">
            <h3 className="card-title">SLO & Exclusions Configuration (Live Recompute)</h3>
            {!canEditSlo && <span className="badge badge-warn">Read-only for current role</span>}
          </div>
          <div className="form-grid">
            <label className="field-label">
              SLO Objective (0.5 - 0.9999)
              <input
                className="input"
                type="number"
                step="0.001"
                value={objective}
                onChange={(e) => setObjective(e.target.value)}
              />
            </label>
            <label className="field-label">
              Window Days
              <input
                className="input"
                type="number"
                value={windowDays}
                onChange={(e) => setWindowDays(e.target.value)}
              />
            </label>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 10 }} className="small">
            <label>
              <input type="checkbox" checked={excludeCanary} onChange={(e) => setExcludeCanary(e.target.checked)} />{" "}
              Exclude canary route traffic (still surfaced separately)
            </label>
            <label>
              <input type="checkbox" checked={excludeMesh} onChange={(e) => setExcludeMesh(e.target.checked)} />{" "}
              Exclude mesh local rate-limit rejections (429)
            </label>
            <label>
              <input type="checkbox" checked={excludeRetries} onChange={(e) => setExcludeRetries(e.target.checked)} />{" "}
              Exclude retried attempts (attempt_number &gt; 1)
            </label>
          </div>
          <button
            className="btn btn-primary"
            onClick={() =>
              onPatchSlo(incident.service, {
                objective: Number(objective),
                window_days: Number(windowDays),
                exclusions: {
                  exclude_canary: excludeCanary,
                  exclude_mesh_rejected: excludeMesh,
                  exclude_retries: excludeRetries,
                },
              })
            }
          >
            Apply SLO & Recompute Stored Incidents
          </button>
        </section>

        <section className="card">
          <div className="card-header">
            <h3 className="card-title">Exclusions Applied & Counterfactuals</h3>
          </div>
          {slo?.exclusions_applied?.length ? (
            <div className="table-wrap">
              <table className="ops-table">
                <thead>
                  <tr>
                    <th>Rule</th>
                    <th>State</th>
                    <th>Removed</th>
                    <th>Counterfactual Error Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {slo.exclusions_applied.map((ex) => (
                    <tr key={ex.rule_id}>
                      <td>
                        <strong>{ex.label}</strong>
                        <div className="xs muted">{ex.explanation}</div>
                      </td>
                      <td>
                        <span className={`badge ${ex.enabled ? "badge-info" : "badge-warn"}`}>
                          {ex.enabled ? "ON" : "OFF"}
                        </span>
                      </td>
                      <td>
                        {ex.removed_requests} req ({ex.removed_errors} err)
                      </td>
                      <td>{(ex.counterfactual_error_rate_without_rule * 100).toFixed(2)}%</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="small muted">No exclusions summary recorded.</p>
          )}
        </section>
      </div>

      {/* Data Gaps & Pipeline Health */}
      <section className="card">
        <div className="card-header">
          <h3 className="card-title">Data Gaps & Telemetry Pipeline Health ({dataGaps.length})</h3>
          <span className={`badge ${pipeHealth?.degraded ? "badge-warn" : "badge-ok"}`}>
            Pipeline: {pipeHealth?.mode ?? "NORMAL"}
            {pipeHealth?.degradation_labels?.length ? ` (${pipeHealth.degradation_labels.join(", ")})` : ""}
          </span>
        </div>
        {dataGaps.length === 0 ? (
          <p className="small muted" style={{ margin: 0 }}>
            No telemetry scrape gaps, dropped exemplars, missing stats, or failed correlation joins detected.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="ops-table">
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Code</th>
                  <th>Severity</th>
                  <th>Details</th>
                  <th>Related IDs</th>
                </tr>
              </thead>
              <tbody>
                {dataGaps.map((g, idx) => (
                  <tr key={`${g.code}-${idx}`}>
                    <td><code>{g.source}</code></td>
                    <td><code>{g.code}</code></td>
                    <td>
                      <span className={`badge ${g.severity === "critical" ? "badge-danger" : "badge-warn"}`}>
                        {g.severity}
                      </span>
                    </td>
                    <td>{g.message}</td>
                    <td className="xs">{g.evidence_ids.length ? g.evidence_ids.join(", ") : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

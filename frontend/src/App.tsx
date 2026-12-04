import React, { useCallback, useEffect, useState } from "react";
import { ApiError, opsApi } from "./api";
import { AttributionAndPlanPanel } from "./components/AttributionAndPlanPanel";
import { BlastRadiusAndEvidencePanel } from "./components/BlastRadiusAndEvidencePanel";
import { ExecutionVerificationAndTimelinePanel } from "./components/ExecutionVerificationAndTimelinePanel";
import { RoleAndControlBar } from "./components/RoleAndControlBar";
import { SloAndBurnPanel } from "./components/SloAndBurnPanel";
import type {
  DemoRole,
  HealthResponse,
  IncidentDetail,
  RecoveryLadderRung,
  SafetyCheckResponse,
  ScenarioItem,
  SloConfigResponse,
} from "./types";

const DEFAULT_ROLES: DemoRole[] = [
  {
    id: "sre-oncall",
    label: "Site reliability engineer on call",
    actor: "sre-demo@kolapata.example",
    permissions: ["view", "attribute", "propose_plan", "approve", "execute", "verify", "close", "escalate", "edit_slo"],
  },
  {
    id: "platform-eng",
    label: "Platform engineer (mesh & GitOps)",
    actor: "platform-demo@kolapata.example",
    permissions: ["view", "attribute", "propose_plan", "approve", "execute", "verify", "close", "escalate", "edit_slo"],
  },
  {
    id: "service-owner",
    label: "Service owner (affected team)",
    actor: "service-owner@kolapata.example",
    permissions: ["view", "attribute", "approve", "escalate"],
  },
  {
    id: "eng-manager",
    label: "Engineering manager",
    actor: "manager-demo@kolapata.example",
    permissions: ["view", "approve", "close"],
  },
];

type DetailTab = "overview" | "slo" | "blast" | "attribution" | "execution";

export function App() {
  const [roles, setRoles] = useState<DemoRole[]>(DEFAULT_ROLES);
  const [activeRole, setActiveRole] = useState<DemoRole>(DEFAULT_ROLES[0]);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [sloConfig, setSloConfig] = useState<SloConfigResponse | null>(null);
  const [ladder, setLadder] = useState<RecoveryLadderRung[]>([]);
  const [scenarios, setScenarios] = useState<ScenarioItem[]>([]);
  const [incidents, setIncidents] = useState<IncidentDetail[]>([]);
  const [selected, setSelected] = useState<IncidentDetail | null>(null);
  const [safetyCheck, setSafetyCheck] = useState<SafetyCheckResponse | null>(null);
  const [safetyMode, setSafetyMode] = useState<"out_of_band" | "gitops_pr">("out_of_band");
  const [safetyLadder, setSafetyLadder] = useState<string>("roll_back");

  const [corrected, setCorrected] = useState<boolean>(true);
  const [filterSeverity, setFilterSeverity] = useState<string>("");
  const [filterStatus, setFilterStatus] = useState<string>("");
  const [activeTab, setActiveTab] = useState<DetailTab>("overview");
  const [banner, setBanner] = useState<{ kind: "info" | "error" | "warn"; text: string } | null>(null);

  const loadSafety = useCallback(
    async (incidentId: string, mode: "out_of_band" | "gitops_pr", rung: string) => {
      try {
        const res = await opsApi.safetyCheck(incidentId, mode, rung);
        setSafetyCheck(res);
      } catch {
        setSafetyCheck(null);
      }
    },
    []
  );

  const refresh = useCallback(
    async (selectId?: string) => {
      const [h, incRes, sloRes, ladRes, svcRes] = await Promise.all([
        opsApi.health(),
        opsApi.listIncidents({
          severity: filterSeverity || undefined,
          status: filterStatus || undefined,
        }),
        opsApi.getSlo(),
        opsApi.recoveryLadder(),
        opsApi.services(),
      ]);
      setHealth(h);
      setIncidents(incRes.incidents);
      setSloConfig(sloRes);
      setLadder(ladRes.ladder);
      if (svcRes.demo_roles && svcRes.demo_roles.length > 0) {
        setRoles(svcRes.demo_roles);
      }
      const targetId = selectId || selected?.id;
      if (targetId) {
        const detail = await opsApi.getIncident(targetId);
        setSelected(detail);
        const rung = detail.plan?.actions?.[0]?.ladder_level || safetyLadder;
        await loadSafety(detail.id, safetyMode, rung);
      }
    },
    [filterSeverity, filterStatus, loadSafety, safetyLadder, safetyMode, selected?.id]
  );

  useEffect(() => {
    opsApi
      .scenarios(corrected)
      .then((r) => setScenarios(r.scenarios))
      .catch((e) => setBanner({ kind: "error", text: String(e) }));
  }, [corrected]);

  useEffect(() => {
    refresh().catch((e) => setBanner({ kind: "error", text: String(e) }));
  }, [filterSeverity, filterStatus]); // eslint-disable-line react-hooks/exhaustive-deps

  const runAction = async (fn: () => Promise<string | void>) => {
    try {
      const msg = await fn();
      if (msg) setBanner({ kind: "info", text: msg });
    } catch (err) {
      if (err instanceof ApiError) {
        setBanner({
          kind: err.status === 403 || err.status === 409 ? "warn" : "error",
          text: `${err.message}${err.detail ? ` — ${err.detail}` : ""}`,
        });
      } else {
        setBanner({ kind: "error", text: err instanceof Error ? err.message : String(err) });
      }
    }
  };

  const canEditSlo = activeRole.permissions.includes("edit_slo");

  return (
    <div className="app-shell">
      <header className="topbar">
        <div>
          <div className="brand-title">CHA-BAGAN OPS AI · Operator Command Console</div>
          <div className="brand-sub">
            Collect → Observe → Correlate → Attribute → Decide → Remediate → Verify → Learn (UTC+06:00 BST)
          </div>
        </div>
        <div className="control-group">
          <span className={`badge ${health?.kill_switch ? "badge-danger" : "badge-ok"}`}>
            {health
              ? `${health.status} · Telemetry: ${health.telemetry_mode} · Incidents: ${health.incident_count}`
              : "Connecting..."}
          </span>
          {health?.timestamp_bst && <span className="xs muted">BST: {health.timestamp_bst}</span>}
        </div>
      </header>

      <RoleAndControlBar
        roles={roles}
        activeRole={activeRole}
        onSelectRole={(role) => {
          setActiveRole(role);
          setBanner({
            kind: "info",
            text: `Switched active operator role to ${role.label} (${role.actor}).`,
          });
        }}
        health={health}
        onUpdateControls={(payload) =>
          runAction(async () => {
            const res = await opsApi.updateControls({ ...payload, actor: activeRole.actor });
            await refresh(selected?.id);
            return `Platform controls updated by ${activeRole.actor}: autonomy=${res.autonomy_level}, effective=${res.effective_autonomy_level}, kill_switch=${res.kill_switch}.`;
          })
        }
      />

      {banner && (
        <div className={`banner ${banner.kind}`}>
          <span>{banner.text}</span>
          <button className="btn" onClick={() => setBanner(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="workspace">
        <aside className="sidebar">
          <div>
            <h3 className="card-title" style={{ marginBottom: 6 }}>
              Replay Scenarios (A–Q)
            </h3>
            <label className="xs" style={{ display: "block", marginBottom: 8 }}>
              <input type="checkbox" checked={corrected} onChange={(e) => setCorrected(e.target.checked)} /> Use Section
              17 Corrected Readings
            </label>
            <div className="scenario-grid">
              {scenarios.map((s) => (
                <button
                  key={s.id}
                  className="btn"
                  style={{ textAlign: "left", padding: 7 }}
                  onClick={() =>
                    runAction(async () => {
                      const inc = await opsApi.replay(s.id, corrected, activeRole.actor);
                      await refresh(inc.id);
                      return `Replayed Scenario ${s.id} -> ${inc.id} (${inc.severity} / ${inc.status}).`;
                    })
                  }
                >
                  <strong style={{ color: "#38bdf8" }}>{s.id}</strong>
                  <div className="xs muted" style={{ fontWeight: 400 }}>{s.title}</div>
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="card-header" style={{ marginBottom: 6 }}>
              <h3 className="card-title">Incidents ({incidents.length})</h3>
              <button className="btn" onClick={() => runAction(() => refresh(selected?.id))}>
                Refresh
              </button>
            </div>
            <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
              <select
                className="select"
                style={{ flex: 1 }}
                value={filterSeverity}
                onChange={(e) => setFilterSeverity(e.target.value)}
                aria-label="Filter by severity"
              >
                <option value="">All Severities</option>
                <option value="SEV-1">SEV-1</option>
                <option value="SEV-2">SEV-2</option>
                <option value="SEV-3">SEV-3</option>
                <option value="UNATTRIBUTED">UNATTRIBUTED</option>
              </select>
              <select
                className="select"
                style={{ flex: 1 }}
                value={filterStatus}
                onChange={(e) => setFilterStatus(e.target.value)}
                aria-label="Filter by status"
              >
                <option value="">All Statuses</option>
                <option value="AWAITING_APPROVAL">AWAITING_APPROVAL</option>
                <option value="NEEDS_REVIEW">NEEDS_REVIEW</option>
                <option value="PLANNING">PLANNING</option>
                <option value="VERIFYING">VERIFYING</option>
                <option value="ESCALATED">ESCALATED</option>
                <option value="RESOLVED">RESOLVED</option>
              </select>
            </div>

            {incidents.length === 0 ? (
              <p className="xs muted">No incidents yet. Replay any scenario above to begin.</p>
            ) : (
              incidents.map((inc) => (
                <div
                  key={inc.id}
                  className={`incident-item ${selected?.id === inc.id ? "selected" : ""}`}
                  onClick={() => runAction(() => refresh(inc.id))}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong>{inc.id}</strong>
                    <span
                      className={`badge ${
                        inc.severity === "SEV-1"
                          ? "badge-sev-1"
                          : inc.severity === "SEV-2"
                          ? "badge-sev-2"
                          : "badge-info"
                      }`}
                    >
                      {inc.severity}
                    </span>
                  </div>
                  <div className="xs" style={{ marginTop: 2 }}>
                    Scenario {inc.scenario_id} ({inc.reading_mode}) · <strong>{inc.status}</strong>
                  </div>
                  <div className="xs muted" style={{ marginTop: 2 }}>
                    Owner: {inc.owner} · Burn: {inc.r1.burn_rate}x
                  </div>
                </div>
              ))
            )}
          </div>
        </aside>

        <main className="main-pane">
          {!selected ? (
            <div className="card">
              <h2 style={{ marginTop: 0 }}>Select or Replay an Incident</h2>
              <p className="small muted">
                Replay any Scenario (A–Q) from the sidebar to inspect SLO & exclusions, both burn windows, data gaps,
                blast radius, evidence links & queries, ranked attribution with ruled-out alternatives, ordered
                recovery ladder, 8-guard safety reasons, bounded AI trajectory, audit timeline, and verification state.
              </p>
            </div>
          ) : (
            <>
              <section className="card">
                <div className="card-header">
                  <div>
                    <h2 style={{ margin: 0, fontSize: 18 }}>
                      {selected.id} · Scenario {selected.scenario_id} ({selected.service})
                    </h2>
                    <div className="xs muted" style={{ marginTop: 2 }}>
                      Created BST: <code>{selected.created_at_bst}</code> · Reading: <code>{selected.reading_mode}</code> ·
                      Owner: <strong>{selected.owner}</strong> · Corrections Persisted:{" "}
                      <strong>{(selected.corrections ?? []).length}</strong>
                    </div>
                  </div>
                  <div className="control-group">
                    <span
                      className={`badge ${
                        selected.severity === "SEV-1"
                          ? "badge-sev-1"
                          : selected.severity === "SEV-2"
                          ? "badge-sev-2"
                          : "badge-info"
                      }`}
                    >
                      {selected.severity}
                    </span>
                    <span className="badge badge-info">{selected.status}</span>
                    <span className="badge badge-purple">Human: {selected.human_decision_state}</span>
                    {selected.self_heal_active && <span className="badge badge-danger">Self-Heal Controller Active</span>}
                  </div>
                </div>

                <div className="tabs">
                  <button
                    className={`tab-btn ${activeTab === "overview" ? "active" : ""}`}
                    onClick={() => setActiveTab("overview")}
                  >
                    Full Command View
                  </button>
                  <button
                    className={`tab-btn ${activeTab === "slo" ? "active" : ""}`}
                    onClick={() => setActiveTab("slo")}
                  >
                    SLO, Burn Windows & Data Gaps ({(selected.data_gaps ?? []).length})
                  </button>
                  <button
                    className={`tab-btn ${activeTab === "blast" ? "active" : ""}`}
                    onClick={() => setActiveTab("blast")}
                  >
                    Blast Radius & Evidence Queries
                  </button>
                  <button
                    className={`tab-btn ${activeTab === "attribution" ? "active" : ""}`}
                    onClick={() => setActiveTab("attribution")}
                  >
                    Attribution, Ladder, Safety & Diffs ({(selected.corrections ?? []).length})
                  </button>
                  <button
                    className={`tab-btn ${activeTab === "execution" ? "active" : ""}`}
                    onClick={() => setActiveTab("execution")}
                  >
                    Approve, Verify, AI Trajectory & Timeline
                  </button>
                </div>
              </section>

              {(activeTab === "overview" || activeTab === "slo") && (
                <SloAndBurnPanel
                  incident={selected}
                  sloConfig={sloConfig}
                  canEditSlo={canEditSlo}
                  onPatchSlo={(service, payload) =>
                    runAction(async () => {
                      const r = await opsApi.patchSlo(service, { ...payload, actor: activeRole.actor });
                      await refresh(selected.id);
                      return `SLO updated for '${service}'; recomputed ${r.recomputed_incidents.length} stored incident(s).`;
                    })
                  }
                />
              )}

              {(activeTab === "overview" || activeTab === "blast") && (
                <BlastRadiusAndEvidencePanel incident={selected} />
              )}

              {(activeTab === "overview" || activeTab === "attribution") && (
                <AttributionAndPlanPanel
                  incident={selected}
                  ladder={ladder}
                  safetyCheck={safetyCheck}
                  safetyMode={safetyMode}
                  safetyLadder={safetyLadder}
                  onChangeSafetyParams={(mode, rung) => {
                    setSafetyMode(mode);
                    setSafetyLadder(rung);
                    loadSafety(selected.id, mode, rung);
                  }}
                  onSubmitAttribution={(payload) =>
                    runAction(async () => {
                      await opsApi.submitAttribution(selected.id, { ...payload, actor: activeRole.actor });
                      await refresh(selected.id);
                      return `Attribution ${payload.mode ?? "update"} persisted by ${activeRole.actor}.`;
                    })
                  }
                  onEditOrRejectPlan={(payload) =>
                    runAction(async () => {
                      await opsApi.editOrRejectPlan(selected.id, { ...payload, actor: activeRole.actor });
                      await refresh(selected.id);
                      return payload.reject
                        ? `Remediation plan rejected by ${activeRole.actor}.`
                        : `Remediation plan edit persisted by ${activeRole.actor}.`;
                    })
                  }
                />
              )}

              {(activeTab === "overview" || activeTab === "execution") && (
                <ExecutionVerificationAndTimelinePanel
                  incident={selected}
                  onApproveExact={(decision, note) =>
                    runAction(async () => {
                      const act = selected.plan?.actions?.[0];
                      await opsApi.approveExactAction(selected.id, {
                        decision,
                        actor: activeRole.actor,
                        note,
                        plan_id: selected.plan?.plan_id,
                        action_id: act?.action_id ?? "ACT-1",
                      });
                      await refresh(selected.id);
                      return `Decision '${decision}' recorded on ${selected.plan?.plan_id}/${act?.action_id ?? "ACT-1"} by ${activeRole.actor}.`;
                    })
                  }
                  onTakeover={(note) =>
                    runAction(async () => {
                      await opsApi.takeover(selected.id, activeRole.actor, note);
                      await refresh(selected.id);
                      return `${activeRole.actor} took over ownership of ${selected.id}.`;
                    })
                  }
                  onExecute={(idempotencyKey, dryRun) =>
                    runAction(async () => {
                      const act = selected.plan?.actions?.[0];
                      const res = await opsApi.execute(selected.id, {
                        plan_id: selected.plan?.plan_id,
                        action_id: act?.action_id ?? "ACT-1",
                        action: act?.ladder_level,
                        target: act?.target,
                        actor: activeRole.actor,
                        idempotency_key: idempotencyKey,
                        dry_run: dryRun,
                      });
                      await refresh(selected.id);
                      return res.replayed
                        ? `Idempotent replay suppressed for key '${idempotencyKey}' (zero duplicate side effect).`
                        : dryRun
                        ? `Dry-run completed for ${act?.action_id ?? "ACT-1"}.`
                        : `Remediation executed for ${act?.action_id ?? "ACT-1"}.`;
                    })
                  }
                  onRunSaga={(idempotencyKey) =>
                    runAction(async () => {
                      const res = await opsApi.runSaga(selected.id, {
                        actor: activeRole.actor,
                        idempotency_key: idempotencyKey,
                      });
                      await refresh(selected.id);
                      return res.replayed
                        ? `GitOps Saga replay suppressed (${res.saga.saga_id}).`
                        : `GitOps Saga ${res.saga.saga_id} finished with status ${res.saga.status}.`;
                    })
                  }
                  onLoadShed={(idempotencyKey, shedPct, holdSeconds) =>
                    runAction(async () => {
                      const res = await opsApi.applyLoadShedding(selected.id, {
                        actor: activeRole.actor,
                        idempotency_key: idempotencyKey,
                        shed_pct: shedPct,
                        hold_seconds: holdSeconds,
                      });
                      await refresh(selected.id);
                      return res.replayed
                        ? `Held load-shedding replay suppressed.`
                        : `Applied held load-shedding (${shedPct}% for ${holdSeconds}s).`;
                    })
                  }
                  onVerify={(payload) =>
                    runAction(async () => {
                      const updated = await opsApi.verify(selected.id, { ...payload, actor: activeRole.actor });
                      await refresh(selected.id);
                      return updated.verified
                        ? `Recovery verified by ${activeRole.actor}.`
                        : `Verification did not pass — returned to ${updated.status}.`;
                    })
                  }
                  onClose={(note) =>
                    runAction(async () => {
                      await opsApi.close(selected.id, activeRole.actor, note);
                      await refresh(selected.id);
                      return `Incident ${selected.id} closed with human record by ${activeRole.actor}.`;
                    })
                  }
                  onRunAgent={(dryRun) =>
                    runAction(async () => {
                      const traj = await opsApi.runAgent(selected.id, activeRole.actor, dryRun);
                      await refresh(selected.id);
                      return `Bounded agent finished: outcome=${traj.final_outcome}, steps=${traj.total_steps}, rejections=${traj.guardrail_rejections.length}.`;
                    })
                  }
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

import React, { useCallback, useEffect, useState } from "react";
import { AlertOctagon, CheckCircle2, X } from "lucide-react";
import { api } from "./api/client.js";
import TopCommandBar from "./components/TopCommandBar.jsx";
import IncidentList from "./components/IncidentList.jsx";
import LifecycleTimeline from "./components/LifecycleTimeline.jsx";
import ObserveCard from "./components/ObserveCard.jsx";
import AttributeCard from "./components/AttributeCard.jsx";
import DecideRemediateCard from "./components/DecideRemediateCard.jsx";
import VerifyCloseBar from "./components/VerifyCloseBar.jsx";
import AuditTimeline from "./components/AuditTimeline.jsx";
import TrajectoryViewer from "./components/TrajectoryViewer.jsx";
import PlatformHealthTab from "./components/PlatformHealthTab.jsx";
import ServicesTab from "./components/ServicesTab.jsx";

// Main Operator Console shell coordinating incident state, polling, and 4 views
export default function App() {
  const [readyz, setReadyz] = useState(null);
  const [activeTab, setActiveTab] = useState("command");
  const [role, setRole] = useState("SRE");
  const [incidents, setIncidents] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [selectedActions, setSelectedActions] = useState([]);
  const [historyEvents, setHistoryEvents] = useState([]);
  const [trajectorySteps, setTrajectorySteps] = useState([]);
  const [sloConfig, setSloConfig] = useState(null);
  const [services, setServices] = useState([]);
  const [metaHealth, setMetaHealth] = useState(null);
  const [replaying, setReplaying] = useState(false);
  const [feedback, setFeedback] = useState(null);

  // Fetch incident details, audit history, and agent trajectory for the active incident
  const refreshSelected = useCallback(async (incId) => {
    if (!incId) return;
    const [detail, hist, traj] = await Promise.all([
      api.getIncident(incId),
      api.getHistory(incId),
      api.getTrajectory(incId),
    ]);
    setSelectedActions(detail.actions || []);
    setHistoryEvents(hist.events || []);
    setTrajectorySteps(traj.steps || []);
  }, []);

  // Refresh platform readiness, incident list, SLO config, services, and meta-health
  const refreshAll = useCallback(
    async (preferId = null) => {
      const [rz, incRes, sloRes, svcRes, metaRes] = await Promise.all([
        api.getReadyz(),
        api.listIncidents(),
        api.getSlo(),
        api.getServices(),
        api.getMetaHealth(),
      ]);
      setReadyz(rz);
      const list = incRes.incidents || [];
      setIncidents(list);
      setSloConfig(sloRes);
      setServices(svcRes.services || []);
      setMetaHealth(metaRes);

      const targetId = preferId || selectedId || list[0]?.id || null;
      if (targetId && list.some((i) => i.id === targetId)) {
        setSelectedId(targetId);
        await refreshSelected(targetId);
      }
    },
    [refreshSelected, selectedId]
  );

  // Initial load and 5s readiness polling loop
  useEffect(() => {
    refreshAll();
    const timer = setInterval(async () => {
      const rz = await api.getReadyz();
      setReadyz(rz);
    }, 5000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (activeTab === "health") {
      api.getMetaHealth().then(setMetaHealth).catch(() => {});
    }
  }, [activeTab]);

  const handleError = (err) => {
    const p = err?.payload;
    setFeedback({
      kind: "error",
      code: p?.error || `HTTP_${err?.status || 500}`,
      message: p?.message || err?.message || "Operation rejected",
      detail: p?.detail || "",
    });
  };

  const handleSuccess = (code, message, detail = "") => {
    setFeedback({ kind: "success", code, message, detail });
  };

  const handleSelectIncident = async (id) => {
    setSelectedId(id);
    setFeedback(null);
    try {
      await refreshSelected(id);
    } catch (err) {
      handleError(err);
    }
  };

  // Scenario replay, live SLO recomputation, and global kill-switch handlers
  const handleReplayScenario = async (scenarioId, readingMode) => {
    setReplaying(true);
    setFeedback(null);
    try {
      const inc = await api.replayScenario(scenarioId, readingMode, role);
      await refreshAll(inc.id);
      setActiveTab("command");
      handleSuccess(
        "SCENARIO_EXECUTED",
        `Ingested Scenario ${scenarioId} into ${inc.id} (${readingMode} specification reading).`
      );
    } catch (err) {
      handleError(err);
    } finally {
      setReplaying(false);
    }
  };

  const handleUpdateObjective = async (objective) => {
    try {
      await api.patchSlo(objective, role);
      await refreshAll(selectedId);
      handleSuccess(
        "SLO_RECOMPUTED",
        `Recalculated SLI and multi-window burn tiers for ${(objective * 100).toFixed(2)}% objective from persisted observations.`
      );
    } catch (err) {
      handleError(err);
    }
  };

  const handleToggleKillSwitch = async (enabled) => {
    try {
      await api.setKillSwitch(
        enabled,
        role,
        enabled ? "Operator enforced global autonomy halt (L0)" : "Operator cleared global autonomy halt",
        role
      );
      await refreshAll(selectedId);
      handleSuccess(
        enabled ? "KILL_SWITCH_ENABLED" : "KILL_SWITCH_DISABLED",
        enabled
          ? "Emergency halt active: all incidents locked at autonomy level L0."
          : "Emergency halt cleared."
      );
    } catch (err) {
      handleError(err);
    }
  };

  // Incident workflow handlers: autonomy, attribution, approval, execution, verify, close
  const handleChangeAutonomy = async (incId, autonomyLevel) => {
    try {
      await api.patchIncident(incId, { autonomyLevel }, role);
      await refreshAll(incId);
      handleSuccess("AUTONOMY_UPDATED", `Incident ${incId} autonomy level set to ${autonomyLevel}.`);
    } catch (err) {
      handleError(err);
    }
  };

  const handleSubmitAttribution = async (incId, body) => {
    try {
      await api.submitAttribution(incId, body, role);
      await refreshAll(incId);
      handleSuccess(
        body.isCorrection ? "CORRECTION_RECORDED" : body.decline ? "NEEDS_REVIEW" : "ATTRIBUTION_CONFIRMED",
        body.isCorrection
          ? "Attribution correction persisted for R14 retrieval."
          : body.decline
          ? "Incident transitioned to NEEDS_REVIEW."
          : "Root-cause attribution confirmed."
      );
    } catch (err) {
      handleError(err);
    }
  };

  const handleApprovePlan = async (incId, body) => {
    try {
      await api.approvePlan(incId, body, role);
      await refreshAll(incId);
      handleSuccess("APPROVAL_RECORDED", `Remediation plan decision (${body.decision}) recorded by ${role}.`);
    } catch (err) {
      handleError(err);
    }
  };

  const handleExecuteAction = async (incId, body) => {
    try {
      const res = await api.executeAction(incId, body, role);
      await refreshAll(incId);
      if (res.replayed) {
        handleSuccess(
          "200_ACTION_REPLAYED",
          "Idempotent replay suppressed duplicate execution: 1 side effect applied, 2 audit records persisted (action_replayed).",
          `Idempotency key ${body.idempotencyKey} returned stored outcome.`
        );
      } else {
        handleSuccess("ACTION_EXECUTED", `Action ${body.action} executed (${res.action?.id}).`);
      }
    } catch (err) {
      handleError(err);
    }
  };

  const handleVerifyRecovery = async (incId, body) => {
    try {
      await api.verifyRecovery(incId, body, role);
      await refreshAll(incId);
      handleSuccess(
        body.recovered ? "RECOVERY_VERIFIED" : "RETURNED_TO_PLANNING",
        body.recovered
          ? "Hold-period recovery verified (symptom_resolved_at recorded)."
          : "Indicator did not recover; incident returned to PLANNING."
      );
    } catch (err) {
      handleError(err);
    }
  };

  const handleCloseIncident = async (incId, body) => {
    try {
      const inc = await api.closeIncident(incId, body, role);
      await refreshAll(incId);
      handleSuccess(
        "INCIDENT_RESOLVED",
        `Incident ${inc.id} closed by operator. Recorded error budget consumption: ${inc.budgetConsumedPct}%.`
      );
    } catch (err) {
      handleError(err);
    }
  };

  const selectedIncident = incidents.find((i) => i.id === selectedId) || null;
  const isDegradedMode = readyz?.mode === "DEGRADED" || readyz?.mode === "READ-ONLY";

  return (
    <div className="min-h-screen bg-[#F5FAFF] text-[#0B2540] flex flex-col">
      {/* Global navigation, scenario runner, role selector, and kill-switch bar */}
      <TopCommandBar
        readyz={readyz}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        role={role}
        onRoleChange={setRole}
        onReplayScenario={handleReplayScenario}
        replaying={replaying}
        onToggleKillSwitch={handleToggleKillSwitch}
      />

      <main className="mx-auto w-full max-w-[1580px] px-5 py-4 flex-1 space-y-4">
        {/* Degraded/read-only banner and transient action feedback toast */}
        {isDegradedMode && (
          <div className="rounded-lg border border-[#334155]/30 bg-[#E2E8F0] px-4 py-2.5 text-sm font-medium text-[#334155]">
            {readyz?.mode === "READ-ONLY"
              ? "READ-ONLY — Primary state store unreachable; mutating operations are disabled."
              : "DEGRADED — Reasoning provider unavailable; deterministic rules fallback active."}
          </div>
        )}

        {feedback && (
          <div
            role="status"
            className={`fixed bottom-5 right-5 z-50 max-w-xl shadow-xl rounded-lg border px-4 py-3 flex items-start justify-between gap-3 text-sm ${
              feedback.kind === "error"
                ? "border-[#B91C1C]/45 bg-[#FEE2E2] text-[#B91C1C]"
                : "border-[#15803D]/45 bg-[#DCFCE7] text-[#15803D]"
            }`}
          >
            <div className="flex items-start gap-2.5">
              {feedback.kind === "error" ? (
                <AlertOctagon className="h-5 w-5 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="h-5 w-5 shrink-0 mt-0.5" />
              )}
              <div>
                <span className="code-inline font-semibold mr-2">[{feedback.code}]</span>
                <span className="text-[#0B2540] font-medium">{feedback.message}</span>
                {feedback.detail && <div className="text-[#334155] mt-0.5">{feedback.detail}</div>}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              aria-label="Dismiss notification"
              className="text-[#334155] hover:text-[#0B2540]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        )}

        {selectedIncident?.monitoredServiceDown && (
          <div className="rounded-lg border border-[#334155]/30 bg-[#E2E8F0] px-4 py-2.5 text-sm text-[#334155]">
            <span className="font-semibold text-[#0B2540]">DEGRADED — Monitored service unreachable (Scenario H):</span>{" "}
            payments-api is offline; PulseOps continues serving incident telemetry and audit records from its independent PostgreSQL store.
          </div>
        )}

        {/* Active tab panels: Command Center, Trajectory Replay, Platform Health, Services */}
        {activeTab === "command" && (
          <div className="flex flex-col lg:flex-row gap-4 items-start">
            <IncidentList
              incidents={incidents}
              selectedId={selectedId}
              onSelect={handleSelectIncident}
            />

            <div className="flex-1 min-w-0 w-full space-y-4">
              {selectedIncident ? (
                <>
                  <LifecycleTimeline incident={selectedIncident} />
                  <ObserveCard
                    incident={selectedIncident}
                    sloConfig={sloConfig}
                    onUpdateObjective={handleUpdateObjective}
                    onExportSlo={api.exportSlo}
                  />
                  <AttributeCard
                    incident={selectedIncident}
                    onSubmitAttribution={handleSubmitAttribution}
                  />
                  <DecideRemediateCard
                    incident={selectedIncident}
                    actions={selectedActions}
                    onChangeAutonomy={handleChangeAutonomy}
                    onApprovePlan={handleApprovePlan}
                    onExecuteAction={handleExecuteAction}
                  />
                  <VerifyCloseBar
                    incident={selectedIncident}
                    onVerifyRecovery={handleVerifyRecovery}
                    onCloseIncident={handleCloseIncident}
                  />
                  <AuditTimeline events={historyEvents} entityId={selectedIncident.id} />
                </>
              ) : (
                <div className="card p-8 text-center text-sm text-[#334155]">
                  No incident selected. Choose a scenario in the command bar and invoke{" "}
                  <span className="font-semibold text-[#0B2540]">Execute Scenario</span>.
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === "trajectory" && (
          <TrajectoryViewer incident={selectedIncident} steps={trajectorySteps} />
        )}

        {activeTab === "health" && (
          <PlatformHealthTab
            metaHealth={metaHealth}
            selectedIncident={selectedIncident}
            onLoadPir={async (id) => {
              const res = await api.getPir(id);
              return res.markdown;
            }}
          />
        )}

        {activeTab === "services" && (
          <ServicesTab services={services} sloConfig={sloConfig} />
        )}
      </main>
    </div>
  );
}

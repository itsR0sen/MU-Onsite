import React, { useCallback, useEffect, useState } from "react";
import { AlertOctagon, CheckCircle2, X } from "lucide-react";
import { api } from "./api/client.js";
import TopCommandBar from "./components/TopCommandBar.jsx";
import TrajectoryViewer from "./components/TrajectoryViewer.jsx";
import PlatformHealthTab from "./components/PlatformHealthTab.jsx";
import ServicesTab from "./components/ServicesTab.jsx";
import EvaluationPage from "./pages/EvaluationPage.jsx";
import ResultsPage from "./pages/ResultsPage.jsx";
import { EvaluationProvider, useEvaluation } from "./state/evaluationState.jsx";

const PAGE_TITLES = {
  evaluation: "Evidence Evaluation | PulseOps",
  trajectory: "Agent Trajectory | PulseOps",
  health: "Platform Telemetry | PulseOps",
  services: "Service Catalog | PulseOps",
};

function ConsoleShell() {
  const [readyz, setReadyz] = useState(null);
  const [activeTab, setActiveTab] = useState("evaluation");
  const [role, setRole] = useState("SRE");
  const [theme, setTheme] = useState("dark");
  const [incidents, setIncidents] = useState([]);
  const [trajectorySteps, setTrajectorySteps] = useState([]);
  const [sloConfig, setSloConfig] = useState(null);
  const [services, setServices] = useState([]);
  const [metaHealth, setMetaHealth] = useState(null);
  const [feedback, setFeedback] = useState(null);

  const { flowStep, currentResult, toast, dismissToast } = useEvaluation();

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    document.title = PAGE_TITLES[activeTab] || "PulseOps";
  }, [activeTab]);

  const refreshPlatform = useCallback(async () => {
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

    if (list[0]?.id) {
      const traj = await api.getTrajectory(list[0].id);
      setTrajectorySteps(traj.steps || []);
    }
  }, []);

  useEffect(() => {
    refreshPlatform();
    const timer = setInterval(async () => {
      const rz = await api.getReadyz();
      setReadyz(rz);
    }, 5000);
    return () => clearInterval(timer);
  }, [refreshPlatform]);

  useEffect(() => {
    if (activeTab === "health") {
      api.getMetaHealth().then(setMetaHealth).catch(() => {});
    }
  }, [activeTab]);

  const handleToggleKillSwitch = async (enabled) => {
    try {
      await api.setKillSwitch(
        enabled,
        role,
        enabled ? "Operator enforced global autonomy halt (L0)" : "Operator cleared global autonomy halt",
        role
      );
      await refreshPlatform();
      setFeedback({
        kind: "success",
        code: enabled ? "KILL_SWITCH_ENABLED" : "KILL_SWITCH_DISABLED",
        message: enabled
          ? "Emergency halt active: all autonomy locked at L0."
          : "Emergency halt cleared.",
      });
    } catch (err) {
      const p = err?.payload;
      setFeedback({
        kind: "error",
        code: p?.error || `HTTP_${err?.status || 500}`,
        message: p?.message || err?.message || "Operation rejected",
        detail: p?.detail || "",
      });
    }
  };

  const selectedIncident = incidents[0] || null;
  const isDegradedMode = readyz?.mode === "DEGRADED" || readyz?.mode === "READ-ONLY";
  const showDemoBadge =
    readyz?.mode === "PREVIEW" ||
    Boolean(currentResult?.isMock) ||
    flowStep === "evaluating" ||
    flowStep === "results";

  return (
    <div
      className="min-h-screen flex flex-col"
      style={{ backgroundColor: "var(--bg)", color: "var(--text-primary)" }}
    >
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>

      <TopCommandBar
        readyz={readyz}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        role={role}
        onRoleChange={setRole}
        onToggleKillSwitch={handleToggleKillSwitch}
        showDemoBadge={showDemoBadge}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
      />

      <main
        id="main-content"
        tabIndex={-1}
        className="mx-auto w-full max-w-[1560px] px-4 sm:px-5 py-5 flex-1 space-y-4 outline-none"
      >
        {isDegradedMode && (
          <div
            role="status"
            className="rounded-lg border px-4 py-2.5 text-sm font-medium"
            style={{
              backgroundColor: "var(--status-warning-bg)",
              borderColor: "var(--status-warning-border)",
              color: "var(--status-warning)",
            }}
          >
            {readyz?.mode === "READ-ONLY"
              ? "READ-ONLY — Primary state store unreachable; mutating operations are disabled."
              : "DEGRADED — Reasoning provider unavailable; deterministic rules fallback active."}
          </div>
        )}

        {/* Centralized polite live status region for non-blocking confirmations */}
        <div aria-live="polite" className="sr-only">
          {toast?.message || feedback?.message || ""}
        </div>

        {(feedback || toast) && (
          <div
            role="status"
            className="fixed bottom-5 right-5 z-50 max-w-md shadow-xl rounded-lg border px-4 py-3 flex items-start justify-between gap-3 text-sm"
            style={
              (feedback?.kind || toast?.kind) === "error"
                ? {
                    backgroundColor: "var(--surface)",
                    borderColor: "var(--status-error-border)",
                    color: "var(--status-error)",
                  }
                : {
                    backgroundColor: "var(--surface)",
                    borderColor: "var(--status-success-border)",
                    color: "var(--status-success)",
                  }
            }
          >
            <div className="flex items-start gap-2.5">
              {(feedback?.kind || toast?.kind) === "error" ? (
                <AlertOctagon className="h-5 w-5 shrink-0 mt-0.5" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="h-5 w-5 shrink-0 mt-0.5" aria-hidden="true" />
              )}
              <div>
                {feedback ? (
                  <>
                    <span className="code-inline font-semibold mr-2">[{feedback.code}]</span>
                    <span className="font-medium" style={{ color: "var(--text-primary)" }}>
                      {feedback.message}
                    </span>
                    {feedback.detail && (
                      <div className="mt-0.5" style={{ color: "var(--text-secondary)" }}>
                        {feedback.detail}
                      </div>
                    )}
                  </>
                ) : (
                  <span className="font-medium" style={{ color: "var(--text-primary)" }}>
                    {toast.message}
                  </span>
                )}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setFeedback(null);
                dismissToast();
              }}
              aria-label="Dismiss notification"
              className="focus-ring rounded p-0.5"
              style={{ color: "var(--text-secondary)" }}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        )}

        {activeTab === "evaluation" &&
          (flowStep === "results" ? (
            <ResultsPage role={role} killSwitchActive={Boolean(readyz?.killSwitch)} />
          ) : (
            <EvaluationPage />
          ))}

        {activeTab === "trajectory" && (
          <TrajectoryViewer
            incident={selectedIncident}
            steps={trajectorySteps}
            activeRun={currentResult}
          />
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

export default function App() {
  return (
    <EvaluationProvider>
      <ConsoleShell />
    </EvaluationProvider>
  );
}

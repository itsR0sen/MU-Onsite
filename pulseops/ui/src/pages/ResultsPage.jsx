import React, { useId, useMemo, useState } from "react";
import {
  Activity,
  Database,
  GitBranch,
  History,
  Lock,
  PlusCircle,
  Search,
  ShieldCheck,
} from "lucide-react";
import { useEvaluation } from "../state/evaluationState.jsx";
import DemoBadge from "../components/layout/DemoBadge.jsx";
import EmptyState from "../components/layout/EmptyState.jsx";
import StatusPill from "../components/layout/StatusPill.jsx";
import Stepper from "../components/layout/Stepper.jsx";
import FindingsPanel from "../components/results/FindingsPanel.jsx";
import EvidenceExplorer from "../components/results/EvidenceExplorer.jsx";
import AttributionPanel from "../components/results/AttributionPanel.jsx";
import DecisionPanel from "../components/results/DecisionPanel.jsx";
import SafetyPanel from "../components/results/SafetyPanel.jsx";
import VerificationPanel from "../components/results/VerificationPanel.jsx";
import AuditTimeline from "../components/results/AuditTimeline.jsx";
import EvaluationHistoryList from "../components/results/EvaluationHistoryList.jsx";

const SECTIONS = [
  { id: "findings", label: "Findings", icon: Activity },
  { id: "evidence", label: "Evidence", icon: Database },
  { id: "attribution", label: "Attribution", icon: Search },
  { id: "decision", label: "Decision", icon: GitBranch },
  { id: "safety", label: "Safety", icon: Lock },
  { id: "verification", label: "Verification", icon: ShieldCheck },
  { id: "audit", label: "Audit", icon: History },
];

/**
 * Organized evaluation results shell with sticky summary header, section nav
 * (sidebar on desktop, horizontal tablist on mobile), and Evaluation History.
 */
export default function ResultsPage({ role = "SRE", killSwitchActive = false }) {
  const {
    flowStep,
    setFlowStep,
    validationSummary,
    currentResult,
    historyRuns,
    openResultRun,
    approvePlan,
    executeAction,
    verifyRecovery,
    startNewEvaluation,
  } = useEvaluation();

  const [activeSection, setActiveSection] = useState("findings");
  const [selectedEvidenceId, setSelectedEvidenceId] = useState(null);
  const tabBaseId = useId();

  const evidenceMap = useMemo(() => {
    const map = {};
    for (const rec of currentResult?.evidence || []) {
      map[rec.id] = rec;
    }
    return map;
  }, [currentResult]);

  const handleInspectEvidence = (evId) => {
    setSelectedEvidenceId(evId);
    setActiveSection("evidence");
  };

  const handleMobileTabKeyDown = (e) => {
    const idx = SECTIONS.findIndex((s) => s.id === activeSection);
    let nextIdx = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % SECTIONS.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + SECTIONS.length) % SECTIONS.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = SECTIONS.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextSec = SECTIONS[nextIdx].id;
    setActiveSection(nextSec);
    document.getElementById(`${tabBaseId}-mobile-${nextSec}`)?.focus();
  };

  if (!currentResult) {
    return (
      <div className="space-y-4">
        <Stepper
          currentStep={flowStep}
          hasValidFiles={validationSummary.validCount > 0}
          hasResult={false}
          onSelectStep={setFlowStep}
        />
        <EmptyState
          icon={Search}
          title="No evaluation results loaded"
          description="Submit raw operational evidence or choose a pre-seeded demo evaluation to view findings."
          action={
            <button
              type="button"
              onClick={startNewEvaluation}
              className="btn-primary focus-ring px-4 py-2 text-sm"
            >
              Start new evaluation
            </button>
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <Stepper
        currentStep={flowStep}
        hasValidFiles={validationSummary.validCount > 0}
        hasResult={Boolean(currentResult)}
        onSelectStep={setFlowStep}
      />

      {/* Sticky Results Summary Header */}
      <section
        aria-label="Evaluation summary"
        className="card p-4 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="code-inline text-sm font-semibold" style={{ color: "var(--accent)" }}>
              {currentResult.id}
            </span>
            <StatusPill
              tone={currentResult.severity === "SEV-1" ? "error" : "warning"}
              label={currentResult.severity}
            />
            <span className="text-[12.5px] tabular-nums" style={{ color: "var(--text-secondary)" }}>
              {currentResult.findings?.length || 0} findings · {currentResult.evidence?.length || 0} records ·{" "}
              {currentResult.submittedFiles?.length || 0} file(s)
            </span>
            {currentResult.isMock && <DemoBadge />}
          </div>
          <h1 className="text-lg font-semibold truncate" style={{ color: "var(--text-primary)" }}>
            {currentResult.title}
          </h1>
        </div>

        <button
          type="button"
          onClick={startNewEvaluation}
          className="btn-primary focus-ring inline-flex items-center gap-1.5 px-3.5 py-2 text-sm shrink-0"
        >
          <PlusCircle className="h-4 w-4" aria-hidden="true" />
          Start new evaluation
        </button>
      </section>

      {/* Mobile / Tablet Single-Row Section Tablist */}
      <div
        role="tablist"
        aria-label="Results sections"
        onKeyDown={handleMobileTabKeyDown}
        className="lg:hidden tablist-row card p-1.5"
      >
        {SECTIONS.map((sec) => {
          const Icon = sec.icon;
          const selected = activeSection === sec.id;
          return (
            <button
              key={sec.id}
              id={`${tabBaseId}-mobile-${sec.id}`}
              type="button"
              role="tab"
              tabIndex={selected ? 0 : -1}
              aria-selected={selected}
              onClick={() => setActiveSection(sec.id)}
              className="focus-ring inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-[13px] font-medium"
              style={{
                color: selected ? "var(--text-primary)" : "var(--text-secondary)",
                backgroundColor: selected ? "var(--surface-raised)" : "transparent",
              }}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{sec.label}</span>
            </button>
          );
        })}
      </div>

      {/* Desktop Two-Column Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <aside className="hidden lg:flex lg:col-span-3 flex-col gap-4 sticky top-28">
          <nav
            aria-label="Results sections"
            className="card p-2 space-y-1"
          >
            {SECTIONS.map((sec) => {
              const Icon = sec.icon;
              const active = activeSection === sec.id;
              return (
                <button
                  key={sec.id}
                  type="button"
                  aria-current={active ? "true" : undefined}
                  onClick={() => setActiveSection(sec.id)}
                  className="focus-ring w-full flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm font-medium text-left transition-colors"
                  style={{
                    backgroundColor: active ? "var(--surface-raised)" : "transparent",
                    color: active ? "var(--text-primary)" : "var(--text-secondary)",
                    borderLeft: active ? "3px solid var(--accent)" : "3px solid transparent",
                  }}
                >
                  <span className="inline-flex items-center gap-2">
                    <Icon
                      className="h-4 w-4"
                      style={{ color: active ? "var(--accent)" : "var(--text-muted)" }}
                      aria-hidden="true"
                    />
                    {sec.label}
                  </span>
                </button>
              );
            })}
          </nav>

          <EvaluationHistoryList
            runs={historyRuns}
            selectedRunId={currentResult.id}
            onSelectRun={openResultRun}
          />
        </aside>

        <div className="lg:col-span-9 min-w-0 space-y-4">
          {activeSection === "findings" && (
            <FindingsPanel
              findings={currentResult.findings}
              sliSummary={currentResult.sliSummary}
              evidenceMap={evidenceMap}
              onInspectEvidence={handleInspectEvidence}
              isMock={currentResult.isMock}
            />
          )}

          {activeSection === "evidence" && (
            <EvidenceExplorer
              evidence={currentResult.evidence}
              selectedEvidenceId={selectedEvidenceId}
              onSelectEvidence={setSelectedEvidenceId}
              isMock={currentResult.isMock}
            />
          )}

          {activeSection === "attribution" && (
            <AttributionPanel
              hypotheses={currentResult.hypotheses}
              sourcesSearched={currentResult.sourcesSearched}
              promptInjections={currentResult.promptInjections}
              unknowns={currentResult.unknowns}
              onInspectEvidence={handleInspectEvidence}
              isMock={currentResult.isMock}
            />
          )}

          {activeSection === "decision" && (
            <DecisionPanel
              runId={currentResult.id}
              decision={currentResult.decision}
              safetyChecks={currentResult.safetyChecks}
              role={role}
              killSwitchActive={killSwitchActive}
              onApprovePlan={(payload) => approvePlan(currentResult.id, payload)}
              onExecuteAction={(payload) => executeAction(currentResult.id, payload)}
              isMock={currentResult.isMock}
            />
          )}

          {activeSection === "safety" && (
            <SafetyPanel
              safetyChecks={currentResult.safetyChecks}
              autonomyLevel={currentResult.decision?.autonomyLevel || "L1"}
              isMock={currentResult.isMock}
            />
          )}

          {activeSection === "verification" && (
            <VerificationPanel
              verification={currentResult.verification}
              role={role}
              onVerifyRecovery={(payload) => verifyRecovery(currentResult.id, payload)}
              isMock={currentResult.isMock}
            />
          )}

          {activeSection === "audit" && (
            <AuditTimeline
              events={currentResult.auditEvents}
              entityId={currentResult.id}
              isMock={currentResult.isMock}
            />
          )}

          <div className="lg:hidden">
            <EvaluationHistoryList
              runs={historyRuns}
              selectedRunId={currentResult.id}
              onSelectRun={openResultRun}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

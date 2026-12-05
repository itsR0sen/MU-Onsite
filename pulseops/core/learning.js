/**
 * R14 — Calibration Metrics, Operator Correction Retrieval & PIR Generation.
 * Pure JS — zero external imports.
 */

/**
 * Compute calibration metrics across evaluated incidents (no fake probabilities).
 * @param {Array<object>} incidents
 */
export function computeCalibrationMetrics(incidents = []) {
  const observed = incidents.length;
  const attributed = incidents.filter((i) => i.attribution?.status === "ATTRIBUTED");
  const abstained = incidents.filter((i) => i.attribution?.status === "NEEDS_REVIEW");

  let totalEvidenceItems = 0;
  let validEvidenceItems = 0;
  for (const inc of attributed) {
    const evList = inc.attribution?.evidence || [];
    for (const ev of evList) {
      totalEvidenceItems += 1;
      if (ev.id && ev.kind && ev.summary) validEvidenceItems += 1;
    }
  }

  const evidencePathValidityPct =
    totalEvidenceItems > 0 ? Math.round((validEvidenceItems / totalEvidenceItems) * 100) : 100;

  return {
    incidentsObserved: observed,
    attributedCount: attributed.length,
    abstainedCount: abstained.length,
    attributionPrecision: attributed.length > 0 ? Number((validEvidenceItems / Math.max(1, totalEvidenceItems)).toFixed(2)) : 1,
    abstentionRate: observed > 0 ? Number((abstained.length / observed).toFixed(2)) : 0,
    evidencePathValidityPct,
  };
}

/**
 * Retrieve relevant past operator corrections so subsequent attribution
 * or safety decisions visibly adapt without mutating historical records.
 *
 * @param {Array<object>} corrections
 * @param {object} context
 */
export function retrieveRelevantCorrections(corrections = [], context = {}) {
  if (!Array.isArray(corrections) || corrections.length === 0) {
    return { matched: [], treatAsEmergencyPatterns: [], fieldHints: [] };
  }

  const targetObj = String(context.objectName || "").toLowerCase();
  const targetField = String(context.field || "").toLowerCase();
  const commitMsg = String(context.commitMessage || "").toLowerCase();

  const matched = [];
  const treatAsEmergencyPatterns = [];
  const fieldHints = [];

  // Match past corrections by emergency-pattern rationale or matching object/field
  for (const c of corrections) {
    const cField = String(c.field || "").toLowerCase();
    const cObj = String(c.objectName || c.object_name || "").toLowerCase();
    const cRat = String(c.rationale || "").toLowerCase();

    const matchesObject = !targetObj || !cObj || targetObj === cObj;
    const matchesField = !targetField || !cField || cField.includes(targetField) || targetField.includes(cField);
    const matchesEmergencyHint =
      /hotfix:|emergency|treat .* as emergency/i.test(cRat) &&
      (!commitMsg || commitMsg.includes("hotfix:") || commitMsg.includes("emergency"));

    if (matchesEmergencyHint) {
      matched.push(c);
      if (commitMsg.includes("hotfix:") || /hotfix:/i.test(cRat)) {
        treatAsEmergencyPatterns.push("^hotfix:");
      }
      continue;
    }

    if (matchesObject && matchesField) {
      matched.push(c);
      fieldHints.push({
        correctionId: c.id,
        field: c.field,
        preferredValue: c.newValue ?? c.new_value,
        rationale: c.rationale,
      });
    }
  }

  return { matched, treatAsEmergencyPatterns, fieldHints };
}

/**
 * Generate a Markdown Post-Incident Review (PIR) directly from the append-only event stream.
 * @param {object} params
 */
export function generatePirMarkdown({ incident, events = [], actions = [], corrections = [] }) {
  if (!incident) return "";
  const attr = incident.attribution || {};
  const rootCauseLine = attr.objectKind
    ? `${attr.objectKind}/${attr.objectName} · \`${attr.field}\` (${attr.previousValue} → ${attr.currentValue})`
    : "Unattributed / Manual Review Required (`NEEDS_REVIEW`)";

  const lines = [
    `# Post-Incident Review — ${incident.id} (${incident.title})`,
    "",
    `- **Scenario:** ${incident.scenarioId || "live"} (${incident.readingMode || "corrected"} reading)`,
    `- **Severity:** ${incident.severity} — ${incident.severityReason}`,
    `- **Status:** ${incident.status}`,
    `- **User-Visible SLI:** ${((incident.sli?.userVisibleSli ?? 1) * 100).toFixed(2)}% (5m burn: ${incident.sli?.burn5m ?? 0}x)`,
    `- **Error Budget Consumed:** ${incident.budgetConsumedPct ?? 0}%`,
    `- **Root Cause:** ${rootCauseLine}`,
    `- **Cause Removed At (UTC):** ${incident.causeRemovedAt || "Not yet removed"}`,
    `- **Symptom Resolved At (UTC):** ${incident.symptomResolvedAt || "Not yet verified"}`,
    "",
    "## Evidence & Ruled-Out Alternatives",
    ...(attr.evidence || []).map((e) => `- **${e.id}** (${e.kind} / ${e.backend}): ${e.summary}`),
    ...(attr.ruledOut || []).map((r) => `- *Ruled out:* ${r}`),
    "",
    "## Actions Executed",
    ...(actions.length > 0
      ? actions.map((a) => `- \`${a.action}\` on \`${a.target}\` (key=\`${a.idempotencyKey}\`) → ${a.outcome?.message || a.status}`)
      : ["- No mutating actions executed."]),
    "",
    "## Operator Corrections Applied",
    ...(corrections.length > 0
      ? corrections.map((c) => `- **${c.field}** by \`${c.actor}\`: ${c.rationale}`)
      : ["- None recorded."]),
    "",
    "## Event Timeline (UTC ISO-8601)",
    ...events.map((e) => `- \`${e.occurredAt}\` **${e.eventType}** by \`${e.actor}\``),
  ];

  return lines.join("\n");
}

/**
 * Generate a Markdown Post-Incident Review (PIR) for an EvaluationRun from
 * normalized evidence, hypotheses, executed actions, verification state, and audit events.
 */
export function generateEvaluationPirMarkdown({
  evaluation,
  findings = [],
  hypotheses = [],
  decision = null,
  verification = null,
  auditEvents = [],
  learningRecords = [],
}) {
  if (!evaluation) return "";
  const topHyp = hypotheses.find((h) => h.status === "attributed") || hypotheses[0];
  const rootCauseLine = topHyp?.object_name
    ? `${topHyp.object_kind || "Config"}/${topHyp.object_name} · \`${topHyp.field || "field"}\` (${topHyp.previous_value ?? "?"} -> ${topHyp.current_value ?? "?"})`
    : topHyp?.title || "Inconclusive / Manual Review Required";

  const sli = evaluation.sli_summary;
  const sliLine = sli
    ? `${(Number(sli.userVisibleSli ?? 1) * 100).toFixed(2)}% (5m burn ${Number(sli.burn5m ?? 0).toFixed(1)}x)`
    : "Not measured (no request/counter series)";

  const actions = decision?.executedActions || [];
  const corrections = learningRecords.filter((r) => r.record_type === "correction");

  const lines = [
    `# Post-Incident Review — ${evaluation.id} (${evaluation.title})`,
    "",
    `- **Profile:** ${evaluation.profile_key || "live"} (${evaluation.errata_policy_used || "apply_errata"})`,
    `- **Severity:** ${evaluation.severity}`,
    `- **Lifecycle Status:** ${evaluation.status}`,
    `- **Authority State:** ${verification?.domain_state || "PROPOSED"}`,
    `- **User-Visible SLI:** ${sliLine}`,
    `- **Root Cause:** ${rootCauseLine}`,
    `- **Cause Removed At (UTC):** ${verification?.cause_removed_at || "Not yet removed"}`,
    `- **Symptom Resolved At (UTC):** ${verification?.symptom_resolved_at || "Not yet verified"}`,
    `- **Closed By:** ${verification?.closed_by || "Open"} (${verification?.closed_at || "pending"})`,
    "",
    "## Findings",
    ...(findings.length > 0
      ? findings.map((f) => `- **${f.id}** [${f.severity}] ${f.title}: ${f.summary}`)
      : ["- No findings recorded."]),
    "",
    "## Executed Actions",
    ...(actions.length > 0
      ? actions.map(
          (a) =>
            `- Step ${a.step} \`${a.action}\` on \`${a.target}\` (key=\`${a.idempotency_key || a.idempotencyKey}\`) -> ${a.status}: ${a.message}`
        )
      : ["- No mutating actions executed."]),
    "",
    "## Operator Corrections & Learning Records",
    ...(corrections.length > 0
      ? corrections.map((c) => `- **${c.field || "general"}** by \`${c.actor}\`: ${c.rationale}`)
      : ["- None recorded."]),
    "",
    "## Audit Timeline (UTC ISO-8601)",
    ...auditEvents.map(
      (e) => `- \`${e.occurred_at || e.occurredAt}\` **${e.event_type || e.eventType}** by \`${e.actor}\``
    ),
  ];

  return lines.join("\n");
}


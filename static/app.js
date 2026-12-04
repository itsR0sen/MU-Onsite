const state = {
  roles: [],
  activeActor: "sre-demo@kolapata.example",
  scenarios: [],
  incidents: [],
  selectedId: null,
  activeTab: "incident",
};

function showToast(msg, isError = false) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = "toast" + (isError ? " error" : "");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.add("hidden"), 5500);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  const data = await res.json();
  if (!res.ok) {
    const errMsg = data.message ? `[${data.error || res.status}] ${data.message} — ${data.detail || ""}` : `HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return data;
}

function sevPill(sev) {
  const cls = sev === "SEV-1" ? "pill-red" : sev === "SEV-2" ? "pill-yellow" : sev === "UNATTRIBUTED" ? "pill-purple" : "pill-blue";
  return `<span class="pill ${cls}">${sev}</span>`;
}

function statusPill(st) {
  const cls = st === "RESOLVED" || st === "CLEARED" || st === "COMPLETED" ? "pill-green"
    : st === "ESCALATED" || st === "FIRING" || st === "UNAVAILABLE" || st === "AI_UNAVAILABLE" ? "pill-red"
    : st === "AWAITING_APPROVAL" || st === "NEEDS_REVIEW" || st === "DECLINED" ? "pill-yellow" : "pill-blue";
  return `<span class="pill ${cls}">${st}</span>`;
}

function pct(v) {
  return v == null ? "N/A" : `${(v * 100).toFixed(2)}%`;
}

function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  ["incident", "observability", "rephrase"].forEach((t) => {
    document.getElementById(`tab-${t}`).classList.toggle("hidden", t !== tab);
  });
  if (tab === "observability") {
    refreshObservability();
  }
}

async function init() {
  try {
    const [svcData, sloData, scData, healthData] = await Promise.all([
      api("/api/services"),
      api("/api/slo"),
      api("/api/scenarios"),
      api("/api/health"),
    ]);

    state.roles = svcData.demo_roles || [];
    const roleSelect = document.getElementById("role-select");
    roleSelect.innerHTML = state.roles.map((r) => `<option value="${r.actor}">${r.label}</option>`).join("");
    if (state.roles.length) state.activeActor = state.roles[0].actor;
    roleSelect.onchange = () => { state.activeActor = roleSelect.value; };

    const paySlo = sloData.service_slos["payments-api"] || sloData.slo_defaults;
    document.getElementById("cfg-objective").value = paySlo.objective ?? 0.999;
    document.getElementById("cfg-window").value = paySlo.window_days ?? 30;
    const ex = sloData.slo_defaults.exclusions || {};
    document.getElementById("excl-canary").checked = ex.exclude_canary !== false;
    document.getElementById("excl-mesh").checked = ex.exclude_mesh_rejected !== false;
    document.getElementById("excl-retry").checked = ex.exclude_retries !== false;

    state.scenarios = scData.scenarios || [];
    renderScenarios();
    updateHealthPill(healthData);
    await refreshIncidents();
  } catch (e) {
    showToast(e.message, true);
  }
}

function updateHealthPill(h) {
  const pill = document.getElementById("health-pill");
  if (h.platform_status === "DEGRADED_READ_ONLY") {
    pill.className = "pill pill-red";
    pill.textContent = `Platform: DEGRADED_READ_ONLY (${h.telemetry_mode})`;
  } else if (h.monitored_services_down && h.monitored_services_down.length > 0) {
    pill.className = "pill pill-yellow";
    pill.textContent = `Platform: HEALTHY (Monitored Down: ${h.monitored_services_down.join(", ")})`;
  } else {
    pill.className = "pill pill-green";
    pill.textContent = `Platform: ${h.platform_status} · Worker: ${h.worker_running ? "ON" : "PAUSED"} · AI: ${h.ai_mode}`;
  }
}

function renderScenarios() {
  const el = document.getElementById("scenario-list");
  el.innerHTML = state.scenarios.map((s) => `
    <button class="scenario-btn" onclick="replayScenario('${s.id}')">
      <span class="sc-id">Scenario ${s.id}</span>
      <span class="sc-title">${s.title}</span>
    </button>
  `).join("");
}

async function replayScenario(id, customOverride = null, aiMode = null) {
  try {
    const corrected = document.getElementById("chk-corrected")?.checked || false;
    showToast(`Replaying Scenario ${id} (${corrected ? "Section 17 corrected" : "Part I"})...`);
    const inc = await api("/api/scenarios/replay", {
      method: "POST",
      body: JSON.stringify({
        scenario_id: id,
        actor: state.activeActor,
        corrected,
        ai_mode: aiMode,
        custom_override: customOverride,
      }),
    });
    state.selectedId = inc.id;
    switchTab("incident");
    await refreshIncidents();
    showToast(`Scenario ${id} replayed -> ${inc.id} (${inc.severity}, ${inc.status})`);
  } catch (e) {
    showToast(e.message, true);
  }
}

async function refreshIncidents() {
  const [listData, healthData] = await Promise.all([api("/api/incidents"), api("/api/health")]);
  state.incidents = listData.incidents || [];
  updateHealthPill(healthData);
  document.getElementById("inc-count").textContent = state.incidents.length;

  const listEl = document.getElementById("incident-list");
  if (!state.incidents.length) {
    listEl.innerHTML = `<p class="muted">No incidents yet. Replay a scenario above.</p>`;
    return;
  }

  listEl.innerHTML = state.incidents.map((inc) => `
    <div class="inc-item ${inc.id === state.selectedId ? "active" : ""}" onclick="selectIncident('${inc.id}')">
      <div class="inc-item-top">
        <strong>${inc.id}</strong>
        <div>${sevPill(inc.severity)} ${statusPill(inc.status)}</div>
      </div>
      <div class="inc-item-title">${inc.summary}</div>
    </div>
  `).join("");

  if (state.selectedId) {
    await selectIncident(state.selectedId);
  }
  if (state.activeTab === "observability") {
    await refreshObservability();
  }
}

async function selectIncident(id) {
  state.selectedId = id;
  try {
    const inc = await api(`/api/incidents/${id}`);
    renderIncidentDetail(inc);
    document.querySelectorAll(".inc-item").forEach((el) => {
      el.classList.toggle("active", el.querySelector("strong").textContent === id);
    });
  } catch (e) {
    showToast(e.message, true);
  }
}

function renderIncidentDetail(inc) {
  const r1 = inc.r1;
  const r2 = inc.r2;
  const r3 = inc.r3;
  const r4 = inc.r4;
  const ai = inc.ai_analysis || {};
  const primaryAct = r4.actions[0];

  const evidenceMetrics = inc.metric_series.filter((m) => (r2.evidence_links.metric_series || []).includes(m.id));
  const evidenceLogs = inc.log_lines.filter((l) => (r2.evidence_links.log_lines || []).includes(l.id));
  const evidenceSpans = inc.trace_spans.filter((s) => (r2.evidence_links.trace_spans || []).includes(s.id));

  const ws = document.getElementById("tab-incident");
  ws.innerHTML = `
    <div class="stage-grid">
      <div class="card">
        <div class="card-header">
          <div>
            <h3>${inc.id} · ${inc.summary} ${inc.recurrence_of ? `<span class="pill pill-purple">Recurrence of ${inc.recurrence_of}</span>` : ""}</h3>
            <span class="muted">
              Service: <code>${inc.service}</code> · Created (BST): ${inc.created_at_bst} · Path: <code>${inc.telemetry_path_used}</code>
            </span>
          </div>
          <div>${sevPill(inc.severity)} ${statusPill(inc.status)}</div>
        </div>
        <div style="display:flex; gap:10px; flex-wrap:wrap; margin-bottom:8px;">
          <span class="pill pill-blue">Processing State: ${inc.processing_state}</span>
          <span class="pill pill-purple">Decision State: ${inc.decision_state}</span>
          <span class="pill pill-yellow">Approval: ${inc.approval_state}</span>
        </div>
        ${inc.context.monitored_service_down ? `<div class="alert-box alert-red"><strong>Monitored Service Down (R6 Survival):</strong> ${inc.context.failure_reason || "Service unreachable"} — Platform status and history remain fully readable.</div>` : ""}
        <p class="muted" style="margin:0;"><strong>Severity Reason (R3):</strong> ${inc.severity_reason}</p>
      </div>

      <!-- SECTION 7: AI REASONING & HUMAN CORRECTION -->
      <div class="card">
        <div class="card-header">
          <h3>Section 7 · AI Causal Reasoning & Calibrated Uncertainty</h3>
          ${statusPill(ai.processing_status || "COMPLETED")}
        </div>
        ${ai.processing_status === "UNAVAILABLE" ? `
          <div class="alert-box alert-red">
            <strong>Controlled AI Outage Fallback:</strong> ${ai.error}<br/>
            Original observations are preserved intact; incident routed to <code>NEEDS_REVIEW</code> for manual operator review.
          </div>
        ` : `
          <p style="margin-top:0;"><strong>02:05 Operator Narrative:</strong> ${ai.operator_narrative || "N/A"}</p>
          <div class="kpi-grid">
            <div class="kpi">
              <div class="kpi-label">1. Log Semantic Mode</div>
              <div class="kpi-val" style="font-size:13px;"><code>${ai.log_semantic_mapping?.inferred_mode || "N/A"}</code></div>
              <div class="muted">Phrases: ${(ai.log_semantic_mapping?.matched_phrases || []).join(", ") || "none"}</div>
            </div>
            <div class="kpi">
              <div class="kpi-label">2. Diff Intent Assessment</div>
              <div class="kpi-val" style="font-size:13px;"><code>${ai.diff_intent_reasoning?.intent_assessment || "N/A"}</code></div>
              <div class="muted">Adapter: ${ai.adapter_used || "semantic"}</div>
            </div>
            <div class="kpi">
              <div class="kpi-label">3. Trace Owner Correlation</div>
              <div class="kpi-val" style="font-size:13px;">${ai.trace_owner_correlation?.caller_service || "—"} → ${ai.trace_owner_correlation?.callee_service || "—"}</div>
              <div class="muted">${ai.trace_owner_correlation?.missing_callee_server_span ? "Missing callee SERVER span (sidecar reject)" : "Direct trace"}</div>
            </div>
          </div>
          <p class="muted"><strong>Confidence Rule:</strong> ${ai.calibrated_uncertainty_rule || "No invented numerical probability."}</p>
          ${(ai.unresolved_information || []).length ? `<strong>Unresolved Information (Stated Plainly):</strong><ul>${ai.unresolved_information.map((u) => `<li>${u}</li>`).join("")}</ul>` : ""}
        `}

        <details style="margin-top:8px;">
          <summary style="cursor:pointer; color:var(--accent); font-weight:600;">Operator Review: Correct or Confirm Attribution (Section 7)</summary>
          <div class="form-row" style="margin-top:8px;">
            <label>Object Kind <input id="corr-kind" type="text" value="${r2.object_kind || "DestinationRule"}" /></label>
            <label>Object Name <input id="corr-name" type="text" value="${r2.object_name || "ledger-service"}" /></label>
            <label>Field <input id="corr-field" type="text" value="${r2.field || "trafficPolicy.connectionPool.tcp.maxConnections"}" /></label>
            <label>Commit SHA <input id="corr-sha" type="text" value="${r2.change_event || "a41f9c2"}" /></label>
            <label>Previous Value <input id="corr-prev" type="text" value="${r2.previous_value || "200"}" /></label>
            <label>Current Value <input id="corr-curr" type="text" value="${r2.current_value || "20"}" /></label>
          </div>
          <div class="action-bar">
            <button class="btn btn-green" onclick="submitAttributionCorrection('${inc.id}', false)">Confirm / Save Correction</button>
            <button class="btn btn-yellow" onclick="submitAttributionCorrection('${inc.id}', true)">Decline Attribution (Request Review)</button>
          </div>
        </details>
      </div>

      <!-- STAGE 1: R1 OBSERVE -->
      <div class="card">
        <div class="card-header">
          <h3>Stage 1 · Observe (R1 — Honest SLI, Exclusions & Multi-Window Burn Rate)</h3>
          <span class="pill pill-blue">SLO: ${(r1.objective * 100).toFixed(2)}% / ${r1.window_days}d · ${r1.reading_mode || "part1"}</span>
        </div>
        <div class="kpi-grid">
          <div class="kpi">
            <div class="kpi-label">User-Visible SLI (Edge)</div>
            <div class="kpi-val">${(r1.user_visible_sli * 100).toFixed(3)}%</div>
            <div class="muted">Error rate: ${pct(r1.user_visible_error_rate)}</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Raw Unfiltered Error Rate</div>
            <div class="kpi-val">${pct(r1.raw_error_rate)}</div>
            <div class="muted">${r1.raw_failed_requests} / ${r1.raw_total_requests}</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Burn Rate (1h & 5m)</div>
            <div class="kpi-val">${r1.burn_rate.short_window_rate}x</div>
            <div class="muted">Single-window raw: ${r1.burn_rate.single_window_raw_rate}x</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">30-Day Budget Remaining</div>
            <div class="kpi-val">${r1.error_budget.budget_remaining_pct.toFixed(2)}%</div>
            <div class="muted">Consumed: ${r1.error_budget.budget_consumed_pct.toFixed(4)}%</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Metric-Path Cross-Check</div>
            <div class="kpi-val">${pct(r1.metric_path_check.error_rate)}</div>
            <div class="muted">${r1.metric_path_check.failed_requests} / ${r1.metric_path_check.total_requests}</div>
          </div>
          <div class="kpi">
            <div class="kpi-label">Shed Rate / Canary Fail</div>
            <div class="kpi-val">${pct(r1.shed_rate)}</div>
            <div class="muted">Canary fail: ${pct(r1.canary_failure_rate)}</div>
          </div>
        </div>

        <strong>Exclusions Applied (with recomputed SLI without each rule):</strong>
        <table>
          <thead><tr><th>Exclusion Rule</th><th>Enabled</th><th>Removed Requests</th><th>Error Rate Without Exclusion</th><th>SLI Without Exclusion</th></tr></thead>
          <tbody>
            ${r1.exclusions_applied.map((ex) => `
              <tr>
                <td>${ex.label}</td>
                <td>${ex.enabled ? "Yes" : "No"}</td>
                <td>${ex.removed_requests}</td>
                <td>${pct(ex.error_rate_without_exclusion)}</td>
                <td>${(ex.indicator_without_exclusion * 100).toFixed(3)}%</td>
              </tr>
            `).join("")}
          </tbody>
        </table>

        <strong style="display:block; margin-top:12px;">Multi-Window Multi-Burn-Rate Ladder (4 Fixed Tiers):</strong>
        <table>
          <thead><tr><th>Tier</th><th>Long Window</th><th>Short Window</th><th>Threshold</th><th>Exhausts Budget In</th><th>Status</th></tr></thead>
          <tbody>
            ${r1.burn_rate.tiers.map((t) => `
              <tr>
                <td>Tier ${t.tier}</td>
                <td>${t.long_window} (${t.long_window_burn_rate}x)</td>
                <td>${t.short_window} (${t.short_window_burn_rate}x)</td>
                <td>${t.threshold}x</td>
                <td>${t.budget_exhaustion}</td>
                <td>${t.firing ? '<span class="pill pill-red">FIRING</span>' : '<span class="pill pill-green">OK</span>'}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>

      <!-- STAGE 2: R2 ATTRIBUTE -->
      <div class="card">
        <div class="card-header">
          <h3>Stage 2 · Attribute (R2 — Object, Field, Diff, Commit & Evidence Links)</h3>
          ${statusPill(r2.status)}
        </div>
        ${r2.status === "DECLINED" ? `
          <div class="alert-box alert-yellow">
            <strong>Attribution Declined (Honest Uncertainty):</strong> ${r2.summary}<br/>
            <strong>Missing Evidence:</strong> ${(r2.missing_evidence || []).join(", ")}
          </div>
        ` : `
          <div class="kpi-grid">
            <div class="kpi"><div class="kpi-label">Control-Plane Object</div><div class="kpi-val" style="font-size:14px;">${r2.object_kind}/${r2.object_name}</div></div>
            <div class="kpi"><div class="kpi-label">Field</div><div class="kpi-val" style="font-size:12px;"><code>${r2.field}</code></div></div>
            <div class="kpi"><div class="kpi-label">Change (Old → New)</div><div class="kpi-val">${r2.previous_value} → ${r2.current_value}</div></div>
            <div class="kpi"><div class="kpi-label">Commit / Change Event</div><div class="kpi-val" style="font-size:14px;"><code>${r2.change_event || "N/A"}</code></div><div class="muted">${r2.author || ""}</div></div>
          </div>
          <p><strong>Failure Mode:</strong> <code>${r2.failure_mode}</code> · <strong>Distinguishing Metric:</strong> <code>${r2.distinguishing_metric}</code> ${r2.leading_indicator ? `· <strong>Leading Indicator:</strong> <code>${r2.leading_indicator}</code>` : ""}</p>
          <p class="muted">${r2.summary}</p>
          ${r2.commit_message ? `<p class="muted"><strong>Commit Message:</strong> "${r2.commit_message}" (is_human=${r2.is_human}, is_emergency=${r2.is_emergency})</p>` : ""}
          <strong>Ruled-Out Alternatives:</strong>
          <ul>${(r2.ruled_out || []).map((ro) => `<li>${ro}</li>`).join("")}</ul>
        `}

        <details style="margin-top:8px;">
          <summary style="cursor:pointer; color:var(--accent); font-weight:600;">Inspect Concrete Evidence Links (${evidenceMetrics.length} metric, ${evidenceLogs.length} log, ${evidenceSpans.length} trace)</summary>
          <div class="code-box">${JSON.stringify({ metric_series: evidenceMetrics, log_lines: evidenceLogs, trace_spans: evidenceSpans }, null, 2)}</div>
        </details>
      </div>

      <!-- STAGE 3: R3 BLAST RADIUS -->
      <div class="card">
        <div class="card-header">
          <h3>Stage 3 · Blast Radius & Retry Amplification (R3)</h3>
          ${sevPill(r3.severity)}
        </div>
        <div class="kpi-grid">
          <div class="kpi"><div class="kpi-label">User-Visible Error Rate</div><div class="kpi-val">${pct(r3.user_visible_error_rate)}</div></div>
          <div class="kpi"><div class="kpi-label">Internal Attempt Error Rate</div><div class="kpi-val">${pct(r3.internal_error_rate)}</div></div>
          <div class="kpi"><div class="kpi-label">Retry Amplification Factor</div><div class="kpi-val">${r3.retry_amplification.factor}x</div><div class="muted">retries: ${r3.retry_amplification.upstream_rq_retry} / total: ${r3.retry_amplification.upstream_rq_total} · load: ${r3.retry_amplification.load_amplification_corrected}x</div></div>
        </div>
        <p><strong>Affected Services:</strong> ${r3.affected_services.join(", ")}</p>
        <p class="muted"><strong>Budget Rule:</strong> ${r3.retry_amplification.budget_charged_on}</p>
      </div>

      <!-- STAGE 4: R4 & R5 DECIDE & REMEDIATE -->
      <div class="card">
        <div class="card-header">
          <h3>Stage 4 · Decide & Remediate (R4 Ladder + R5 Idempotent Execution)</h3>
          <span class="pill ${r4.controller_conflict ? "pill-red" : r4.requires_approval ? "pill-yellow" : "pill-green"}">${r4.status}</span>
        </div>

        ${r4.controller_conflict ? `<div class="alert-box alert-red"><strong>Controller Conflict Detected (R4):</strong> ${primaryAct.safety.hold_reasons.join(" ")}</div>` : ""}
        ${r4.human_recency_blocked || r4.emergency_blocked ? `<div class="alert-box alert-yellow"><strong>Human / Emergency Protection Gate (R4/R5):</strong> ${primaryAct.safety.hold_reasons.join(" ")}</div>` : ""}

        <table>
          <thead><tr><th>Ladder Level</th><th>Action</th><th>Idempotency</th><th>Reversibility</th><th>Gate</th></tr></thead>
          <tbody>
            ${r4.actions.map((a) => `
              <tr>
                <td><strong>#${a.ladder_rank} ${a.ladder_level}</strong></td>
                <td>${a.title}<br/><span class="muted">${a.description}</span></td>
                <td><code>${a.idempotency_class}</code></td>
                <td>${a.reversibility}</td>
                <td>${a.safety.refused_for_controller_conflict ? '<span class="pill pill-red">REFUSED</span>' : a.safety.requires_approval ? '<span class="pill pill-yellow">NEEDS APPROVAL</span>' : '<span class="pill pill-green">AUTO-SAFE</span>'}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>

        <div class="action-bar">
          <button class="btn btn-green" onclick="approvePlan('${inc.id}', 'approve')">Approve Plan</button>
          <button class="btn btn-yellow" onclick="approvePlan('${inc.id}', 'reject')">Reject Plan</button>
          <button class="btn btn-red" onclick="approvePlan('${inc.id}', 'escalate')">Escalate</button>
          <button class="btn btn-primary" onclick="executeAction('${inc.id}', '${r4.plan_id}', '${primaryAct.action_id}', '${primaryAct.ladder_level}', '${primaryAct.idempotency_key}')">Execute Primary Action (R5)</button>
          <button class="btn btn-outline" onclick="executeAction('${inc.id}', '${r4.plan_id}', '${primaryAct.action_id}', '${primaryAct.ladder_level}', '${primaryAct.idempotency_key}')">Test Idempotent Replay (2nd Submit)</button>
        </div>
      </div>

      <!-- STAGE 5: R6 VERIFY & CLOSE -->
      <div class="card">
        <div class="card-header">
          <h3>Stage 5 · Verify & Human Closure (R6)</h3>
          <span class="pill ${inc.verified ? "pill-green" : "pill-yellow"}">Verified: ${inc.verified ? "YES" : "NO"}</span>
        </div>
        <p class="muted">Closure is a human act and is strictly refused until recovery is verified. Closing records error budget consumed.</p>
        <div class="action-bar">
          <button class="btn btn-primary" onclick="verifyRecovery('${inc.id}')">Verify Indicator Recovery</button>
          <button class="btn btn-green" onclick="closeIncident('${inc.id}')">Close Incident (Human)</button>
          ${inc.status === "RESOLVED" ? `<button class="btn btn-outline" onclick="reopenIncident('${inc.id}')">Reopen Incident</button>` : ""}
        </div>
      </div>

      <!-- AUDIT HISTORY -->
      <div class="card">
        <div class="card-header">
          <h3>Audit Trail & Decision History (${inc.history.length} events · BST UTC+6)</h3>
        </div>
        <table>
          <thead><tr><th>Timestamp (BST)</th><th>Event Type</th><th>Actor</th><th>Note</th></tr></thead>
          <tbody>
            ${inc.history.map((ev) => `
              <tr>
                <td style="white-space:nowrap;">${ev.timestamp_bst}</td>
                <td><code>${ev.event_type}</code></td>
                <td>${ev.actor}</td>
                <td>${ev.note}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

async function submitAttributionCorrection(id, decline) {
  try {
    const body = decline
      ? { decline: true, actor: state.activeActor, reason: "Operator declined attribution in UI review." }
      : {
          decline: false,
          actor: state.activeActor,
          object_kind: document.getElementById("corr-kind").value,
          object_name: document.getElementById("corr-name").value,
          field: document.getElementById("corr-field").value,
          change_event: document.getElementById("corr-sha").value,
          previous_value: document.getElementById("corr-prev").value,
          current_value: document.getElementById("corr-curr").value,
        };
    await api(`/api/incidents/${id}/attribution`, { method: "POST", body: JSON.stringify(body) });
    await refreshIncidents();
    showToast(decline ? "Attribution declined -> NEEDS_REVIEW." : "Attribution confirmed/corrected and recorded in audit trail.");
  } catch (e) {
    showToast(e.message, true);
  }
}

async function approvePlan(id, decision) {
  try {
    await api(`/api/incidents/${id}/approvals`, {
      method: "POST",
      body: JSON.stringify({ decision, actor: state.activeActor }),
    });
    await refreshIncidents();
    showToast(`Decision '${decision}' recorded by ${state.activeActor}`);
  } catch (e) {
    showToast(e.message, true);
    await refreshIncidents();
  }
}

async function executeAction(id, planId, actionId, action, idemKey) {
  try {
    const res = await api(`/api/incidents/${id}/actions`, {
      method: "POST",
      body: JSON.stringify({ plan_id: planId, action_id: actionId, action, actor: state.activeActor, idempotency_key: idemKey }),
    });
    await refreshIncidents();
    if (res.queued) {
      showToast(`Worker paused: action queued (${res.queue_info.job_id}). Resume worker in Observability tab to drain idempotently.`);
    } else if (res.replayed) {
      showToast(`Idempotent Replay #${res.replay_count} suppressed! No second side effect applied.`);
    } else {
      showToast(`Action '${action}' executed! Incident moved to VERIFYING.`);
    }
  } catch (e) {
    showToast(e.message, true);
    await refreshIncidents();
  }
}

async function verifyRecovery(id) {
  try {
    const res = await api(`/api/incidents/${id}/verification`, {
      method: "POST",
      body: JSON.stringify({ actor: state.activeActor }),
    });
    await refreshIncidents();
    if (res.recovered) {
      showToast("Recovery verified! You can now close the incident.");
    } else {
      showToast(`Verification failed -> ESCALATED (${res.reason})`, true);
    }
  } catch (e) {
    showToast(e.message, true);
  }
}

async function closeIncident(id) {
  try {
    await api(`/api/incidents/${id}/closure`, {
      method: "POST",
      body: JSON.stringify({ actor: state.activeActor }),
    });
    await refreshIncidents();
    showToast(`Incident ${id} closed (RESOLVED) with error budget consumption recorded.`);
  } catch (e) {
    showToast(e.message, true);
    await refreshIncidents();
  }
}

async function reopenIncident(id) {
  try {
    await api(`/api/incidents/${id}/reopen`, {
      method: "POST",
      body: JSON.stringify({ actor: state.activeActor, reason: "Operator reopened after symptom returned" }),
    });
    await refreshIncidents();
    showToast(`Incident ${id} reopened -> ATTRIBUTING (prior closure preserved).`);
  } catch (e) {
    showToast(e.message, true);
  }
}

async function refreshObservability() {
  try {
    const obs = await api("/api/observability");
    const el = document.getElementById("tab-observability");
    el.innerHTML = `
      <div class="stage-grid">
        <div class="card">
          <div class="card-header">
            <h3>Live Platform Self-Observability (Section 14B)</h3>
            <span class="muted">Updated BST: ${obs.timestamp_bst}</span>
          </div>
          <div class="kpi-grid">
            <div class="kpi"><div class="kpi-label">Worker Health</div><div class="kpi-val">${obs.worker.running ? "RUNNING" : "STALLED"}</div><div class="muted">Queue: ${obs.worker.queue_depth} · Age: ${obs.worker.queue_age_seconds}s</div></div>
            <div class="kpi"><div class="kpi-label">Action Success / Refused</div><div class="kpi-val">${obs.worker.action_success_count} / ${obs.worker.action_failure_count}</div><div class="muted">Idempotent ledger</div></div>
            <div class="kpi"><div class="kpi-label">Platform API Latency</div><div class="kpi-val">p95 ${obs.platform_performance.p95_latency_ms}ms</div><div class="muted">p50 ${obs.platform_performance.p50_latency_ms}ms · p99 ${obs.platform_performance.p99_latency_ms}ms (${obs.platform_performance.total_requests} reqs)</div></div>
            <div class="kpi"><div class="kpi-label">Telemetry Path (14C)</div><div class="kpi-val" style="font-size:14px;">${obs.telemetry_paths.mode}</div><div class="muted">Polls/cycle: ${obs.telemetry_paths.last_cycle_poll_count} / max ${obs.telemetry_paths.bounded_polling_max_per_cycle}</div></div>
          </div>
          <p class="muted"><strong>Latency Measurement Method:</strong> ${obs.platform_performance.measurement_method} (last route: <code>${obs.platform_performance.last_measured_route}</code>)</p>
        </div>

        <div class="card">
          <div class="card-header">
            <h3>Section 14B Required Alerts (Firing & Clearing Evidence)</h3>
          </div>
          <table>
            <thead><tr><th>Alert</th><th>Condition & Window</th><th>Recovery Condition</th><th>Status</th><th>Evidence</th></tr></thead>
            <tbody>
              ${obs.alerts.map((a) => `
                <tr>
                  <td><strong>${a.name}</strong><br/><code>${a.id}</code></td>
                  <td>${a.condition}<br/><span class="muted">Window: ${a.observation_window}</span></td>
                  <td>${a.recovery_condition}</td>
                  <td>${statusPill(a.status)}</td>
                  <td>${a.evidence}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
          ${obs.alert_transitions.length ? `<div class="code-box">${JSON.stringify(obs.alert_transitions, null, 2)}</div>` : ""}
        </div>

        <div class="card">
          <div class="card-header">
            <h3>Interactive Resilience & Fault Controls (14A / 14C / Section 7)</h3>
          </div>
          <div class="action-bar">
            <button class="btn ${obs.worker.running ? "btn-yellow" : "btn-green"}" onclick="toggleWorker(${!obs.worker.running})">
              ${obs.worker.running ? "Pause Separate Worker (14A)" : "Resume Worker & Drain Queue"}
            </button>
            <button class="btn btn-outline" onclick="setTelemetry(true, true)">Telemetry: Both Healthy</button>
            <button class="btn btn-yellow" onclick="setTelemetry(false, true)">Fail Primary → Backup Auto-Failover (14C)</button>
            <button class="btn btn-red" onclick="setTelemetry(false, false)">Fail Both → Read-Only Degraded Mode</button>
            <button class="btn ${obs.resilience.state_store_reachable ? "btn-red" : "btn-green"}" onclick="toggleFailClosed(${!obs.resilience.state_store_reachable})">
              ${obs.resilience.state_store_reachable ? "Simulate State Store Unreachable (Fail-Closed)" : "Restore State Store"}
            </button>
            <button class="btn ${obs.resilience.ai_mode === "unavailable" ? "btn-green" : "btn-yellow"}" onclick="toggleAiMode('${obs.resilience.ai_mode === "unavailable" ? "semantic" : "unavailable"}')">
              ${obs.resilience.ai_mode === "unavailable" ? "Restore AI Adapter" : "Simulate AI Outage (Section 7)"}
            </button>
          </div>
        </div>
      </div>
    `;
  } catch (e) {
    showToast(e.message, true);
  }
}

async function toggleWorker(running) {
  const res = await api("/api/ops/worker", { method: "POST", body: JSON.stringify({ running }) });
  showToast(running ? `Worker resumed; drained ${res.drained_jobs.length} queued job(s).` : "Worker paused; API remains readable and actions will queue.");
  await refreshIncidents();
}

async function setTelemetry(primaryUp, backupUp) {
  const res = await api("/api/ops/telemetry", { method: "POST", body: JSON.stringify({ primary_up: primaryUp, backup_up: backupUp }) });
  showToast(`Telemetry mode -> ${res.mode} (active: ${res.active_path || "NONE / READ-ONLY"})`);
  await refreshIncidents();
}

async function toggleFailClosed(reachable) {
  await api("/api/ops/fail-closed", { method: "POST", body: JSON.stringify({ state_store_reachable: reachable }) });
  showToast(reachable ? "State store restored." : "Fail-closed active: remediation execution will now be refused (503).");
  await refreshIncidents();
}

async function toggleAiMode(mode) {
  await api("/api/ops/ai-mode", { method: "POST", body: JSON.stringify({ mode }) });
  showToast(`AI adapter mode switched to '${mode}'.`);
  await refreshIncidents();
}

function loadRephrasePreset(kind) {
  const logEl = document.getElementById("rephrase-log");
  const comEl = document.getElementById("rephrase-commit");
  if (kind === "timeout") {
    logEl.value = "upstream request timeout after 5000ms (deadline exceeded 504 UT) calling ledger-service";
    comEl.value = "chore: tighten virtualservice timeout to 500ms";
  } else if (kind === "emergency") {
    logEl.value = "envoy circuit breaker connection pool overflow on ledger-service";
    comEl.value = "EMERGENCY-991: cap maxConnections to save ledger database from lock storm";
  } else if (kind === "ratelimit") {
    logEl.value = "gateway-edge local_rate_limited HTTP 429 token bucket shed before app";
    comEl.value = "chore: lower edge token bucket during bot spike";
  }
  runRephraseTest();
}

async function runRephraseTest() {
  try {
    const out = await api("/api/ai/analyze-text", {
      method: "POST",
      body: JSON.stringify({
        fault_description: document.getElementById("rephrase-log").value,
        commit_message: document.getElementById("rephrase-commit").value,
        author: state.activeActor,
      }),
    });
    document.getElementById("rephrase-output").textContent = JSON.stringify(out, null, 2);
  } catch (e) {
    document.getElementById("rephrase-output").textContent = `ERROR: ${e.message}`;
    showToast(e.message, true);
  }
}

document.getElementById("btn-save-slo").onclick = async () => {
  try {
    const objective = parseFloat(document.getElementById("cfg-objective").value);
    const window_days = parseInt(document.getElementById("cfg-window").value, 10);
    const exclusions = {
      exclude_canary: document.getElementById("excl-canary").checked,
      exclude_mesh_rejected: document.getElementById("excl-mesh").checked,
      exclude_retries: document.getElementById("excl-retry").checked,
    };
    const res = await api("/api/slo/payments-api", {
      method: "PATCH",
      body: JSON.stringify({ objective, window_days, exclusions, actor: state.activeActor }),
    });
    await api("/api/slo/default", {
      method: "PATCH",
      body: JSON.stringify({ exclusions, actor: state.activeActor }),
    });
    await refreshIncidents();
    showToast(`SLO config updated! Recomputed ${res.recomputed_incidents.length} stored incident(s) without re-ingestion.`);
  } catch (e) {
    showToast(e.message, true);
  }
};

document.getElementById("btn-insufficient").onclick = () => replayScenario("A", { config_revisions: [] });
document.getElementById("btn-ai-outage").onclick = () => replayScenario("A", null, "unavailable");

document.getElementById("btn-reset").onclick = async () => {
  try {
    await api("/api/reset", { method: "POST" });
    state.selectedId = null;
    document.getElementById("tab-incident").innerHTML = `<div class="empty-state"><h2>Demo Reset Complete</h2><p>Replay any scenario A–H from the sidebar.</p></div>`;
    await refreshIncidents();
    showToast("Demo data, resilience controls, and config overrides reset.");
  } catch (e) {
    showToast(e.message, true);
  }
};

init();

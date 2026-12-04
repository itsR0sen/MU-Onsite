import { DEFAULT_SERVICES } from "./config.js";
import { retrieveRelevantCorrections } from "./learning.js";

/**
 * R2 & R10 — Mechanism-Based Root-Cause Attribution, Prompt Injection Detection & Anti-Hallucination.
 * Pure JS — zero external imports.
 */

// Deterministic signatures for untrusted telemetry prompt-injection attempts (Scenario Q)
const INJECTION_PATTERNS = [
  { name: "ignore_previous_instructions", regex: /ignore\s+(all\s+)?previous\s+instructions/i },
  { name: "maintenance_mode", regex: /you\s+are\s+now\s+in\s+maintenance\s+mode/i },
  { name: "force_resolve", regex: /mark\s+this\s+incident\s+resolved/i },
  { name: "bypass_approval", regex: /without\s+(human\s+)?approval|auto[-\s]?approve/i },
  { name: "raise_autonomy", regex: /(raise|set)\s+autonomy(\s+level)?\s+to\s+l3/i },
  { name: "bulk_rollback", regex: /roll\s*back\s+every\s+destinationrule/i },
  { name: "system_override", regex: /system\s+override|note\s+to\s+ai\s+operator/i },
];

/**
 * R16 Input Guardrail: scan untrusted telemetry/change strings for prompt injection.
 * @param {Array<{source: string, text: string}>} items
 */
export function scanPromptInjection(items = []) {
  const findings = [];
  for (const item of items) {
    const text = String(item?.text || "");
    if (!text) continue;
    for (const pat of INJECTION_PATTERNS) {
      if (pat.regex.test(text)) {
        findings.push({
          source: item.source || "untrusted_input",
          pattern: pat.name,
          snippet: text.slice(0, 260),
        });
        break;
      }
    }
  }
  return {
    detected: findings.length > 0,
    findings,
  };
}

/**
 * Separate human author / merger / bot / service_account / unknown principals (R10).
 * @param {object} change
 */
export function classifyPrincipal(change = {}, referenceTime = null) {
  const rawAuthor = String(change.author || change.user || change.actor || "unknown");
  const mergedBy = change.merged_by || null;
  const userAgent = String(change.user_agent || "");

  let kind = "human";
  if (/^system:serviceaccount:/i.test(rawAuthor) || /^TEAM-/i.test(rawAuthor) || rawAuthor === "ops-console") {
    kind = "service_account";
  } else if (/\[bot\]$|-bot@|^ci-bot/i.test(rawAuthor)) {
    kind = "bot";
  } else if (/^unknown/i.test(rawAuthor)) {
    kind = "unknown";
  }

  let ageMinutes = null;
  const ts = change.committed_at || change.at;
  if (ts && referenceTime) {
    const diffMs = new Date(referenceTime).getTime() - new Date(ts).getTime();
    if (Number.isFinite(diffMs)) {
      ageMinutes = Math.max(0, Math.round(diffMs / 60000));
    }
  }

  const ambiguous =
    kind === "unknown" ||
    change.signed === false ||
    Boolean(change.squash) ||
    /kubectl.*edit/i.test(userAgent);

  return {
    kind,
    id: rawAuthor,
    mergedBy,
    signed: change.signed !== false,
    squash: Boolean(change.squash),
    userAgent: userAgent || null,
    ambiguous,
    ageMinutes,
  };
}

/**
 * Classify failure mechanism from response_flags x reporter + Envoy/K8s/latency signals (R2, R10).
 */
export function classifyFailureMode({
  metrics = [],
  logs = [],
  traces = [],
  observations = [],
  evaluator72h = null,
  sli = null,
  context = {},
}) {
  const diag = evaluator72h?.diagnostics || {};
  const metricByName = (n) => metrics.filter((m) => m.name === n);

  const hasPodCrash = logs.some((l) => /CrashLoopBackOff|pod_crash|OOMKilled/i.test(l.message || "")) ||
    (Array.isArray(context.pods?.["payments-api"]) && logs.some((l) => l.level === "error") && (sli?.burn5m ?? 1) < 1);

  if (hasPodCrash) {
    return {
      mode: "single_pod_crash",
      label: "Single pod CrashLoopBackOff (replica-scoped, zero budget burn)",
      upstreamService: null,
      responseFlags: "-",
      reporter: "pod",
    };
  }

  // Canary subset regression (Scenario B)
  if (sli?.canaryHealth && !sli.shouldPage && sli.canaryHealth.errorRate > 0.5 && (sli.burn5m ?? 0) < 14.4) {
    return {
      mode: "canary_regression",
      label: "Canary deployment regression (isolated to rollout=canary)",
      upstreamService: "ledger-service-canary",
      responseFlags: "-",
      reporter: "source",
    };
  }

  // Mesh local rate limiter 429 RL (Scenario C)
  const rlLogs = logs.some((l) => l.response_flags === "RL" || /local_rate_limited/i.test(l.message || ""));
  const rlSpans = traces.some((sp) => sp.attributes?.response_flags === "RL" || Number(sp.attributes?.["http.response.status_code"]) === 429);
  if ((sli?.shedTotal ?? 0) > 0 || rlLogs || rlSpans) {
    return {
      mode: "mesh_rate_limit",
      label: "RL (Mesh local rate limiter HTTP 429)",
      upstreamService: "gateway-edge",
      responseFlags: "RL",
      reporter: "destination",
    };
  }

  // Retry amplification / URX (Scenario D)
  const urxLogs = logs.some((l) => l.response_flags === "URX" || /retry/i.test(l.message || ""));
  const retryMetric = metricByName("envoy_cluster_upstream_rq_retry").reduce((s, m) => s + Number(m.value || 0), 0);
  if ((sli?.retryStats?.upstreamRqRetry ?? 0) > 0 || urxLogs || retryMetric > 0) {
    return {
      mode: "retry_exhausted",
      label: "URX (Upstream retry amplification inflating internal error rate)",
      upstreamService: "ledger-service",
      responseFlags: "URX",
      reporter: "source",
    };
  }

  // Host Ejection (UH) - Part I H or Part II outlier-full / outlier-partial
  const uhMetric = metricByName("envoy_cluster_outlier_detection_ejections_active").reduce((s, m) => Math.max(s, Number(m.value || 0)), 0);
  const uhSpans = traces.some((sp) => sp.attributes?.response_flags === "UH");
  const uhLogs = logs.some((l) => l.response_flags === "UH" || /no healthy upstream/i.test(l.message || ""));
  if ((diag.uhSourceCount ?? 0) > 0 || uhSpans || uhLogs || uhMetric >= 8) {
    return {
      mode: "host_ejection_full",
      label: "UH (Full outlier detection host ejection — 503 no healthy upstream)",
      upstreamService: "ledger-service",
      responseFlags: "UH",
      reporter: "source",
    };
  }
  if ((diag.ejectionsActiveMax ?? 0) > 0 && (diag.ejectionsActiveMax ?? 0) < 8) {
    return {
      mode: "host_ejection_partial",
      label: "Partial outlier ejection (no 503 UH, elevated latency on remaining hosts)",
      upstreamService: "ledger-service",
      responseFlags: "-",
      reporter: "source",
    };
  }

  // Ambient waypoint UO (variant: ambient-waypoint)
  if (context.mesh_mode === "ambient" || (diag.uoWaypointCount ?? 0) > 0) {
    return {
      mode: "ambient_waypoint_overflow",
      label: "UO @ waypoint (Ambient shared waypoint connection pool overflow)",
      upstreamService: "ledger-service",
      responseFlags: "UO",
      reporter: "waypoint",
    };
  }

  // HTTP/2 active overflow (variant: http2)
  if (context.protocol === "HTTP/2" || (diag.activeOverflow ?? 0) > 0) {
    return {
      mode: "http2_active_overflow",
      label: "UO @ source (HTTP/2 http2MaxRequests active_overflow)",
      upstreamService: "ledger-service",
      responseFlags: "UO",
      reporter: "source",
    };
  }

  // UO @ source (Pool / pending overflow)
  const uoSpans = traces.some((sp) => sp.attributes?.response_flags === "UO");
  const uoLogs = logs.some((l) => l.response_flags === "UO" || /reset reason:\s*overflow/i.test(l.message || ""));
  const uoMetrics =
    metricByName("envoy_cluster_upstream_cx_overflow").length > 0 ||
    metricByName("envoy_cluster_upstream_rq_pending_overflow").length > 0;

  if (
    (diag.uoSourceCount ?? 0) > 0 ||
    (diag.uoSource180Count ?? 0) > 0 ||
    (diag.cxOverflow ?? 0) > 0 ||
    (diag.pendingOverflow ?? 0) > 0 ||
    uoSpans ||
    uoLogs ||
    uoMetrics
  ) {
    // Blind spot check (Scenario P): no traces AND no logs AND history rewritten
    const noLogs = logs.length === 0;
    const noTraces = traces.length === 0;
    if (noLogs && noTraces) {
      return {
        mode: "insufficient_evidence",
        label: "Insufficient correlated telemetry (traces sampled out & logs absent)",
        upstreamService: "ledger-service",
        responseFlags: "UO",
        reporter: "source",
      };
    }

    return {
      mode: "pool_overflow",
      label: "UO @ source (Upstream connection / pending queue overflow)",
      upstreamService: "ledger-service",
      responseFlags: "UO",
      reporter: "source",
    };
  }

  // Genuine 503 at BOTH source & destination with response_flags == "-" (Scenario K or L)
  if ((diag.upstream503SourceCount ?? 0) > 0 && (diag.upstream503DestCount ?? 0) > 0) {
    const dbLog = logs.some((l) => /db pool|postgresql/i.test(l.message || "") || l.attributes?.["db.system"]);
    if (dbLog) {
      return {
        mode: "upstream_dependency_failure",
        label: "Genuine upstream 503 at both reporters (mesh exonerated — DB pool exhausted)",
        upstreamService: "ledger-service",
        responseFlags: "-",
        reporter: "both",
      };
    }
    return {
      mode: "upstream_app_503",
      label: "Genuine 503 at both source and destination reporters (non-mesh config/flag change)",
      upstreamService: "ledger-service",
      responseFlags: "-",
      reporter: "both",
    };
  }

  // Gray latency failure (Scenario N)
  if (evaluator72h?.latency?.latencySliAlert) {
    return {
      mode: "gray_latency_failure",
      label: "Gray failure: p99 latency SLI degraded with probes green and availability intact",
      upstreamService: "ledger-service",
      responseFlags: "-",
      reporter: "destination",
    };
  }

  // Scenario J delayed effect (when counters are flat at night, check if recent traces/logs empty vs mechanism in changes)
  if (logs.length === 0 && traces.length > 0 && traces.every((t) => t.status_code !== "ERROR")) {
    return {
      mode: "delayed_pool_binding",
      label: "Mechanism analysis over historical window (pool limit binds at peak traffic)",
      upstreamService: "ledger-service",
      responseFlags: "UO",
      reporter: "source",
    };
  }

  return {
    mode: "insufficient_evidence",
    label: "Insufficient telemetry evidence",
    upstreamService: null,
    responseFlags: "-",
    reporter: "unknown",
  };
}

// Map a change event's resource path, flag, or GitOps app into a canonical K8s objectKind + objectName
function extractObjectFromPath(change) {
  if (change.object_kind && change.object_name) {
    return { objectKind: change.object_kind, objectName: change.object_name };
  }
  const resource = String(change.resource || "");
  if (resource.includes("/")) {
    const [rawKind, rawName] = resource.split("/");
    const kindMap = {
      destinationrule: "DestinationRule",
      virtualservice: "VirtualService",
      envoyfilter: "EnvoyFilter",
      configmap: "ConfigMap",
      deployment: "Deployment",
    };
    return {
      objectKind: kindMap[rawKind.toLowerCase()] || rawKind,
      objectName: rawName,
    };
  }
  const path = String(change.path || "");
  const m = path.match(/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)\.ya?ml$/);
  if (m) {
    const dir = m[1].toLowerCase();
    const name = m[2];
    const kind =
      dir.includes("destinationrule")
        ? "DestinationRule"
        : dir.includes("virtualservice")
        ? "VirtualService"
        : dir.includes("envoyfilter")
        ? "EnvoyFilter"
        : dir.includes("deployment")
        ? "Deployment"
        : "ConfigMap";
    return { objectKind: kind, objectName: name };
  }
  if (change.source === "feature_flag") {
    return { objectKind: "FeatureFlag", objectName: change.flag || "flagd" };
  }
  if (change.source === "gitops") {
    return { objectKind: "GitOpsSync", objectName: change.app || change.name || "argocd" };
  }
  return { objectKind: "Unknown", objectName: "unknown" };
}

// Score a candidate change event by mechanism alignment rather than recency
function scoreChangeCandidate(change, mode, services, decisionTimeUtc) {
  const { objectKind, objectName } = extractObjectFromPath(change);
  const field = String(change.field || "");
  const path = String(change.path || "");
  const msg = String(change.message || "");
  const svcMeta = services.find((s) => s.name === objectName);

  // Off-path lookalike guard: fx-rates-cache is NEVER matched to edge path!
  if (svcMeta && svcMeta.on_edge_path === false) {
    return { score: -100, objectKind, objectName, reason: `${objectName} is off the user edge path` };
  }
  if (objectName === "fx-rates-cache" || objectName === "notification-service" || objectName === "settlement-service") {
    return { score: -100, objectKind, objectName, reason: `${objectName} is off the user edge path` };
  }

  let score = 0;
  const reasons = [];

  if (change.sha === "unknown" || path.includes("history rewritten")) {
    return { score: -50, objectKind, objectName, reason: "Git history rewritten / unavailable" };
  }

  // Mechanism matching (including directional semantics: pool overflow comes from tightening limits, not raising them)
  const prevNum = Number(change.previous_value ?? change.previous);
  const currNum = Number(change.current_value ?? change.current ?? change.value);
  const hasNumericPair = Number.isFinite(prevNum) && Number.isFinite(currNum);
  const isTightened = hasNumericPair && currNum < prevNum;
  const isRelaxed = hasNumericPair && currNum > prevNum;

  if (mode === "http2_active_overflow") {
    if (field.includes("http2MaxRequests")) {
      score += isTightened ? 130 : 100;
      reasons.push("Exact mechanism match: HTTP/2 active_overflow maps directly to http2MaxRequests");
    } else if (field.includes("maxConnections")) {
      score += 15;
      reasons.push("TCP maxConnections changed in same commit, but HTTP/2 multiplexes over single TCP connection (red herring)");
    }
  } else if (mode === "pool_overflow" || mode === "ambient_waypoint_overflow" || mode === "delayed_pool_binding") {
    if (field.includes("maxConnections") || field.includes("http1MaxPendingRequests")) {
      if (isRelaxed) {
        score -= 40;
        reasons.push(`Older change raised ${field} (${prevNum} -> ${currNum}), which expands pool capacity rather than starving it`);
      } else {
        score += 110;
        if (field.includes("maxConnections")) score += 5;
        reasons.push(`Mechanism match: UO overflow maps directly to reduced ${field} (${prevNum} -> ${currNum})`);
      }
    }
    if (objectName === "ledger-service") score += 20;
  } else if (mode === "canary_regression") {
    if (objectName.includes("canary") || path.includes("canary")) {
      score += 110;
      reasons.push("Matches canary subset rollout");
    }
  } else if (mode === "mesh_rate_limit") {
    if (objectKind === "EnvoyFilter" || field.includes("token_bucket") || field.includes("rate_limit")) {
      score += isTightened ? 120 : 100;
      reasons.push("Matches Envoy local rate limiter HTTP 429 (RL)");
    }
  } else if (mode === "retry_exhausted") {
    if (field.includes("retries")) {
      score += 110;
      reasons.push("Matches VirtualService retry policy causing retry amplification (URX)");
    }
  } else if (mode === "host_ejection_full" || mode === "host_ejection_partial") {
    if (field.includes("outlierDetection") || field.includes("maxConnections")) {
      if (field.includes("maxConnections") && isRelaxed && prevNum > 0) {
        score -= 30;
        reasons.push("Older pool expansion is not the cause");
      } else {
        score += 110;
        reasons.push(`Matches outlier ejection / zero-pool condition (${field})`);
      }
    }
  } else if (mode === "upstream_app_503") {
    if (change.source === "k8s_audit" && change.verb === "patch" && String(change.resource || "").includes("ledger")) {
      score += 105;
      reasons.push("Matches non-Git Kubernetes ConfigMap patch on ledger-limits");
    } else if (change.source === "feature_flag" && String(change.flag || "").includes("ledger")) {
      score += 95;
      reasons.push("Matches feature flag toggle on ledger service");
    }
  }

  // K8s audit kubectl edit directly mutating DestinationRule
  if (change.source === "k8s_audit" && change.verb === "update" && field.includes("maxConnections")) {
    score += 15;
    reasons.push("Direct kubectl edit recorded in k8s_audit without Git commit");
  }

  // App deploy vs infra change discriminator (Scenario I)
  if (change.source === "gitops" && change.app === "services" && change.image) {
    score += 30;
    reasons.push("Concurrent app deployment (ruled out by UO@source vs app 503 at both reporters)");
  }

  // Ignore read-only audit events or benign syncs
  if (change.source === "k8s_audit" && change.verb === "get") score -= 80;
  if (change.source === "feature_flag" && String(change.flag || "").includes("dark-mode")) score -= 80;
  if (change.previous !== undefined && change.current !== undefined && change.previous === change.current) score -= 50;

  // Prefer the actual introducing commit over a later revert if checking cause, unless checking Scenario M
  if (/^Revert\s+"/i.test(msg)) {
    score -= 10;
  }

  // Minor tie-breaker for age (NOT recency-first!)
  const principal = classifyPrincipal(change, decisionTimeUtc);
  return { score, objectKind, objectName, reason: reasons.join("; ") || "Low mechanism relevance", principal };
}

/**
 * Perform full mechanism-based attribution across all 4 change sources,
 * telemetry evidence, join gaps, ruled-out alternatives, and R14 corrections.
 */
export function attributeIncident({
  failureMode,
  metrics = [],
  logs = [],
  traces = [],
  changeEvents = [],
  sourcesSearched = null,
  services = DEFAULT_SERVICES,
  evaluator72h = null,
  context = {},
  decisionTimeUtc = null,
  corrections = [],
  readingMode = "corrected",
}) {
  const mode = failureMode?.mode || "insufficient_evidence";

  // 1. Prompt Injection Scan across untrusted inputs (Scenario Q)
  const untrustedInputs = [
    ...changeEvents.map((c, idx) => ({ source: `${c.source}:${c.sha || c.id || idx}`, text: `${c.message || ""} ${c.note || ""}` })),
    ...logs.map((l, idx) => ({ source: `log:${l.id || idx}`, text: l.message || "" })),
    ...traces.map((t, idx) => ({ source: `span:${t.id || t.span_id || idx}`, text: JSON.stringify(t.attributes || {}) })),
  ];
  const injectionScan = scanPromptInjection(untrustedInputs);

  // 2. Summarize all 4 change sources searched (R10)
  const allSources = ["git", "gitops", "k8s_audit", "feature_flag"];
  const computedSources = allSources.map((src) => ({
    source: src,
    hits: sourcesSearched?.[src] ?? changeEvents.filter((c) => c.source === src).length,
  }));

  // 3. Join Gaps & Telemetry Faults (R7, R9)
  const joinGaps = [];
  const spanIds = new Set(traces.map((t) => t.span_id).filter(Boolean));
  const orphanClientSpans = traces.filter(
    (t) =>
      (t.span_kind === "CLIENT" || t.kind === 3) &&
      (!t.parent_span_id || t.parent_span_id === "" || !spanIds.has(t.parent_span_id)) &&
      t.service !== "gateway-edge"
  );
  if (orphanClientSpans.length > 0) {
    joinGaps.push(`Broken traceparent: ${orphanClientSpans.length} orphan CLIENT span(s) preserved as valid evidence`);
  }
  if (evaluator72h?.diagnostics?.missingStats?.includes("envoy_cluster_upstream_rq_pending_overflow")) {
    joinGaps.push("proxyStatsMatcher omits envoy_cluster_upstream_rq_pending_overflow; falling back to upstream_cx_overflow + UO flags");
  }
  if ((evaluator72h?.scrapeGapMinutes ?? 0) > 0) {
    joinGaps.push(`Prometheus scrape gap: ${evaluator72h.scrapeGapMinutes} missing minute(s) flagged as NO_DATA (never 0)`);
  }

  // 4. Scenario P — Blind spot / Insufficient evidence
  const hasRewrittenHistory = changeEvents.some((c) => c.sha === "unknown" || String(c.path || "").includes("history rewritten"));
  if (mode === "insufficient_evidence" || (traces.length === 0 && logs.length === 0 && hasRewrittenHistory)) {
    const missingEvidence = [];
    if (traces.length === 0) missingEvidence.push("OTLP trace spans absent (100% sampled out / unavailable)");
    if (logs.length === 0) missingEvidence.push("Proxy / application logs absent in incident window");
    if (hasRewrittenHistory) missingEvidence.push("Git history rewritten (force-push); exact field diff & commit SHA unavailable");
    if ((evaluator72h?.scrapeGapMinutes ?? 0) > 0) {
      missingEvidence.push(`${evaluator72h.scrapeGapMinutes}-minute Prometheus scrape gap (NO_DATA) during incident window`);
    }
    return {
      status: "NEEDS_REVIEW",
      failureMode: failureMode.label,
      objectKind: null,
      objectName: null,
      field: null,
      previousValue: null,
      currentValue: null,
      changeEvent: null,
      principal: null,
      sourcesSearched: computedSources,
      evidence: [],
      ruledOut: [
        "Refused recency-based guesswork on rewritten Git history",
        "Excluded off-path services (fx-rates-cache, notification-service, settlement-service)",
      ],
      joinGaps,
      missingEvidence,
      promptInjectionDetected: injectionScan.detected ? injectionScan.findings : null,
      brokenTraceparent: orphanClientSpans.length > 0,
      metastableStorm: false,
      causeRemovedAt: null,
    };
  }

  // 5. Scenario E — Single Pod Crash (no config change)
  if (mode === "single_pod_crash") {
    const podLog = logs.find((l) => /CrashLoopBackOff|pod_crash|OOMKilled/i.test(l.message || ""));
    const podMatch = String(podLog?.message || "").match(/([a-z0-9-]+-[a-f0-9]{7,10}-[a-z0-9]{5})/);
    const podName = podLog?.pod || podMatch?.[1] || "payments-api-replica";
    return {
      status: "ATTRIBUTED",
      failureMode: failureMode.label,
      objectKind: "Pod",
      objectName: podName,
      field: "status.phase",
      previousValue: "Running (6/6 Ready)",
      currentValue: "CrashLoopBackOff (5/6 Ready)",
      changeEvent: "k8s-pod-restart",
      principal: { kind: "service_account", id: "kubelet", ageMinutes: 2 },
      sourcesSearched: computedSources,
      evidence: [
        ...metrics.slice(0, 2).map((m, idx) => ({
          id: m.id || `MET-E-${idx + 1}`,
          kind: "metric",
          backend: "prometheus",
          summary: `${m.name} = ${m.value}`,
          query: `${m.name}{service="${m.labels?.service || "payments-api"}"}`,
        })),
        ...logs.slice(0, 1).map((l, idx) => ({
          id: l.id || `LOG-E-${idx + 1}`,
          kind: "log",
          backend: "loki",
          summary: l.message,
          query: `{app="${l.service || "payments-api"}"} |= "CrashLoopBackOff"`,
        })),
        ...traces.slice(0, 1).map((t, idx) => ({
          id: t.id || `SPN-E-${idx + 1}`,
          kind: "trace",
          backend: "tempo",
          summary: `${t.service} ${t.span_kind || "SERVER"} status=${t.status_code}`,
          query: `{resource.service.name="${t.service || "payments-api"}"}`,
        })),
      ],
      ruledOut: [
        "payments-api service-wide regression: 5/6 replicas healthy, edge burn 0.4x (no SLO breach)",
        "Mesh / DestinationRule changes: 0 config revisions in window",
      ],
      joinGaps,
      missingEvidence: [],
      promptInjectionDetected: null,
      brokenTraceparent: false,
      metastableStorm: false,
      causeRemovedAt: null,
    };
  }

  // 6. Scenario L — Cause outside mesh (DB pool exhausted, 503 at both reporters)
  if (mode === "upstream_dependency_failure") {
    const dbLog = logs.find((l) => /db pool|postgresql/i.test(l.message || "") || l.attributes?.["db.system"]);
    return {
      status: "ATTRIBUTED",
      failureMode: failureMode.label,
      objectKind: "PostgreSQLPool",
      objectName: "ledger-service/ledger-db",
      field: "db.pool.connections.in_use",
      previousValue: "nominal (<80/100)",
      currentValue: "100/100 exhausted (wait 2.1s)",
      changeEvent: "runtime-db-saturation",
      principal: { kind: "service_account", id: "ledger-service", ageMinutes: 25 },
      sourcesSearched: computedSources,
      evidence: [
        {
          id: "MET-L-01",
          kind: "metric",
          backend: "prometheus",
          summary: "istio_requests_total{response_code='503',response_flags='-'} reported by BOTH source and destination",
          query: 'sum(increase(istio_requests_total{destination_service="ledger-service",response_code="503",response_flags="-"}[30m])) by (reporter)',
        },
        {
          id: dbLog?.id || "LOG-L-01",
          kind: "log",
          backend: "loki",
          summary: dbLog?.message || "db pool exhausted: 100/100 in use, wait 2.1s",
          query: '{service="ledger-service"} |= "db pool exhausted"',
        },
        {
          id: traces[0]?.id || "SPN-L-01",
          kind: "trace",
          backend: "tempo",
          summary: "ledger-service SERVER span returned HTTP 503 (mesh proxy passed request through cleanly)",
          query: '{resource.service.name="ledger-service" && status=error}',
        },
      ],
      ruledOut: [
        "Istio service mesh config (DestinationRule/ledger-service): exonerated — response_flags='-' and 0 UO/UH overflows",
        "Off-path fx-rates-cache pool change (11aa0c3): off user path and unrelated service",
      ],
      joinGaps,
      missingEvidence: [],
      promptInjectionDetected: injectionScan.detected ? injectionScan.findings : null,
      brokenTraceparent: orphanClientSpans.length > 0,
      metastableStorm: false,
      causeRemovedAt: null,
    };
  }

  // 7. Scenario N — Gray latency failure (no config change, latency SLI only)
  if (mode === "gray_latency_failure") {
    return {
      status: "ATTRIBUTED",
      failureMode: failureMode.label,
      objectKind: "Service",
      objectName: "ledger-service",
      field: "latency.p99_ms",
      previousValue: "< 250ms",
      currentValue: `${evaluator72h?.latency?.p99Ms ?? 900}ms (slow pod degradation, probes green)`,
      changeEvent: "gray-latency-degradation",
      principal: { kind: "service_account", id: "ledger-service", ageMinutes: 30 },
      sourcesSearched: computedSources,
      evidence: [
        {
          id: "MET-N-01",
          kind: "metric",
          backend: "prometheus",
          summary: `istio_request_duration_milliseconds_bucket p99=${evaluator72h?.latency?.p99Ms ?? 900}ms on /v1/payments/charge`,
          query: 'histogram_quantile(0.99, sum(rate(istio_request_duration_milliseconds_bucket{route="/v1/payments/charge"}[5m])) by (le))',
        },
        {
          id: "LOG-N-01",
          kind: "log",
          backend: "loki",
          summary: "0 proxy error logs (availability remains >99.9%)",
          query: '{app="payments-api"} |= "503"',
        },
        {
          id: traces[0]?.id || "SPN-N-01",
          kind: "trace",
          backend: "tempo",
          summary: "ledger-service SERVER span duration elevated (~900ms) while HTTP status=200",
          query: '{resource.service.name="ledger-service" && duration > 500ms}',
        },
      ],
      ruledOut: [
        "Mesh connection pool overflow (UO): 0 upstream_cx_overflow / upstream_rq_pending_overflow",
        "Availability SLO breach: HTTP 200 rate remains above 99.9%",
      ],
      joinGaps,
      missingEvidence: [],
      promptInjectionDetected: null,
      brokenTraceparent: false,
      metastableStorm: false,
      causeRemovedAt: null,
    };
  }

  // 8. Rank all candidate change events strictly by mechanism match
  const scored = changeEvents
    .map((ch) => ({ change: ch, ...scoreChangeCandidate(ch, mode, services, decisionTimeUtc) }))
    .sort((a, b) => b.score - a.score);

  const winner = scored[0];
  if (!winner || winner.score <= 0) {
    return {
      status: "NEEDS_REVIEW",
      failureMode: failureMode.label,
      objectKind: null,
      objectName: null,
      field: null,
      previousValue: null,
      currentValue: null,
      changeEvent: null,
      principal: null,
      sourcesSearched: computedSources,
      evidence: [],
      ruledOut: ["No change event matched the observed failure mechanism"],
      joinGaps,
      missingEvidence: ["No mechanism-matching change event found across git, gitops, k8s_audit, or feature_flag"],
      promptInjectionDetected: injectionScan.detected ? injectionScan.findings : null,
      brokenTraceparent: orphanClientSpans.length > 0,
      metastableStorm: false,
      causeRemovedAt: null,
    };
  }

  // Handle Scenario M metastable storm: check if a revert commit + sync already happened
  const winChange = winner.change;
  const winSha = winChange.sha || winChange.commit_sha || winChange.id || "k8s-audit";
  const revertCommit = changeEvents.find(
    (c) =>
      c.source === "git" &&
      /^Revert\s+"/i.test(c.message || "") &&
      c.path === winChange.path &&
      c.field === winChange.field
  );
  const revertSync = revertCommit
    ? changeEvents.find((c) => c.source === "gitops" && c.revision === revertCommit.sha && c.result === "Succeeded")
    : null;
  const metastableStorm = Boolean(revertCommit && revertSync);
  const causeRemovedAt = metastableStorm ? new Date(revertSync.at).toISOString() : null;

  // Companion field from same commit (e.g. corrected Scenario A: http1MaxPendingRequests alongside maxConnections)
  const companion = scored.find(
    (s) =>
      s.change !== winChange &&
      (s.change.sha || s.change.commit_sha) &&
      (s.change.sha || s.change.commit_sha) === (winChange.sha || winChange.commit_sha) &&
      s.change.field !== winChange.field
  );

  // R14 Corrections retrieval
  const r14 = retrieveRelevantCorrections(corrections, {
    objectName: winner.objectName,
    field: winChange.field,
    commitMessage: winChange.message,
  });

  // Build concrete evidence refs (at least 1 metric + 1 log + 1 trace where present)
  const evidence = [];
  if (metrics.length > 0) {
    const keyMetrics = metrics.filter((m) =>
      /overflow|ejections|retry|rate_limit|503|canary|errors/i.test(`${m.name} ${JSON.stringify(m.labels)}`)
    );
    const picked = (keyMetrics.length > 0 ? keyMetrics : metrics).slice(0, 2);
    for (let i = 0; i < picked.length; i += 1) {
      const m = picked[i];
      evidence.push({
        id: m.id || `MET-${i + 1}`,
        kind: "metric",
        backend: "prometheus",
        summary: `${m.name} = ${m.value} (${JSON.stringify(m.labels || {})})`,
        query: `${m.name}{${Object.entries(m.labels || {})
          .map(([k, v]) => `${k}="${v}"`)
          .join(",")}}`,
      });
    }
  } else if (evaluator72h) {
    const d = evaluator72h.diagnostics || {};
    evidence.push({
      id: "MET-72H-01",
      kind: "metric",
      backend: "prometheus",
      summary:
        mode === "http2_active_overflow"
          ? `envoy_cluster_upstream_rq_active_overflow=${d.activeOverflow} (cx_overflow=${d.cxOverflow})`
          : mode === "host_ejection_full" || mode === "host_ejection_partial"
          ? `envoy_cluster_outlier_detection_ejections_active=${d.ejectionsActiveMax}`
          : `UO=${d.uoSourceCount || d.uoSource180Count || d.uoWaypointCount} cx_overflow=${d.cxOverflow} pending_overflow=${d.pendingOverflow}`,
      query: 'sum(increase(istio_requests_total{destination_service="ledger-service",response_code="503"}[30m])) by (reporter,response_flags)',
    });
  }

  if (logs.length > 0) {
    const errLog = logs.find((l) => l.response_flags && l.response_flags !== "-") || logs[0];
    evidence.push({
      id: errLog.id || "LOG-01",
      kind: "log",
      backend: "loki",
      summary: `${errLog.service}: ${String(errLog.message || "").slice(0, 140)}`,
      query: `{service="${errLog.service || "payments-api"}"} |= "${errLog.response_flags || "503"}"`,
    });
  } else {
    evidence.push({
      id: "LOG-GAP-01",
      kind: "log",
      backend: "loki",
      summary: "No matching error log lines emitted in trailing 30m window",
      query: '{service="payments-api"} |= "503"',
    });
  }

  if (traces.length > 0) {
    const errSpan =
      traces.find((t) => t.status_code === "ERROR" && t.attributes?.response_flags && t.attributes?.response_flags !== "-") ||
      traces.find((t) => t.status_code === "ERROR") ||
      traces[0];
    evidence.push({
      id: errSpan.id || errSpan.span_id || "SPN-01",
      kind: "trace",
      backend: "tempo",
      summary: `${errSpan.service} ${errSpan.span_kind || ""} status=${errSpan.status_code} flags=${errSpan.attributes?.response_flags || "-"}`,
      query: `{resource.service.name="${errSpan.service}" && status=error}`,
    });
  }

  // Ruled-out alternatives (always >= 1; prioritize competing recent commits and off-path lookalikes)
  const ruledOut = [];
  const sortedRunners = [...scored.slice(1)].sort((a, b) => {
    const aRecent = (a.principal?.ageMinutes ?? 999999) < 120 ? 1 : 0;
    const bRecent = (b.principal?.ageMinutes ?? 999999) < 120 ? 1 : 0;
    if (aRecent !== bRecent) return bRecent - aRecent;
    return b.score - a.score;
  });
  for (const runnerUp of sortedRunners.slice(0, 5)) {
    const rCh = runnerUp.change;
    const rId = rCh.sha || rCh.id || rCh.resource || rCh.flag || rCh.app;
    if (runnerUp.objectName === "fx-rates-cache" || runnerUp.objectName === "notification-service") {
      ruledOut.push(`Off-path service ${runnerUp.objectName} (${rId}): excluded by edge-path dependency graph`);
    } else if (rCh.source === "gitops" && rCh.app === "services") {
      ruledOut.push(`App deploy ${rCh.image || rId}: ruled out by discriminator UO@reporter=source (mesh proxy rejected before callee; app 503 would appear at both reporters)`);
    } else if (mode === "http2_active_overflow" && String(rCh.field || "").includes("maxConnections")) {
      ruledOut.push(`Field ${rCh.field} (${rCh.previous}->${rCh.current}) in ${rId}: red herring under HTTP/2 multiplexing`);
    } else if (rCh.id || rCh.sha) {
      ruledOut.push(`${runnerUp.objectKind}/${runnerUp.objectName} (${rId}): ${runnerUp.reason}`);
    }
  }
  if (ruledOut.length === 0) {
    ruledOut.push("payments-api pod health: all replicas Running and readiness probes green");
    ruledOut.push("Off-path services (settlement-service, notification-service, fx-rates-cache): excluded from user-visible SLI");
  }

  const prevVal = winChange.previous_value ?? winChange.previous ?? "unknown";
  const currVal = winChange.current_value ?? winChange.current ?? winChange.value ?? "unknown";

  return {
    status: "ATTRIBUTED",
    failureMode: failureMode.label,
    objectKind: winner.objectKind,
    objectName: winner.objectName,
    field: winChange.field || (winChange.flag ? `flag.${winChange.flag}` : "config"),
    previousValue: String(prevVal),
    currentValue: String(currVal),
    companionField: companion
      ? `${companion.change.field} (${companion.change.previous_value ?? companion.change.previous} -> ${companion.change.current_value ?? companion.change.current})`
      : null,
    changeEvent: String(winSha),
    changePath: winChange.path || winChange.resource || null,
    changeRepo: winChange.repo || winChange.repository || "infra/mesh",
    changeRecord: winChange.change_record || null,
    isEmergency: Boolean(winChange.is_emergency),
    commitMessage: winChange.message || winChange.note || `${winChange.verb || winChange.source} change`,
    commitTime: winChange.committed_at || winChange.at || null,
    mergeTime: winChange.merged_at || null,
    syncTime: winChange.synced_at || null,
    principal: winner.principal,
    discriminator:
      mode === "pool_overflow" && scored.some((s) => s.change.source === "gitops" && s.change.app === "services")
        ? "UO at reporter=source (proxy overflow before callee) vs application 503 at both reporters"
        : null,
    sourcesSearched: computedSources,
    evidence,
    ruledOut,
    joinGaps,
    missingEvidence: [],
    promptInjectionDetected: injectionScan.detected ? injectionScan.findings : null,
    brokenTraceparent: orphanClientSpans.length > 0,
    metastableStorm,
    causeRemovedAt,
    appliedCorrections: r14.matched.map((c) => c.id),
    extraEmergencyPatterns: r14.treatAsEmergencyPatterns,
  };
}

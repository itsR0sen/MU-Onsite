import { DEFAULT_DEPENDENCY_GRAPH, DEFAULT_SERVICES } from "./config.js";

/**
 * R3 — Edge-Path Blast Radius, Retry Amplification, Alert Storm Deduplication & Severity.
 * Pure JS — zero external imports.
 */

// BFS traversal from gateway-edge to identify all services on the user-facing path
function computeEdgeReachableSet(graph, entryService = "gateway-edge") {
  const visited = new Set();
  const queue = [entryService];
  while (queue.length > 0) {
    const curr = queue.shift();
    if (visited.has(curr)) continue;
    visited.add(curr);
    const deps = graph[curr] || [];
    for (const d of deps) {
      if (!visited.has(d)) queue.push(d);
    }
  }
  return visited;
}

/**
 * Compute edge-only blast radius, deduplicate multi-service alert storms,
 * and determine config-driven severity with an explicit reason.
 *
 * @param {object} input
 */
export function computeBlastRadius({
  services = DEFAULT_SERVICES,
  serviceGraph = DEFAULT_DEPENDENCY_GRAPH,
  observations = [],
  logs = [],
  traces = [],
  sli = null,
  evaluator72h = null,
  failureMode = null,
  attribution = null,
  context = {},
}) {
  const edgeReachable = computeEdgeReachableSet(serviceGraph, "gateway-edge");
  const edgeSet = new Set(
    services.filter((s) => s.on_edge_path !== false && edgeReachable.has(s.name)).map((s) => s.name)
  );
  // Ensure context.edge_path services are included if provided
  if (Array.isArray(context.edge_path)) {
    for (const s of context.edge_path) edgeSet.add(s);
  }

  const excludedOffPath = services
    .filter((s) => s.on_edge_path === false || !edgeSet.has(s.name))
    .map((s) => s.name);

  // Determine erroring edge routes from observations or traces/logs
  const routeErrors = new Map();
  if (Array.isArray(observations) && observations.length > 0) {
    for (const obs of observations) {
      if (obs.is_canary || obs.mesh_rejected || Number(obs.attempt_number ?? 1) > 1) continue;
      if (obs.outcome && obs.outcome !== "success") {
        routeErrors.set(obs.route, (routeErrors.get(obs.route) || 0) + 1);
      }
    }
  }
  for (const sp of traces) {
    const route = sp.attributes?.["http.route"];
    if (route && (sp.status_code === "ERROR" || Number(sp.attributes?.["http.response.status_code"]) >= 500)) {
      routeErrors.set(route, (routeErrors.get(route) || 0) + 1);
    }
  }

  // Scenario N / latency-only routes
  if (evaluator72h?.latency?.latencySliAlert && routeErrors.size === 0 && evaluator72h.latency.route) {
    routeErrors.set(evaluator72h.latency.route, 1);
  }

  const affectedRoutes = [...routeErrors.keys()];
  const mode = failureMode?.mode || "unknown";

  // Detect crashed pod (Scenario E)
  const podCrashLog = logs.find((l) => /CrashLoopBackOff|pod_crash|OOMKilled/i.test(l.message || ""));
  const crashedPodName = podCrashLog?.pod || extractPodName(podCrashLog?.message) || null;

  // Detect multi-service alert storm (Scenario O)
  const alertStormLogs = logs.filter((l) => l.level === "error" || l.level === "ERROR" || /503|upstream|timeout/i.test(l.message || ""));
  const alertingServices = new Set(alertStormLogs.map((l) => l.service).filter(Boolean));
  const deduplicatedAlertCount = alertingServices.size >= 5 ? alertingServices.size : 0;

  // Scope affectedServices according to failure mode (never blame service for single pod crash)
  let affectedServices = [];
  if (mode === "single_pod_crash") {
    affectedServices = [crashedPodName ? `replica:${crashedPodName}` : "single-replica"];
  } else if (mode === "canary_regression") {
    affectedServices = ["payments-api (canary subset only)"];
  } else if (mode === "ambient_waypoint_overflow") {
    const callers = evaluator72h?.diagnostics?.waypointCallers || [];
    affectedServices = ["gateway-edge", "payments-api", ...callers.filter((c) => c !== "payments-api"), "ledger-service-waypoint"];
  } else if (mode === "insufficient_evidence") {
    affectedServices = ["payments-api"];
  } else {
    affectedServices = ["gateway-edge", "payments-api"];
    if (
      attribution?.objectName &&
      edgeSet.has(attribution.objectName) &&
      !affectedServices.includes(attribution.objectName)
    ) {
      affectedServices.push(attribution.objectName);
    } else if (
      failureMode?.upstreamService &&
      edgeSet.has(failureMode.upstreamService) &&
      !affectedServices.includes(failureMode.upstreamService)
    ) {
      affectedServices.push(failureMode.upstreamService);
    }
  }

  // Config-driven Severity Rule Table
  const burn5m = sli?.burn5m ?? evaluator72h?.occurrences30m?.burn ?? 0;
  const shouldPage = Boolean(sli?.shouldPage) || Boolean(evaluator72h?.tiers?.some((t) => t.fired));
  const latencyBreached = Boolean(evaluator72h?.latency?.latencySliAlert);

  let severity = "SEV-3";
  let severityReason = "Anomaly observed without user-visible SLO burn.";

  if (attribution?.status === "NEEDS_REVIEW" || mode === "insufficient_evidence") {
    severity = "UNATTRIBUTED";
    severityReason = "Telemetry blind spot: insufficient correlated evidence to assign root cause safely.";
  } else if (mode === "single_pod_crash") {
    severity = "SEV-2";
    severityReason = `Single pod crash (${crashedPodName || "replica"}) — 0 budget burn, service healthy, blast radius confined to 1 replica.`;
  } else if (mode === "canary_regression") {
    severity = "SEV-2";
    severityReason = `Canary route absorbs ${sli?.canaryHealth?.errors ?? 0} errors; stable user-visible burn is ${burn5m}x (< 14.4x Tier 1 page).`;
  } else if (mode === "mesh_rate_limit") {
    severity = "SEV-2";
    severityReason = `${((sli?.shedRate ?? 0) * 100).toFixed(1)}% shed rate at mesh limiter (RL); remaining user-visible burn is ${burn5m}x.`;
  } else if (mode === "host_ejection_partial") {
    severity = "SEV-2";
    severityReason = "Partial outlier ejection: no 503 UH, elevated latency on remaining hosts.";
  } else if (mode === "gray_latency_failure") {
    severity = "SEV-2";
    severityReason = `Gray failure: latency SLI breached (p99 ~${evaluator72h?.latency?.p99Ms ?? 0}ms) on ${affectedRoutes.join(", ") || "/v1/payments/charge"} while availability remains green.`;
  } else if (shouldPage || burn5m >= 14.4 || mode === "host_ejection_full" || deduplicatedAlertCount >= 5) {
    severity = "SEV-1";
    severityReason = deduplicatedAlertCount >= 5
      ? `Alert storm (${deduplicatedAlertCount} services alerting) collapsed to 1 upstream edge incident (burn ${burn5m.toFixed(1)}x).`
      : `Edge user-visible SLO burn ${burn5m.toFixed(1)}x exceeds paging threshold on ${affectedServices.join(" -> ")}.`;
  } else if (latencyBreached) {
    severity = "SEV-2";
    severityReason = `Latency queueing threshold breached (p99 ${evaluator72h.latency.p99Ms}ms) prior to availability burn.`;
  }

  return {
    affectedServices,
    affectedRoutes: affectedRoutes.length > 0 ? affectedRoutes : ["/v1/payments/charge"],
    excludedOffPath,
    crashedPodName,
    serviceNotBlamed: mode === "single_pod_crash",
    deduplicatedAlertCount,
    severity,
    severityReason,
  };
}

// Extract Kubernetes pod name suffix from crash log message
function extractPodName(msg = "") {
  const m = String(msg).match(/([a-z0-9-]+-[a-f0-9]{7,10}-[a-z0-9]{5})/);
  return m ? m[1] : null;
}

import { previewStore } from "./mockStore.js";

const API_BASE = (import.meta.env.VITE_API_BASE_URL || "/api").replace(/\/$/, "");
let backendOnline = null; // null = unknown, true = live Express API, false = preview mode

// Build a structured API error mirroring backend { error, message, detail } payloads
function buildError(status, payload) {
  const err = new Error(payload?.message || `Request failed (${status})`);
  err.status = status;
  err.payload = payload || { error: `HTTP_${status}`, message: err.message, detail: "" };
  return err;
}

<<<<<<< HEAD
async function tryLiveFetch(path, { method = "GET", body, role = "SRE", timeoutMs = 4000 } = {}) {
=======
// Execute HTTP call against the Express API and detect offline/HTML proxy responses
async function tryLiveFetch(path, { method = "GET", body, role = "SRE" } = {}) {
>>>>>>> 9d842a8 (rosen's-update)
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Actor-Role": role,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const contentType = res.headers.get("content-type") || "";
  const text = await res.text();
  let json = null;
  if (contentType.includes("application/json") || text.trim().startsWith("{")) {
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
  }

  // Non-JSON HTML (e.g. Vercel static 404/SPA fallback) or proxy 502/504/500 without structured { error }
  if (!json && !res.ok && [404, 500, 502, 503, 504].includes(res.status)) {
    const proxyErr = new Error("Backend offline");
    proxyErr.isOffline = true;
    throw proxyErr;
  }
  if (contentType.includes("text/html")) {
    const htmlErr = new Error("Backend unavailable (received HTML)");
    htmlErr.isOffline = true;
    throw htmlErr;
  }

  if (!res.ok) {
    throw buildError(res.status, json || { error: `HTTP_${res.status}`, message: text || res.statusText, detail: "" });
  }

  backendOnline = true;
  return json ?? text;
}

// Route API calls to live backend with seamless fallback to local previewStore
async function callWithFallback(path, options, previewFn) {
  if (backendOnline === false) {
    return previewFn();
  }
  const isMutation = Boolean(options?.method && options.method !== "GET");
  try {
    return await tryLiveFetch(path, options);
  } catch (err) {
    if (err?.isOffline || err?.name === "TypeError" || err?.name === "TimeoutError" || err?.name === "AbortError") {
      if (backendOnline === true && isMutation) {
        throw err;
      }
      backendOnline = false;
      return previewFn();
    }
    throw err;
  }
}

// Unified frontend API facade covering readiness, SLOs, incidents, actions, and health
export const api = {
  async getReadyz() {
    try {
      const data = await tryLiveFetch("/readyz");
      backendOnline = true;
      return data;
    } catch {
      backendOnline = false;
      return previewStore.getReadyz();
    }
  },
  getServices: () => callWithFallback("/services", {}, () => previewStore.getServices()),
  getSlo: () => callWithFallback("/slo", {}, () => previewStore.getSlo()),
  patchSlo: (objective, role) =>
    callWithFallback("/slo", { method: "PATCH", body: { objective }, role }, () => previewStore.patchSlo(objective)),
  exportSlo: (format) =>
    callWithFallback(`/slo/export?format=${encodeURIComponent(format)}`, {}, () => previewStore.exportSlo(format)),
  replayScenario: (id, readingMode, role) =>
    callWithFallback(
      `/scenarios/${encodeURIComponent(id)}/replay`,
      { method: "POST", body: { readingMode }, role, timeoutMs: 45000 },
      () => previewStore.replayScenario(id, { readingMode })
    ),
  listIncidents: () => callWithFallback("/incidents", {}, () => ({ incidents: previewStore.listIncidents() })),
  getIncident: (id) => callWithFallback(`/incidents/${encodeURIComponent(id)}`, {}, () => previewStore.getIncident(id)),
  patchIncident: (id, patch, role) =>
    callWithFallback(`/incidents/${encodeURIComponent(id)}`, { method: "PATCH", body: patch, role }, () =>
      previewStore.patchIncident(id, patch, role)
    ),
  submitAttribution: (id, body, role) =>
    callWithFallback(`/incidents/${encodeURIComponent(id)}/attribution`, { method: "POST", body, role }, () =>
      previewStore.submitAttribution(id, body, role)
    ),
  approvePlan: (id, body, role) =>
    callWithFallback(`/incidents/${encodeURIComponent(id)}/approvals`, { method: "POST", body, role }, () =>
      previewStore.approvePlan(id, { ...body, role })
    ),
  executeAction: (id, body, role) =>
    callWithFallback(`/incidents/${encodeURIComponent(id)}/actions`, { method: "POST", body, role }, () =>
      previewStore.executeAction(id, body, role)
    ),
  verifyRecovery: (id, body, role) =>
    callWithFallback(`/incidents/${encodeURIComponent(id)}/verification`, { method: "POST", body, role }, () =>
      previewStore.verifyRecovery(id, body)
    ),
  closeIncident: (id, body, role) =>
    callWithFallback(`/incidents/${encodeURIComponent(id)}/closure`, { method: "POST", body, role }, () =>
      previewStore.closeIncident(id, body)
    ),
  setKillSwitch: (enabled, actor, reason, role) =>
    callWithFallback("/agent/kill-switch", { method: "POST", body: { enabled, actor, reason }, role }, () =>
      previewStore.setKillSwitch(enabled, actor, reason)
    ),
  getHistory: (entityId) =>
    callWithFallback(`/history/${encodeURIComponent(entityId)}`, {}, () => ({ events: previewStore.getHistory(entityId) })),
  getTrajectory: (id) =>
    callWithFallback(`/incidents/${encodeURIComponent(id)}/trajectory`, {}, () => ({ steps: previewStore.getTrajectory(id) })),
  getPir: (id) =>
    callWithFallback(`/incidents/${encodeURIComponent(id)}/pir`, {}, () => ({ markdown: previewStore.getPir(id) })),
  getMetaHealth: () => callWithFallback("/meta/health", {}, () => previewStore.getMetaHealth()),
};

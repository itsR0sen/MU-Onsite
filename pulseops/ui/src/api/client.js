import { previewStore } from "./mockStore.js";

let backendOnline = null; // null = unknown, true = live Express API, false = preview mode

function buildError(status, payload) {
  const err = new Error(payload?.message || `Request failed (${status})`);
  err.status = status;
  err.payload = payload || { error: `HTTP_${status}`, message: err.message, detail: "" };
  return err;
}

async function tryLiveFetch(path, { method = "GET", body, role = "SRE" } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Actor-Role": role,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(4000),
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  // Proxy 502/503/504 with non-JSON body means the Express backend isn't running yet
  if ((res.status === 502 || res.status === 504 || (res.status === 500 && !json?.error))) {
    const proxyErr = new Error("Backend offline");
    proxyErr.isOffline = true;
    throw proxyErr;
  }

  if (!res.ok) {
    throw buildError(res.status, json || { error: `HTTP_${res.status}`, message: text || res.statusText, detail: "" });
  }

  backendOnline = true;
  return json ?? text;
}

async function callWithFallback(path, options, previewFn) {
  if (backendOnline === false) {
    return previewFn();
  }
  try {
    return await tryLiveFetch(path, options);
  } catch (err) {
    if (err?.isOffline || err?.name === "TypeError" || err?.name === "TimeoutError" || err?.name === "AbortError") {
      backendOnline = false;
      return previewFn();
    }
    throw err;
  }
}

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
    callWithFallback(`/scenarios/${encodeURIComponent(id)}/replay`, { method: "POST", body: { readingMode }, role }, () =>
      previewStore.replayScenario(id, { readingMode })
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

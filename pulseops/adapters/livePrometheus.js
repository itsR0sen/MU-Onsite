import { createQueryBudget } from "./queryBudget.js";

/**
 * R7 & R9 — Live Prometheus PromQL MetricsQuery Adapter.
 * Includes exemplar-drop detection, outage catch-up deduplication (`lastProcessedOffset`),
 * and bounded query budget + caching.
 */
export function createLivePrometheusAdapter({
  baseUrl = process.env.PROMETHEUS_URL || "http://localhost:9090",
  queryBudget = createQueryBudget(),
  telemetryCache = null,
  timeoutMs = 4000,
} = {}) {
  const cleanUrl = String(baseUrl).replace(/\/$/, "");
  const lastProcessedOffset = new Map(); // seriesKey -> last timestamp (epoch seconds)

  // Execute a timed HTTP GET request against Prometheus HTTP API
  async function fetchJson(endpoint, { traceparent = null } = {}) {
    const headers = {};
    if (traceparent) headers.traceparent = traceparent;
    const res = await fetch(`${cleanUrl}${endpoint}`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Prometheus HTTP ${res.status}`);
    return res.json();
  }

  // Filter out points already processed to prevent duplicate counting on outage catch-up
  function deduplicateCatchUp(seriesId, points = []) {
    const lastTs = lastProcessedOffset.get(seriesId) ?? -Infinity;
    const fresh = [];
    let maxTs = lastTs;
    for (const pt of points) {
      const ts = Number(Array.isArray(pt) ? pt[0] : pt.ts ?? 0);
      const val = Array.isArray(pt) ? Number(pt[1]) : pt.value;
      if (ts > lastTs) {
        fresh.push([ts, val]);
        if (ts > maxTs) maxTs = ts;
      }
    }
    if (maxTs > lastTs) {
      lastProcessedOffset.set(seriesId, maxTs);
    }
    return fresh;
  }

  return {
    name: "live-prometheus",
    deduplicateCatchUp,

    getLastOffset(seriesId) {
      return lastProcessedOffset.get(seriesId) ?? null;
    },

    // Query PromQL matrix series over a time range with catch-up deduplication
    async queryRange({ query, start, end, step = "60s", bypassCache = false, traceparent = null } = {}) {
      const q = encodeURIComponent(query || "up");
      const s = encodeURIComponent(start || Math.floor((Date.now() - 3600000) / 1000));
      const e = encodeURIComponent(end || Math.floor(Date.now() / 1000));
      const st = encodeURIComponent(step);
      const cacheKey = `prom:range:${q}:${s}:${e}:${st}`;

      const execQuery = async () => {
        const res = await queryBudget.execute(
          cacheKey,
          () => fetchJson(`/api/v1/query_range?query=${q}&start=${s}&end=${e}&step=${st}`, { traceparent }),
          { bypassCache }
        );
        if (!res.ok) {
          return { series: [], joinGaps: [res.reason], budgetExceeded: true };
        }
        const rawResults = res.value?.data?.result || [];
        const series = rawResults.map((item) => {
          const id = JSON.stringify(item.metric || {});
          const deduped = deduplicateCatchUp(id, item.values || []);
          return {
            name: item.metric?.__name__ || query,
            labels: item.metric || {},
            values: deduped.map(([, v]) => (v === null ? null : Number(v))),
            timestamps: deduped.map(([t]) => t),
          };
        });
        return { series, fromCache: res.fromCache, joinGaps: [] };
      };

      try {
        if (telemetryCache) {
          const cachedRes = await telemetryCache.getOrFetch(
            { queryIdentity: cacheKey, source: "prometheus", bypassCache: Boolean(bypassCache) },
            execQuery
          );
          if (cachedRes.data?.degraded || cachedRes.data?.budgetExceeded) {
            return cachedRes.data;
          }
          return {
            ...cachedRes.data,
            fromCache: Boolean(cachedRes.metadata?.fromCache || cachedRes.data?.fromCache),
            cacheMetadata: cachedRes.metadata,
          };
        }
        return await execQuery();
      } catch (err) {
        return {
          series: [],
          degraded: true,
          joinGaps: [`Prometheus queryRange failed (${err.message})`],
        };
      }
    },

    // Fetch matching metric series metadata from Prometheus
    async listSeries(match = "istio_requests_total", { bypassCache = false, traceparent = null } = {}) {
      const cacheKey = `prom:series:${match}`;
      try {
        const res = await queryBudget.execute(
          cacheKey,
          () => fetchJson(`/api/v1/series?match[]=${encodeURIComponent(match)}`, { traceparent }),
          { bypassCache }
        );
        if (!res.ok) return [];
        return res.value?.data || [];
      } catch {
        return [];
      }
    },

    // Query Prometheus exemplars and flag dropped_exemplars when absent
    async queryExemplars({ query, start, end, bypassCache = false, traceparent = null } = {}) {
      const q = encodeURIComponent(query || "istio_requests_total");
      const s = encodeURIComponent(start || Math.floor((Date.now() - 300000) / 1000));
      const e = encodeURIComponent(end || Math.floor(Date.now() / 1000));
      const cacheKey = `prom:exemplars:${q}:${s}:${e}`;
      try {
        const res = await queryBudget.execute(
          cacheKey,
          () => fetchJson(`/api/v1/query_exemplars?query=${q}&start=${s}&end=${e}`, { traceparent }),
          { bypassCache }
        );
        if (!res.ok) return { exemplars: [], droppedExemplars: true, joinGaps: [res.reason] };
        const data = res.value?.data || [];
        const exemplars = data.flatMap((d) => d.exemplars || []);
        return {
          exemplars,
          droppedExemplars: exemplars.length === 0,
          joinGaps: exemplars.length === 0
            ? ["dropped_exemplars: Prometheus returned 0 exemplars; falling back to trace_id/time-window join"]
            : [],
        };
      } catch (err) {
        return {
          exemplars: [],
          droppedExemplars: true,
          joinGaps: [`dropped_exemplars: exemplar endpoint error (${err.message})`],
        };
      }
    },
  };
}

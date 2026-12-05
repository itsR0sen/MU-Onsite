import { createQueryBudget } from "./queryBudget.js";

/**
 * R7 & R9 — Live Loki LogQL LogQuery Adapter.
 */
export function createLiveLokiAdapter({
  baseUrl = process.env.LOKI_URL || "http://localhost:3100",
  queryBudget = createQueryBudget(),
  telemetryCache = null,
  timeoutMs = 4000,
} = {}) {
  const cleanUrl = String(baseUrl).replace(/\/$/, "");

  return {
    name: "live-loki",

    // Query Loki range logs within the configured time window under query budget
    async queryLogs({
      query = '{service_name="payments-api"}',
      startNs,
      endNs,
      limit = 100,
      bypassCache = false,
      traceparent = null,
    } = {}) {
      const nowNs = BigInt(Date.now()) * 1000000n;
      const s = startNs || String(nowNs - 3600n * 1000000000n);
      const e = endNs || String(nowNs);
      const cacheKey = `loki:${query}:${limit}`;

      const execQuery = async () => {
        const headers = {};
        if (traceparent) headers.traceparent = traceparent;
        const res = await queryBudget.execute(
          cacheKey,
          async () => {
            const url = `${cleanUrl}/loki/api/v1/query_range?query=${encodeURIComponent(query)}&start=${s}&end=${e}&limit=${limit}`;
            const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
            if (!r.ok) throw new Error(`Loki HTTP ${r.status}`);
            return r.json();
          },
          { bypassCache }
        );

        if (!res.ok) {
          return { logs: [], joinGaps: [res.reason], budgetExceeded: true };
        }

        // Flatten Loki stream entries into normalized log objects with response_flags
        const streams = res.value?.data?.result || [];
        const logs = [];
        let idx = 1;
        for (const stream of streams) {
          const labels = stream.stream || {};
          for (const [tsNs, line] of stream.values || []) {
            let parsed = null;
            try {
              parsed = JSON.parse(line);
            } catch {
              parsed = null;
            }
            logs.push({
              id: `LOKI-${idx++}`,
              timestamp: new Date(Number(BigInt(tsNs) / 1000000n)).toISOString(),
              service: labels.service_name || labels.app || parsed?.service || "payments-api",
              level: labels.severity_text || "warn",
              message: parsed?.msg || line,
              trace_id: parsed?.trace_id || labels.trace_id || null,
              response_flags: parsed?.response_flags || (/overflow/i.test(line) ? "UO" : /no healthy upstream/i.test(line) ? "UH" : "-"),
              labels,
            });
          }
        }

        return {
          logs,
          fromCache: res.fromCache,
          joinGaps: logs.length === 0 ? ["Loki query returned 0 log records in window"] : [],
        };
      };

      try {
        if (telemetryCache) {
          const cachedRes = await telemetryCache.getOrFetch(
            { queryIdentity: cacheKey, source: "loki", bypassCache: Boolean(bypassCache) },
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
          logs: [],
          degraded: true,
          joinGaps: [`Loki queryLogs failed (${err.message})`],
        };
      }
    },
  };
}

/**
 * Telemetry Cache Adapter sitting strictly behind TelemetryPort adapters (never inside `core/` or `agent/`).
 * Records collectionTimestamp, source, ttlMs, freshUntil, freshness, and queryIdentity.
 * Verification queries pass `{ bypassCache: true }` so cached data can never establish recovery.
 */
export function createTelemetryCacheAdapter({ defaultTtlMs = 30000, nowFn = () => Date.now() } = {}) {
  const entries = new Map();
  let hits = 0;
  let misses = 0;
  let bypassed = 0;

  return {
    kind: "memory-telemetry-cache",

    async getOrFetch({ queryIdentity, source = "telemetry", ttlMs = defaultTtlMs, bypassCache = false }, fetcher) {
      const nowMs = nowFn();
      if (bypassCache) {
        bypassed += 1;
        const freshData = await fetcher();
        const collectionTs = new Date(nowMs).toISOString();
        const freshUntil = new Date(nowMs + ttlMs).toISOString();
        return {
          data: freshData,
          metadata: {
            queryIdentity,
            source,
            collectionTimestamp: collectionTs,
            ttlMs,
            freshUntil,
            freshness: "fresh",
            fromCache: false,
            bypassedCache: true,
          },
        };
      }

      const cached = entries.get(queryIdentity);
      if (cached && nowMs < cached.expiresAtMs) {
        hits += 1;
        return {
          data: structuredClone(cached.data),
          metadata: {
            ...cached.metadata,
            freshness: "cached",
            fromCache: true,
            bypassedCache: false,
          },
        };
      }

      misses += 1;
      const freshData = await fetcher();
      const collectionTs = new Date(nowMs).toISOString();
      const expiresAtMs = nowMs + ttlMs;
      const metadata = {
        queryIdentity,
        source,
        collectionTimestamp: collectionTs,
        ttlMs,
        freshUntil: new Date(expiresAtMs).toISOString(),
        freshness: "fresh",
        fromCache: false,
        bypassedCache: false,
      };
      entries.set(queryIdentity, {
        data: structuredClone(freshData),
        expiresAtMs,
        metadata,
      });
      return { data: freshData, metadata };
    },

    getStats() {
      const total = hits + misses;
      return {
        hits,
        misses,
        bypassed,
        hitRate: total > 0 ? Number((hits / total).toFixed(3)) : 0,
        entries: entries.size,
      };
    },

    clear() {
      entries.clear();
      hits = 0;
      misses = 0;
      bypassed = 0;
    },
  };
}

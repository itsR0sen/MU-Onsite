/**
 * R9 — Bounded Query Load (Token Bucket + Short-TTL Result Cache).
 * Prevents analysis cycles from amplifying load onto Prometheus, Loki, or Tempo.
 */
export function createQueryBudget({ maxQueriesPerCycle = 20, cacheTtlMs = 15000 } = {}) {
  let queriesInCycle = 0;
  let cacheHits = 0;
  let totalRequests = 0;
  const cache = new Map();

  return {
    // Reset per-cycle query counter at the start of a new analysis pass
    resetCycle() {
      queriesInCycle = 0;
    },

    // Serve from short-TTL cache if valid, otherwise enforce per-cycle query cap
    async execute(cacheKey, fetchFn, { bypassCache = false } = {}) {
      totalRequests += 1;
      const now = Date.now();
      if (!bypassCache) {
        const cached = cache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
          cacheHits += 1;
          return { ok: true, fromCache: true, value: cached.value };
        }
      }

      if (queriesInCycle >= maxQueriesPerCycle) {
        return {
          ok: false,
          budgetExceeded: true,
          reason: `Query budget exhausted (${queriesInCycle}/${maxQueriesPerCycle} queries in current analysis cycle)`,
        };
      }

      queriesInCycle += 1;
      const value = await fetchFn();
      if (!bypassCache) {
        cache.set(cacheKey, { expiresAt: now + cacheTtlMs, value });
      }
      return { ok: true, fromCache: false, value, bypassedCache: Boolean(bypassCache) };
    },

    // Return query budget consumption and cache hit metrics
    getStats() {
      return {
        queriesPerCycle: queriesInCycle,
        maxBudget: maxQueriesPerCycle,
        cacheHits,
        totalRequests,
        cacheHitRate: totalRequests > 0 ? Number((cacheHits / totalRequests).toFixed(2)) : 0,
      };
    },
  };
}

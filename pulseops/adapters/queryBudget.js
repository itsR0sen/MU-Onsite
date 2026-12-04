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
    resetCycle() {
      queriesInCycle = 0;
    },

    async execute(cacheKey, fetchFn) {
      totalRequests += 1;
      const now = Date.now();
      const cached = cache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        cacheHits += 1;
        return { ok: true, fromCache: true, value: cached.value };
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
      cache.set(cacheKey, { expiresAt: now + cacheTtlMs, value });
      return { ok: true, fromCache: false, value };
    },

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

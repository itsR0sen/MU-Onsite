import { createQueryBudget } from "./queryBudget.js";

/**
 * R7 & R9 — Live Tempo TraceQL TraceQuery Adapter + Pipeline Fault Detectors
 * (`broken_traceparent`, `split_tail_sampler`).
 */
export function createLiveTempoAdapter({
  baseUrl = process.env.TEMPO_URL || "http://localhost:3200",
  queryBudget = createQueryBudget(),
  telemetryCache = null,
  timeoutMs = 4000,
} = {}) {
  const cleanUrl = String(baseUrl).replace(/\/$/, "");

  // Unwrap Tempo OTLP trace batches into normalized span objects
  function unwrapSpanList(tempoJson) {
    const batches = tempoJson?.batches || tempoJson?.resourceSpans || [];
    const spans = [];
    for (const b of batches) {
      const resAttrs = Object.fromEntries(
        (b.resource?.attributes || []).map((a) => [
          a.key,
          a.value?.stringValue ?? (a.value?.intValue !== undefined ? Number(a.value.intValue) : null),
        ])
      );
      const service = resAttrs["service.name"] || "unknown";
      for (const ss of b.scopeSpans || []) {
        for (const sp of ss.spans || []) {
          const attrs = {};
          for (const a of sp.attributes || []) {
            attrs[a.key] =
              a.value?.stringValue ??
              (a.value?.intValue !== undefined ? Number(a.value.intValue) : null) ??
              a.value?.boolValue ??
              null;
          }
          if (attrs["http.response.status_code"] === undefined && attrs["http.status_code"] !== undefined) {
            attrs["http.response.status_code"] = attrs["http.status_code"];
          }
          spans.push({
            id: sp.spanId,
            trace_id: sp.traceId,
            span_id: sp.spanId,
            parent_span_id: sp.parentSpanId || null,
            service,
            kind: sp.kind,
            span_kind: sp.kind === 2 ? "SERVER" : sp.kind === 3 ? "CLIENT" : "INTERNAL",
            status_code: sp.status?.code === 2 ? "ERROR" : "OK",
            attributes: attrs,
          });
        }
      }
    }
    return spans;
  }

  // Detect broken traceparent links and split tail-sampler partial traces
  function detectTraceFaults(spans = []) {
    const spanIds = new Set(spans.map((s) => s.span_id).filter(Boolean));
    const orphanClientSpans = spans.filter(
      (s) =>
        s.span_kind === "CLIENT" &&
        (!s.parent_span_id || !spanIds.has(s.parent_span_id)) &&
        s.service !== "gateway-edge"
    );

    const byTrace = new Map();
    for (const s of spans) {
      if (!byTrace.has(s.trace_id)) byTrace.set(s.trace_id, []);
      byTrace.get(s.trace_id).push(s);
    }

    let splitTailSampler = false;
    for (const list of byTrace.values()) {
      const hasRoot = list.some((s) => !s.parent_span_id && s.service === "payments-api");
      const hasMissingParent = list.some((s) => s.parent_span_id && !spanIds.has(s.parent_span_id));
      if (!hasRoot && hasMissingParent) {
        splitTailSampler = true;
      }
    }

    return {
      brokenTraceparent: orphanClientSpans.length > 0,
      splitTailSampler,
      orphanClientSpanCount: orphanClientSpans.length,
    };
  }

  return {
    name: "live-tempo",
    detectTraceFaults,

    // Fetch a full trace by traceId and annotate detected trace-pipeline faults
    async getTrace(traceId, { bypassCache = false, traceparent = null } = {}) {
      const cacheKey = `tempo:trace:${traceId}`;
      const execQuery = async () => {
        const headers = {};
        if (traceparent) headers.traceparent = traceparent;
        const res = await queryBudget.execute(
          cacheKey,
          async () => {
            const r = await fetch(`${cleanUrl}/api/traces/${encodeURIComponent(traceId)}`, {
              headers,
              signal: AbortSignal.timeout(timeoutMs),
            });
            if (!r.ok) throw new Error(`Tempo HTTP ${r.status}`);
            return r.json();
          },
          { bypassCache }
        );
        if (!res.ok) return { spans: [], faults: { brokenTraceparent: false, splitTailSampler: false }, joinGaps: [res.reason] };
        const spans = unwrapSpanList(res.value);
        const faults = detectTraceFaults(spans);
        const joinGaps = [];
        if (faults.brokenTraceparent) joinGaps.push("broken_traceparent: orphan CLIENT span preserved as evidence");
        if (faults.splitTailSampler) joinGaps.push("split_tail_sampler: partial trace detected across split Collector replicas");
        return { spans, faults, joinGaps, fromCache: res.fromCache };
      };

      try {
        if (telemetryCache) {
          const cachedRes = await telemetryCache.getOrFetch(
            { queryIdentity: cacheKey, source: "tempo", bypassCache: Boolean(bypassCache) },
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
          spans: [],
          degraded: true,
          faults: { brokenTraceparent: false, splitTailSampler: false },
          joinGaps: [`Tempo getTrace failed (${err.message})`],
        };
      }
    },

    // Search Tempo traces matching a TraceQL filter expression
    async searchTraces({ query = '{status=error}', limit = 20, bypassCache = false, traceparent = null } = {}) {
      const cacheKey = `tempo:search:${query}:${limit}`;
      try {
        const headers = {};
        if (traceparent) headers.traceparent = traceparent;
        const res = await queryBudget.execute(
          cacheKey,
          async () => {
            const url = `${cleanUrl}/api/search?q=${encodeURIComponent(query)}&limit=${limit}`;
            const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
            if (!r.ok) throw new Error(`Tempo HTTP ${r.status}`);
            return r.json();
          },
          { bypassCache }
        );
        if (!res.ok) return { traces: [], joinGaps: [res.reason] };
        return { traces: res.value?.traces || [], fromCache: res.fromCache, joinGaps: [] };
      } catch (err) {
        return { traces: [], degraded: true, joinGaps: [`Tempo searchTraces failed (${err.message})`] };
      }
    },
  };
}

import { DEFAULT_SLO_CONFIG, normalizeSloConfig } from "./config.js";

/**
 * R8 — 72-Hour 1-Minute Counter Evaluator + OpenSLO / Prometheus Rule Export.
 * Pure JS — zero external imports.
 */

/**
 * Convert cumulative 1-minute counter series into per-minute deltas using
 * Prometheus `increase()` reset semantics while preserving `null` scrape gaps.
 * @param {Array<number|null>} values
 */
export function computeCounterDeltas(values = []) {
  const deltas = new Array(values.length).fill(null);
  let resetsCount = 0;
  const gapIndices = [];
  let prevValid = null;

  for (let i = 0; i < values.length; i += 1) {
    const curr = values[i];
    if (curr === null || curr === undefined || Number.isNaN(Number(curr))) {
      deltas[i] = null;
      gapIndices.push(i);
      continue;
    }
    const num = Number(curr);
    if (prevValid === null) {
      deltas[i] = num;
    } else if (num < prevValid) {
      // Counter reset (pod restart): treat current reading as new increment
      deltas[i] = num;
      resetsCount += 1;
    } else {
      deltas[i] = num - prevValid;
    }
    prevValid = num;
  }

  return { deltas, resetsCount, gapIndices };
}

// Sum non-null per-minute deltas across a sliding window slice
function sumWindow(deltas, startIdx, endIdx) {
  let sum = 0;
  let validPoints = 0;
  for (let i = Math.max(0, startIdx); i < Math.min(deltas.length, endIdx); i += 1) {
    if (deltas[i] !== null) {
      sum += deltas[i];
      validPoints += 1;
    }
  }
  return { sum, validPoints };
}

// Linearly interpolate p99 latency from Prometheus histogram bucket counts
function estimateP99FromBuckets(le100, le300, le1000, leInf) {
  const total = Math.max(0, leInf);
  if (total <= 0) return 0;
  const target = 0.99 * total;
  if (le100 >= target) return 100 * (target / Math.max(1, le100));
  if (le300 >= target) return 100 + (200 * (target - le100)) / Math.max(1, le300 - le100);
  if (le1000 >= target) return 300 + (700 * (target - le300)) / Math.max(1, le1000 - le300);
  // Tail beyond 1000ms
  const tailShare = (total - le1000) / Math.max(1, total);
  return Math.round(1000 + tailShare * 4000);
}

/**
 * Evaluate 72h 1-minute counters (R8) for availability, counter resets,
 * scrape gaps, per-merchant SLI, latency p99 queueing, low-traffic guard,
 * Occurrences vs Timeslices, and Envoy/Istio diagnostic signals.
 *
 * @param {Array<object>} counters
 * @param {object} sloConfigInput
 */
export function evaluate72hCounters(counters = [], sloConfigInput = DEFAULT_SLO_CONFIG) {
  const sloConfig = normalizeSloConfig(sloConfigInput);
  const objective = sloConfig.objective;
  const errorAllowance = Math.max(1e-9, 1 - objective);

  // Convert raw counter series into per-minute deltas while preserving gauges
  const parsedSeries = counters.map((c) => {
    const isGauge = c.type === "gauge";
    if (isGauge) {
      const gapIndices = [];
      c.values.forEach((v, idx) => {
        if (v === null || v === undefined) gapIndices.push(idx);
      });
      return { ...c, isGauge: true, deltas: c.values, resetsCount: 0, gapIndices };
    }
    const { deltas, resetsCount, gapIndices } = computeCounterDeltas(c.values || []);
    return { ...c, isGauge: false, deltas, resetsCount, gapIndices };
  });

  const totalPoints = parsedSeries[0]?.values?.length || 0;
  const recentWindowMinutes = Math.min(60, totalPoints);
  const recentStart = Math.max(0, totalPoints - recentWindowMinutes);
  const tail30Start = Math.max(0, totalPoints - Math.min(30, totalPoints));

  // Scrape gaps across primary series
  const gapSet = new Set();
  let totalCounterResets = 0;
  for (const s of parsedSeries) {
    totalCounterResets += s.resetsCount;
    for (const idx of s.gapIndices) gapSet.add(idx);
  }
  const scrapeGapIndices = [...gapSet].sort((a, b) => a - b);

  // Aggregate gateway/payments availability counters
  const okSeries = parsedSeries.find(
    (s) =>
      s.name === "istio_requests_total" &&
      s.labels?.destination_service === "payments-api" &&
      s.labels?.response_code === "200" &&
      !s.labels?.pod &&
      !s.labels?.route
  );
  const err500Series = parsedSeries.find(
    (s) =>
      s.name === "istio_requests_total" &&
      s.labels?.destination_service === "payments-api" &&
      s.labels?.response_code === "500"
  );
  const uoSourceSeries = parsedSeries.filter(
    (s) =>
      s.name === "istio_requests_total" &&
      s.labels?.response_flags === "UO" &&
      s.labels?.reporter === "source"
  );
  const uoWaypointSeries = parsedSeries.filter(
    (s) =>
      s.name === "istio_requests_total" &&
      s.labels?.response_flags === "UO" &&
      s.labels?.reporter === "waypoint"
  );
  const uhSourceSeries = parsedSeries.filter(
    (s) =>
      s.name === "istio_requests_total" &&
      s.labels?.response_flags === "UH"
  );
  const upstream503Source = parsedSeries.find(
    (s) =>
      s.name === "istio_requests_total" &&
      s.labels?.reporter === "source" &&
      s.labels?.destination_service === "ledger-service" &&
      s.labels?.response_code === "503" &&
      s.labels?.response_flags === "-"
  );
  const upstream503Dest = parsedSeries.find(
    (s) =>
      s.name === "istio_requests_total" &&
      s.labels?.reporter === "destination" &&
      s.labels?.destination_service === "ledger-service" &&
      s.labels?.response_code === "503" &&
      s.labels?.response_flags === "-"
  );

  const sumSeriesList = (list, start, end) =>
    list.reduce((acc, s) => acc + sumWindow(s.deltas, start, end).sum, 0);

  // Per-minute good & error arrays for 4-tier occurrences + timeslices
  const minuteGood = new Array(totalPoints).fill(0);
  const minuteErr = new Array(totalPoints).fill(0);
  for (let i = 0; i < totalPoints; i += 1) {
    if (okSeries?.deltas[i] !== null && okSeries?.deltas[i] !== undefined) {
      minuteGood[i] += okSeries.deltas[i];
    }
    if (err500Series?.deltas[i] !== null && err500Series?.deltas[i] !== undefined) {
      minuteErr[i] += err500Series.deltas[i];
    }
    for (const s of [...uoSourceSeries, ...uoWaypointSeries, ...uhSourceSeries]) {
      if (s.deltas[i] !== null && s.deltas[i] !== undefined) minuteErr[i] += s.deltas[i];
    }
    if (upstream503Source?.deltas[i] !== null && upstream503Source?.deltas[i] !== undefined) {
      minuteErr[i] += upstream503Source.deltas[i];
    }
  }

  // Helper to evaluate occurrences-based error rate and burn over the trailing window
  const evalOccurrences = (winMin) => {
    const start = Math.max(0, totalPoints - winMin);
    let good = 0;
    let err = 0;
    for (let i = start; i < totalPoints; i += 1) {
      if (gapSet.has(i)) continue;
      good += minuteGood[i];
      err += minuteErr[i];
    }
    const tot = good + err;
    const errRate = tot > 0 ? err / tot : 0;
    return { total: tot, errors: err, errorRate: errRate, burn: errRate / errorAllowance };
  };

  // Helper to evaluate timeslices-based bad-minute burn over the trailing window
  const evalTimeslices = (winMin) => {
    const start = Math.max(0, totalPoints - winMin);
    let totalSlices = 0;
    let badSlices = 0;
    for (let i = start; i < totalPoints; i += 1) {
      if (gapSet.has(i)) continue;
      const tot = minuteGood[i] + minuteErr[i];
      if (tot <= 0) continue;
      totalSlices += 1;
      if (minuteErr[i] / tot > errorAllowance) badSlices += 1;
    }
    const badSliceRate = totalSlices > 0 ? badSlices / totalSlices : 0;
    return { totalSlices, badSlices, badSliceRate, burn: badSliceRate / errorAllowance };
  };

  const tiers = sloConfig.burnRateLadder.map((t) => {
    const useTimeslices = sloConfig.budgetingMethod === "timeslices";
    const longStat = useTimeslices ? evalTimeslices(t.longMinutes) : evalOccurrences(t.longMinutes);
    const shortStat = useTimeslices ? evalTimeslices(t.shortMinutes) : evalOccurrences(t.shortMinutes);
    return {
      tier: t.tier,
      long: t.long,
      short: t.short,
      threshold: t.factor,
      longBurn: Number(longStat.burn.toFixed(2)),
      shortBurn: Number(shortStat.burn.toFixed(2)),
      fired: longStat.burn >= t.factor && shortStat.burn >= t.factor,
      shortOnlyFired: shortStat.burn >= t.factor && longStat.burn < t.factor,
    };
  });

  // Per-merchant SLI (M-1007)
  const merchantMap = new Map();
  for (const s of parsedSeries) {
    if (s.name === "payments_requests_total" && s.labels?.merchant) {
      const m = s.labels.merchant;
      if (!merchantMap.has(m)) merchantMap.set(m, { success: null, error: null });
      if (s.labels.outcome === "success") merchantMap.get(m).success = s;
      else if (s.labels.outcome === "error") merchantMap.get(m).error = s;
    }
  }
  const merchantAlerts = [];
  for (const [merchant, pair] of merchantMap.entries()) {
    const winStart = Math.max(0, totalPoints - 120);
    const ok = pair.success ? sumWindow(pair.success.deltas, winStart, totalPoints).sum : 0;
    const err = pair.error ? sumWindow(pair.error.deltas, winStart, totalPoints).sum : 0;
    const tot = ok + err;
    const errRate = tot > 0 ? err / tot : 0;
    const breached = tot >= 10 && errRate > errorAllowance * 10;
    merchantAlerts.push({
      merchant,
      total: tot,
      errors: err,
      errorRate: Number(errRate.toFixed(4)),
      breached,
      summary: breached
        ? `${merchant} (${Math.round(errRate * 100)}% failing over last 2h)`
        : `${merchant} nominal`,
    });
  }

  // Low-traffic route guard (/v1/payments/payout)
  const lowTrafficRoutes = [];
  const routeMap = new Map();
  for (const s of parsedSeries) {
    if (s.name === "istio_requests_total" && s.labels?.route) {
      const r = s.labels.route;
      if (!routeMap.has(r)) routeMap.set(r, { ok: 0, err: 0 });
      const winSum = sumWindow(s.deltas, recentStart, totalPoints).sum;
      if (Number(s.labels.response_code) >= 500) routeMap.get(r).err += winSum;
      else routeMap.get(r).ok += winSum;
    }
  }
  for (const [route, counts] of routeMap.entries()) {
    const total = counts.ok + counts.err;
    const suppressed = total < sloConfig.minTrafficForAlert;
    lowTrafficRoutes.push({
      route,
      total,
      errors: counts.err,
      suppressed,
      reason: suppressed ? "insufficient_volume" : "eligible",
    });
  }

  // Latency histogram SLI (p99 + >300ms share, plus point index of first latency degradation vs first 503)
  const b100 = parsedSeries.find((s) => s.name === "istio_request_duration_milliseconds_bucket" && s.labels?.le === "100");
  const b300 = parsedSeries.find((s) => s.name === "istio_request_duration_milliseconds_bucket" && s.labels?.le === "300");
  const b1000 = parsedSeries.find((s) => s.name === "istio_request_duration_milliseconds_bucket" && s.labels?.le === "1000");
  const bInf = parsedSeries.find((s) => s.name === "istio_request_duration_milliseconds_bucket" && s.labels?.le === "+Inf");

  let firstLatencyBreachIndex = null;
  let first503Index = null;
  let tailSlowShare = 0;
  let tailP99Ms = 0;

  if (b100 && b300 && b1000 && bInf) {
    let tail300 = 0;
    let tailInf = 0;
    let tail100 = 0;
    let tail1000 = 0;

    for (let i = Math.max(0, totalPoints - 180); i < totalPoints; i += 1) {
      const dInf = bInf.deltas[i];
      const d300 = b300.deltas[i];
      if (dInf !== null && d300 !== null && dInf > 0) {
        const slowShare = Math.max(0, (dInf - d300) / dInf);
        if (firstLatencyBreachIndex === null && slowShare >= sloConfig.latencyBreachShare) {
          firstLatencyBreachIndex = i;
        }
      }
      const errAtI = minuteErr[i];
      if (first503Index === null && i >= Math.max(0, totalPoints - 180) && errAtI >= 20) {
        first503Index = i;
      }
      if (i >= tail30Start && dInf !== null) {
        tail100 += b100.deltas[i] || 0;
        tail300 += d300 || 0;
        tail1000 += b1000.deltas[i] || 0;
        tailInf += dInf || 0;
      }
    }
    tailSlowShare = tailInf > 0 ? Math.max(0, (tailInf - tail300) / tailInf) : 0;
    tailP99Ms = Math.round(estimateP99FromBuckets(tail100, tail300, tail1000, tailInf));
  }

  const latencySliAlert = tailSlowShare >= sloConfig.latencyBreachShare || tailP99Ms > sloConfig.latencyThresholdMs;

  // Envoy diagnostic summary across the full incident window (last 180 min + tail 30 min)
  const lookbackStart = Math.max(0, totalPoints - 180);
  const cxSeries = parsedSeries.find((s) => s.name === "envoy_cluster_upstream_cx_overflow");
  const pendingSeries = parsedSeries.find((s) => s.name === "envoy_cluster_upstream_rq_pending_overflow");
  const activeSeries = parsedSeries.find((s) => s.name === "envoy_cluster_upstream_rq_active_overflow");
  const ejectSeries = parsedSeries.find((s) => s.name === "envoy_cluster_outlier_detection_ejections_active");

  const ejectTailVals = ejectSeries ? ejectSeries.values.slice(tail30Start).filter((v) => v !== null) : [];
  const ejectMax = ejectTailVals.length > 0 ? Math.max(...ejectTailVals) : 0;

  const uoSourceTail = sumSeriesList(uoSourceSeries, tail30Start, totalPoints);
  const uoSource180 = sumSeriesList(uoSourceSeries, lookbackStart, totalPoints);
  const uoWaypointTail = sumSeriesList(uoWaypointSeries, tail30Start, totalPoints);
  const uhSourceTail = sumSeriesList(uhSourceSeries, tail30Start, totalPoints);
  const up503SourceTail = upstream503Source ? sumWindow(upstream503Source.deltas, tail30Start, totalPoints).sum : 0;
  const up503DestTail = upstream503Dest ? sumWindow(upstream503Dest.deltas, tail30Start, totalPoints).sum : 0;
  const cxOverflowCount = cxSeries ? sumWindow(cxSeries.deltas, lookbackStart, totalPoints).sum : 0;
  const pendingOverflowCount = pendingSeries ? sumWindow(pendingSeries.deltas, lookbackStart, totalPoints).sum : 0;
  const activeOverflowCount = activeSeries ? sumWindow(activeSeries.deltas, lookbackStart, totalPoints).sum : 0;

  const missingStats = [];
  if (!pendingSeries) missingStats.push("envoy_cluster_upstream_rq_pending_overflow");
  if (!cxSeries) missingStats.push("envoy_cluster_upstream_cx_overflow");
  if (!activeSeries) missingStats.push("envoy_cluster_upstream_rq_active_overflow");

  const waypointCallers = uoWaypointSeries
    .filter((s) => sumWindow(s.deltas, tail30Start, totalPoints).sum > 0)
    .map((s) => s.labels?.source_workload)
    .filter(Boolean);

  const occ30 = evalOccurrences(30);
  const occ1h = evalOccurrences(60);
  const ts30 = evalTimeslices(30);

  return {
    totalPoints,
    counterResets: totalCounterResets,
    scrapeGapMinutes: scrapeGapIndices.length,
    scrapeGapIndices,
    scrapeGapAlert: {
      active: scrapeGapIndices.length > 0,
      state: scrapeGapIndices.length > 0 ? "NO_DATA" : "OK",
      minutes: scrapeGapIndices.length,
    },
    occurrences30m: occ30,
    occurrences1h: occ1h,
    timeslices30m: ts30,
    tiers,
    merchantAlerts,
    lowTrafficRoutes,
    latency: {
      p99Ms: tailP99Ms,
      slowShare: Number(tailSlowShare.toFixed(4)),
      latencySliAlert,
      firstLatencyBreachIndex,
      first503Index,
      latencyPreceded503:
        firstLatencyBreachIndex !== null &&
        (first503Index === null || firstLatencyBreachIndex < first503Index),
      route: "/v1/payments/charge",
    },
    diagnostics: {
      uoSourceCount: uoSourceTail,
      uoSource180Count: uoSource180,
      uoWaypointCount: uoWaypointTail,
      uhSourceCount: uhSourceTail,
      upstream503SourceCount: up503SourceTail,
      upstream503DestCount: up503DestTail,
      cxOverflow: cxOverflowCount,
      pendingOverflow: pendingOverflowCount,
      activeOverflow: activeOverflowCount,
      ejectionsActiveMax: ejectMax,
      waypointCallers,
      waypointWorkload: cxSeries?.labels?.workload || null,
      missingStats,
    },
  };
}

/**
 * Export active SLO definition as OpenSLO v1 YAML (R8).
 * @param {object} sloConfigInput
 */
export function exportOpenSloYaml(sloConfigInput = DEFAULT_SLO_CONFIG) {
  const cfg = normalizeSloConfig(sloConfigInput);
  return [
    "apiVersion: openslo/v1",
    "kind: SLO",
    "metadata:",
    `  name: ${cfg.service}-edge-availability`,
    "spec:",
    `  service: ${cfg.service}`,
    `  description: User-visible availability measured at ${cfg.measuredAt}`,
    `  budgetingMethod: ${cfg.budgetingMethod === "timeslices" ? "Timeslices" : "Occurrences"}`,
    "  timeWindow:",
    `    - duration: ${cfg.windowDays}d`,
    "      isRolling: true",
    "  objectives:",
    `    - displayName: Edge Availability ${(cfg.objective * 100).toFixed(2)}%`,
    `      target: ${cfg.objective}`,
  ].join("\n");
}

/**
 * Export active 4-tier multi-window burn alerts as Prometheus rules YAML (R8).
 * @param {object} sloConfigInput
 */
export function exportPrometheusRules(sloConfigInput = DEFAULT_SLO_CONFIG) {
  const cfg = normalizeSloConfig(sloConfigInput);
  const allowance = Number((1 - cfg.objective).toFixed(6));
  const lines = [
    "groups:",
    `  - name: ${cfg.service}-slo-burn-rules`,
    "    rules:",
  ];
  for (const t of cfg.burnRateLadder) {
    lines.push(`      - alert: ${cfg.service}Tier${t.tier}BurnRateHigh`);
    lines.push(
      `        expr: (sum(rate(istio_requests_total{destination_service="${cfg.service}",response_code=~"5.."}[${t.long}])) / sum(rate(istio_requests_total{destination_service="${cfg.service}"}[${t.long}])) > ${t.factor} * ${allowance}) and (sum(rate(istio_requests_total{destination_service="${cfg.service}",response_code=~"5.."}[${t.short}])) / sum(rate(istio_requests_total{destination_service="${cfg.service}"}[${t.short}])) > ${t.factor} * ${allowance})`
    );
    lines.push("        labels:");
    lines.push(`          severity: ${t.tier <= 2 ? "SEV-1" : "SEV-2"}`);
    lines.push(`          tier: "${t.tier}"`);
  }
  return lines.join("\n");
}

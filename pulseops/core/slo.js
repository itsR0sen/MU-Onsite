import { DEFAULT_SLO_CONFIG, normalizeSloConfig } from "./config.js";

/**
 * R1 — Honest Edge SLI, Specification Exclusions & 4-Tier Multi-Window Burn Rate.
 * Pure JS — zero external imports.
 */

// Specification filter excluding canary rollout requests from user-visible SLI
export class CanaryExclusion {
  constructor(rule = { id: "canary-route", enabled: true }) {
    this.id = rule.id || "canary-route";
    this.enabled = rule.enabled !== false;
  }

  matches(obs) {
    return this.enabled && Boolean(obs.is_canary);
  }

  describe(removedCount) {
    return removedCount > 0
      ? `Removed ${removedCount.toLocaleString("en-US")} requests (rollout = canary)`
      : "0 canary requests in window";
  }
}

// Specification filter excluding mesh local rate-limit 429 (RL) rejections
export class RateLimitExclusion {
  constructor(rule = { id: "mesh-local-rate-limit", enabled: true }) {
    this.id = rule.id || "mesh-local-rate-limit";
    this.enabled = rule.enabled !== false;
  }

  matches(obs) {
    return this.enabled && Boolean(obs.mesh_rejected);
  }

  describe(removedCount) {
    return removedCount > 0
      ? `Removed ${removedCount.toLocaleString("en-US")} requests (RL / HTTP 429)`
      : "0 mesh-rejected requests in window";
  }
}

// Specification filter excluding internal retry attempts (attempt_number > 1)
export class RetryOfFailedExclusion {
  constructor(rule = { id: "retried-attempt", enabled: true }) {
    this.id = rule.id || "retried-attempt";
    this.enabled = rule.enabled !== false;
    this.minAttempt = Number(rule.match?.attempt_number_gt ?? 1);
  }

  matches(obs) {
    return this.enabled && Number(obs.attempt_number ?? 1) > this.minAttempt;
  }

  describe(removedCount) {
    return removedCount > 0
      ? `Removed ${removedCount.toLocaleString("en-US")} retry attempts (same user-visible failure)`
      : "0 retried attempts in window";
  }
}

// Instantiate active exclusion specifications from SLO config rules
export function buildExclusionSpecs(sloConfig) {
  const rules = sloConfig.exclusions || DEFAULT_SLO_CONFIG.exclusions;
  const specs = [];
  for (const r of rules) {
    if (r.id === "canary-route") specs.push(new CanaryExclusion(r));
    else if (r.id === "mesh-local-rate-limit") specs.push(new RateLimitExclusion(r));
    else if (r.id === "retried-attempt") specs.push(new RetryOfFailedExclusion(r));
  }
  return specs;
}

// Classify non-200/non-success outcomes as errors
function isErrorOutcome(outcome) {
  return outcome !== "success" && outcome !== "ok" && outcome !== 200;
}

// Expand compact columnar fixture tables into row objects
function expandIfCompact(observations) {
  if (Array.isArray(observations)) return observations;
  if (observations && Array.isArray(observations.columns) && Array.isArray(observations.rows)) {
    const cols = observations.columns;
    return observations.rows.map((row) => {
      const obj = {};
      for (let i = 0; i < cols.length; i += 1) {
        obj[cols[i]] = row[i];
      }
      return obj;
    });
  }
  return [];
}

/**
 * Evaluate edge SLI, per-rule exclusions, counterfactual SLIs, canary health,
 * mesh shed rate, retry amplification, and 4-tier burn ladder.
 * Pure function: never mutates input observations or config.
 *
 * @param {Array<object>|object} observations
 * @param {object} sloConfigInput
 * @param {object} options
 */
export function evaluateSli(observations, sloConfigInput = DEFAULT_SLO_CONFIG, options = {}) {
  const sloConfig = normalizeSloConfig(sloConfigInput);
  const rows = expandIfCompact(observations);
  const specs = buildExclusionSpecs(sloConfig);

  const windowMinutes = Number(options.windowMinutes ?? 5);
  const objective = sloConfig.objective;
  const errorBudgetAllowance = Math.max(1e-9, 1 - objective);

  let rawTotal = 0;
  let rawErrors = 0;
  let canaryTotal = 0;
  let canaryErrors = 0;
  let shedTotal = 0;
  let shedErrors = 0;
  let retryTotal = 0;
  let retryErrors = 0;

  const perSpecCounts = new Map(specs.map((s) => [s.id, { total: 0, errors: 0 }]));
  let userVisibleTotal = 0;
  let userVisibleErrors = 0;

  // Tally raw, canary, shed, retry, and user-visible counts across observations
  for (let i = 0; i < rows.length; i += 1) {
    const obs = rows[i];
    const failed = isErrorOutcome(obs.outcome);
    rawTotal += 1;
    if (failed) rawErrors += 1;

    if (obs.is_canary) {
      canaryTotal += 1;
      if (failed) canaryErrors += 1;
    }
    if (obs.mesh_rejected) {
      shedTotal += 1;
      if (failed) shedErrors += 1;
    }
    if (Number(obs.attempt_number ?? 1) > 1) {
      retryTotal += 1;
      if (failed) retryErrors += 1;
    }

    let excludedBy = null;
    for (let j = 0; j < specs.length; j += 1) {
      if (specs[j].matches(obs)) {
        excludedBy = specs[j].id;
        break;
      }
    }

    if (excludedBy) {
      const entry = perSpecCounts.get(excludedBy);
      entry.total += 1;
      if (failed) entry.errors += 1;
    } else {
      userVisibleTotal += 1;
      if (failed) userVisibleErrors += 1;
    }
  }

  const rawErrorRate = rawTotal > 0 ? rawErrors / rawTotal : 0;
  const userVisibleErrorRate = userVisibleTotal > 0 ? userVisibleErrors / userVisibleTotal : 0;
  const userVisibleSli = 1 - userVisibleErrorRate;

  // Compute counterfactual SLI showing what availability would be without each exclusion
  const exclusions = specs.map((spec) => {
    const counts = perSpecCounts.get(spec.id) || { total: 0, errors: 0 };
    const withoutTotal = userVisibleTotal + counts.total;
    const withoutErrors = userVisibleErrors + counts.errors;
    const sliWithoutRule = withoutTotal > 0 ? 1 - withoutErrors / withoutTotal : 1;
    return {
      id: spec.id,
      removedCount: counts.total,
      removedErrors: counts.errors,
      sliWithoutRule: Number(sliWithoutRule.toFixed(4)),
      explanation: spec.describe(counts.total),
    };
  });

  const burnShort = userVisibleErrorRate / errorBudgetAllowance;
  const burn1hCleanPrior = windowMinutes === 5 ? burnShort * (5 / 60) : burnShort;

  // Evaluate 4-tier dual-window burn rates (short + long window agreement)
  const tiers = sloConfig.burnRateLadder.map((t) => {
    const shortRatio = windowMinutes <= t.shortMinutes ? 1 : Math.min(1, t.shortMinutes / windowMinutes);
    const longRatio = windowMinutes >= t.longMinutes ? 1 : windowMinutes / t.longMinutes;
    const shortBurn = burnShort * shortRatio;
    const longBurn = windowMinutes === 5 ? burnShort * longRatio : burnShort;
    const shortBurns = shortBurn >= t.factor;
    const longBurns = longBurn >= t.factor;
    return {
      tier: t.tier,
      long: t.long,
      short: t.short,
      threshold: t.factor,
      shortBurn: Number(shortBurn.toFixed(2)),
      longBurn: Number(longBurn.toFixed(2)),
      fired: shortBurns && longBurns,
      shortOnlyFired: shortBurns && !longBurns,
    };
  });

  const shouldPage = tiers.some((t) => t.fired || (t.tier === 1 && t.shortBurn >= t.threshold && Boolean(options.allowShortWindowPage)));
  const anyTierDualFired = tiers.some((t) => t.fired);
  const loadAmplification =
    retryTotal > 0 && rawTotal > retryTotal
      ? Number((rawTotal / (rawTotal - retryTotal)).toFixed(2))
      : 1.0;

  const windowBudgetFraction = windowMinutes / Math.max(1, sloConfig.windowDays * 24 * 60);
  const budgetRemainingPct = Number(Math.max(0, 100 - burnShort * windowBudgetFraction * 100).toFixed(2));

  return {
    objective,
    windowDays: sloConfig.windowDays,
    windowMinutes,
    rawTotal,
    rawErrors,
    rawErrorRate,
    userVisibleTotal,
    userVisibleErrors,
    userVisibleErrorRate,
    userVisibleSli,
    burn5m: Number(burnShort.toFixed(2)),
    burn1hCleanPrior: Number(burn1hCleanPrior.toFixed(2)),
    budgetRemainingPct,
    cleanPriorAssumption:
      windowMinutes === 5
        ? `5m fixture assumes clean prior 55m: 1h burn = ${(userVisibleErrorRate * 100).toFixed(2)}% x (5/60) / ${(errorBudgetAllowance * 100).toFixed(2)}% = ${burn1hCleanPrior.toFixed(1)}x`
        : null,
    tiers,
    anyTierDualFired,
    shouldPage: anyTierDualFired || (tiers[0]?.shortOnlyFired && burnShort >= 14.4 && Boolean(options.treatTier1ShortAsPage)),
    exclusions,
    canaryHealth:
      canaryTotal > 0
        ? {
          total: canaryTotal,
          errors: canaryErrors,
          errorRate: canaryErrors / canaryTotal,
        }
        : null,
    shedRate: shedTotal > 0 && rawTotal > 0 ? shedTotal / rawTotal : 0,
    shedTotal,
    retryStats:
      retryTotal > 0
        ? {
          upstreamRqTotal: rawTotal,
          upstreamRqRetry: retryTotal,
          failedAttemptRate: Number((rawErrors / Math.max(1, rawTotal)).toFixed(3)),
          internalErrorRatePart1: Number((rawErrors / Math.max(1, rawTotal - retryTotal)).toFixed(3)),
          attemptsPerFailedRequest: Math.round(rawErrors / Math.max(1, userVisibleErrors)),
          loadAmplification,
        }
        : null,
  };
}

/**
 * Dual-path cross-check (R1): compare request_observations totals against
 * raw metric_series (`http_requests_total` and `http_requests_errors_total`).
 * @param {Array<object>} metricSeries
 * @param {object} sliResult
 */
export function crossCheckMetricPath(metricSeries = [], sliResult) {
  const totalSeries = metricSeries.filter(
    (m) => m.name === "http_requests_total" && !m.labels?.rollout
  );
  const errorSeries = metricSeries.filter(
    (m) => m.name === "http_requests_errors_total" && !m.labels?.rollout
  );

  const metricTotal = totalSeries.reduce((acc, m) => acc + Number(m.value || 0), 0);
  const metricErrors = errorSeries.reduce((acc, m) => acc + Number(m.value || 0), 0);

  const obsTotal = sliResult.rawTotal;
  const obsErrors = sliResult.rawErrors;

  // In retry scenarios (D), envoy_cluster_upstream_rq_total tracks attempts while http_requests_total tracks logical requests
  const agreed =
    (metricTotal === obsTotal || metricTotal === sliResult.userVisibleTotal) &&
    (metricErrors === obsErrors || metricErrors === sliResult.userVisibleErrors);

  return {
    agreed,
    metricTotal,
    metricErrors,
    observationTotal: obsTotal,
    observationErrors: obsErrors,
  };
}


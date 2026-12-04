import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SLO_CONFIG, normalizeSloConfig } from "../../core/config.js";
import {
  computeCounterDeltas,
  evaluate72hCounters,
  exportOpenSloYaml,
  exportPrometheusRules,
} from "../../core/evaluator72h.js";
import { loadScenarioFixture } from "../../adapters/fixtureTelemetry.js";

test("R8 Counter reset handling follows Prometheus increase() semantics", () => {
  const { deltas, resetsCount, gapIndices } = computeCounterDeltas([100, 150, 20, 45]);
  assert.deepEqual(deltas, [100, 50, 20, 25]);
  assert.equal(resetsCount, 1);
  assert.equal(gapIndices.length, 0);
});

test("R8 Scrape gaps emit NO_DATA alert and never interpolate null as 0", () => {
  const { deltas, gapIndices } = computeCounterDeltas([100, null, null, 140]);
  assert.deepEqual(deltas, [100, null, null, 40]);
  assert.deepEqual(gapIndices, [1, 2]);
});

test("R8 Scenario I 72h evaluation: detects reset, 2m gap, M-1007 merchant failure, and low-traffic payout guard", () => {
  const fx = loadScenarioFixture("I");
  const res = evaluate72hCounters(fx.counters, DEFAULT_SLO_CONFIG);

  assert.equal(res.totalPoints, 4320);
  assert.ok(res.counterResets >= 1);
  assert.equal(res.scrapeGapMinutes, 2);
  assert.equal(res.scrapeGapAlert.state, "NO_DATA");

  const m1007 = res.merchantAlerts.find((m) => m.merchant === "M-1007");
  assert.ok(m1007);
  assert.equal(m1007.breached, true);
  assert.equal(m1007.errorRate, 1);

  const payout = res.lowTrafficRoutes.find((r) => r.route === "/v1/payments/payout");
  assert.ok(payout);
  assert.equal(payout.suppressed, true);
  assert.equal(payout.reason, "insufficient_volume");

  // Timeslices mode also evaluates cleanly
  const tsCfg = normalizeSloConfig({ budgetingMethod: "timeslices" });
  const tsRes = evaluate72hCounters(fx.counters, tsCfg);
  assert.equal(tsRes.tiers.length, 4);
});

test("R8 Latency queueing variant: latency SLI breaches (~point 4280) before first 503 (~point 4290)", () => {
  const fx = loadScenarioFixture("variant:latency-queueing");
  const res = evaluate72hCounters(fx.counters, DEFAULT_SLO_CONFIG);

  assert.equal(res.latency.latencySliAlert, true);
  assert.equal(res.latency.latencyPreceded503, true);
  assert.ok(res.latency.firstLatencyBreachIndex <= 4282);
  assert.ok(res.latency.first503Index >= 4290);
});

test("R8 Scenario N gray failure: latency SLI fires while availability stays healthy", () => {
  const fx = loadScenarioFixture("N");
  const res = evaluate72hCounters(fx.counters, DEFAULT_SLO_CONFIG);

  assert.equal(res.latency.latencySliAlert, true);
  assert.equal(res.diagnostics.uoSourceCount, 0);
  assert.equal(res.diagnostics.uhSourceCount, 0);
  assert.equal(res.tiers.some((t) => t.fired), false);
});

test("R8 OpenSLO YAML and Prometheus rules export reflect active objective", () => {
  const cfg = normalizeSloConfig({ objective: 0.995 });
  const openslo = exportOpenSloYaml(cfg);
  const prom = exportPrometheusRules(cfg);

  assert.match(openslo, /apiVersion: openslo\/v1/);
  assert.match(openslo, /target: 0\.995/);
  assert.match(prom, /payments-apiTier1BurnRateHigh/);
  assert.match(prom, /14\.4 \* 0\.005/);
});

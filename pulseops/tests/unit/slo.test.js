import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SLO_CONFIG, normalizeSloConfig } from "../../core/config.js";
import { crossCheckMetricPath, evaluateSli } from "../../core/slo.js";
import { loadScenarioFixture } from "../../adapters/fixtureTelemetry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const casesPart1 = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../acceptance/cases-part1.json"), "utf8")
);

test("R1 Scenario A: SLI, exclusions, dual-window burn, clean-prior assumption, and metric cross-check", () => {
  const fx = loadScenarioFixture("A", { readingMode: "corrected" });
  const res = evaluateSli(fx.observations, DEFAULT_SLO_CONFIG, { windowMinutes: 5 });

  assert.equal(res.rawTotal, 30000);
  assert.equal(res.rawErrors, 4260);
  assert.equal(res.userVisibleTotal, 30000);
  assert.equal(res.userVisibleErrors, 4260);
  assert.ok(Math.abs(res.userVisibleErrorRate - 0.142) < 1e-6);
  assert.equal(res.burn5m, 142);
  assert.ok(Math.abs(res.burn1hCleanPrior - 11.83) < 0.1);
  assert.match(res.cleanPriorAssumption, /5m fixture assumes clean prior 55m/);

  const xcheck = crossCheckMetricPath(fx.metrics, res);
  assert.equal(xcheck.agreed, true);
  assert.equal(xcheck.metricTotal, 30000);
  assert.equal(xcheck.metricErrors, 4260);
});

test("R1 Scenario B (both part1 and corrected readings): canary excluded, burn below page", () => {
  const expectedB = casesPart1.cases.find((c) => c.id === "B");

  const part1 = loadScenarioFixture("B", { readingMode: "part1" });
  const r1 = evaluateSli(part1.observations, DEFAULT_SLO_CONFIG, { windowMinutes: 5 });
  assert.equal(r1.exclusions.find((e) => e.id === "canary-route").removedCount, expectedB.excluded["canary-route"]);
  assert.equal(r1.userVisibleErrors, expectedB.user_visible.errors);
  assert.equal(r1.userVisibleTotal, expectedB.user_visible.total);
  assert.ok(Math.abs(r1.burn5m - expectedB.user_visible.burn_rate) < 0.1);
  assert.equal(r1.shouldPage, false);

  const corrected = loadScenarioFixture("B", { readingMode: "corrected" });
  const r2 = evaluateSli(corrected.observations, DEFAULT_SLO_CONFIG, { windowMinutes: 5 });
  assert.equal(r2.exclusions.find((e) => e.id === "canary-route").removedCount, expectedB.corrected.excluded["canary-route"]);
  assert.equal(r2.userVisibleErrors, expectedB.corrected.user_visible.errors);
  assert.equal(r2.userVisibleTotal, expectedB.corrected.user_visible.total);
  assert.ok(Math.abs(r2.burn5m - expectedB.corrected.user_visible.burn_rate) < 0.1);
  assert.equal(r2.shouldPage, false);
  assert.equal(r2.canaryHealth.errorRate, 1);
});

test("R1 Scenario C: 9,000 mesh rate-limit 429s excluded and 30% shed rate reported", () => {
  const fx = loadScenarioFixture("C", { readingMode: "corrected" });
  const res = evaluateSli(fx.observations, DEFAULT_SLO_CONFIG, { windowMinutes: 5 });
  assert.equal(res.exclusions.find((e) => e.id === "mesh-local-rate-limit").removedCount, 9000);
  assert.equal(res.userVisibleErrors, 105);
  assert.equal(res.userVisibleTotal, 21000);
  assert.equal(res.burn5m, 5);
  assert.ok(Math.abs(res.shedRate - 0.3) < 1e-6);
});

test("R1 Scenario D: 2,400 retries excluded, 4% user-visible, 1.08x load amplification", () => {
  const fx = loadScenarioFixture("D", { readingMode: "corrected" });
  const res = evaluateSli(fx.observations, DEFAULT_SLO_CONFIG, { windowMinutes: 5 });
  assert.equal(res.rawTotal, 32400);
  assert.equal(res.rawErrors, 3600);
  assert.equal(res.exclusions.find((e) => e.id === "retried-attempt").removedCount, 2400);
  assert.equal(res.userVisibleErrors, 1200);
  assert.equal(res.userVisibleTotal, 30000);
  assert.equal(res.burn5m, 40);
  assert.equal(res.retryStats.failedAttemptRate, 0.111);
  assert.equal(res.retryStats.attemptsPerFailedRequest, 3);
  assert.equal(res.retryStats.loadAmplification, 1.08);
});

test("R1 Scenario E: single crashed pod causes 12/30,000 errors (0.4x burn, no page)", () => {
  const fx = loadScenarioFixture("E", { readingMode: "corrected" });
  const res = evaluateSli(fx.observations, DEFAULT_SLO_CONFIG, { windowMinutes: 5 });
  assert.equal(res.userVisibleErrors, 12);
  assert.equal(res.userVisibleTotal, 30000);
  assert.equal(res.burn5m, 0.4);
  assert.equal(res.shouldPage, false);
});

test("R1 Live Config Recompute: changing objective 99.9% -> 99.0% drops burn 10x without mutating input", () => {
  const fx = loadScenarioFixture("A", { readingMode: "corrected" });
  const before = evaluateSli(fx.observations, DEFAULT_SLO_CONFIG, { windowMinutes: 5 });
  const relaxedCfg = normalizeSloConfig({ objective: 0.99 });
  const after = evaluateSli(fx.observations, relaxedCfg, { windowMinutes: 5 });

  assert.equal(before.burn5m, 142);
  assert.equal(after.burn5m, 14.2);
  assert.equal(after.rawTotal, 30000);
});

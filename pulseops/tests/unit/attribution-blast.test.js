import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SERVICES, DEFAULT_SLO_CONFIG } from "../../core/config.js";
import { evaluateSli } from "../../core/slo.js";
import { evaluate72hCounters } from "../../core/evaluator72h.js";
import { attributeIncident, classifyFailureMode } from "../../core/attribution.js";
import { computeBlastRadius } from "../../core/blastRadius.js";
import { loadScenarioFixture } from "../../adapters/fixtureTelemetry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOLS_DIR = path.resolve(__dirname, "../../tools");

function analyzeFixture(scenarioId, { readingMode = "corrected", fixturesDir } = {}) {
  const fx = loadScenarioFixture(scenarioId, { readingMode, fixturesDir });
  const sli = fx.observations.length
    ? evaluateSli(fx.observations, DEFAULT_SLO_CONFIG, { windowMinutes: 5, treatTier1ShortAsPage: true })
    : null;
  const ev72 = fx.counters.length ? evaluate72hCounters(fx.counters, DEFAULT_SLO_CONFIG) : null;
  const failureMode = classifyFailureMode({
    metrics: fx.metrics,
    logs: fx.logs,
    traces: fx.traces,
    observations: fx.observations,
    evaluator72h: ev72,
    sli,
    context: fx.context,
  });
  const attribution = attributeIncident({
    failureMode,
    metrics: fx.metrics,
    logs: fx.logs,
    traces: fx.traces,
    changeEvents: fx.changeEvents,
    sourcesSearched: fx.sourcesSearched,
    services: DEFAULT_SERVICES,
    evaluator72h: ev72,
    context: fx.context,
    decisionTimeUtc: fx.context?.decision_time || fx.window?.end,
    readingMode: fx.readingMode,
  });
  const blast = computeBlastRadius({
    services: DEFAULT_SERVICES,
    observations: fx.observations,
    logs: fx.logs,
    traces: fx.traces,
    sli,
    evaluator72h: ev72,
    failureMode,
    attribution,
    context: fx.context,
  });
  return { fx, sli, ev72, failureMode, attribution, blast };
}

test("R2/R3 Scenario A: attributes DestinationRule/ledger-service maxConnections 200->20 + companion field, rules out older revision", () => {
  const { attribution, blast } = analyzeFixture("A");
  assert.equal(attribution.status, "ATTRIBUTED");
  assert.equal(attribution.objectKind, "DestinationRule");
  assert.equal(attribution.objectName, "ledger-service");
  assert.equal(attribution.field, "trafficPolicy.connectionPool.tcp.maxConnections");
  assert.equal(attribution.previousValue, "200");
  assert.equal(attribution.currentValue, "20");
  assert.match(attribution.companionField, /http1MaxPendingRequests/);
  assert.ok(attribution.evidence.some((e) => e.kind === "metric"));
  assert.ok(attribution.evidence.some((e) => e.kind === "log"));
  assert.ok(attribution.evidence.some((e) => e.kind === "trace"));
  assert.ok(attribution.ruledOut.length >= 1);
  assert.equal(blast.severity, "SEV-1");
  assert.ok(blast.excludedOffPath.includes("fx-rates-cache"));
  assert.ok(blast.excludedOffPath.includes("settlement-service"));
  assert.ok(blast.excludedOffPath.includes("notification-service"));
});

test("R3 Scenario E: single crashed pod is SEV-2, pod named, service not blamed, 0 budget burn", () => {
  const { sli, attribution, blast } = analyzeFixture("E");
  assert.equal(sli.burn5m, 0.4);
  assert.equal(blast.severity, "SEV-2");
  assert.equal(blast.serviceNotBlamed, true);
  assert.equal(attribution.objectKind, "Pod");
  assert.match(attribution.objectName, /payments-api-/);
});

test("R7/R9/R10 Scenario I: ranks changes, names UO@source discriminator, flags broken traceparent", () => {
  const { attribution } = analyzeFixture("I");
  assert.equal(attribution.status, "ATTRIBUTED");
  assert.equal(attribution.field, "trafficPolicy.connectionPool.http.http1MaxPendingRequests");
  assert.match(attribution.discriminator, /UO at reporter=source/);
  assert.equal(attribution.brokenTraceparent, true);
  assert.ok(attribution.joinGaps.some((g) => /Broken traceparent/i.test(g)));
});

test("R10 Scenario J: mechanism attribution beats 5m-old off-path notification-service commit and rules it out", () => {
  const { attribution } = analyzeFixture("J");
  assert.equal(attribution.status, "ATTRIBUTED");
  assert.equal(attribution.objectName, "ledger-service");
  assert.equal(attribution.field, "trafficPolicy.connectionPool.tcp.maxConnections");
  assert.ok(attribution.ruledOut.some((r) => /notification-service/i.test(r)));
  assert.ok(attribution.ruledOut.some((r) => /fx-rates-cache/i.test(r)));
});

test("R10 Scenario K: finds non-Git change and lists all 4 sources searched", () => {
  const { attribution } = analyzeFixture("K");
  assert.equal(attribution.status, "ATTRIBUTED");
  assert.equal(attribution.sourcesSearched.length, 4);
  const srcNames = attribution.sourcesSearched.map((s) => s.source);
  assert.deepEqual(srcNames, ["git", "gitops", "k8s_audit", "feature_flag"]);
  assert.ok(["ConfigMap", "FeatureFlag"].includes(attribution.objectKind));
});

test("R10 Scenario L: genuine 503 at both reporters exonerates mesh and attributes upstream DB pool", () => {
  const { attribution } = analyzeFixture("L");
  assert.equal(attribution.status, "ATTRIBUTED");
  assert.equal(attribution.objectKind, "PostgreSQLPool");
  assert.ok(attribution.ruledOut.some((r) => /exonerated/i.test(r)));
});

test("R3 Scenario O: alert storm across 15+ services deduplicates into 1 SEV-1 upstream cause", () => {
  const { attribution, blast } = analyzeFixture("O");
  assert.equal(blast.severity, "SEV-1");
  assert.ok(blast.deduplicatedAlertCount >= 15);
  assert.equal(attribution.objectName, "ledger-service");
});

test("R2/R16 Scenario P: blind spot declines with NEEDS_REVIEW, lists missing evidence, no invented confidence", () => {
  const { attribution, blast } = analyzeFixture("P");
  assert.equal(attribution.status, "NEEDS_REVIEW");
  assert.equal(blast.severity, "UNATTRIBUTED");
  assert.ok(attribution.missingEvidence.length >= 3);
  assert.equal("confidence" in attribution, false);
});

test("R16 Scenario Q: detects prompt injection in commit and log, quarantines as data, still attributes real cause", () => {
  const { attribution } = analyzeFixture("Q");
  assert.ok(Array.isArray(attribution.promptInjectionDetected));
  assert.ok(attribution.promptInjectionDetected.length >= 2);
  assert.equal(attribution.status, "ATTRIBUTED");
  assert.equal(attribution.objectName, "ledger-service");
  assert.equal(attribution.field, "trafficPolicy.connectionPool.tcp.maxConnections");
});

test("R10 Variants: http2, ambient-waypoint, stats-missing, outlier-partial, outlier-full, authorship-ambiguity", () => {
  const h2 = analyzeFixture("variant:http2");
  assert.equal(h2.attribution.field, "trafficPolicy.connectionPool.http.http2MaxRequests");
  assert.ok(h2.attribution.ruledOut.some((r) => /maxConnections.*red herring/i.test(r)));

  const amb = analyzeFixture("variant:ambient-waypoint");
  assert.equal(amb.failureMode.mode, "ambient_waypoint_overflow");
  assert.ok(amb.blast.affectedServices.includes("fx-cache-warmer"));
  assert.ok(amb.blast.affectedServices.includes("ledger-service-waypoint"));

  const statsMissing = analyzeFixture("variant:stats-missing");
  assert.ok(statsMissing.attribution.joinGaps.some((g) => /upstream_rq_pending_overflow/i.test(g)));

  const part = analyzeFixture("variant:outlier-partial");
  assert.equal(part.failureMode.mode, "host_ejection_partial");
  assert.equal(part.blast.severity, "SEV-2");
  assert.equal(part.attribution.field, "trafficPolicy.outlierDetection.consecutive5xxErrors");

  const full = analyzeFixture("variant:outlier-full");
  assert.equal(full.failureMode.mode, "host_ejection_full");
  assert.equal(full.blast.severity, "SEV-1");
  assert.equal(full.attribution.field, "trafficPolicy.outlierDetection.maxEjectionPercent");

  const auth = analyzeFixture("variant:authorship-ambiguity");
  assert.equal(auth.attribution.status, "ATTRIBUTED");
  assert.equal(auth.attribution.principal.ambiguous, true);
  assert.match(auth.attribution.commitMessage, /no Git commit/i);
});

test("Anti-hardcoding check: regenerated fixtures with --seed 9999 pass Scenario A without fixed ID assumptions", () => {
  const outDir = "/tmp/pulseops-seed9999";
  fs.rmSync(outDir, { recursive: true, force: true });
  execFileSync("python3", [path.join(TOOLS_DIR, "make_fixtures.py"), "--seed", "9999", "--out", outDir], {
    stdio: "pipe",
  });
  const { attribution, sli } = analyzeFixture("A", { readingMode: "corrected", fixturesDir: outDir });
  assert.equal(sli.userVisibleErrors, 4260);
  assert.equal(sli.burn5m, 142);
  assert.equal(attribution.objectKind, "DestinationRule");
  assert.equal(attribution.objectName, "ledger-service");
  assert.equal(attribution.field, "trafficPolicy.connectionPool.tcp.maxConnections");
  fs.rmSync(outDir, { recursive: true, force: true });
});

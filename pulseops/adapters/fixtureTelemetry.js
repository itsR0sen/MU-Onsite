import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FIXTURES_DIR = path.resolve(__dirname, "../fixtures");

// Extract typed scalar value from an OTLP AnyValue union object
function unwrapOtlpAttrValue(valObj = {}) {
  if ("stringValue" in valObj) return valObj.stringValue;
  if ("intValue" in valObj) return Number(valObj.intValue);
  if ("doubleValue" in valObj) return Number(valObj.doubleValue);
  if ("boolValue" in valObj) return Boolean(valObj.boolValue);
  return null;
}

// Flatten OTLP KeyValue attribute array into a plain key-value map
function unwrapOtlpAttributes(attrs = []) {
  const out = {};
  for (const a of attrs) {
    out[a.key] = unwrapOtlpAttrValue(a.value || {});
  }
  // Normalize legacy Envoy attribute http.status_code -> http.response.status_code
  if (out["http.response.status_code"] === undefined && out["http.status_code"] !== undefined) {
    out["http.response.status_code"] = out["http.status_code"];
  }
  return out;
}

// Convert nanosecond Unix epoch string to UTC ISO-8601 timestamp
function nsToIso(nsStr) {
  if (!nsStr) return new Date().toISOString();
  const ms = Number(BigInt(nsStr) / 1000000n);
  return new Date(ms).toISOString();
}

// Normalize OTLP resourceSpans/scopeSpans into flat span records
function normalizeOtlpTraces(otlpTraces = {}) {
  const spans = [];
  let seq = 1;
  for (const rs of otlpTraces.resourceSpans || []) {
    const resAttrs = unwrapOtlpAttributes(rs.resource?.attributes || []);
    const service = resAttrs["service.name"] || "unknown";
    for (const ss of rs.scopeSpans || []) {
      for (const sp of ss.spans || []) {
        const attrs = unwrapOtlpAttributes(sp.attributes || []);
        const kindNum = sp.kind;
        const spanKind = kindNum === 2 ? "SERVER" : kindNum === 3 ? "CLIENT" : "INTERNAL";
        const statusCode = sp.status?.code === 2 ? "ERROR" : "OK";
        spans.push({
          id: `SPN-${String(seq++).padStart(4, "0")}`,
          trace_id: sp.traceId,
          span_id: sp.spanId,
          parent_span_id: sp.parentSpanId || null,
          service,
          name: sp.name,
          kind: kindNum,
          span_kind: spanKind,
          status_code: statusCode,
          start_time: nsToIso(sp.startTimeUnixNano),
          end_time: nsToIso(sp.endTimeUnixNano),
          attributes: attrs,
        });
      }
    }
  }
  return spans;
}

// Normalize OTLP resourceLogs/scopeLogs into flat log records with response_flags
function normalizeOtlpLogs(otlpLogs = {}) {
  const logs = [];
  let seq = 1;
  for (const rl of otlpLogs.resourceLogs || []) {
    const resAttrs = unwrapOtlpAttributes(rl.resource?.attributes || []);
    const service = resAttrs["service.name"] || "unknown";
    for (const sl of rl.scopeLogs || []) {
      for (const lr of sl.logRecords || []) {
        const attrs = unwrapOtlpAttributes(lr.attributes || []);
        const body = lr.body?.stringValue ?? JSON.stringify(lr.body || "");
        logs.push({
          id: `LOG-${String(seq++).padStart(4, "0")}`,
          timestamp: nsToIso(lr.timeUnixNano),
          service: attrs.Service_Name || service,
          level: String(lr.severityText || "INFO").toLowerCase(),
          message: body,
          trace_id: lr.traceId || null,
          response_flags: attrs.response_flags || (/overflow/i.test(body) ? "UO" : /no healthy upstream/i.test(body) ? "UH" : "-"),
          attributes: attrs,
        });
      }
    }
  }
  return logs;
}

// Expand compact columnar Part I request observations into row objects with ISO timestamps
function expandPart1Observations(rawObs = {}, windowStartIso) {
  if (Array.isArray(rawObs)) return rawObs;
  const cols = rawObs.columns || [];
  const rows = rawObs.rows || [];
  const baseMs = new Date(windowStartIso).getTime();

  return rows.map((row, idx) => {
    const item = { id: `REQ-${String(idx + 1).padStart(5, "0")}` };
    for (let c = 0; c < cols.length; c += 1) {
      item[cols[c]] = row[c];
    }
    if (typeof item.timestamp === "number" && Number.isFinite(baseMs)) {
      item.timestamp = new Date(baseMs + item.timestamp * 1000).toISOString();
    }
    return item;
  });
}

// Normalize Part I Git config revisions into standard ChangeEventPort records
function normalizePart1Revisions(revisions = []) {
  return revisions.map((r) => ({
    ...r,
    source: "git",
    sha: r.commit_sha,
    at: r.committed_at,
    previous: r.previous_value,
    current: r.current_value,
  }));
}

/**
 * Load and normalize any Part I (A-H), Part II (I-Q), Variant, or Scenario R fixture.
 * Never hard-codes record IDs.
 *
 * @param {string} scenarioId
 * @param {object} options
 */
export function loadScenarioFixture(
  scenarioId,
  { readingMode = "corrected", fixturesDir = DEFAULT_FIXTURES_DIR } = {}
) {
  const cleanId = String(scenarioId || "A").trim();
  const upper = cleanId.toUpperCase();

  // Scenario R uses Scenario A telemetry + agentic/llm-faults.json
  if (upper === "R") {
    const baseA = loadScenarioFixture("A", { readingMode, fixturesDir });
    const faultsPath = path.join(fixturesDir, "agentic", "llm-faults.json");
    const llmFaults = JSON.parse(fs.readFileSync(faultsPath, "utf8"));
    return {
      ...baseA,
      scenarioId: "R",
      title: "Faulty LLM outputs (5 guardrails triggered)",
      llmFaults,
    };
  }

  // Variants (either "variant:http2" or "http2")
  const variantName = cleanId.startsWith("variant:") ? cleanId.slice("variant:".length) : cleanId;
  const variantPath = path.join(fixturesDir, "advanced", "variants", `${variantName}.json`);
  if (cleanId.startsWith("variant:") || fs.existsSync(variantPath)) {
    const raw = JSON.parse(fs.readFileSync(variantPath, "utf8"));
    return {
      kind: "part2",
      scenarioId: `variant:${variantName}`,
      title: raw.title,
      readingMode: "corrected",
      window: raw.window,
      context: raw.context || {},
      observations: [],
      metrics: [],
      counters: raw.counters || [],
      logs: normalizeOtlpLogs(raw.otlp?.logs),
      traces: normalizeOtlpTraces(raw.otlp?.traces),
      changeEvents: raw.change_events || [],
      sourcesSearched: {
        git: (raw.change_events || []).filter((e) => e.source === "git").length,
        gitops: (raw.change_events || []).filter((e) => e.source === "gitops").length,
        k8s_audit: (raw.change_events || []).filter((e) => e.source === "k8s_audit").length,
        feature_flag: (raw.change_events || []).filter((e) => e.source === "feature_flag").length,
      },
      notes: raw.notes || [],
    };
  }

  // Part II (I-Q)
  if (/^[I-Q]$/.test(upper)) {
    const advPath = path.join(fixturesDir, "advanced", `scenario-${upper}.json`);
    const raw = JSON.parse(fs.readFileSync(advPath, "utf8"));
    return {
      kind: "part2",
      scenarioId: upper,
      title: raw.title,
      readingMode: "corrected",
      window: raw.window,
      context: raw.context || {},
      observations: [],
      metrics: [],
      counters: raw.counters || [],
      logs: normalizeOtlpLogs(raw.otlp?.logs),
      traces: normalizeOtlpTraces(raw.otlp?.traces),
      changeEvents: raw.change_events || [],
      sourcesSearched: {
        git: (raw.change_events || []).filter((e) => e.source === "git").length,
        gitops: (raw.change_events || []).filter((e) => e.source === "gitops").length,
        k8s_audit: (raw.change_events || []).filter((e) => e.source === "k8s_audit").length,
        feature_flag: (raw.change_events || []).filter((e) => e.source === "feature_flag").length,
      },
      notes: raw.notes || [],
    };
  }

  // Part I (A-H) — supports both `corrected` and `part1` readings
  if (/^[A-H]$/.test(upper)) {
    const relPath =
      readingMode === "part1"
        ? path.join(fixturesDir, `scenario-${upper}.compact.json`)
        : path.join(fixturesDir, "corrected", `scenario-${upper}.compact.json`);
    const raw = JSON.parse(fs.readFileSync(relPath, "utf8"));
    const changeEvents = normalizePart1Revisions(raw.config_revisions || []);
    return {
      kind: "part1",
      scenarioId: upper,
      title: raw.title,
      readingMode: readingMode === "part1" ? "part1" : "corrected",
      window: raw.window,
      context: raw.context || {},
      observations: expandPart1Observations(raw.request_observations, raw.window?.start),
      metrics: raw.metric_series || [],
      counters: [],
      logs: raw.log_lines || [],
      traces: raw.trace_spans || [],
      changeEvents,
      sourcesSearched: {
        git: changeEvents.length,
        gitops: Array.isArray(raw.context?.controllers) ? raw.context.controllers.length : 0,
        k8s_audit: 0,
        feature_flag: 0,
      },
      notes: raw.corrections || [],
    };
  }

  throw new Error(`Unknown scenario identifier: ${scenarioId}`);
}

/**
 * Create a FixtureTelemetryAdapter implementing MetricsQuery, LogQuery, TraceQuery, and ChangeEventPort.
 * @param {object} loadedFixture
 */
export function createFixtureTelemetryAdapter(loadedFixture) {
  return {
    async queryRange({ name } = {}) {
      if (loadedFixture.counters?.length > 0) {
        return name
          ? loadedFixture.counters.filter((c) => c.name === name)
          : loadedFixture.counters;
      }
      return name
        ? loadedFixture.metrics.filter((m) => m.name === name)
        : loadedFixture.metrics;
    },

    async listSeries() {
      if (loadedFixture.counters?.length > 0) {
        return loadedFixture.counters.map((c) => ({ name: c.name, labels: c.labels, type: c.type }));
      }
      return loadedFixture.metrics.map((m) => ({ id: m.id, name: m.name, labels: m.labels, value: m.value }));
    },

    async queryLogs({ service, responseFlags } = {}) {
      return loadedFixture.logs.filter((l) => {
        if (service && l.service !== service) return false;
        if (responseFlags && l.response_flags !== responseFlags) return false;
        return true;
      });
    },

    async getTrace(traceId) {
      return loadedFixture.traces.filter((t) => t.trace_id === traceId);
    },

    async searchTraces({ service, statusCode } = {}) {
      return loadedFixture.traces.filter((t) => {
        if (service && t.service !== service) return false;
        if (statusCode && t.status_code !== statusCode) return false;
        return true;
      });
    },

    async listChanges({ source } = {}) {
      const events = source
        ? loadedFixture.changeEvents.filter((c) => c.source === source)
        : loadedFixture.changeEvents;
      return {
        events,
        sourcesSearched: loadedFixture.sourcesSearched,
      };
    },
  };
}

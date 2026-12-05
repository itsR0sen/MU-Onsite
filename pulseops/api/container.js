import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { assertPortContract, createSystemClock } from "../ports/index.js";
import { DEFAULT_AGENT_CONFIG, DEFAULT_SLO_CONFIG, normalizeSloConfig } from "../core/config.js";
import { createMemoryStore } from "../adapters/memoryStore.js";
import { createPgStore } from "../adapters/pgStore.js";
import {
  createDiskEvidenceStorage,
  createMemoryEvidenceStorage,
} from "../adapters/evidenceStorage.js";
import { createTelemetryCacheAdapter } from "../adapters/cacheAdapter.js";
import { createReasoningRulesAdapter } from "../adapters/reasoningRules.js";
import { createReasoningLlmAdapter } from "../adapters/reasoningLlm.js";
import { createReasoningFaultAdapter } from "../adapters/reasoningFault.js";
import { createRemediationSimAdapter } from "../adapters/remediationSim.js";
import { createRemediationGitAdapter } from "../adapters/remediationGit.js";
import { createNotificationAdapter } from "../adapters/notification.js";
import { createQueryBudget } from "../adapters/queryBudget.js";
import { createLivePrometheusAdapter } from "../adapters/livePrometheus.js";
import { createLiveLokiAdapter } from "../adapters/liveLoki.js";
import { createLiveTempoAdapter } from "../adapters/liveTempo.js";
import { createSelfTelemetry } from "../adapters/selfTelemetry.js";
import { createToolRegistry } from "../agent/toolRegistry.js";
import { createIncidentService } from "./incidentService.js";
import { createEvaluationService } from "./evaluationService.js";
import { createStructuredLogger } from "./middleware/requestLogger.js";
import { runWorkerTick } from "../worker/main.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = path.resolve(__dirname, "../config");

// Load YAML config file if present, falling back to example config or in-memory defaults
function loadYamlWithFallback(primaryName, exampleName, defaults) {
  for (const fname of [primaryName, exampleName]) {
    const p = path.join(CONFIG_DIR, fname);
    if (fs.existsSync(p)) {
      return yaml.load(fs.readFileSync(p, "utf8")) || defaults;
    }
  }
  return defaults;
}

/**
 * Hexagonal Composition Root: wires concrete adapters from config/env ONLY,
 * validates every port contract, and constructs the driving IncidentCommand service.
 */
export function createContainer(overrides = {}) {
  const rawSlo = loadYamlWithFallback("slo.yaml", "slo.example.yaml", DEFAULT_SLO_CONFIG);
  const rawAgent = loadYamlWithFallback("agent.yaml", "agent.example.yaml", DEFAULT_AGENT_CONFIG);
  const sloConfig = normalizeSloConfig(rawSlo);
  const agentConfig = {
    ...DEFAULT_AGENT_CONFIG,
    ...rawAgent,
    budgets: {
      maxAgentSteps: rawAgent.budgets?.max_agent_steps ?? DEFAULT_AGENT_CONFIG.budgets.maxAgentSteps,
      maxToolCalls: rawAgent.budgets?.max_tool_calls ?? DEFAULT_AGENT_CONFIG.budgets.maxToolCalls,
      maxTokens: rawAgent.budgets?.max_tokens ?? DEFAULT_AGENT_CONFIG.budgets.maxTokens,
      maxWallClockSeconds: rawAgent.budgets?.max_wall_clock_seconds ?? DEFAULT_AGENT_CONFIG.budgets.maxWallClockSeconds,
      maxIdenticalPlans: rawAgent.budgets?.max_identical_plans ?? DEFAULT_AGENT_CONFIG.budgets.maxIdenticalPlans,
      maxActionsPerHour: rawAgent.budgets?.max_actions_per_hour ?? DEFAULT_AGENT_CONFIG.budgets.maxActionsPerHour,
    },
  };

  // Select persistence adapter: PostgreSQL when DATABASE_URL is set, otherwise in-memory
  const dbUrl = overrides.databaseUrl ?? process.env.DATABASE_URL ?? "";
  const store =
    overrides.store ||
    (dbUrl.startsWith("postgres") ? createPgStore({ connectionString: dbUrl }) : createMemoryStore());
  assertPortContract("AuditStore", store);

  // Wire ReasoningPort (rules, circuit-broken LLM, or Scenario R fault adapter)
  const reasoningMode = overrides.reasoningAdapter || process.env.REASONING_ADAPTER || rawAgent.reasoning?.adapter || "rules";
  const provider = process.env.LLM_PROVIDER || rawAgent.reasoning?.llm?.provider || "ollama";
  const rawModel = rawAgent.reasoning?.llm?.model;
  const configuredModel = rawModel && rawModel !== "CHANGE_ME" ? rawModel : undefined;
  const configuredEndpoint =
    process.env.LLM_ENDPOINT ||
    (provider === "ollama" ? rawAgent.reasoning?.llm?.endpoint : undefined);
  const reasoning =
    overrides.reasoning ||
    (reasoningMode === "llm"
      ? createReasoningLlmAdapter({
          provider,
          model: process.env.LLM_MODEL || configuredModel,
          endpoint: configuredEndpoint,
          timeoutMs: process.env.LLM_TIMEOUT_MS
            ? Number(process.env.LLM_TIMEOUT_MS)
            : (rawAgent.reasoning?.llm?.timeout_seconds ?? 30) * 1000,
        })
      : reasoningMode === "fault"
      ? createReasoningFaultAdapter()
      : createReasoningRulesAdapter());
  assertPortContract("ReasoningPort", reasoning);

  // Wire RemediationPort (simulated cluster vs local bare Git PR adapter)
  const remMode = overrides.remediationAdapter || process.env.REMEDIATION_ADAPTER || "sim";
  const remediation =
    overrides.remediation ||
    (remMode === "git" ? createRemediationGitAdapter() : createRemediationSimAdapter());
  assertPortContract("RemediationPort", remediation);

  const clock = overrides.clock || createSystemClock();
  assertPortContract("Clock", clock);

  const notification = overrides.notification || createNotificationAdapter({ store, clock });
  assertPortContract("NotificationPort", notification);

  const toolRegistry = createToolRegistry(agentConfig);
  const instanceId = overrides.instanceId || process.env.INSTANCE_ID || "api-1";
  const queryBudget = overrides.queryBudget || createQueryBudget({ maxQueriesPerCycle: 20 });
  const selfTelemetry =
    overrides.selfTelemetry ||
    createSelfTelemetry({
      instanceId,
      otlpEndpoint: overrides.otlpEndpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "",
    });
  const logger = overrides.logger || createStructuredLogger({ instanceId, level: overrides.logLevel });

  const storageDir = overrides.evidenceStorageDir || process.env.EVIDENCE_STORAGE_DIR;
  const evidenceStorage =
    overrides.evidenceStorage ||
    (storageDir || dbUrl.startsWith("postgres")
      ? createDiskEvidenceStorage({ rootDir: storageDir })
      : createMemoryEvidenceStorage());
  assertPortContract("EvidenceStorage", evidenceStorage);
  const telemetryCache = overrides.telemetryCache || createTelemetryCacheAdapter();

  // Wire optional live Prometheus/Loki/Tempo adapters with shared query budget + telemetry cache
  const telemetryMode = overrides.telemetryAdapter || process.env.TELEMETRY_ADAPTER || "fixture";
  const liveTelemetry =
    telemetryMode === "live"
      ? {
          metrics: assertPortContract(
            "MetricsQuery",
            createLivePrometheusAdapter({
              baseUrl: overrides.prometheusUrl ?? process.env.PROMETHEUS_URL,
              queryBudget,
              telemetryCache,
            })
          ),
          logs: assertPortContract(
            "LogQuery",
            createLiveLokiAdapter({
              baseUrl: overrides.lokiUrl ?? process.env.LOKI_URL,
              queryBudget,
              telemetryCache,
            })
          ),
          traces: assertPortContract(
            "TraceQuery",
            createLiveTempoAdapter({
              baseUrl: overrides.tempoUrl ?? process.env.TEMPO_URL,
              queryBudget,
              telemetryCache,
            })
          ),
        }
      : null;

  const verificationTelemetry =
    overrides.verificationTelemetry ||
    {
      name: telemetryMode === "live" ? "live-verification-telemetry" : "fixture-verification-telemetry",
      async sampleRecovery(evaluationId, options = {}) {
        if (options.sampleOverride) {
          return options.sampleOverride;
        }
        if (!options.forceFreshSample && telemetryMode !== "live") {
          return { hasFreshSample: false };
        }
        const fetched = await telemetryCache.getOrFetch(
          {
            queryIdentity: `verify:${evaluationId}`,
            source: "verification-telemetry",
            bypassCache: options.bypassCache !== false,
          },
          async () => {
            if (liveTelemetry?.metrics) {
              const res = await liveTelemetry.metrics.queryRange({
                query: "up",
                bypassCache: true,
              });
              const series = res?.series || [];
              const lastVal = series[0]?.values?.at(-1);
              const healthy = !options.simulateRegression && !res?.degraded && (lastVal === undefined || Number(lastVal) >= 1);
              return {
                healthy,
                detail: res?.joinGaps?.[0] || "",
              };
            }
            return {
              healthy: !options.simulateRegression,
              detail: options.simulateRegression
                ? "Simulated error-rate regression during continuous hold window."
                : "Edge SLI within SLO objective (fresh cache-bypassed telemetry probe).",
            };
          }
        );
        return {
          hasFreshSample: true,
          healthy: Boolean(fetched.data?.healthy),
          observedAt: options.observedAt || clock.nowUtc(),
          fromCache: Boolean(fetched.metadata?.fromCache),
          detail: fetched.data?.detail || "",
          metadata: fetched.metadata,
        };
      },
    };

  const container = {
    store,
    evidenceStorage,
    telemetryCache,
    verificationTelemetry,
    reasoning,
    remediation,
    notification,
    clock,
    toolRegistry,
    queryBudget,
    selfTelemetry,
    logger,
    telemetryMode,
    liveTelemetry,
    sloConfig,
    agentConfig,
    instanceId,
  };

  // Assemble driving IncidentCommand service and verify its port contract
  const processOutboxTick = () => runWorkerTick(container);

  const incidentService = createIncidentService({
    ...container,
    dispatchMode: overrides.dispatchMode ?? (process.env.OUTBOX_ASYNC === "true" ? "async" : "inline"),
    processOutboxTick,
  });
  assertPortContract("IncidentCommand", incidentService);

  const evaluationService =
    overrides.evaluationService ||
    createEvaluationService({
      ...container,
      dispatchMode: overrides.dispatchMode ?? (process.env.OUTBOX_ASYNC === "true" ? "async" : "inline"),
      processOutboxTick,
    });
  assertPortContract("EvaluationCommand", evaluationService);

  container.incidentService = incidentService;
  container.evaluationService = evaluationService;
  return container;
}

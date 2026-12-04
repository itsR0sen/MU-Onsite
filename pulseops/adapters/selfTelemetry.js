/**
 * R13 — Platform Self-Observability (Own Metrics, Stage Spans & Dead-Man's Switch).
 * Emits OpenMetrics `/metrics` output and best-effort OTLP HTTP trace spans
 * without crashing or blocking when the Collector is offline.
 */
export function createSelfTelemetry({
  instanceId = process.env.INSTANCE_ID || "api-1",
  otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "",
} = {}) {
  let requestsTotal = 0;
  let stageDurationSumMs = 0;
  let stageDurationCount = 0;
  let agentTokensTotal = 0;
  let outboxPending = 0;
  let queryBudgetUsed = 0;
  let degradedMode = 0;
  let heartbeatSeconds = Math.floor(Date.now() / 1000);
  const recentSpans = [];

  return {
    recordHttpRequest() {
      requestsTotal += 1;
    },

    setHeartbeat(tsIso) {
      const ms = tsIso ? new Date(tsIso).getTime() : Date.now();
      heartbeatSeconds = Math.floor((Number.isFinite(ms) ? ms : Date.now()) / 1000);
    },

    setGauges({ pendingOutbox = 0, budgetUsed = 0, degraded = false } = {}) {
      outboxPending = Number(pendingOutbox || 0);
      queryBudgetUsed = Number(budgetUsed || 0);
      degradedMode = degraded ? 1 : 0;
    },

    // Record pipeline stage latency/tokens and emit best-effort OTLP trace span
    async recordStageSpan({ stage, durationMs = 0, tokens = 0, attributes = {} } = {}) {
      stageDurationSumMs += Number(durationMs || 0);
      stageDurationCount += 1;
      agentTokensTotal += Number(tokens || 0);

      const spanRecord = {
        stage,
        durationMs,
        tokens,
        instanceId,
        attributes,
        ts: new Date().toISOString(),
      };
      recentSpans.push(spanRecord);
      if (recentSpans.length > 100) recentSpans.shift();

      if (otlpEndpoint) {
        const nowNs = String(BigInt(Date.now()) * 1000000n);
        const url = `${String(otlpEndpoint).replace(/\/$/, "")}/v1/traces`;
        fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            resourceSpans: [
              {
                resource: { attributes: [{ key: "service.name", value: { stringValue: `pulseops-${instanceId}` } }] },
                scopeSpans: [
                  {
                    scope: { name: "pulseops-self-telemetry" },
                    spans: [
                      {
                        name: `pulseops.${stage}`,
                        startTimeUnixNano: nowNs,
                        endTimeUnixNano: nowNs,
                        attributes: Object.entries({ ...attributes, tokens, duration_ms: durationMs }).map(([k, v]) => ({
                          key: k,
                          value: typeof v === "number" ? { intValue: String(v) } : { stringValue: String(v) },
                        })),
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          signal: AbortSignal.timeout(1000),
        }).catch(() => {});
      }
      return spanRecord;
    },

    getRecentSpans() {
      return [...recentSpans];
    },

    // Format internal counters and gauges in Prometheus OpenMetrics text format
    renderOpenMetrics() {
      return [
        "# HELP pulseops_requests_total Total HTTP requests handled by this PulseOps API instance",
        "# TYPE pulseops_requests_total counter",
        `pulseops_requests_total{instance="${instanceId}"} ${requestsTotal}`,
        "# HELP pulseops_stage_duration_ms_sum Cumulative pipeline stage execution duration in ms",
        "# TYPE pulseops_stage_duration_ms_sum counter",
        `pulseops_stage_duration_ms_sum{instance="${instanceId}"} ${stageDurationSumMs}`,
        "# HELP pulseops_stage_duration_ms_count Total pipeline stage executions recorded",
        "# TYPE pulseops_stage_duration_ms_count counter",
        `pulseops_stage_duration_ms_count{instance="${instanceId}"} ${stageDurationCount}`,
        "# HELP pulseops_agent_tokens_total Total tokens processed by bounded agent runs",
        "# TYPE pulseops_agent_tokens_total counter",
        `pulseops_agent_tokens_total{instance="${instanceId}"} ${agentTokensTotal}`,
        "# HELP pulseops_outbox_pending Pending transactional outbox items",
        "# TYPE pulseops_outbox_pending gauge",
        `pulseops_outbox_pending{instance="${instanceId}"} ${outboxPending}`,
        "# HELP pulseops_query_budget_used Telemetry queries consumed in current analysis cycle",
        "# TYPE pulseops_query_budget_used gauge",
        `pulseops_query_budget_used{instance="${instanceId}"} ${queryBudgetUsed}`,
        "# HELP pulseops_degraded_mode 1 when operating in degraded fallback mode, 0 otherwise",
        "# TYPE pulseops_degraded_mode gauge",
        `pulseops_degraded_mode{instance="${instanceId}"} ${degradedMode}`,
        "# HELP pulseops_worker_heartbeat_timestamp_seconds Dead-man's switch heartbeat epoch timestamp",
        "# TYPE pulseops_worker_heartbeat_timestamp_seconds gauge",
        `pulseops_worker_heartbeat_timestamp_seconds{instance="${instanceId}"} ${heartbeatSeconds}`,
        "",
      ].join("\n");
    },
  };
}

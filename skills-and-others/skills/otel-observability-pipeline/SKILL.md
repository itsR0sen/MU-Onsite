---
name: otel-observability-pipeline
description: OpenTelemetry Collector pipeline, 72-hour 1-minute counter SLO evaluation, PromQL/LogQL/TraceQL correlation, pipeline fault detection, and platform self-observability for PulseOps (R7, R8, R9, R10, R13). Use this skill whenever wiring OTel Collector, Prometheus, Loki, Tempo, implementing 72h counter resets/scrape gaps/per-merchant/latency SLIs, detecting broken traceparent/split sampler/90s outages, or building the platform's own telemetry, 3 alerts, and dead-man's switch.
---

# OpenTelemetry Pipeline, 72h Evaluator & Self-Observability

Build a telemetry pipeline that treats **missing or broken telemetry as first-class evidence** rather than silently turning gaps into zeroes.

## 1. Real OTel Collector & Backends (R7)
Use the provided `pulseops/stack/` (`docker-compose.yml`, `otel-collector.yaml`, `prometheus.yml`, `tempo.yaml`):
- **Receivers:** `otlp` (gRPC `:4317`, HTTP `:4318`) + `prometheus`.
- **Processors (exact order):** `memory_limiter` → `resource` → `transform` (normalise legacy `http.status_code` → `http.response.status_code`) → `tail_sampling` (keep 100% of error traces) → `batch`.
- **Exporters (one backend per signal):** Prometheus (metrics), Loki `/otlp` (logs), Tempo (traces).
- **Replay commands:**
  - `python3 tools/replay_otlp.py I --shift-to-now`
  - `python3 tools/counters_to_openmetrics.py I > /tmp/scenario-I.om` (for Prometheus backfill).

### Pipeline Fault Detection (R7)
Explicitly detect and surface all 4 injected faults in the UI and audit log:
1. **Broken `traceparent`:** Detect CLIENT spans with missing/unlinked parent or orphan spans (e.g., Scenario I). Flag `broken_traceparent` and still treat orphan CLIENT spans as valid evidence.
2. **Split Tail Sampler (`--split`):** Detect incomplete traces where half the spans are missing across two Collector replicas. Flag `split_tail_sampler`.
3. **Dropped Exemplars:** Check whether metric series return exemplars; when absent (Prometheus default without `--enable-feature=exemplar-storage`), flag `dropped_exemplars` and fall back to `trace_id` / `x-request-id` time-window joins.
4. **90-Second Collector Outage (`stack/faults/collector_outage.sh 90`):** Detect ingest stall, enter labelled `DEGRADED` mode, and track `last_processed_offset` per series so catch-up after recovery **never double-counts**.

## 2. 72-Hour 1-Minute Counter Evaluator (R8)
Implement as pure functions in `core/evaluator72h.js` over the 4,320 1-minute points:
- **Counter Resets:** Cumulative counters can reset to 0 on pod restart. Compute per-minute delta with Prometheus `increase()` semantics: `delta = curr if curr < prev else curr - prev`.
- **Scrape Gaps (`null`):** Never interpolate `null` as `0` errors. Emit `NO_DATA` for gap minutes and fire a `scrape_gap_no_data` alert.
- **4-Tier Multi-Window Burn:** Evaluate all 4 tiers (`1h/5m @ 14.4×`, `6h/30m @ 6×`, `1d/2h @ 3×`, `3d/6h @ 1×`) with both `Occurrences` (good/total requests) and `Timeslices` (fraction of good minutes) strategies.
- **Per-Merchant SLI:** Compute burn per `merchant` label so **`M-1007`** (100% failing for 2h inside a healthy aggregate) trips its own alert.
- **Latency SLI:** Compute p99 / % under threshold from `istio_request_duration_milliseconds_bucket` (`le=100/300/1000/+Inf`). Must fire on queueing delay *before* the first 503 (`variants/latency-queueing.json` and Scenario N).
- **Low-Traffic Guard:** Below a configured minimum request count (e.g., `/v1/payments/payout` with 1 failure), suppress paging and label `insufficient_volume`.
- **Rule Export:** Provide `GET /slo/export?format=openslo|prometheus` outputting valid OpenSLO YAML or Prometheus recording/alerting rules.

## 3. Query-Backed Correlation & Bounded Load (R9, R10)
- **Query Evidence:** Every `EvidenceRef` stores `{id, kind, query_text, backend, time_range}` (PromQL, LogQL, TraceQL) so operators can inspect or open the exact query.
- **Explicit Join Gaps:** Join metrics, logs, and traces by `trace_id`, `x-request-id`, exemplars, and normalised labels. When a join fails (missing span, missing stats per `proxyStatsMatcher`), emit `JoinGap(reason)` — never hide it.
- **Bounded Query Load:** Wrap query adapters with a per-backend token bucket + short-TTL cache, and expose `queries_per_analysis_cycle` on the dashboard.
- **Signal Classification Matrix (`response_flags × reporter`):**
  - `UO @ source/waypoint` → pool/pending overflow (`http1MaxPendingRequests` / `maxConnections`; for HTTP/2 check `upstream_rq_active_overflow` → `http2MaxRequests`).
  - `UH @ source` → host ejection (partial = latency only; full = 503 UH).
  - `UT @ source` → deadline exceeded (504).
  - `RL` → mesh local rate limit (429).
  - `503 @ BOTH source & server` (no UO/UH) → genuine upstream/DB failure (exonerate mesh, Scenario L).

## 4. Platform Self-Observability (R13)
- **Instrument Our Own App:** Emit OTel traces, metrics, and structured logs from `api-1`, `api-2`, and `worker` — one span per pipeline stage, tool call, and LLM call (with `tokens`, `duration_ms`, `guardrail_verdict` attributes).
- **Own SLO & Dead-Man's Switch:** Emit a periodic `platform_heartbeat_timestamp` metric from the worker; absence past threshold triggers the dead-man's switch alert.
- **3 Required Firing + Clearing Alerts** (defined in `config/alerts.yaml`, fire & clear timestamps persisted in `events`):
  1. `IndicatorPageBurnAlert` (fires when edge burn crosses tier threshold; clears on verified recovery).
  2. `WorkerStallAlert` (fires when outbox queue age exceeds threshold; clears when drained).
  3. `SelfHealRevertAlert` (fires when a self-heal controller reverts a platform action; clears when escalated/acknowledged).

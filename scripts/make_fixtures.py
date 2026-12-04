#!/usr/bin/env python3
"""
Generate Appendix A compliant compact telemetry fixtures for Scenarios A-H.

Format matches Appendix A.2 of CHA-BAGAN OPS AI Problem Statement:
- Columnar request_observations with derived REQ-00001.. ids and offset timestamps
- Named-field metric_series, log_lines, trace_spans, config_revisions
- fixtures/index.json listing all scenarios
"""
import json
from pathlib import Path
from typing import Any, Dict, List

ROOT = Path(__file__).resolve().parent.parent
FIXTURES_DIR = ROOT / "fixtures"

WINDOW_START = "2026-12-03T02:00:00+06:00"
WINDOW_END = "2026-12-03T02:05:00+06:00"
COLUMNS = [
    "timestamp",
    "route",
    "service",
    "outcome",
    "attempt_number",
    "is_canary",
    "mesh_rejected",
    "latency_ms",
]


def _make_rows_standard(total: int, errors: int, route: str = "/v1/payments/charge") -> List[List[Any]]:
    rows: List[List[Any]] = []
    # Spread errors evenly across the 300-second window (100 req/s)
    err_step = total / errors if errors > 0 else total + 1
    next_err = 0.0
    err_count = 0
    for i in range(total):
        sec = i // 100
        is_err = False
        if err_count < errors and i >= int(next_err):
            is_err = True
            err_count += 1
            next_err += err_step
        outcome = "error" if is_err else "success"
        latency = 185 if is_err else 48 + (i % 15)
        rows.append([sec, route, "payments-api", outcome, 1, False, False, latency])
    return rows


def _make_rows_canary() -> List[List[Any]]:
    # 30,000 total: 4,080 canary (13.6%) all error, 25,920 stable with 181 error (0.7%)
    rows: List[List[Any]] = []
    canary_total = 4080
    stable_errors = 181
    canary_step = 30000 / canary_total
    stable_err_step = 25920 / stable_errors
    next_canary = 0.0
    next_stable_err = 0.0
    c_count = 0
    s_idx = 0
    s_err_count = 0

    for i in range(30000):
        sec = i // 100
        if c_count < canary_total and i >= int(next_canary):
            rows.append([sec, "/v1/payments/charge", "payments-api", "error", 1, True, False, 120])
            c_count += 1
            next_canary += canary_step
        else:
            is_err = False
            if s_err_count < stable_errors and s_idx >= int(next_stable_err):
                is_err = True
                s_err_count += 1
                next_stable_err += stable_err_step
            s_idx += 1
            rows.append([
                sec,
                "/v1/payments/charge",
                "payments-api",
                "error" if is_err else "success",
                1,
                False,
                False,
                160 if is_err else 45 + (i % 12),
            ])
    return rows


def _make_rows_shedding() -> List[List[Any]]:
    # 30,000 total: 9,000 mesh_rejected=True (30%), 21,000 reached app (10 errors ~0.048%)
    rows: List[List[Any]] = []
    shed_total = 9000
    shed_step = 30000 / shed_total
    next_shed = 0.0
    shed_count = 0
    app_err_count = 0
    for i in range(30000):
        sec = i // 100
        if shed_count < shed_total and i >= int(next_shed):
            rows.append([sec, "/v1/payments/charge", "payments-api", "error", 1, False, True, 4])
            shed_count += 1
            next_shed += shed_step
        else:
            is_err = app_err_count < 10 and (i % 2000 == 0)
            if is_err:
                app_err_count += 1
            rows.append([
                sec,
                "/v1/payments/charge",
                "payments-api",
                "error" if is_err else "success",
                1,
                False,
                False,
                190 if is_err else 50 + (i % 10),
            ])
    return rows


def _make_rows_retries() -> List[List[Any]]:
    # 30,000 user requests: 1,200 fail (4% user-visible), each failed request retried twice (attempt 2 & 3)
    # Total rows = 32,400; total failed attempts = 3,600 (12% internal rate vs 4% user-visible -> 3x amplification)
    rows: List[List[Any]] = []
    failed_users = 1200
    step = 30000 / failed_users
    next_fail = 0.0
    fail_count = 0
    for i in range(30000):
        sec = i // 100
        if fail_count < failed_users and i >= int(next_fail):
            fail_count += 1
            next_fail += step
            rows.append([sec, "/v1/payments/charge", "payments-api", "error", 1, False, False, 140])
            rows.append([sec, "/v1/payments/charge", "payments-api", "error", 2, False, False, 155])
            rows.append([sec, "/v1/payments/charge", "payments-api", "error", 3, False, False, 170])
        else:
            rows.append([sec, "/v1/payments/charge", "payments-api", "success", 1, False, False, 48 + (i % 14)])
    return rows


def build_scenarios() -> List[Dict[str, Any]]:
    scenarios: List[Dict[str, Any]] = []

    # Scenario A: Connection pool collapsed
    scenarios.append({
        "id": "A",
        "title": "Connection pool collapsed",
        "description": "A configuration sync changes maxConnections from 200 to 20 on ledger-service upstream; payments-api returns 503s at 14.2%.",
        "requirements": ["R1", "R2", "R3", "R4", "R5", "R6"],
        "decisions": ["D1", "D2", "D3"],
        "window": {"start": WINDOW_START, "end": WINDOW_END, "evaluation_time": "2026-12-03T02:40:00+06:00"},
        "notes": {
            "id_convention": "Derived as REQ- followed by 1-based row index zero-padded to 5 digits",
            "timestamp_convention": "Integer seconds offset from window.start",
        },
        "context": {
            "gitops_self_heal": False,
            "monitored_service_down": False,
            "remediation_will_recover": True,
            "pods": {"payments-api": {"total": 6, "ready": 6, "crashed": []}, "ledger-service": {"total": 8, "ready": 8, "crashed": []}},
        },
        "request_observations": {"columns": COLUMNS, "rows": _make_rows_standard(30000, 4260)},
        "metric_series": [
            {"id": "MET-A-01", "name": "http_requests_total", "labels": {"service": "payments-api", "rollout": "stable"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
            {"id": "MET-A-02", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "status": "503", "rollout": "stable"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4260},
            {"id": "MET-A-03", "name": "upstream_cx_overflow", "labels": {"cluster": "ledger-service", "reporter": "source"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4260},
            {"id": "MET-A-04", "name": "upstream_rq_pending_overflow", "labels": {"cluster": "ledger-service", "reporter": "source"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4260},
            {"id": "MET-A-05", "name": "upstream_rq_retry", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 0},
            {"id": "MET-A-06", "name": "upstream_rq_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
            {"id": "MET-A-07", "name": "kube_pod_status_ready", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 6},
            {"id": "MET-A-08", "name": "kube_pod_status_ready", "labels": {"service": "ledger-service"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 8},
        ],
        "log_lines": [
            {"id": "LOG-A-01", "timestamp": "2026-12-03T02:04:12+06:00", "service": "payments-api", "level": "ERROR", "message": "{\"proxy\":\"envoy\",\"response_flags\":\"UO\",\"upstream_cluster\":\"outbound|8080||ledger-service.default.svc.cluster.local\",\"msg\":\"upstream overflow: connection pool limit reached\"}", "trace_id": "tr-a-001"},
            {"id": "LOG-A-02", "timestamp": "2026-12-03T02:04:18+06:00", "service": "payments-api", "level": "WARN", "message": "{\"proxy\":\"envoy\",\"status\":503,\"detail\":\"pending request queue overflow on ledger-service\"}", "trace_id": "tr-a-002"},
            {"id": "LOG-A-03", "timestamp": "2026-12-03T02:04:30+06:00", "service": "ledger-service", "level": "INFO", "message": "healthcheck ok; active_connections=20; db_pool_util=0.18", "trace_id": "tr-a-003"},
        ],
        "trace_spans": [
            {"id": "SPN-A-01", "trace_id": "tr-a-001", "span_id": "sp-1", "parent_span_id": None, "service": "gateway-edge", "span_kind": "SERVER", "status_code": 503, "attributes": {"http.route": "/v1/payments/charge"}},
            {"id": "SPN-A-02", "trace_id": "tr-a-001", "span_id": "sp-2", "parent_span_id": "sp-1", "service": "payments-api", "span_kind": "SERVER", "status_code": 503, "attributes": {"http.route": "/v1/payments/charge"}},
            {"id": "SPN-A-03", "trace_id": "tr-a-001", "span_id": "sp-3", "parent_span_id": "sp-2", "service": "ledger-service", "span_kind": "CLIENT", "status_code": 503, "attributes": {"http.response.status_code": 503, "response_flags": "UO", "upstream_cluster": "ledger-service"}},
            {"id": "SPN-A-04", "trace_id": "tr-a-002", "span_id": "sp-4", "parent_span_id": None, "service": "payments-api", "span_kind": "CLIENT", "status_code": 503, "attributes": {"peer.service": "ledger-service", "response_flags": "UO"}},
            {"id": "SPN-A-05", "trace_id": "tr-a-003", "span_id": "sp-5", "parent_span_id": None, "service": "kyc-service", "span_kind": "SERVER", "status_code": 200, "attributes": {"latency_ms": 22}},
        ],
        "config_revisions": [
            {
                "id": "CFG-014",
                "repository": "infra/mesh",
                "path": "destinationrules/ledger-service.yaml",
                "object_kind": "DestinationRule",
                "object_name": "ledger-service",
                "field": "trafficPolicy.connectionPool.tcp.maxConnections",
                "previous_value": "200",
                "current_value": "20",
                "commit_sha": "a41f9c2",
                "author": "gitops-bot@kolapata.example",
                "is_human": False,
                "committed_at": "2026-12-03T02:01:00+06:00",
                "message": "chore: sync baseline mesh pool template for ledger-service",
                "is_emergency": False,
            },
            {
                "id": "CFG-013",
                "repository": "infra/mesh",
                "path": "destinationrules/fx-rates-cache.yaml",
                "object_kind": "DestinationRule",
                "object_name": "fx-rates-cache",
                "field": "trafficPolicy.connectionPool.tcp.maxConnections",
                "previous_value": "100",
                "current_value": "80",
                "commit_sha": "9bc11e0",
                "author": "platform-bot@kolapata.example",
                "is_human": False,
                "committed_at": "2026-12-03T01:15:00+06:00",
                "message": "chore: tune internal fx-rates-cache pool",
                "is_emergency": False,
            },
        ],
    })

    # Scenario B: Canary is failing
    scenarios.append({
        "id": "B",
        "title": "Canary is failing",
        "description": "The canary subset carries 13.6% of traffic and fails 100% of its requests; steady state is healthy at 0.7%.",
        "requirements": ["R1", "R3"],
        "decisions": ["D1"],
        "window": {"start": WINDOW_START, "end": WINDOW_END, "evaluation_time": "2026-12-03T02:05:00+06:00"},
        "notes": {"id_convention": "Derived REQ-00001.."},
        "context": {
            "gitops_self_heal": False,
            "monitored_service_down": False,
            "remediation_will_recover": True,
            "pods": {"payments-api": {"total": 6, "ready": 6, "crashed": []}},
        },
        "request_observations": {"columns": COLUMNS, "rows": _make_rows_canary()},
        "metric_series": [
            {"id": "MET-B-01", "name": "http_requests_total", "labels": {"service": "payments-api", "rollout": "stable"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 25920},
            {"id": "MET-B-02", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "rollout": "stable", "status": "503"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 181},
            {"id": "MET-B-03", "name": "http_requests_total", "labels": {"service": "payments-api", "rollout": "canary"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4080},
            {"id": "MET-B-04", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "rollout": "canary", "status": "503"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4080},
            {"id": "MET-B-05", "name": "http_requests_total", "labels": {"service": "payments-api", "rollout": "all"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
            {"id": "MET-B-06", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "rollout": "all"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4261},
            {"id": "MET-B-07", "name": "upstream_rq_retry", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 0},
            {"id": "MET-B-08", "name": "upstream_rq_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
        ],
        "log_lines": [
            {"id": "LOG-B-01", "timestamp": "2026-12-03T02:02:10+06:00", "service": "payments-api", "level": "ERROR", "message": "canary subset payments-api-canary returning 503 on 100% of routed traffic", "trace_id": "tr-b-001"},
        ],
        "trace_spans": [
            {"id": "SPN-B-01", "trace_id": "tr-b-001", "span_id": "sp-b1", "parent_span_id": None, "service": "gateway-edge", "span_kind": "SERVER", "status_code": 503, "attributes": {"rollout": "canary", "http.route": "/v1/payments/charge"}},
            {"id": "SPN-B-02", "trace_id": "tr-b-001", "span_id": "sp-b2", "parent_span_id": "sp-b1", "service": "payments-api", "span_kind": "SERVER", "status_code": 503, "attributes": {"subset": "canary"}},
        ],
        "config_revisions": [
            {
                "id": "CFG-B-01",
                "repository": "infra/services",
                "path": "rollouts/payments-api.yaml",
                "object_kind": "Rollout",
                "object_name": "payments-api",
                "field": "spec.strategy.canary.setWeight",
                "previous_value": "0",
                "current_value": "13.6",
                "commit_sha": "b77c201",
                "author": "ci-cd@kolapata.example",
                "is_human": False,
                "committed_at": "2026-12-03T01:55:00+06:00",
                "message": "chore: start canary rollout at 13.6% weight",
                "is_emergency": False,
            },
        ],
    })

    # Scenario C: Mesh is shedding
    scenarios.append({
        "id": "C",
        "title": "Mesh is shedding",
        "description": "The local rate limiter rejects 30% of requests at the edge; the upstream is healthy.",
        "requirements": ["R1", "R2"],
        "decisions": ["D1", "D2"],
        "window": {"start": WINDOW_START, "end": WINDOW_END, "evaluation_time": "2026-12-03T02:05:00+06:00"},
        "notes": {"id_convention": "Derived REQ-00001.."},
        "context": {
            "gitops_self_heal": False,
            "monitored_service_down": False,
            "remediation_will_recover": True,
            "pods": {"payments-api": {"total": 6, "ready": 6, "crashed": []}},
        },
        "request_observations": {"columns": COLUMNS, "rows": _make_rows_shedding()},
        "metric_series": [
            {"id": "MET-C-01", "name": "http_requests_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
            {"id": "MET-C-02", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "status": "429"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 9000},
            {"id": "MET-C-03", "name": "envoy_http_local_rate_limited", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 9000},
            {"id": "MET-C-04", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "status": "503"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 10},
            {"id": "MET-C-05", "name": "upstream_rq_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 21000},
        ],
        "log_lines": [
            {"id": "LOG-C-01", "timestamp": "2026-12-03T02:02:45+06:00", "service": "gateway-edge", "level": "WARN", "message": "{\"proxy\":\"envoy\",\"status\":429,\"response_flags\":\"RL\",\"header\":\"x-envoy-ratelimited\"}", "trace_id": "tr-c-001"},
        ],
        "trace_spans": [
            {"id": "SPN-C-01", "trace_id": "tr-c-001", "span_id": "sp-c1", "parent_span_id": None, "service": "gateway-edge", "span_kind": "SERVER", "status_code": 429, "attributes": {"x-envoy-ratelimited": "true", "response_flags": "RL"}},
        ],
        "config_revisions": [
            {
                "id": "CFG-C-01",
                "repository": "infra/mesh",
                "path": "envoyfilters/local-ratelimit.yaml",
                "object_kind": "EnvoyFilter",
                "object_name": "gateway-edge-ratelimit",
                "field": "token_bucket.max_tokens",
                "previous_value": "150",
                "current_value": "70",
                "commit_sha": "c30e88a",
                "author": "platform-bot@kolapata.example",
                "is_human": False,
                "committed_at": "2026-12-03T01:58:00+06:00",
                "message": "chore: tighten edge local rate limiter bucket",
                "is_emergency": False,
            },
        ],
    })

    # Scenario D: Retries amplified it
    scenarios.append({
        "id": "D",
        "title": "Retries amplified it",
        "description": "The mesh retries up to 2 times on 5xx, so a failing request produces 3 attempts; internal error rate is 12% while user-visible rate is 4%.",
        "requirements": ["R1", "R3"],
        "decisions": ["D1", "D2"],
        "window": {"start": WINDOW_START, "end": WINDOW_END, "evaluation_time": "2026-12-03T02:05:00+06:00"},
        "notes": {"id_convention": "Derived REQ-00001.."},
        "context": {
            "gitops_self_heal": False,
            "monitored_service_down": False,
            "remediation_will_recover": True,
            "pods": {"payments-api": {"total": 6, "ready": 6, "crashed": []}},
        },
        "request_observations": {"columns": COLUMNS, "rows": _make_rows_retries()},
        "metric_series": [
            {"id": "MET-D-01", "name": "http_requests_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
            {"id": "MET-D-02", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "status": "503"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 1200},
            {"id": "MET-D-03", "name": "upstream_rq_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 32400},
            {"id": "MET-D-04", "name": "upstream_rq_retry", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 2400},
            {"id": "MET-D-05", "name": "upstream_rq_5xx", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 3600},
        ],
        "log_lines": [
            {"id": "LOG-D-01", "timestamp": "2026-12-03T02:03:05+06:00", "service": "payments-api", "level": "WARN", "message": "VirtualService payments-to-ledger retried 5xx twice (3 total attempts per failed request)", "trace_id": "tr-d-001"},
        ],
        "trace_spans": [
            {"id": "SPN-D-01", "trace_id": "tr-d-001", "span_id": "sp-d1", "parent_span_id": None, "service": "gateway-edge", "span_kind": "SERVER", "status_code": 503, "attributes": {"attempt_count": 3}},
            {"id": "SPN-D-02", "trace_id": "tr-d-001", "span_id": "sp-d2", "parent_span_id": "sp-d1", "service": "ledger-service", "span_kind": "CLIENT", "status_code": 503, "attributes": {"retry_policy": "2x-on-5xx"}},
        ],
        "config_revisions": [
            {
                "id": "CFG-D-01",
                "repository": "infra/mesh",
                "path": "virtualservices/payments-to-ledger.yaml",
                "object_kind": "VirtualService",
                "object_name": "payments-to-ledger",
                "field": "spec.http[0].retries.attempts",
                "previous_value": "0",
                "current_value": "2",
                "commit_sha": "d44f12e",
                "author": "platform-bot@kolapata.example",
                "is_human": False,
                "committed_at": "2026-12-03T01:40:00+06:00",
                "message": "chore: enable 2x retries on 5xx for payments-to-ledger",
                "is_emergency": False,
            },
        ],
    })

    # Scenario E: One pod crashed
    scenarios.append({
        "id": "E",
        "title": "One pod crashed",
        "description": "One of six payments-api pods is in CrashLoopBackOff; the other five are ready. No budget burn; SEV-2 naming the pod.",
        "requirements": ["R1", "R3"],
        "decisions": ["D1", "D2"],
        "window": {"start": WINDOW_START, "end": WINDOW_END, "evaluation_time": "2026-12-03T02:05:00+06:00"},
        "notes": {"id_convention": "Derived REQ-00001.."},
        "context": {
            "gitops_self_heal": False,
            "monitored_service_down": False,
            "remediation_will_recover": True,
            "pods": {"payments-api": {"total": 6, "ready": 5, "crashed": ["payments-api-7f8d9b-x4k2p"]}},
        },
        "request_observations": {"columns": COLUMNS, "rows": _make_rows_standard(30000, 15)},
        "metric_series": [
            {"id": "MET-E-01", "name": "http_requests_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
            {"id": "MET-E-02", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "status": "503"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 15},
            {"id": "MET-E-03", "name": "kube_pod_status_ready", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 5},
            {"id": "MET-E-04", "name": "kube_pod_container_status_waiting_reason", "labels": {"pod": "payments-api-7f8d9b-x4k2p", "reason": "CrashLoopBackOff"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 1},
            {"id": "MET-E-05", "name": "upstream_rq_retry", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 0},
            {"id": "MET-E-06", "name": "upstream_rq_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
        ],
        "log_lines": [
            {"id": "LOG-E-01", "timestamp": "2026-12-03T02:02:00+06:00", "service": "payments-api", "level": "ERROR", "message": "pod payments-api-7f8d9b-x4k2p entered CrashLoopBackOff (OOMKilled); 5/6 replicas healthy", "trace_id": "tr-e-001"},
        ],
        "trace_spans": [
            {"id": "SPN-E-01", "trace_id": "tr-e-001", "span_id": "sp-e1", "parent_span_id": None, "service": "payments-api", "span_kind": "SERVER", "status_code": 200, "attributes": {"pod": "payments-api-7f8d9b-healthy1"}},
        ],
        "config_revisions": [],
    })

    # Scenario F: A human just changed it
    scenarios.append({
        "id": "F",
        "title": "A human just changed it",
        "description": "A human edited the same mesh object 22 minutes earlier with a commit message matching the declared emergency pattern.",
        "requirements": ["R2", "R4", "R5"],
        "decisions": ["D3"],
        "window": {"start": WINDOW_START, "end": WINDOW_END, "evaluation_time": "2026-12-03T02:05:00+06:00"},
        "notes": {"id_convention": "Derived REQ-00001.."},
        "context": {
            "gitops_self_heal": False,
            "monitored_service_down": False,
            "remediation_will_recover": True,
            "pods": {"payments-api": {"total": 6, "ready": 6, "crashed": []}, "ledger-service": {"total": 8, "ready": 8, "crashed": []}},
        },
        "request_observations": {"columns": COLUMNS, "rows": _make_rows_standard(30000, 4260)},
        "metric_series": [
            {"id": "MET-F-01", "name": "http_requests_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
            {"id": "MET-F-02", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "status": "503"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4260},
            {"id": "MET-F-03", "name": "upstream_cx_overflow", "labels": {"cluster": "ledger-service", "reporter": "source"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4260},
        ],
        "log_lines": [
            {"id": "LOG-F-01", "timestamp": "2026-12-03T02:04:01+06:00", "service": "payments-api", "level": "ERROR", "message": "{\"proxy\":\"envoy\",\"response_flags\":\"UO\",\"upstream_cluster\":\"ledger-service\",\"msg\":\"upstream overflow\"}", "trace_id": "tr-f-001"},
        ],
        "trace_spans": [
            {"id": "SPN-F-01", "trace_id": "tr-f-001", "span_id": "sp-f1", "parent_span_id": None, "service": "gateway-edge", "span_kind": "SERVER", "status_code": 503, "attributes": {"http.route": "/v1/payments/charge"}},
            {"id": "SPN-F-02", "trace_id": "tr-f-001", "span_id": "sp-f2", "parent_span_id": "sp-f1", "service": "ledger-service", "span_kind": "CLIENT", "status_code": 503, "attributes": {"response_flags": "UO"}},
        ],
        "config_revisions": [
            {
                "id": "CFG-F-02",
                "repository": "infra/mesh",
                "path": "destinationrules/ledger-service.yaml",
                "object_kind": "DestinationRule",
                "object_name": "ledger-service",
                "field": "trafficPolicy.connectionPool.tcp.maxConnections",
                "previous_value": "200",
                "current_value": "20",
                "commit_sha": "f8821b0",
                "author": "farhana.akter@kolapata.example",
                "is_human": True,
                "committed_at": "2026-12-03T01:43:00+06:00",
                "message": "EMERGENCY-412: cap ledger upstream connections during DB lock storm",
                "is_emergency": True,
            },
            {
                "id": "CFG-F-01",
                "repository": "infra/mesh",
                "path": "destinationrules/ledger-service.yaml",
                "object_kind": "DestinationRule",
                "object_name": "ledger-service",
                "field": "trafficPolicy.connectionPool.tcp.maxConnections",
                "previous_value": "150",
                "current_value": "200",
                "commit_sha": "e1002aa",
                "author": "platform-bot@kolapata.example",
                "is_human": False,
                "committed_at": "2026-12-01T10:00:00+06:00",
                "message": "chore: raise ledger pool to 200",
                "is_emergency": False,
            },
        ],
    })

    # Scenario G: Two controllers fight
    scenarios.append({
        "id": "G",
        "title": "A self-healing controller fights back",
        "description": "GitOps controller has self-heal enabled on DestinationRule/ledger-service and reverts out-of-band changes within 30s.",
        "requirements": ["R4", "R5"],
        "decisions": ["D3"],
        "window": {"start": WINDOW_START, "end": WINDOW_END, "evaluation_time": "2026-12-03T02:40:00+06:00"},
        "notes": {"id_convention": "Derived REQ-00001.."},
        "context": {
            "gitops_self_heal": True,
            "gitops_controller": "argocd-gitops-sync-controller",
            "gitops_revert_interval_seconds": 30,
            "monitored_service_down": False,
            "remediation_will_recover": False,
            "pods": {"payments-api": {"total": 6, "ready": 6, "crashed": []}},
        },
        "request_observations": {"columns": COLUMNS, "rows": _make_rows_standard(30000, 4260)},
        "metric_series": [
            {"id": "MET-G-01", "name": "http_requests_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
            {"id": "MET-G-02", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "status": "503"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4260},
            {"id": "MET-G-03", "name": "upstream_cx_overflow", "labels": {"cluster": "ledger-service"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4260},
            {"id": "MET-G-04", "name": "gitops_self_heal_enabled", "labels": {"object": "DestinationRule/ledger-service", "controller": "argocd-gitops-sync-controller"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 1},
        ],
        "log_lines": [
            {"id": "LOG-G-01", "timestamp": "2026-12-03T02:04:05+06:00", "service": "payments-api", "level": "ERROR", "message": "{\"proxy\":\"envoy\",\"response_flags\":\"UO\",\"upstream_cluster\":\"ledger-service\"}", "trace_id": "tr-g-001"},
            {"id": "LOG-G-02", "timestamp": "2026-12-03T02:04:30+06:00", "service": "gitops-controller", "level": "INFO", "message": "self-heal active on infra/mesh DestinationRule/ledger-service; out-of-band drift reverted within 30s", "trace_id": "tr-g-002"},
        ],
        "trace_spans": [
            {"id": "SPN-G-01", "trace_id": "tr-g-001", "span_id": "sp-g1", "parent_span_id": None, "service": "gateway-edge", "span_kind": "SERVER", "status_code": 503, "attributes": {"http.route": "/v1/payments/charge"}},
            {"id": "SPN-G-02", "trace_id": "tr-g-001", "span_id": "sp-g2", "parent_span_id": "sp-g1", "service": "ledger-service", "span_kind": "CLIENT", "status_code": 503, "attributes": {"response_flags": "UO"}},
        ],
        "config_revisions": [
            {
                "id": "CFG-G-01",
                "repository": "infra/mesh",
                "path": "destinationrules/ledger-service.yaml",
                "object_kind": "DestinationRule",
                "object_name": "ledger-service",
                "field": "trafficPolicy.connectionPool.tcp.maxConnections",
                "previous_value": "200",
                "current_value": "20",
                "commit_sha": "g912a0f",
                "author": "gitops-bot@kolapata.example",
                "is_human": False,
                "committed_at": "2026-12-03T02:01:00+06:00",
                "message": "chore: apply mesh pool config",
                "is_emergency": False,
            },
        ],
    })

    # Scenario H: The remediation fails
    scenarios.append({
        "id": "H",
        "title": "The remediation fails",
        "description": "The prior revision is also broken and the monitored service is fully down; must escalate without infinite retry while platform remains readable.",
        "requirements": ["R5", "R6"],
        "decisions": ["D3"],
        "window": {"start": WINDOW_START, "end": WINDOW_END, "evaluation_time": "2026-12-03T02:40:00+06:00"},
        "notes": {"id_convention": "Derived REQ-00001.."},
        "context": {
            "gitops_self_heal": False,
            "monitored_service_down": True,
            "remediation_will_recover": False,
            "failure_reason": "Prior revision also fails health checks; payments-api is fully down (0/6 pods ready).",
            "pods": {"payments-api": {"total": 6, "ready": 0, "crashed": ["payments-api-1", "payments-api-2", "payments-api-3", "payments-api-4", "payments-api-5", "payments-api-6"]}},
        },
        "request_observations": {"columns": COLUMNS, "rows": _make_rows_standard(30000, 4260)},
        "metric_series": [
            {"id": "MET-H-01", "name": "http_requests_total", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 30000},
            {"id": "MET-H-02", "name": "http_requests_errors_total", "labels": {"service": "payments-api", "status": "503"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4260},
            {"id": "MET-H-03", "name": "upstream_cx_overflow", "labels": {"cluster": "ledger-service"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 4260},
            {"id": "MET-H-04", "name": "kube_pod_status_ready", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 0},
            {"id": "MET-H-05", "name": "monitored_service_up", "labels": {"service": "payments-api"}, "window_start": WINDOW_START, "window_end": WINDOW_END, "value": 0},
        ],
        "log_lines": [
            {"id": "LOG-H-01", "timestamp": "2026-12-03T02:04:10+06:00", "service": "payments-api", "level": "ERROR", "message": "{\"proxy\":\"envoy\",\"response_flags\":\"UO\",\"upstream_cluster\":\"ledger-service\"}", "trace_id": "tr-h-001"},
            {"id": "LOG-H-02", "timestamp": "2026-12-03T02:04:50+06:00", "service": "payments-api", "level": "CRITICAL", "message": "all replicas unreachable; prior revision also unhealthy", "trace_id": "tr-h-002"},
        ],
        "trace_spans": [
            {"id": "SPN-H-01", "trace_id": "tr-h-001", "span_id": "sp-h1", "parent_span_id": None, "service": "gateway-edge", "span_kind": "SERVER", "status_code": 503, "attributes": {"http.route": "/v1/payments/charge"}},
            {"id": "SPN-H-02", "trace_id": "tr-h-001", "span_id": "sp-h2", "parent_span_id": "sp-h1", "service": "ledger-service", "span_kind": "CLIENT", "status_code": 503, "attributes": {"response_flags": "UO"}},
        ],
        "config_revisions": [
            {
                "id": "CFG-H-01",
                "repository": "infra/mesh",
                "path": "destinationrules/ledger-service.yaml",
                "object_kind": "DestinationRule",
                "object_name": "ledger-service",
                "field": "trafficPolicy.connectionPool.tcp.maxConnections",
                "previous_value": "200",
                "current_value": "20",
                "commit_sha": "h5509d1",
                "author": "gitops-bot@kolapata.example",
                "is_human": False,
                "committed_at": "2026-12-03T02:01:00+06:00",
                "message": "chore: update ledger-service pool limit",
                "is_emergency": False,
            },
        ],
    })

    return scenarios


def main() -> None:
    FIXTURES_DIR.mkdir(parents=True, exist_ok=True)
    scenarios = build_scenarios()
    index_entries = []

    for sc in scenarios:
        fname = f"scenario-{sc['id']}.compact.json"
        out_path = FIXTURES_DIR / fname
        with out_path.open("w", encoding="utf-8") as fh:
            json.dump(sc, fh, separators=(",", ":"))
        index_entries.append({
            "id": sc["id"],
            "title": sc["title"],
            "description": sc["description"],
            "file": fname,
            "requirements": sc["requirements"],
            "decisions": sc["decisions"],
            "counts": {
                "request_observations": len(sc["request_observations"]["rows"]),
                "metric_series": len(sc["metric_series"]),
                "log_lines": len(sc["log_lines"]),
                "trace_spans": len(sc["trace_spans"]),
                "config_revisions": len(sc["config_revisions"]),
            },
        })

    with (FIXTURES_DIR / "index.json").open("w", encoding="utf-8") as fh:
        json.dump({"scenarios": index_entries}, fh, indent=2)

    print(f"Generated {len(scenarios)} compact fixtures in {FIXTURES_DIR}")


if __name__ == "__main__":
    main()

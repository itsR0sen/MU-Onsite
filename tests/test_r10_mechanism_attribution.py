"""
Comprehensive Tests for Part II R10 Failure-Mechanism Attribution Engine:
- Classifies 5xx/429 using response_flags x reporter across all 8 mechanisms:
  POOL_OVERFLOW (HTTP/1.1 & HTTP/2), PENDING_REQUEST_OVERFLOW, RETRY_OVERFLOW,
  TIMEOUT, OUTLIER_EJECTION (full & partial), GENUINE_UPSTREAM_503,
  LOCAL_RATE_LIMITING, and MISSING_TELEMETRY
- Attributes by failure mechanism, NOT nearest timestamp (Scenario J) or name similarity
- Searches & records all 4 change sources (git, gitops, k8s_audit, feature_flag)
- Ranks multiple candidates with object, field, old/new value, event, author, merger,
  bot/service account, authorship flags, and evidence IDs
- Strictly distinguishes fx-rates-service from fx-rates-cache
- Handles sidecar vs ambient waypoint (variants/ambient-waypoint)
- Abstains with specific missing evidence when unsupported (Scenario L, Scenario P, variants/stats-missing)
"""
from __future__ import annotations

import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from chabagan.adapters.http import create_hexagonal_app
from chabagan.adapters.telemetry import (
    FixtureChangeEventAdapter,
    FixtureLogQueryAdapter,
    FixtureMetricsQueryAdapter,
    FixtureTraceQueryAdapter,
)
from chabagan.bootstrap import build_incident_command
from chabagan.domain.attribution_engine import FailureMechanism, attribute_by_mechanism
from chabagan.domain.models import ChangeEventRecord, LogRecord, MetricSeriesRecord, TraceSpanRecord


ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "fixtures"


class TestR10MechanismAttribution(unittest.TestCase):
    def setUp(self) -> None:
        self.fx_m = FixtureMetricsQueryAdapter(FIXTURES)
        self.fx_l = FixtureLogQueryAdapter(FIXTURES)
        self.fx_t = FixtureTraceQueryAdapter(FIXTURES)
        self.fx_c = FixtureChangeEventAdapter(FIXTURES)

    def _run_fixture(self, sid: str, corrected: bool = True):
        return attribute_by_mechanism(
            metrics=self.fx_m.query_metrics(sid, corrected=corrected),
            logs=self.fx_l.query_logs(sid, corrected=corrected),
            spans=self.fx_t.query_traces(sid, corrected=corrected),
            changes=self.fx_c.list_changes(sid, corrected=corrected),
            context=self.fx_c.get_scenario_context(sid, corrected=corrected),
        )

    def test_pool_pending_http2_retry_local_ratelimit_and_outlier_mechanisms(self) -> None:
        # 1. Scenario I: PENDING_REQUEST_OVERFLOW -> http1MaxPendingRequests (beats earlier gitops payments-api sync)
        rep_i = self._run_fixture("I")
        self.assertEqual(rep_i.status, "ATTRIBUTED")
        self.assertEqual(rep_i.sources_searched, ("git", "gitops", "k8s_audit", "feature_flag"))
        self.assertEqual(rep_i.mesh_topology.mesh_mode, "sidecar")
        assert rep_i.selected_candidate is not None
        self.assertEqual(rep_i.selected_candidate.object_name, "ledger-service")
        self.assertEqual(rep_i.selected_candidate.field, "trafficPolicy.connectionPool.http.http1MaxPendingRequests")
        self.assertEqual(rep_i.selected_candidate.previous_value, "1024")
        self.assertEqual(rep_i.selected_candidate.current_value, "10")
        self.assertEqual(rep_i.selected_candidate.authorship.author, "farhana.akter@kolapata.example")

        # 2. Variant HTTP/2: POOL_OVERFLOW via upstream_rq_active_overflow -> http2MaxRequests (NOT maxConnections red herring!)
        rep_h2 = self._run_fixture("variant:http2")
        self.assertEqual(rep_h2.status, "ATTRIBUTED")
        self.assertEqual(rep_h2.classification.primary_mechanism, FailureMechanism.POOL_OVERFLOW)
        self.assertEqual(rep_h2.classification.protocol, "HTTP/2")
        assert rep_h2.selected_candidate is not None
        self.assertEqual(rep_h2.selected_candidate.field, "trafficPolicy.connectionPool.http.http2MaxRequests")
        self.assertEqual(rep_h2.selected_candidate.previous_value, "1000")
        self.assertEqual(rep_h2.selected_candidate.current_value, "50")
        ruled_pairs = {(c.object_name, c.field): c.mechanism_match for c in rep_h2.ruled_out_candidates}
        self.assertEqual(
            ruled_pairs.get(("ledger-service", "trafficPolicy.connectionPool.tcp.maxConnections")),
            "CONTRADICTED",
        )

        # 3. Scenario C: LOCAL_RATE_LIMITING (429 + RL) -> EnvoyFilter/gateway-local-ratelimit
        rep_c = self._run_fixture("C", corrected=True)
        self.assertEqual(rep_c.status, "ATTRIBUTED")
        self.assertEqual(rep_c.classification.primary_mechanism, FailureMechanism.LOCAL_RATE_LIMITING)
        assert rep_c.selected_candidate is not None
        self.assertEqual(rep_c.selected_candidate.object_kind, "EnvoyFilter")
        self.assertEqual(rep_c.selected_candidate.object_name, "gateway-local-ratelimit")
        self.assertEqual(rep_c.selected_candidate.field, "token_bucket.tokens_per_fill")

        # 4. Scenario D: RETRY_OVERFLOW (URX + retry_limit_exceeded) -> VirtualService/payments-to-ledger
        rep_d = self._run_fixture("D", corrected=True)
        self.assertEqual(rep_d.status, "ATTRIBUTED")
        self.assertEqual(rep_d.classification.primary_mechanism, FailureMechanism.RETRY_OVERFLOW)
        assert rep_d.selected_candidate is not None
        self.assertEqual(rep_d.selected_candidate.object_kind, "VirtualService")
        self.assertEqual(rep_d.selected_candidate.field, "http[0].retries.attempts")

        # 5. Variant outlier-full: OUTLIER_EJECTION (UH + 8 active ejections) -> maxEjectionPercent 50->100
        rep_of = self._run_fixture("variant:outlier-full")
        self.assertEqual(rep_of.status, "ATTRIBUTED")
        self.assertEqual(rep_of.classification.primary_mechanism, FailureMechanism.OUTLIER_EJECTION)
        self.assertIn("UH", rep_of.classification.response_flags_seen)
        assert rep_of.selected_candidate is not None
        self.assertEqual(rep_of.selected_candidate.field, "trafficPolicy.outlierDetection.maxEjectionPercent")

        # 6. Variant outlier-partial: OUTLIER_EJECTION (no 503s, 3 active ejections) -> consecutive5xxErrors 5->1
        rep_op = self._run_fixture("variant:outlier-partial")
        self.assertEqual(rep_op.status, "ATTRIBUTED")
        self.assertEqual(rep_op.classification.primary_mechanism, FailureMechanism.OUTLIER_EJECTION)
        assert rep_op.selected_candidate is not None
        self.assertEqual(rep_op.selected_candidate.field, "trafficPolicy.outlierDetection.consecutive5xxErrors")

    def test_timeout_mechanism_and_non_git_scenario_k_multi_candidate_ranking(self) -> None:
        # 7. TIMEOUT mechanism (UT + 504, ignoring a newer unrelated change!)
        rep_ut = attribute_by_mechanism(
            metrics=[
                MetricSeriesRecord(
                    id="MET-UT1",
                    name="istio_requests_total",
                    labels={"reporter": "source", "source_workload": "payments-api", "destination_service": "ledger-service", "response_code": "504", "response_flags": "UT"},
                    window_start="2026-12-03T02:00:00Z",
                    window_end="2026-12-03T02:05:00Z",
                    value=450.0,
                )
            ],
            logs=[LogRecord("LOG-UT1", "2026-12-03T02:02:00Z", "payments-api", "WARN", "upstream request timeout", attributes={"response_flags": "UT", "reporter": "source"})],
            spans=[],
            changes=[
                ChangeEventRecord(
                    id="CHG-OLD-TIMEOUT",
                    source="git",
                    committed_at="2026-12-03T01:00:00+06:00",
                    object_kind="VirtualService",
                    object_name="payments-to-ledger",
                    field="http[0].timeout",
                    previous_value="5s",
                    current_value="200ms",
                    author="farhana.akter@kolapata.example",
                    message="tighten ledger timeout",
                    merged_by="tanvir.ahmed@kolapata.example",
                    commit_sha="ab12cd3",
                ),
                ChangeEventRecord(
                    id="CHG-NEWEST-DECOY",
                    source="git",
                    committed_at="2026-12-03T02:04:00+06:00",  # Much newer timestamp!
                    object_kind="Deployment",
                    object_name="notification-service",
                    field="spec.template.metadata.annotations.version",
                    previous_value="v1",
                    current_value="v2",
                    author="ci-bot@kolapata.example",
                    message="bump notification-service",
                    commit_sha="ff99ee0",
                ),
            ],
        )
        self.assertEqual(rep_ut.status, "ATTRIBUTED")
        self.assertEqual(rep_ut.classification.primary_mechanism, FailureMechanism.TIMEOUT)
        assert rep_ut.selected_candidate is not None
        self.assertEqual(rep_ut.selected_candidate.change_event_id, "CHG-OLD-TIMEOUT")
        self.assertEqual(rep_ut.selected_candidate.authorship.author, "farhana.akter@kolapata.example")
        self.assertEqual(rep_ut.selected_candidate.authorship.merger, "tanvir.ahmed@kolapata.example")

        # 8. Scenario K: GENUINE_UPSTREAM_503 (response_flags="-", reporter=destination) -> non-Git k8s_audit & feature_flag!
        rep_k = self._run_fixture("K")
        self.assertEqual(rep_k.status, "ATTRIBUTED")
        self.assertEqual(rep_k.classification.primary_mechanism, FailureMechanism.GENUINE_UPSTREAM_503)
        self.assertGreaterEqual(len(rep_k.ranked_candidates), 2)
        ranked_sources = [c.change_source for c in rep_k.ranked_candidates]
        self.assertIn("k8s_audit", ranked_sources)
        self.assertIn("feature_flag", ranked_sources)
        k8s_cand = next(c for c in rep_k.ranked_candidates if c.change_source == "k8s_audit")
        ff_cand = next(c for c in rep_k.ranked_candidates if c.change_source == "feature_flag")
        self.assertEqual(k8s_cand.authorship.author, "sabbir.r@kolapata.example")
        self.assertEqual(ff_cand.authorship.bot_or_service_account, "ops-console")

    def test_authorship_ambiguity_ambient_waypoint_and_fx_rates_entity_distinction(self) -> None:
        # 1. Variant authorship-ambiguity: kubectl edit (k8s_audit) beats unsigned & squash-merge Git commits!
        rep_auth = self._run_fixture("variant:authorship-ambiguity")
        self.assertEqual(rep_auth.status, "ATTRIBUTED")
        assert rep_auth.selected_candidate is not None
        self.assertEqual(rep_auth.selected_candidate.change_source, "k8s_audit")
        self.assertEqual(rep_auth.selected_candidate.object_name, "ledger-service")
        self.assertEqual(rep_auth.selected_candidate.field, "trafficPolicy.connectionPool.tcp.maxConnections")
        self.assertEqual(rep_auth.selected_candidate.previous_value, "200")
        self.assertEqual(rep_auth.selected_candidate.current_value, "20")
        self.assertEqual(rep_auth.selected_candidate.authorship.author, "nadia.islam@kolapata.example")
        self.assertIn("kubectl_direct_edit_no_git_commit", rep_auth.selected_candidate.authorship.authorship_flags)
        # Verify squash merge author != merger and unsigned commit flagged on ruled-out candidates
        flags_all = {f for c in rep_auth.ruled_out_candidates for f in c.authorship.authorship_flags}
        self.assertIn("squash_merge", flags_all)
        self.assertIn("author_differs_from_merger", flags_all)
        self.assertIn("unsigned_commit", flags_all)

        # 2. Variant ambient-waypoint: ambient mode shared destination waypoint with multiple callers!
        rep_amb = self._run_fixture("variant:ambient-waypoint")
        self.assertEqual(rep_amb.status, "ATTRIBUTED")
        self.assertEqual(rep_amb.mesh_topology.mesh_mode, "ambient")
        self.assertEqual(rep_amb.mesh_topology.enforcement_point, "shared_destination_waypoint")
        self.assertEqual(rep_amb.mesh_topology.shared_waypoint_workload, "ledger-service-waypoint")
        self.assertIn("payments-api", rep_amb.mesh_topology.affected_callers)
        self.assertIn("fx-cache-warmer", rep_amb.mesh_topology.affected_callers)
        assert rep_amb.selected_candidate is not None
        self.assertEqual(rep_amb.selected_candidate.authorship.author, "rakib.hasan@kolapata.example")

        # 3. Exact entity distinction: fx-rates-service MUST NEVER match fx-rates-cache!
        rep_fx_mismatch = attribute_by_mechanism(
            metrics=[
                MetricSeriesRecord(
                    id="MET-FX1",
                    name="istio_requests_total",
                    labels={"reporter": "source", "source_workload": "payments-api", "destination_service": "fx-rates-service", "response_code": "503", "response_flags": "UO"},
                    window_start="2026-12-03T02:00:00Z",
                    window_end="2026-12-03T02:05:00Z",
                    value=300.0,
                ),
                MetricSeriesRecord(
                    id="MET-FX2",
                    name="envoy_cluster_upstream_cx_overflow",
                    labels={"cluster": "outbound|8080||fx-rates-service.payments.svc.cluster.local", "workload": "payments-api"},
                    window_start="2026-12-03T02:00:00Z",
                    window_end="2026-12-03T02:05:00Z",
                    value=300.0,
                ),
            ],
            logs=[LogRecord("LOG-FX1", "2026-12-03T02:02:00Z", "payments-api", "WARN", "overflow", attributes={"response_flags": "UO"})],
            spans=[],
            changes=[
                ChangeEventRecord(
                    id="CHG-FX-CACHE",
                    source="git",
                    committed_at="2026-12-03T02:04:00+06:00",
                    object_kind="DestinationRule",
                    object_name="fx-rates-cache",
                    field="trafficPolicy.connectionPool.tcp.maxConnections",
                    previous_value="200",
                    current_value="5",
                    author="dev@kolapata.example",
                    message="tighten fx-rates-cache pool",
                )
            ],
        )
        self.assertTrue(rep_fx_mismatch.abstained)
        self.assertEqual(len(rep_fx_mismatch.ranked_candidates), 0)
        self.assertEqual(rep_fx_mismatch.ruled_out_candidates[0].object_name, "fx-rates-cache")
        self.assertIn("Entity mismatch".lower(), rep_fx_mismatch.ruled_out_candidates[0].rationale.lower())

    def test_abstention_with_specific_missing_evidence_and_http_api(self) -> None:
        # 1. Scenario L: genuine upstream 503 (DB pool exhausted) -> abstains from blaming unrelated mesh changes
        rep_l = self._run_fixture("L")
        self.assertEqual(rep_l.status, "ABSTAINED")
        self.assertEqual(rep_l.classification.primary_mechanism, FailureMechanism.GENUINE_UPSTREAM_503)
        self.assertGreater(len(rep_l.missing_evidence), 0)
        self.assertTrue(any("non-mesh" in m or "database" in m for m in rep_l.missing_evidence))

        # 2. Scenario P: blind spot + force-push -> abstains naming missing traces, logs, and Git history
        rep_p = self._run_fixture("P")
        self.assertEqual(rep_p.status, "ABSTAINED")
        self.assertIn(FailureMechanism.MISSING_TELEMETRY, rep_p.classification.secondary_mechanisms)
        joined_p = " ".join(rep_p.missing_evidence).lower()
        self.assertIn("trace spans", joined_p)
        self.assertIn("log lines", joined_p)
        self.assertIn("force-push", joined_p)

        # 3. Variant stats-missing: abstains naming absent envoy_cluster_upstream_rq_pending_overflow
        rep_sm = self._run_fixture("variant:stats-missing")
        self.assertEqual(rep_sm.status, "ABSTAINED")
        self.assertTrue(any("envoy_cluster_upstream_rq_pending_overflow" in m for m in rep_sm.missing_evidence))

        # 4. Scenario J: delayed effect -> does NOT blame nearest-timestamp notification-service bump!
        rep_j = self._run_fixture("J")
        self.assertTrue(rep_j.abstained)
        self.assertTrue(any(c.object_name == "notification-service" for c in rep_j.ruled_out_candidates))
        self.assertFalse(any(c.object_name == "notification-service" for c in rep_j.ranked_candidates))

        # 5. HTTP API GET /incidents/{id}/attribution
        cmd = build_incident_command(root_dir=ROOT)
        client = TestClient(create_hexagonal_app(command=cmd))
        inc_id = client.post("/scenarios/replay", json={"scenario_id": "I", "actor": "sre-demo@kolapata.example"}).json()["id"]
        r = client.get(f"/incidents/{inc_id}/attribution")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["status"], "ATTRIBUTED")
        self.assertEqual(body["selected_candidate"]["field"], "trafficPolicy.connectionPool.http.http1MaxPendingRequests")
        self.assertEqual(body["sources_searched"], ["git", "gitops", "k8s_audit", "feature_flag"])


if __name__ == "__main__":
    unittest.main()

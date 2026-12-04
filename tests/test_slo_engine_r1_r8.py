"""Comprehensive tests for Pure-Domain R1/R8 SLO Engine across Part I, Corrected, and 72h Part II fixtures."""
from __future__ import annotations

import json
import sys
import unittest
from dataclasses import replace
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURES_DIR = ROOT / "fixtures"
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from chabagan.adapters.telemetry import FixtureMetricsQueryAdapter
from chabagan.domain.models import MetricSeriesRecord
from chabagan.domain.slo_engine import (
    ExclusionSpec,
    SLOEngineConfig,
    build_stored_request_summary,
    counter_per_minute_deltas,
    evaluate_r1_from_stored_summary,
    evaluate_r8_72h_counters,
    export_openslo_yaml,
    export_prometheus_rules_yaml,
)


def _load_72h_counters(path: Path) -> list[MetricSeriesRecord]:
    data = json.loads(path.read_text(encoding="utf-8"))
    win = data["window"]
    return [
        MetricSeriesRecord(
            id=c.get("id", f"CNT-{i:03d}"),
            name=c["name"],
            labels=dict(c.get("labels", {})),
            window_start=win["start"],
            window_end=win["end"],
            value=next((float(v) for v in reversed(c["values"]) if v is not None), 0.0),
            series_type=c.get("type", "counter"),
            points=c["values"],
        )
        for i, c in enumerate(data["counters"], start=1)
    ]


class TestPureDomainR1R8SLOEngine(unittest.TestCase):
    def setUp(self) -> None:
        cfg_dict = json.loads((ROOT / "config" / "platform_config.json").read_text(encoding="utf-8"))
        self.base_cfg = SLOEngineConfig.from_dict(cfg_dict, service_id="payments-api")
        self.metrics_adapter = FixtureMetricsQueryAdapter(FIXTURES_DIR)

    def test_r1_scenario_b_corrected_counterfactuals_canary_transparency_and_recompute(self) -> None:
        # Load stored observations ONCE (no re-ingestion later!)
        raw_obs = self.metrics_adapter.query_request_observations("B", corrected=True)
        stored_summary = build_stored_request_summary(raw_obs)

        res = evaluate_r1_from_stored_summary(stored_summary, self.base_cfg, reading_mode="corrected")
        # Corrected Scenario B: 4,242 canary excluded -> 18 / 25,758 = 0.07% (0.7x burn, inside 99.9%)
        self.assertEqual(res["edge_indicator"]["failed_requests"], 18)
        self.assertEqual(res["edge_indicator"]["total_requests"], 25758)
        self.assertAlmostEqual(res["edge_indicator"]["error_rate"], 0.000699, places=4)
        self.assertAlmostEqual(res["burn_rate"]["short_window_rate"], 0.7, places=1)
        self.assertFalse(res["burn_rate"]["is_burning_page_threshold"])

        # Counterfactual without canary exclusion = 14.2%
        canary_ex = next(e for e in res["exclusions_applied"] if e["rule_id"] == "canary-route")
        self.assertEqual(canary_ex["removed_requests"], 4242)
        self.assertAlmostEqual(canary_ex["counterfactual_error_rate_without_rule"], 0.142, places=3)

        # Part II Section 17 #9: Canary health explicitly reported (NEVER silently erased!)
        self.assertEqual(res["canary_health"]["canary_failures"], 4242)
        self.assertEqual(res["canary_health"]["canary_failure_rate"], 1.0)
        self.assertIsNotNone(res["canary_health"]["warning"])
        self.assertAlmostEqual(res["part1_comparison"]["part2_total_user_facing_error_rate_incl_canary_and_shed"], 0.142, places=3)

        # Config change -> recompute directly on SAME stored_summary (no re-ingestion!)
        # Disable canary exclusion + relax objective to 0.99 -> error rate jumps to 14.2% (14.2x on 99%)
        cfg_no_canary = replace(
            self.base_cfg,
            objective=0.99,
            exclusions=(
                ExclusionSpec("canary-route", "Canary", False),
                ExclusionSpec("mesh-local-rate-limit", "Rate limit", True),
                ExclusionSpec("retried-attempt", "Retries", True),
            ),
        )
        res_recomputed = evaluate_r1_from_stored_summary(stored_summary, cfg_no_canary, reading_mode="corrected")
        self.assertAlmostEqual(res_recomputed["edge_indicator"]["error_rate"], 0.142, places=3)
        self.assertAlmostEqual(res_recomputed["burn_rate"]["short_window_rate"], 14.2, places=1)

        # Switch budgeting method to timeslices without re-ingestion
        cfg_ts = replace(self.base_cfg, budgeting_method="timeslices")
        res_ts = evaluate_r1_from_stored_summary(stored_summary, cfg_ts, reading_mode="corrected")
        self.assertEqual(res_ts["budgeting"]["method"], "timeslices")

    def test_r1_scenario_c_explicit_shed_rate_and_counterfactual(self) -> None:
        raw_obs = self.metrics_adapter.query_request_observations("C", corrected=True)
        stored_summary = build_stored_request_summary(raw_obs)

        res = evaluate_r1_from_stored_summary(stored_summary, self.base_cfg, reading_mode="corrected")
        mesh_ex = next(e for e in res["exclusions_applied"] if e["rule_id"] == "mesh-local-rate-limit")
        self.assertEqual(mesh_ex["removed_requests"], 9000)
        self.assertAlmostEqual(res["edge_indicator"]["error_rate"], 0.005, places=3)
        self.assertAlmostEqual(mesh_ex["counterfactual_error_rate_without_rule"], 0.3035, places=3)
        # Explicit shed rate (30%) reported per Section 17 #9
        self.assertAlmostEqual(res["local_rate_limit_shedding"]["shed_rate"], 0.30, places=2)
        self.assertIsNotNone(res["local_rate_limit_shedding"]["warning"])

    def test_r8_72h_scenario_i_resets_gap_merchant_m1007_and_low_traffic_guard(self) -> None:
        counters = _load_72h_counters(FIXTURES_DIR / "advanced" / "scenario-I.json")
        res = evaluate_r8_72h_counters(counters, self.base_cfg)

        # Scrape gap -> no_data_alert fires at indices [3920, 3921]
        self.assertTrue(res["no_data_alert"]["firing"])
        self.assertEqual(res["no_data_alert"]["gap_indices"], [3920, 3921])

        # Pod counter reset detected
        self.assertTrue(any(r["labels"].get("pod") == "payments-api-7d9f8c6b5-x4k2p" and r["resets"] == 1 for r in res["counter_resets"]))

        # Per-merchant SLI: M-1007 failing 100% over last 2h inside healthy aggregate
        m1007 = next(m for m in res["per_merchant_slis"] if m["merchant"] == "M-1007")
        self.assertEqual(m1007["sli"], 0.0)
        self.assertEqual(m1007["error_rate"], 1.0)
        self.assertTrue(m1007["firing"])

        # Low-traffic guard: /v1/payments/payout single failure suppressed!
        payout = next(r for r in res["route_indicators"] if r["route"] == "/v1/payments/payout")
        self.assertTrue(payout["low_traffic_guarded"])
        self.assertTrue(payout["suppressed_by_low_traffic_guard"])
        self.assertFalse(payout["firing"])

        # All 4 burn-rate tiers evaluated on real 72h windows; Tier 1 fires on Scenario I
        self.assertEqual(len(res["burn_rate_tiers"]), 4)
        self.assertTrue(res["availability_sli"]["firing"])

        # Recompute on SAME counters with timeslices budgeting & relaxed objective (no re-ingestion!)
        res_ts = evaluate_r8_72h_counters(counters, replace(self.base_cfg, budgeting_method="timeslices", objective=0.90))
        self.assertEqual(res_ts["budgeting_method"], "timeslices")
        self.assertEqual(res_ts["objective"], 0.90)

    def test_r8_scenario_n_gray_failure_latency_fires_availability_does_not(self) -> None:
        counters = _load_72h_counters(FIXTURES_DIR / "advanced" / "scenario-N.json")
        res = evaluate_r8_72h_counters(counters, self.base_cfg)

        # Availability SLI does NOT fire, Latency SLI DOES fire!
        self.assertFalse(res["availability_sli"]["firing"])
        lat = res["latency_indicators"][0]
        self.assertTrue(lat["firing"])
        self.assertLess(lat["sli"], self.base_cfg.latency_slo.objective)

    def test_r8_variant_latency_queueing_detected_before_first_503(self) -> None:
        counters = _load_72h_counters(FIXTURES_DIR / "advanced" / "variants" / "latency-queueing.json")
        res = evaluate_r8_72h_counters(counters, self.base_cfg)

        lat = res["latency_indicators"][0]
        self.assertTrue(lat["firing"])
        self.assertTrue(lat["queueing_detected_before_first_503"])
        self.assertGreaterEqual(lat["queueing_lead_minutes"], 5)

    def test_counter_reset_helper_and_openslo_prometheus_exports(self) -> None:
        deltas, resets, gaps = counter_per_minute_deltas([100.0, 150.0, None, 180.0, 20.0, 50.0])
        self.assertEqual(resets, 1)
        self.assertEqual(gaps, [2])
        self.assertEqual(deltas, [0.0, 50.0, None, 30.0, 20.0, 30.0])

        openslo = export_openslo_yaml(self.base_cfg)
        self.assertIn("apiVersion: openslo/v1", openslo)
        self.assertIn("target: 0.999", openslo)

        prom = export_prometheus_rules_yaml(self.base_cfg)
        self.assertIn("payments-api_SLOBurnTier1", prom)
        self.assertIn("payments-api_TelemetryScrapeGap", prom)


if __name__ == "__main__":
    unittest.main()

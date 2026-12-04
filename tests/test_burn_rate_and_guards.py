"""Unit tests for all 4 ANDed burn-rate tiers, Scenario A clean-prior-55m 11.8x burn, resets, gaps, no-data, traffic tiers, and low-traffic guard."""
from __future__ import annotations

import json
import sys
import unittest
from dataclasses import replace
from pathlib import Path
from typing import List, Optional

ROOT = Path(__file__).resolve().parent.parent
FIXTURES_DIR = ROOT / "fixtures"
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from chabagan.adapters.telemetry import FixtureMetricsQueryAdapter
from chabagan.domain.models import MetricSeriesRecord
from chabagan.domain.slo_engine import (
    SLOEngineConfig,
    build_stored_request_summary,
    evaluate_r1_from_stored_summary,
    evaluate_r8_72h_counters,
)


def _make_72h_pair(good_per_min: List[Optional[float]], bad_per_min: List[Optional[float]], reset_at: Optional[int] = None) -> List[MetricSeriesRecord]:
    """Build cumulative 72h counter series from per-minute deltas, optionally injecting a counter reset."""
    g_cum: List[Optional[float]] = []
    b_cum: List[Optional[float]] = []
    g_acc = 0.0
    b_acc = 0.0
    for i, (g, b) in enumerate(zip(good_per_min, bad_per_min)):
        if reset_at is not None and i == reset_at:
            g_acc = 0.0
            b_acc = 0.0
        if g is None:
            g_cum.append(None)
        else:
            g_acc += g
            g_cum.append(g_acc)
        if b is None:
            b_cum.append(None)
        else:
            b_acc += b
            b_cum.append(b_acc)
    return [
        MetricSeriesRecord(
            id="C-GOOD",
            name="istio_requests_total",
            labels={"reporter": "destination", "destination_service": "payments-api", "response_code": "200", "response_flags": "-"},
            window_start="2026-11-30T02:05:00+06:00",
            window_end="2026-12-03T02:05:00+06:00",
            value=g_acc,
            points=g_cum,
        ),
        MetricSeriesRecord(
            id="C-BAD",
            name="istio_requests_total",
            labels={"reporter": "source", "source_workload": "payments-api", "destination_service": "ledger-service", "response_code": "503", "response_flags": "UO"},
            window_start="2026-11-30T02:05:00+06:00",
            window_end="2026-12-03T02:05:00+06:00",
            value=b_acc,
            points=b_cum,
        ),
    ]


class TestBurnRateTiersAndGuards(unittest.TestCase):
    def setUp(self) -> None:
        cfg_dict = json.loads((ROOT / "config" / "platform_config.json").read_text(encoding="utf-8"))
        self.cfg = SLOEngineConfig.from_dict(cfg_dict, service_id="payments-api")
        self.metrics_adapter = FixtureMetricsQueryAdapter(FIXTURES_DIR)

    def test_scenario_a_clean_prior_55m_shows_11_8x_separately_from_142x_short_window(self) -> None:
        raw = self.metrics_adapter.query_request_observations("A", corrected=True)
        summary = build_stored_request_summary(raw, observed_window_minutes=5)

        # Default mode: clean_prior (Section 17 #5)
        res = evaluate_r1_from_stored_summary(summary, self.cfg, reading_mode="corrected")
        br = res["burn_rate"]
        t1 = br["tiers"][0]

        self.assertEqual(br["short_window_rate"], 142.0)
        self.assertAlmostEqual(br["clean_prior_55m_1h_rate"], 11.83, places=1)
        self.assertAlmostEqual(t1["long_burn_rate"], 11.83, places=1)
        self.assertEqual(t1["short_burn_rate"], 142.0)
        self.assertTrue(t1["short_window_firing"])
        self.assertFalse(t1["long_window_firing"])  # 11.83x < 14.4x!
        self.assertFalse(t1["firing"])              # Long AND Short required!
        self.assertTrue(t1["long_window_inferred"])
        self.assertIn("clean_prior_55m", t1["long_window_assumption"])

        # Explicit steady_rate comparison mode (labeled!) -> Tier 1 fires
        res_steady = evaluate_r1_from_stored_summary(
            summary,
            replace(self.cfg, short_fixture_long_window_assumption="steady_rate"),
            reading_mode="part1",
        )
        t1_s = res_steady["burn_rate"]["tiers"][0]
        self.assertEqual(t1_s["long_burn_rate"], 142.0)
        self.assertTrue(t1_s["firing"])
        self.assertTrue(t1_s["long_window_inferred"])
        self.assertIn("steady_rate_extrapolation", t1_s["long_window_assumption"])

        # Strict unavailable mode -> never infers unavailable long window
        res_unavail = evaluate_r1_from_stored_summary(
            summary,
            replace(self.cfg, short_fixture_long_window_assumption="unavailable"),
            reading_mode="corrected",
        )
        t1_u = res_unavail["burn_rate"]["tiers"][0]
        self.assertIsNone(t1_u["long_burn_rate"])
        self.assertFalse(t1_u["firing"])
        self.assertIn("unavailable_window", t1_u["long_window_assumption"])

    def test_all_four_tiers_strictly_anded_long_and_short_windows(self) -> None:
        n = 4320  # 72h

        # Case 1: Long 1h burned hard (minutes 4260..4314 = 5% error -> ~45x on 1h),
        #         but last 5m recovered (0% error) -> short window resets Tier 1 to NOT firing!
        good = [1000.0] * n
        bad = [0.0] * n
        for i in range(4260, 4315):
            good[i] = 950.0
            bad[i] = 50.0
        res_reset = evaluate_r8_72h_counters(_make_72h_pair(good, bad), self.cfg)
        t1 = res_reset["burn_rate_tiers"][0]
        self.assertTrue(t1["long_window_firing"])
        self.assertFalse(t1["short_window_firing"])
        self.assertFalse(t1["firing"])  # ANDed -> fast reset works!

        # Case 2: Tier 2 (6h / 30m @ 6x) fires while Tier 1 (14.4x) does not (0.7% error = 7x across last 6h)
        good2 = [1000.0] * n
        bad2 = [0.0] * n
        for i in range(n - 360, n):
            good2[i] = 993.0
            bad2[i] = 7.0
        res_t2 = evaluate_r8_72h_counters(_make_72h_pair(good2, bad2), self.cfg)
        self.assertFalse(res_t2["burn_rate_tiers"][0]["firing"])  # 7x < 14.4x
        self.assertTrue(res_t2["burn_rate_tiers"][1]["firing"])   # 7x >= 6.0x (6h & 30m)
        self.assertEqual(res_t2["highest_firing_tier"]["tier"], 2)

        # Case 3: Tier 3 (1d / 2h @ 3x) fires (0.4% error = 4x across last 24h)
        good3 = [1000.0] * n
        bad3 = [0.0] * n
        for i in range(n - 1440, n):
            good3[i] = 996.0
            bad3[i] = 4.0
        res_t3 = evaluate_r8_72h_counters(_make_72h_pair(good3, bad3), self.cfg)
        self.assertFalse(res_t3["burn_rate_tiers"][1]["firing"])  # 4x < 6.0x
        self.assertTrue(res_t3["burn_rate_tiers"][2]["firing"])   # 4x >= 3.0x (1d & 2h)
        self.assertEqual(res_t3["highest_firing_tier"]["tier"], 3)

        # Case 4: Tier 4 (3d / 6h @ 1x) fires (0.15% error = 1.5x across all 72h)
        good4 = [998.5] * n
        bad4 = [1.5] * n
        res_t4 = evaluate_r8_72h_counters(_make_72h_pair(good4, bad4), self.cfg)
        self.assertFalse(res_t4["burn_rate_tiers"][2]["firing"])  # 1.5x < 3.0x
        self.assertTrue(res_t4["burn_rate_tiers"][3]["firing"])   # 1.5x >= 1.0x (3d & 6h)
        self.assertEqual(res_t4["highest_firing_tier"]["tier"], 4)

    def test_counter_reset_scrape_gap_no_data_and_low_traffic_guard(self) -> None:
        n = 4320
        # Counter reset inside last 1h at index 4290 + 2-minute scrape gap at 4300..4301, 2% error (20x burn)
        good = [980.0] * n
        bad = [20.0] * n
        good[4300] = good[4301] = None
        bad[4300] = bad[4301] = None
        res = evaluate_r8_72h_counters(_make_72h_pair(good, bad, reset_at=4290), self.cfg)
        self.assertTrue(res["no_data_alert"]["firing"])
        self.assertEqual(res["no_data_alert"]["gap_indices"], [4300, 4301])
        self.assertGreaterEqual(len(res["counter_resets"]), 1)
        self.assertTrue(res["burn_rate_tiers"][0]["firing"])
        self.assertAlmostEqual(res["burn_rate_tiers"][0]["long_burn_rate"], 20.0, delta=0.5)
        self.assertEqual(res["burn_rate_tiers"][0]["long_window_gap_minutes"], 2)

        # Completely empty last 5m -> no-data alert fires and Tier 1 does NOT treat empty as 0% or fire
        good_empty = [1000.0] * n
        bad_empty = [0.0] * n
        for i in range(n - 5, n):
            good_empty[i] = None
            bad_empty[i] = None
        res_empty = evaluate_r8_72h_counters(_make_72h_pair(good_empty, bad_empty), self.cfg)
        self.assertTrue(res_empty["no_data_alert"]["firing"])
        self.assertTrue(res_empty["no_data_alert"]["window_completely_empty"])
        self.assertIsNone(res_empty["burn_rate_tiers"][0]["short_burn_rate"])
        self.assertFalse(res_empty["burn_rate_tiers"][0]["firing"])

        # Low-traffic tier (< 100 req/h) with 20% error (200x burn) -> guarded, NO false page!
        good_low = [0.8] * n
        bad_low = [0.2] * n  # 60 req/h total (< 100 low-traffic threshold!)
        res_low = evaluate_r8_72h_counters(_make_72h_pair(good_low, bad_low), self.cfg)
        self.assertEqual(res_low["traffic_tier"], "LOW")
        self.assertTrue(res_low["low_traffic_guarded"])
        self.assertFalse(res_low["burn_rate_tiers"][0]["firing"])
        self.assertTrue(res_low["burn_rate_tiers"][0]["suppressed_by_low_traffic_guard"])


if __name__ == "__main__":
    unittest.main()

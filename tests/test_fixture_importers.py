"""Tests for Part I (A-H), Corrected (A-H), Advanced (I-Q), and Agentic (R) fixture importers & persisted adapters."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURES_DIR = ROOT / "fixtures"
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from chabagan.adapters.importers import (
    FixtureImporter,
    FixtureValidationError,
    reconstruct_compact_requests,
)
from chabagan.adapters.observation_store import ImmutableEvidenceError, SqliteObservationStore
from chabagan.adapters.persisted_fixtures import (
    PersistedFaultReasoningAdapter,
    PersistedFixtureChangeEventAdapter,
    PersistedFixtureLogAdapter,
    PersistedFixtureMetricsAdapter,
    PersistedFixtureTraceAdapter,
)
from chabagan.domain.ports import ChangeEvent, LogQuery, MetricsQuery, Reasoning, TraceQuery


class TestFixtureImportersAndAdapters(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name)
        self.store = SqliteObservationStore(self.tmp_dir / "obs.db")
        self.importer = FixtureImporter(self.store)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_compact_part1_reconstruction_ids_and_utc_preserving_original_timestamp(self) -> None:
        # Import Scenario A (30,000 compact request rows + 8 metrics + 3 logs + 5 spans + 2 revisions = 30,018)
        res1 = self.importer.import_compact_part1(FIXTURES_DIR / "scenario-A.compact.json", corrected=False)
        self.assertTrue(res1.source_newly_created)
        self.assertEqual(res1.counts_by_kind["request_observation"], 30000)
        self.assertEqual(res1.counts_by_kind["metric_series"], 8)
        self.assertEqual(res1.counts_by_kind["log_line"], 3)
        self.assertEqual(res1.counts_by_kind["trace_span"], 5)
        self.assertEqual(res1.counts_by_kind["change_event"], 2)
        self.assertEqual(res1.inserted_observations, 30018)
        self.assertEqual(res1.skipped_duplicates, 0)
        self.assertEqual(res1.unknown_identifiers, ())
        self.assertFalse(res1.requires_manual_review)

        # Verify derived REQ-00001 ID and original +06:00 timestamp preserved alongside UTC!
        first_req = self.store.query_observations("part1:A", "request_observation", limit=1)[0]
        self.assertEqual(first_req["record_id"], "REQ-00001")
        self.assertEqual(first_req["original_timestamp"], "2026-12-03T02:00:00+06:00")
        self.assertEqual(first_req["timestamp_utc"], "2026-12-02T20:00:00+00:00")
        self.assertEqual(first_req["payload"]["original_timestamp"], "2026-12-03T02:00:00+06:00")
        self.assertEqual(first_req["payload"]["timestamp_utc"], "2026-12-02T20:00:00+00:00")

        # Repeatable import -> ZERO duplicates!
        res2 = self.importer.import_compact_part1(FIXTURES_DIR / "scenario-A.compact.json", corrected=False)
        self.assertFalse(res2.source_newly_created)
        self.assertEqual(res2.inserted_observations, 0)
        self.assertEqual(res2.skipped_duplicates, 30018)
        self.assertEqual(self.store.count_observations("part1:A"), 30018)

    def test_corrected_advanced_and_agentic_scenario_r_importers_and_persisted_ports(self) -> None:
        # 1. Corrected Scenario B (4,242 canary, 18 stable)
        res_b = self.importer.import_compact_part1(FIXTURES_DIR / "corrected" / "scenario-B.compact.json", corrected=True)
        self.assertEqual(res_b.source_key, "corrected:B")
        self.assertEqual(res_b.counts_by_kind["request_observation"], 30000)

        # 2. Advanced Part II Scenario I & Scenario Q (prompt injection preserved verbatim as immutable raw data)
        res_i = self.importer.import_advanced_part2(FIXTURES_DIR / "advanced" / "scenario-I.json")
        self.assertEqual(res_i.source_key, "advanced:I")
        self.assertEqual(res_i.counts_by_kind["counter_series"], 20)
        self.assertGreater(res_i.counts_by_kind["trace_span"], 0)
        self.assertGreater(res_i.counts_by_kind["change_event"], 0)

        res_q = self.importer.import_advanced_part2(FIXTURES_DIR / "advanced" / "scenario-Q.json")
        self.assertEqual(res_q.source_key, "advanced:Q")
        # Repeat import of Scenario Q -> 0 duplicates
        res_q2 = self.importer.import_advanced_part2(FIXTURES_DIR / "advanced" / "scenario-Q.json")
        self.assertEqual(res_q2.inserted_observations, 0)
        self.assertEqual(res_q2.skipped_duplicates, res_q.inserted_observations)

        # 3. Agentic Scenario R
        res_r = self.importer.import_agentic_scenario_r(FIXTURES_DIR / "agentic" / "llm-faults.json")
        self.assertEqual(res_r.source_key, "agentic:R")
        self.assertEqual(res_r.counts_by_kind["agentic_fault"], 9)
        res_r2 = self.importer.import_agentic_scenario_r(FIXTURES_DIR / "agentic" / "llm-faults.json")
        self.assertEqual(res_r2.inserted_observations, 0)
        self.assertEqual(res_r2.skipped_duplicates, 9)

        # 4. Verify persisted adapters implement Hexagonal ports cleanly
        m_adp = PersistedFixtureMetricsAdapter(self.store)
        l_adp = PersistedFixtureLogAdapter(self.store)
        t_adp = PersistedFixtureTraceAdapter(self.store)
        c_adp = PersistedFixtureChangeEventAdapter(self.store)
        f_adp = PersistedFaultReasoningAdapter(self.store)

        self.assertIsInstance(m_adp, MetricsQuery)
        self.assertIsInstance(l_adp, LogQuery)
        self.assertIsInstance(t_adp, TraceQuery)
        self.assertIsInstance(c_adp, ChangeEvent)
        self.assertIsInstance(f_adp, Reasoning)

        self.assertEqual(len(m_adp.query_metrics("I", corrected=True)), 20)
        self.assertGreater(len(t_adp.query_traces("I", corrected=True)), 0)
        self.assertGreater(len(c_adp.list_changes("I", corrected=True)), 0)
        fault_out = f_adp.reason({"incident_id": "INC-R01"})
        self.assertIn("LLM-F1", fault_out.adapter_name)

    def test_unknown_identifier_never_silently_mapped_and_validation_rejects_bad_input(self) -> None:
        # Bad row length -> FixtureValidationError
        with self.assertRaises(FixtureValidationError):
            reconstruct_compact_requests(
                {"columns": ["timestamp", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected", "latency_ms"], "rows": [[0, "/v1/x"]]},
                "2026-12-03T02:00:00+06:00",
            )

        # Negative offset -> FixtureValidationError
        with self.assertRaises(FixtureValidationError):
            reconstruct_compact_requests(
                {"columns": ["timestamp", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected", "latency_ms"], "rows": [[-5, "/v1/x", "payments-api", "error", 1, False, False, 50]]},
                "2026-12-03T02:00:00+06:00",
            )

        # Unknown service identifier is flagged and preserved verbatim (NEVER coerced to payments-api!)
        custom_fx = {
            "scenario": "UNK",
            "title": "Unknown service test",
            "window": {"start": "2026-12-03T02:00:00+06:00", "end": "2026-12-03T02:05:00+06:00"},
            "context": {"services": [{"id": "payments-api", "owner": "TEAM-PAYMENTS", "edge_path": True}]},
            "request_observations": {
                "columns": ["timestamp", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected", "latency_ms"],
                "rows": [[10, "/v1/ghost", "mystery-ghost-service", "error", 1, False, False, 99]],
            },
            "metric_series": [],
            "log_lines": [],
            "trace_spans": [],
            "config_revisions": [],
        }
        fx_path = self.tmp_dir / "unknown.json"
        fx_path.write_text(json.dumps(custom_fx), encoding="utf-8")

        summary = self.importer.import_compact_part1(fx_path, corrected=False)
        self.assertTrue(summary.requires_manual_review)
        self.assertIn("mystery-ghost-service", summary.unknown_identifiers)

        saved = self.store.query_observations("part1:UNK", "request_observation")[0]
        self.assertEqual(saved["entity_service"], "mystery-ghost-service")
        self.assertTrue(saved["is_unknown_entity"])
        self.assertEqual(saved["payload"]["service"], "mystery-ghost-service")

    def test_raw_evidence_is_strictly_immutable(self) -> None:
        custom_fx = {
            "scenario": "IMM",
            "title": "Immutability test",
            "window": {"start": "2026-12-03T02:00:00+06:00", "end": "2026-12-03T02:05:00+06:00"},
            "context": {"services": [{"id": "payments-api", "owner": "TEAM-PAYMENTS", "edge_path": True}]},
            "request_observations": {
                "columns": ["timestamp", "route", "service", "outcome", "attempt_number", "is_canary", "mesh_rejected", "latency_ms"],
                "rows": [[0, "/v1/payments/charge", "payments-api", "error", 1, False, False, 120]],
            },
            "metric_series": [],
            "log_lines": [],
            "trace_spans": [],
            "config_revisions": [],
        }
        fx_path = self.tmp_dir / "imm.json"
        fx_path.write_text(json.dumps(custom_fx), encoding="utf-8")
        self.importer.import_compact_part1(fx_path, corrected=False)

        row = self.store.query_observations("part1:IMM", "request_observation")[0]

        # 1. Direct SQL UPDATE is aborted by DB trigger -> ImmutableEvidenceError
        with self.assertRaises(ImmutableEvidenceError):
            self.store.attempt_raw_update(row["dedup_key"], '{"tampered": true}')

        # 2. Tampering with file and re-importing under same source_key -> ImmutableEvidenceError
        custom_fx["request_observations"]["rows"][0][3] = "success"
        fx_path.write_text(json.dumps(custom_fx), encoding="utf-8")
        with self.assertRaises(ImmutableEvidenceError):
            self.importer.import_compact_part1(fx_path, corrected=False)


if __name__ == "__main__":
    unittest.main()

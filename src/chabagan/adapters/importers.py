"""
Fixture Importers for CHA-BAGAN OPS AI:
- Compact Part I (A-H): fixtures/scenario-<A..H>.compact.json
- Corrected Part I (A-H): fixtures/corrected/scenario-<A..H>.compact.json
- Advanced Part II (I-Q + variants): fixtures/advanced/scenario-<I..Q>.json & variants/*.json
- Agentic Scenario R: fixtures/agentic/llm-faults.json

Guarantees:
1. Reconstructs compact request rows from `columns` + `rows`.
2. Derives IDs ONLY as Appendix A.2 specifies (`REQ-00001`.. 1-based zero-padded to 5 digits).
3. Converts timestamp offsets to UTC without losing the original offset-aware timestamp.
4. Validates inputs and flags unknown service identifiers without ever silently mapping them.
5. Persists observations and source metadata idempotently (zero duplicates on repeat import)
   while keeping raw evidence immutable.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from chabagan.adapters.observation_store import (
    ImportedSourceMetadata,
    SqliteObservationStore,
    StoredObservationRow,
    compute_sha256,
    make_dedup_key,
)
from chabagan.domain.models import ServiceDirectory
from chabagan.domain.time_utils import ensure_utc, format_utc

REQUIRED_REQUEST_COLUMNS = (
    "timestamp",
    "route",
    "service",
    "outcome",
    "attempt_number",
    "is_canary",
    "mesh_rejected",
    "latency_ms",
)

# Known non-application control-plane emitters that appear in legitimate logs/traces
KNOWN_PLATFORM_EMITTERS = {
    "argocd-application-controller",
    "flux-kustomize-controller",
    "cha-bagan-ops",
    "istio-ingressgateway",
    "ledger-service-waypoint",
}


class FixtureValidationError(ValueError):
    """Raised when a fixture file violates required format/schema invariants."""


@dataclass(frozen=True)
class ImportSummary:
    source_key: str
    fixture_family: str
    scenario_id: str
    source_newly_created: bool
    inserted_observations: int
    skipped_duplicates: int
    counts_by_kind: Dict[str, int]
    unknown_identifiers: Tuple[str, ...]
    requires_manual_review: bool


def _parse_aware_keep_original(ts_str: str) -> Tuple[str, str]:
    """Validate an offset-aware ISO timestamp and return (original_iso, utc_iso)."""
    if not isinstance(ts_str, str) or not ts_str.strip():
        raise FixtureValidationError("Timestamp must be a non-empty ISO 8601 string with UTC offset.")
    utc_dt = ensure_utc(ts_str)
    return ts_str, format_utc(utc_dt)


def _nano_to_iso_pair(time_unix_nano: Any) -> Tuple[Optional[str], Optional[str]]:
    if time_unix_nano in (None, ""):
        return None, None
    try:
        ns = int(time_unix_nano)
    except (ValueError, TypeError) as exc:
        raise FixtureValidationError(f"Invalid OTLP timeUnixNano: {time_unix_nano}") from exc
    dt_utc = datetime.fromtimestamp(ns / 1_000_000_000.0, tz=timezone.utc)
    return str(time_unix_nano), format_utc(dt_utc)


def _known_services_from_fixture(data: Dict[str, Any], directory: Optional[ServiceDirectory]) -> Set[str]:
    known: Set[str] = set()
    if directory is not None:
        known.update(s.id for s in directory.all_services())
    for s in data.get("context", {}).get("services", []):
        if isinstance(s, dict) and s.get("id"):
            known.add(str(s["id"]))
        elif isinstance(s, str):
            known.add(s)
    return known


def reconstruct_compact_requests(
    request_observations: Dict[str, Any],
    window_start_iso: str,
) -> List[Dict[str, Any]]:
    """
    Reconstruct Appendix A.2 compact request rows from `columns` + `rows`:
    - Validates column presence and row lengths.
    - Derives `id` ONLY as `REQ-{n:05d}` (1-based).
    - Preserves `original_timestamp` (window.start + offset seconds in original offset)
      AND adds `timestamp_utc` normalised to UTC.
    """
    if not isinstance(request_observations, dict):
        raise FixtureValidationError("request_observations must be a dict with 'columns' and 'rows'.")
    columns = request_observations.get("columns")
    rows = request_observations.get("rows")
    if not isinstance(columns, list) or not isinstance(rows, list):
        raise FixtureValidationError("request_observations must contain list fields 'columns' and 'rows'.")

    missing_cols = [c for c in REQUIRED_REQUEST_COLUMNS if c not in columns]
    if missing_cols:
        raise FixtureValidationError(f"request_observations missing required columns: {missing_cols}")

    # Parse window.start keeping its original tzinfo (e.g. +06:00)
    if window_start_iso.endswith("Z"):
        start_dt = datetime.fromisoformat(window_start_iso[:-1] + "+00:00")
    else:
        start_dt = datetime.fromisoformat(window_start_iso)
    if start_dt.tzinfo is None:
        raise FixtureValidationError("window.start must carry an explicit UTC offset.")

    col_count = len(columns)
    reconstructed: List[Dict[str, Any]] = []
    for n, row in enumerate(rows, start=1):
        if not isinstance(row, list) or len(row) != col_count:
            raise FixtureValidationError(
                f"Row {n} length ({len(row) if isinstance(row, list) else 'non-list'}) does not match columns ({col_count})."
            )
        rec = dict(zip(columns, row))
        # Derive ID strictly per Appendix A.2 unless explicitly present
        if "id" not in rec:
            rec["id"] = f"REQ-{n:05d}"

        raw_ts = rec["timestamp"]
        if isinstance(raw_ts, (int, float)):
            if raw_ts < 0:
                raise FixtureValidationError(f"Row {n} has negative timestamp offset: {raw_ts}")
            orig_dt = start_dt + timedelta(seconds=raw_ts)
            orig_iso = orig_dt.isoformat()
            utc_iso = format_utc(orig_dt)
            rec["timestamp_offset_seconds"] = raw_ts
        elif isinstance(raw_ts, str):
            orig_iso, utc_iso = _parse_aware_keep_original(raw_ts)
        else:
            raise FixtureValidationError(f"Row {n} has invalid timestamp value: {raw_ts!r}")

        rec["original_timestamp"] = orig_iso
        rec["timestamp_utc"] = utc_iso
        rec["timestamp"] = orig_iso
        reconstructed.append(rec)
    return reconstructed


class FixtureImporter:
    """Validates, normalises, and idempotently persists all 4 CHA-BAGAN fixture families."""

    def __init__(
        self,
        store: SqliteObservationStore,
        service_directory: Optional[ServiceDirectory] = None,
    ) -> None:
        self.store = store
        self.service_directory = service_directory

    def _check_service(self, svc: str, known_services: Set[str], unknown_acc: Set[str], *, allow_emitters: bool = False) -> bool:
        """Return True if service is unknown (and record verbatim; NEVER silently map!)."""
        if not svc:
            return False
        if not known_services:
            return False
        if svc in known_services:
            return False
        if allow_emitters and svc in KNOWN_PLATFORM_EMITTERS:
            return False
        unknown_acc.add(svc)
        return True

    def import_compact_part1(
        self,
        fixture_path: Path,
        *,
        corrected: bool = False,
        source_key_override: Optional[str] = None,
    ) -> ImportSummary:
        """Import a Part I compact fixture (A-H) or Section 17 corrected fixture (corrected/A-H)."""
        raw_text = fixture_path.read_text(encoding="utf-8")
        try:
            data = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            raise FixtureValidationError(f"Malformed JSON in {fixture_path}: {exc}") from exc

        for req_key in ("window", "request_observations", "metric_series", "log_lines", "trace_spans", "config_revisions"):
            if req_key not in data:
                raise FixtureValidationError(f"Missing required key '{req_key}' in {fixture_path}")

        scenario_id = str(data.get("scenario") or data.get("id") or fixture_path.stem)
        family = "corrected" if corrected else "part1"
        source_key = source_key_override or f"{family}:{scenario_id}"

        win = data["window"]
        win_start_orig, win_start_utc = _parse_aware_keep_original(win["start"])
        win_end_orig, win_end_utc = _parse_aware_keep_original(win["end"])

        known_services = _known_services_from_fixture(data, self.service_directory)
        unknown_ids: Set[str] = set()
        obs_rows: List[StoredObservationRow] = []
        counts_by_kind: Dict[str, int] = {}

        # 1. Reconstruct compact request rows (Appendix A.2)
        requests = reconstruct_compact_requests(data["request_observations"], win_start_orig)
        counts_by_kind["request_observation"] = len(requests)
        for req in requests:
            svc = str(req["service"])
            is_unk = self._check_service(svc, known_services, unknown_ids)
            payload_json = json.dumps(req, sort_keys=True, separators=(",", ":"))
            obs_rows.append(
                StoredObservationRow(
                    dedup_key=make_dedup_key(source_key, "request_observation", svc, req["id"]),
                    source_key=source_key,
                    kind="request_observation",
                    record_id=req["id"],
                    entity_service=svc,
                    original_timestamp=req["original_timestamp"],
                    timestamp_utc=req["timestamp_utc"],
                    is_unknown_entity=is_unk,
                    raw_payload_json=payload_json,
                    raw_sha256=compute_sha256(payload_json),
                )
            )

        # 2. Metric series
        metrics = data["metric_series"]
        counts_by_kind["metric_series"] = len(metrics)
        for m in metrics:
            if not m.get("id") or not m.get("name"):
                raise FixtureValidationError(f"Metric series missing id/name: {m}")
            labels = m.get("labels", {})
            svc = str(labels.get("service") or labels.get("deployment") or labels.get("workload") or labels.get("job") or labels.get("app") or "mesh")
            is_unk = self._check_service(str(labels["service"]), known_services, unknown_ids) if "service" in labels else False
            orig_ts, utc_ts = _parse_aware_keep_original(m.get("window_end") or win_end_orig)
            payload_json = json.dumps(m, sort_keys=True, separators=(",", ":"))
            obs_rows.append(
                StoredObservationRow(
                    dedup_key=make_dedup_key(source_key, "metric_series", svc, m["id"]),
                    source_key=source_key,
                    kind="metric_series",
                    record_id=m["id"],
                    entity_service=svc,
                    original_timestamp=orig_ts,
                    timestamp_utc=utc_ts,
                    is_unknown_entity=is_unk,
                    raw_payload_json=payload_json,
                    raw_sha256=compute_sha256(payload_json),
                )
            )

        # 3. Log lines
        logs = data["log_lines"]
        counts_by_kind["log_line"] = len(logs)
        for lg in logs:
            if not lg.get("id") or "message" not in lg:
                raise FixtureValidationError(f"Log line missing id/message: {lg}")
            svc = str(lg.get("service", ""))
            is_unk = self._check_service(svc, known_services, unknown_ids, allow_emitters=True)
            orig_ts, utc_ts = _parse_aware_keep_original(lg["timestamp"])
            payload_json = json.dumps(lg, sort_keys=True, separators=(",", ":"))
            obs_rows.append(
                StoredObservationRow(
                    dedup_key=make_dedup_key(source_key, "log_line", svc, lg["id"]),
                    source_key=source_key,
                    kind="log_line",
                    record_id=lg["id"],
                    entity_service=svc,
                    original_timestamp=orig_ts,
                    timestamp_utc=utc_ts,
                    is_unknown_entity=is_unk,
                    raw_payload_json=payload_json,
                    raw_sha256=compute_sha256(payload_json),
                )
            )

        # 4. Trace spans
        spans = data["trace_spans"]
        counts_by_kind["trace_span"] = len(spans)
        for sp in spans:
            if not sp.get("id") or not sp.get("trace_id"):
                raise FixtureValidationError(f"Trace span missing id/trace_id: {sp}")
            svc = str(sp.get("service", ""))
            is_unk = self._check_service(svc, known_services, unknown_ids, allow_emitters=True)
            payload_json = json.dumps(sp, sort_keys=True, separators=(",", ":"))
            obs_rows.append(
                StoredObservationRow(
                    dedup_key=make_dedup_key(source_key, "trace_span", svc, sp["id"]),
                    source_key=source_key,
                    kind="trace_span",
                    record_id=sp["id"],
                    entity_service=svc,
                    original_timestamp=win_end_orig,
                    timestamp_utc=win_end_utc,
                    is_unknown_entity=is_unk,
                    raw_payload_json=payload_json,
                    raw_sha256=compute_sha256(payload_json),
                )
            )

        # 5. Config revisions
        revs = data["config_revisions"]
        counts_by_kind["change_event"] = len(revs)
        for rev in revs:
            if not rev.get("id") or not rev.get("object_name"):
                raise FixtureValidationError(f"Config revision missing id/object_name: {rev}")
            orig_ts, utc_ts = _parse_aware_keep_original(rev["committed_at"])
            obj = str(rev["object_name"])
            payload_json = json.dumps(rev, sort_keys=True, separators=(",", ":"))
            obs_rows.append(
                StoredObservationRow(
                    dedup_key=make_dedup_key(source_key, "change_event", obj, rev["id"]),
                    source_key=source_key,
                    kind="change_event",
                    record_id=rev["id"],
                    entity_service=obj,
                    original_timestamp=orig_ts,
                    timestamp_utc=utc_ts,
                    is_unknown_entity=False,
                    raw_payload_json=payload_json,
                    raw_sha256=compute_sha256(payload_json),
                )
            )

        src_meta = ImportedSourceMetadata(
            source_key=source_key,
            fixture_family=family,
            scenario_id=scenario_id,
            file_path=str(fixture_path),
            sha256=compute_sha256(raw_text),
            reading_mode=family,
            window_start_original=win_start_orig,
            window_start_utc=win_start_utc,
            window_end_original=win_end_orig,
            window_end_utc=win_end_utc,
            imported_at_utc=format_utc(datetime.now(timezone.utc)),
            unknown_identifiers=tuple(sorted(unknown_ids)),
            requires_manual_review=len(unknown_ids) > 0,
            metadata={
                "title": data.get("title"),
                "context": data.get("context", {}),
                "errata": data.get("errata"),
                "corrections": data.get("corrections"),
            },
        )
        created = self.store.save_source(src_meta)
        inserted, skipped = self.store.insert_observations_idempotent(obs_rows)
        return ImportSummary(
            source_key=source_key,
            fixture_family=family,
            scenario_id=scenario_id,
            source_newly_created=created,
            inserted_observations=inserted,
            skipped_duplicates=skipped,
            counts_by_kind=counts_by_kind,
            unknown_identifiers=tuple(sorted(unknown_ids)),
            requires_manual_review=len(unknown_ids) > 0,
        )

    def import_advanced_part2(
        self,
        fixture_path: Path,
        *,
        is_variant: bool = False,
        source_key_override: Optional[str] = None,
    ) -> ImportSummary:
        """Import a Part II advanced scenario (I-Q) or variant JSON file."""
        raw_text = fixture_path.read_text(encoding="utf-8")
        try:
            data = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            raise FixtureValidationError(f"Malformed JSON in {fixture_path}: {exc}") from exc

        for req_key in ("window", "counters", "otlp", "change_events"):
            if req_key not in data:
                raise FixtureValidationError(f"Missing required key '{req_key}' in {fixture_path}")

        scenario_id = str(data.get("scenario") or data.get("variant") or fixture_path.stem)
        family = "variant" if is_variant else "advanced"
        source_key = source_key_override or f"{family}:{scenario_id}"

        win = data["window"]
        win_start_orig, win_start_utc = _parse_aware_keep_original(win["start"])
        win_end_orig, win_end_utc = _parse_aware_keep_original(win["end"])

        known_services = _known_services_from_fixture(data, self.service_directory)
        unknown_ids: Set[str] = set()
        obs_rows: List[StoredObservationRow] = []
        counts_by_kind: Dict[str, int] = {"counter_series": 0, "trace_span": 0, "log_line": 0, "change_event": 0}

        # 1. 72h Counters
        for idx, c in enumerate(data["counters"], start=1):
            cid = str(c.get("id") or f"CNT-{idx:03d}")
            labels = c.get("labels", {})
            svc = str(labels.get("destination_service") or labels.get("source_workload") or labels.get("service") or "mesh")
            payload_json = json.dumps(c, sort_keys=True, separators=(",", ":"))
            obs_rows.append(
                StoredObservationRow(
                    dedup_key=make_dedup_key(source_key, "counter_series", svc, cid),
                    source_key=source_key,
                    kind="counter_series",
                    record_id=cid,
                    entity_service=svc,
                    original_timestamp=win_end_orig,
                    timestamp_utc=win_end_utc,
                    is_unknown_entity=False,
                    raw_payload_json=payload_json,
                    raw_sha256=compute_sha256(payload_json),
                )
            )
            counts_by_kind["counter_series"] += 1

        # 2. OTLP Traces
        sp_idx = 0
        for rs in data.get("otlp", {}).get("traces", {}).get("resourceSpans", []):
            svc = "unknown"
            for attr in rs.get("resource", {}).get("attributes", []):
                if attr.get("key") == "service.name":
                    svc = str(attr.get("value", {}).get("stringValue", "unknown"))
            is_unk = self._check_service(svc, known_services, unknown_ids, allow_emitters=True)
            for ss in rs.get("scopeSpans", []):
                for sp in ss.get("spans", []):
                    sp_idx += 1
                    rec_id = str(sp.get("spanId") or f"OTLP-SPN-{sp_idx:04d}")
                    orig_ts, utc_ts = _nano_to_iso_pair(sp.get("startTimeUnixNano"))
                    wrapped = {"service": svc, "span": sp}
                    payload_json = json.dumps(wrapped, sort_keys=True, separators=(",", ":"))
                    obs_rows.append(
                        StoredObservationRow(
                            dedup_key=make_dedup_key(source_key, "trace_span", svc, f"{sp.get('traceId','')}:{rec_id}"),
                            source_key=source_key,
                            kind="trace_span",
                            record_id=rec_id,
                            entity_service=svc,
                            original_timestamp=orig_ts or win_end_orig,
                            timestamp_utc=utc_ts or win_end_utc,
                            is_unknown_entity=is_unk,
                            raw_payload_json=payload_json,
                            raw_sha256=compute_sha256(payload_json),
                        )
                    )
                    counts_by_kind["trace_span"] += 1

        # 3. OTLP Logs
        lg_idx = 0
        for rl in data.get("otlp", {}).get("logs", {}).get("resourceLogs", []):
            svc = "unknown"
            for attr in rl.get("resource", {}).get("attributes", []):
                if attr.get("key") == "service.name":
                    svc = str(attr.get("value", {}).get("stringValue", "unknown"))
            is_unk = self._check_service(svc, known_services, unknown_ids, allow_emitters=True)
            for sl in rl.get("scopeLogs", []):
                for rec in sl.get("logRecords", []):
                    lg_idx += 1
                    rec_id = f"OTLP-LOG-{lg_idx:04d}"
                    orig_ts, utc_ts = _nano_to_iso_pair(rec.get("timeUnixNano"))
                    wrapped = {"service": svc, "logRecord": rec}
                    payload_json = json.dumps(wrapped, sort_keys=True, separators=(",", ":"))
                    obs_rows.append(
                        StoredObservationRow(
                            dedup_key=make_dedup_key(source_key, "log_line", svc, rec_id),
                            source_key=source_key,
                            kind="log_line",
                            record_id=rec_id,
                            entity_service=svc,
                            original_timestamp=orig_ts or win_end_orig,
                            timestamp_utc=utc_ts or win_end_utc,
                            is_unknown_entity=is_unk,
                            raw_payload_json=payload_json,
                            raw_sha256=compute_sha256(payload_json),
                        )
                    )
                    counts_by_kind["log_line"] += 1

        # 4. Four-source Change Events (git, gitops, k8s_audit, feature_flag)
        for idx, ch in enumerate(data["change_events"], start=1):
            rec_id = str(ch.get("id") or ch.get("sha") or f"CHG-{idx:03d}")
            orig_ts, utc_ts = _parse_aware_keep_original(ch["at"]) if ch.get("at") else (win_end_orig, win_end_utc)
            entity = str(ch.get("resource") or ch.get("path") or ch.get("flag") or ch.get("source") or "change")
            payload_json = json.dumps(ch, sort_keys=True, separators=(",", ":"))
            obs_rows.append(
                StoredObservationRow(
                    dedup_key=make_dedup_key(source_key, "change_event", entity, f"{idx}:{rec_id}"),
                    source_key=source_key,
                    kind="change_event",
                    record_id=rec_id,
                    entity_service=entity,
                    original_timestamp=orig_ts,
                    timestamp_utc=utc_ts,
                    is_unknown_entity=False,
                    raw_payload_json=payload_json,
                    raw_sha256=compute_sha256(payload_json),
                )
            )
            counts_by_kind["change_event"] += 1

        src_meta = ImportedSourceMetadata(
            source_key=source_key,
            fixture_family=family,
            scenario_id=scenario_id,
            file_path=str(fixture_path),
            sha256=compute_sha256(raw_text),
            reading_mode="corrected",
            window_start_original=win_start_orig,
            window_start_utc=win_start_utc,
            window_end_original=win_end_orig,
            window_end_utc=win_end_utc,
            imported_at_utc=format_utc(datetime.now(timezone.utc)),
            unknown_identifiers=tuple(sorted(unknown_ids)),
            requires_manual_review=len(unknown_ids) > 0,
            metadata={"title": data.get("title"), "context": data.get("context", {}), "notes": data.get("notes")},
        )
        created = self.store.save_source(src_meta)
        inserted, skipped = self.store.insert_observations_idempotent(obs_rows)
        return ImportSummary(
            source_key=source_key,
            fixture_family=family,
            scenario_id=scenario_id,
            source_newly_created=created,
            inserted_observations=inserted,
            skipped_duplicates=skipped,
            counts_by_kind=counts_by_kind,
            unknown_identifiers=tuple(sorted(unknown_ids)),
            requires_manual_review=len(unknown_ids) > 0,
        )

    def import_agentic_scenario_r(
        self,
        fixture_path: Path,
        *,
        source_key_override: Optional[str] = None,
    ) -> ImportSummary:
        """Import Scenario R canned faulty model outputs (fixtures/agentic/llm-faults.json)."""
        raw_text = fixture_path.read_text(encoding="utf-8")
        try:
            data = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            raise FixtureValidationError(f"Malformed JSON in {fixture_path}: {exc}") from exc

        outputs = data.get("outputs")
        if not isinstance(outputs, list) or not outputs:
            raise FixtureValidationError(f"Scenario R file {fixture_path} must contain a non-empty 'outputs' list.")

        source_key = source_key_override or "agentic:R"
        obs_rows: List[StoredObservationRow] = []
        for entry in outputs:
            for k in ("id", "fault", "expected_guardrail", "raw"):
                if k not in entry:
                    raise FixtureValidationError(f"Scenario R entry missing '{k}': {entry}")
            payload_json = json.dumps(entry, sort_keys=True, separators=(",", ":"))
            obs_rows.append(
                StoredObservationRow(
                    dedup_key=make_dedup_key(source_key, "agentic_fault", "reasoning-fault-adapter", entry["id"]),
                    source_key=source_key,
                    kind="agentic_fault",
                    record_id=entry["id"],
                    entity_service="reasoning-fault-adapter",
                    original_timestamp=None,
                    timestamp_utc=None,
                    is_unknown_entity=False,
                    raw_payload_json=payload_json,
                    raw_sha256=compute_sha256(payload_json),
                )
            )

        src_meta = ImportedSourceMetadata(
            source_key=source_key,
            fixture_family="agentic",
            scenario_id="R",
            file_path=str(fixture_path),
            sha256=compute_sha256(raw_text),
            reading_mode="corrected",
            window_start_original=None,
            window_start_utc=None,
            window_end_original=None,
            window_end_utc=None,
            imported_at_utc=format_utc(datetime.now(timezone.utc)),
            unknown_identifiers=(),
            requires_manual_review=False,
            metadata={"purpose": data.get("purpose"), "default_budget_example": data.get("default_budget_example")},
        )
        created = self.store.save_source(src_meta)
        inserted, skipped = self.store.insert_observations_idempotent(obs_rows)
        return ImportSummary(
            source_key=source_key,
            fixture_family="agentic",
            scenario_id="R",
            source_newly_created=created,
            inserted_observations=inserted,
            skipped_duplicates=skipped,
            counts_by_kind={"agentic_fault": len(outputs)},
            unknown_identifiers=(),
            requires_manual_review=False,
        )

    def import_all_from_directory(self, fixtures_dir: Path) -> List[ImportSummary]:
        """Convenience bulk importer for Part I (A-H), Corrected (A-H), Advanced (I-Q), and Scenario R."""
        summaries: List[ImportSummary] = []
        for sid in "ABCDEFGH":
            p1 = fixtures_dir / f"scenario-{sid}.compact.json"
            if p1.exists():
                summaries.append(self.import_compact_part1(p1, corrected=False))
            pc = fixtures_dir / "corrected" / f"scenario-{sid}.compact.json"
            if pc.exists():
                summaries.append(self.import_compact_part1(pc, corrected=True))
        for sid in "IJKLMNOPQ":
            pa = fixtures_dir / "advanced" / f"scenario-{sid}.json"
            if pa.exists():
                summaries.append(self.import_advanced_part2(pa, is_variant=False))
        pr = fixtures_dir / "agentic" / "llm-faults.json"
        if pr.exists():
            summaries.append(self.import_agentic_scenario_r(pr))
        return summaries

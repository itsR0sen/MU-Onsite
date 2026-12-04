"""Offset-aware ISO 8601 timestamp helpers (store UTC, display BST UTC+6)."""
from datetime import datetime, timedelta, timezone
from typing import Optional

BST = timezone(timedelta(hours=6), name="BST")


def parse_iso(ts: str) -> datetime:
    """Parse ISO 8601 string with explicit UTC offset into aware datetime."""
    if ts.endswith("Z"):
        ts = ts[:-1] + "+00:00"
    dt = datetime.fromisoformat(ts)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def to_utc_iso(ts: Optional[str] = None) -> str:
    """Normalise an ISO timestamp (or now) to UTC ISO 8601 string."""
    dt = parse_iso(ts) if ts else datetime.now(timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


def to_bst_iso(ts: Optional[str] = None) -> str:
    """Format an ISO timestamp (or now) in Bangladesh Standard Time (UTC+6)."""
    dt = parse_iso(ts) if ts else datetime.now(timezone.utc)
    return dt.astimezone(BST).isoformat()


def minutes_between(earlier_iso: str, later_iso: str) -> float:
    """Return elapsed minutes from earlier_iso to later_iso."""
    t1 = parse_iso(earlier_iso).astimezone(timezone.utc)
    t2 = parse_iso(later_iso).astimezone(timezone.utc)
    return (t2 - t1).total_seconds() / 60.0

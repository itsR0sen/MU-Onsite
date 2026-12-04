"""
Framework-independent UTC storage & Asia/Dhaka display timestamp utilities.
Pure Python standard library only.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Union

try:
    from zoneinfo import ZoneInfo

    ASIA_DHAKA = ZoneInfo("Asia/Dhaka")
except Exception:
    ASIA_DHAKA = timezone(timedelta(hours=6), name="Asia/Dhaka")


def ensure_utc(value: Union[datetime, str]) -> datetime:
    """
    Convert an aware datetime or ISO 8601 string with explicit offset into UTC.
    Rejects naive datetimes to prevent silent timezone bugs.
    """
    if isinstance(value, str):
        raw = value.strip()
        if not raw:
            raise ValueError("Timestamp string cannot be empty.")
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        dt = datetime.fromisoformat(raw)
    elif isinstance(value, datetime):
        dt = value
    else:
        raise TypeError(f"Expected datetime or ISO string, got {type(value).__name__}")

    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ValueError("Timestamp must be timezone-aware with an explicit UTC offset.")
    return dt.astimezone(timezone.utc)


def format_utc(dt: datetime) -> str:
    """Format an aware datetime normalised to UTC ISO 8601."""
    return ensure_utc(dt).isoformat()


def format_asia_dhaka(dt: datetime) -> str:
    """Format an aware datetime in Asia/Dhaka (UTC+06:00) for operator display."""
    return ensure_utc(dt).astimezone(ASIA_DHAKA).isoformat()


def minutes_between(earlier: Union[datetime, str], later: Union[datetime, str]) -> float:
    """Elapsed minutes from earlier to later in UTC."""
    t1 = ensure_utc(earlier)
    t2 = ensure_utc(later)
    return (t2 - t1).total_seconds() / 60.0

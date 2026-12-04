"""Clock port implementations (SystemClock + deterministic FixedClock for tests)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone


class SystemClock:
    def now_utc(self) -> datetime:
        return datetime.now(timezone.utc)


class FixedClock:
    def __init__(self, fixed_dt: datetime) -> None:
        self._dt = fixed_dt.astimezone(timezone.utc)

    def now_utc(self) -> datetime:
        return self._dt

    def advance(self, *, seconds: float = 0.0, minutes: float = 0.0) -> datetime:
        self._dt = self._dt + timedelta(seconds=seconds, minutes=minutes)
        return self._dt

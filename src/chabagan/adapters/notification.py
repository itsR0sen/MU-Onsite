"""Notification port implementation."""
from __future__ import annotations

from typing import Any, Dict, List


class InMemoryNotificationAdapter:
    def __init__(self) -> None:
        self.sent: List[Dict[str, Any]] = []

    def notify(self, channel: str, subject: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        record = {"channel": channel, "subject": subject, "payload": payload, "status": "DISPATCHED"}
        self.sent.append(record)
        return record

"""R5 & R6: Incident lifecycle state machine and transition validation."""
from typing import Dict, Set, Tuple

VALID_TRANSITIONS: Dict[str, Set[str]] = {
    "DETECTED": {"ATTRIBUTING"},
    "ATTRIBUTING": {"ATTRIBUTED", "NEEDS_REVIEW"},
    "NEEDS_REVIEW": {"ATTRIBUTING", "ESCALATED"},
    "ATTRIBUTED": {"PLANNING", "NEEDS_REVIEW"},
    "PLANNING": {"AWAITING_APPROVAL", "EXECUTING", "ESCALATED", "NEEDS_REVIEW"},
    "AWAITING_APPROVAL": {"EXECUTING", "NEEDS_REVIEW", "ESCALATED"},
    "EXECUTING": {"VERIFYING", "ESCALATED"},
    "VERIFYING": {"RESOLVED", "PLANNING", "ESCALATED"},
    "ESCALATED": {"PLANNING", "NEEDS_REVIEW"},
    "RESOLVED": {"ATTRIBUTING"},  # Reopen returns to ATTRIBUTING
}


def validate_transition(current_status: str, target_status: str) -> Tuple[bool, str]:
    allowed = VALID_TRANSITIONS.get(current_status, set())
    if target_status not in allowed:
        return (
            False,
            f"Invalid state transition from '{current_status}' to '{target_status}'. Allowed: {sorted(allowed)}.",
        )
    return True, "ok"

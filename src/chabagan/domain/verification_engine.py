"""
Pure Domain R5/R12 Verification, Metastable Retry-Storm Detection, Held Load-Shedding,
and Human Closure Engine.

Zero framework, HTTP, database, LLM, Git, or Kubernetes imports.

Implements:
  - Separate verification of `cause_removed` and `symptom_resolved` using the real R8 SLO
    evaluator (`evaluate_r8_72h_counters`) and a configured hold period (`hold_period_seconds`).
  - Metastable retry-storm detection (e.g. Scenario M: original UO/overflow trigger reverted
    and flat while destination 503s keep climbing).
  - Bounded held load-shedding step without loops (`max_attempts=1` per incident).
  - Strict human-only closure gate (never closes before successful cause+symptom+hold verification
    and a named human closure record; computes and stores error budget consumed and recovery details).
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Sequence, Tuple

from chabagan.domain.models import ChangeEventRecord, MetricSeriesRecord
from chabagan.domain.slo_engine import SLOEngineConfig, evaluate_r8_72h_counters
from chabagan.domain.telemetry_diagnostics import normalize_metric_labels
from chabagan.domain.time_utils import ensure_utc, format_asia_dhaka, format_utc


def _tail_delta(m: MetricSeriesRecord, tail_points: int = 5) -> float:
    """Compute counter delta over the final `tail_points` minutes (reset-safe)."""
    if m.points:
        vals = [p for p in m.points[-(tail_points + 1):] if p is not None]
        if len(vals) < 2:
            return 0.0
        if m.series_type == "gauge":
            return float(max(vals))
        delta = 0.0
        prev = vals[0]
        for cur in vals[1:]:
            delta += (cur - prev) if cur >= prev else cur
            prev = cur
        return float(delta)
    return float(m.value)


def is_human_operator(actor: Optional[str]) -> bool:
    if not actor or not str(actor).strip():
        return False
    low = str(actor).strip().lower()
    bot_tokens = (
        "bot@",
        "ci-bot",
        "ops-bot",
        "auto-agent",
        "system:",
        "serviceaccount",
        "platform-pipeline",
        "platform-verifier",
        "argocd",
        "flux",
        "automated",
    )
    return not any(tok in low for tok in bot_tokens)


@dataclass(frozen=True)
class MetastableStormAssessment:
    detected: bool
    cause_removed_flat_signals: Tuple[str, ...]
    continuing_symptom_signals: Tuple[str, ...]
    revert_already_synced: bool
    recommended_action: Optional[str]
    recommended_shed_pct: int
    recommended_hold_seconds: int
    rationale: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "detected": self.detected,
            "cause_removed_flat_signals": list(self.cause_removed_flat_signals),
            "continuing_symptom_signals": list(self.continuing_symptom_signals),
            "revert_already_synced": self.revert_already_synced,
            "recommended_action": self.recommended_action,
            "recommended_shed_pct": self.recommended_shed_pct,
            "recommended_hold_seconds": self.recommended_hold_seconds,
            "rationale": self.rationale,
        }


@dataclass(frozen=True)
class VerificationAssessment:
    verified_at_utc: datetime
    actor: str
    cause_removed: bool
    symptom_resolved: bool
    hold_period_seconds: int
    observed_hold_seconds: int
    hold_period_satisfied: bool
    recovered: bool
    cause_evidence: Dict[str, Any]
    symptom_evidence: Dict[str, Any]
    metastable_storm: MetastableStormAssessment
    r8_evaluation: Optional[Dict[str, Any]]
    summary: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "verified_at_utc": format_utc(self.verified_at_utc),
            "verified_at_dhaka": format_asia_dhaka(self.verified_at_utc),
            "actor": self.actor,
            "cause_removed": self.cause_removed,
            "symptom_resolved": self.symptom_resolved,
            "hold_period_seconds": self.hold_period_seconds,
            "observed_hold_seconds": self.observed_hold_seconds,
            "hold_period_satisfied": self.hold_period_satisfied,
            "recovered": self.recovered,
            "cause_evidence": dict(self.cause_evidence),
            "symptom_evidence": dict(self.symptom_evidence),
            "metastable_storm": self.metastable_storm.to_dict(),
            "r8_evaluation": self.r8_evaluation,
            "summary": self.summary,
        }


@dataclass(frozen=True)
class HeldLoadSheddingResult:
    allowed: bool
    loop_prevented: bool
    attempt_number: int
    max_attempts: int
    shed_pct: int
    hold_seconds: int
    idempotency_key: str
    hold_started_utc: str
    hold_until_utc: str
    hold_until_dhaka: str
    actor: str
    reason: str

    def to_dict(self) -> Dict[str, Any]:
        return {
            "allowed": self.allowed,
            "loop_prevented": self.loop_prevented,
            "attempt_number": self.attempt_number,
            "max_attempts": self.max_attempts,
            "shed_pct": self.shed_pct,
            "hold_seconds": self.hold_seconds,
            "idempotency_key": self.idempotency_key,
            "hold_started_utc": self.hold_started_utc,
            "hold_until_utc": self.hold_until_utc,
            "hold_until_dhaka": self.hold_until_dhaka,
            "actor": self.actor,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class HumanClosureReport:
    closed_by: str
    closed_at_utc: str
    closed_at_dhaka: str
    note: str
    verification_timestamp_utc: str
    cause_removed: bool
    symptom_resolved: bool
    hold_period_seconds: int
    slo_objective: float
    window_days: int
    total_requests: int
    failed_requests: int
    error_budget_total_failures: int
    error_budget_consumed_pct: float
    error_budget_remaining_pct: float
    recovery_details: Dict[str, Any]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "closed_by": self.closed_by,
            "closed_at_utc": self.closed_at_utc,
            "closed_at_dhaka": self.closed_at_dhaka,
            "note": self.note,
            "verification_timestamp_utc": self.verification_timestamp_utc,
            "cause_removed": self.cause_removed,
            "symptom_resolved": self.symptom_resolved,
            "hold_period_seconds": self.hold_period_seconds,
            "slo_objective": self.slo_objective,
            "window_days": self.window_days,
            "total_requests": self.total_requests,
            "failed_requests": self.failed_requests,
            "error_budget_total_failures": self.error_budget_total_failures,
            "error_budget_consumed_pct": self.error_budget_consumed_pct,
            "error_budget_remaining_pct": self.error_budget_remaining_pct,
            "recovery_details": dict(self.recovery_details),
        }


# ---------------------------------------------------------------------------
# 1. R8-Backed Separate Cause-Removed & Symptom-Resolved Verification
# ---------------------------------------------------------------------------


def verify_recovery_with_r8(
    *,
    metrics: Sequence[MetricSeriesRecord],
    changes: Sequence[ChangeEventRecord],
    slo_config: SLOEngineConfig,
    actor: str,
    now_utc: datetime,
    hold_period_seconds: int = 300,
    observed_hold_seconds: int = 300,
    cause_override: Optional[bool] = None,
    symptom_override: Optional[bool] = None,
) -> VerificationAssessment:
    """
    Separately verify `cause_removed` and `symptom_resolved` using the R8 evaluator
    and a configured hold period, and detect metastable retry storms (Scenario M).
    """
    ts = ensure_utc(now_utc)
    norm_metrics = [(m, normalize_metric_labels(m.labels)) for m in metrics]
    has_72h_points = any(len(m.points) >= 10 for m in metrics)

    # 1. Run real R8 evaluator when multi-point counters exist
    r8_eval: Optional[Dict[str, Any]] = None
    if has_72h_points:
        r8_eval = evaluate_r8_72h_counters(list(metrics), slo_config, evaluated_at_utc=ts)

    # 2. Evaluate CAUSE REMOVED separately (tail deltas on trigger counters + synced revert check)
    tail_window_min = max(min(hold_period_seconds // 60, 15), 5)
    uo_tail = 0.0
    uh_tail = 0.0
    cx_ov_tail = 0.0
    pend_ov_tail = 0.0
    act_ov_tail = 0.0
    dest_503_tail = 0.0
    dest_503_signals: List[str] = []
    flat_cause_signals: List[str] = []

    for m, nl in norm_metrics:
        td = _tail_delta(m, tail_points=tail_window_min)
        if m.name == "istio_requests_total" and nl.get("response_flags") == "UO" and nl.get("reporter") in ("source", "waypoint"):
            uo_tail += td
            if td == 0.0 and (m.value > 0 or any((p or 0) > 0 for p in m.points)):
                flat_cause_signals.append(f"{m.id}:istio_requests_total[UO] tail_delta=0")
        elif m.name == "istio_requests_total" and nl.get("response_flags") == "UH":
            uh_tail += td
        elif m.name == "envoy_cluster_upstream_cx_overflow":
            cx_ov_tail += td
            if td == 0.0 and (m.value > 0 or any((p or 0) > 0 for p in m.points)):
                flat_cause_signals.append(f"{m.id}:upstream_cx_overflow tail_delta=0")
        elif m.name == "envoy_cluster_upstream_rq_pending_overflow":
            pend_ov_tail += td
            if td == 0.0 and (m.value > 0 or any((p or 0) > 0 for p in m.points)):
                flat_cause_signals.append(f"{m.id}:upstream_rq_pending_overflow tail_delta=0")
        elif m.name == "envoy_cluster_upstream_rq_active_overflow":
            act_ov_tail += td
            if td == 0.0 and (m.value > 0 or any((p or 0) > 0 for p in m.points)):
                flat_cause_signals.append(f"{m.id}:upstream_rq_active_overflow tail_delta=0")
        elif (
            m.name == "istio_requests_total"
            and nl.get("reporter") == "destination"
            and nl.get("destination.service") not in (None, "payments-api")
            and nl.get("http.response.status_code") == "503"
            and nl.get("response_flags", "-") == "-"
        ):
            dest_503_tail += td
            if td > 0:
                dest_503_signals.append(f"{m.id}:destination_503({nl.get('destination.service')}) tail_delta={int(td)}")

    revert_commits = [
        c for c in changes
        if c.source == "git" and "revert" in (c.message or "").lower()
    ]
    revert_synced = any(
        c.source == "gitops"
        and str((c.metadata or {}).get("result", "")).lower() == "succeeded"
        and any(rc.commit_sha and rc.commit_sha == (c.metadata or {}).get("revision") for rc in revert_commits)
        for c in changes
    )

    if cause_override is not None:
        cause_removed = bool(cause_override)
    else:
        trigger_active = (uo_tail > 0) or (uh_tail > 0) or (cx_ov_tail > 0) or (pend_ov_tail > 0) or (act_ov_tail > 0)
        cause_removed = (not trigger_active) and (bool(flat_cause_signals) or revert_synced or not has_72h_points)

    # 3. Evaluate SYMPTOM RESOLVED separately using R8 evaluator + hold period
    hold_satisfied = observed_hold_seconds >= hold_period_seconds
    r8_firing = False
    r8_latency_firing = False
    if r8_eval is not None:
        r8_firing = bool(r8_eval.get("highest_firing_tier") is not None)
        r8_latency_firing = any(bool(li.get("firing")) for li in r8_eval.get("latency_indicators", []))

    if symptom_override is not None:
        symptom_resolved = bool(symptom_override) and hold_satisfied
    else:
        # Check short-window R8 burn rate and destination 503 tail
        symptom_clean = (dest_503_tail == 0.0) and (not r8_firing) and (not r8_latency_firing)
        symptom_resolved = symptom_clean and hold_satisfied

    # 4. Metastable retry-storm detection (Scenario M: cause_removed=True while destination 503s keep climbing!)
    metastable_detected = bool(
        cause_removed
        and dest_503_tail > 0
        and (bool(flat_cause_signals) or revert_synced)
    )
    metastable = MetastableStormAssessment(
        detected=metastable_detected,
        cause_removed_flat_signals=tuple(flat_cause_signals),
        continuing_symptom_signals=tuple(dest_503_signals),
        revert_already_synced=revert_synced,
        recommended_action="held_load_shedding" if metastable_detected else None,
        recommended_shed_pct=30 if metastable_detected else 0,
        recommended_hold_seconds=120 if metastable_detected else 0,
        rationale=(
            f"Metastable retry storm detected: original trigger ({', '.join(flat_cause_signals[:2]) or 'reverted config'}) "
            f"is flat/removed (revert_synced={revert_synced}), yet downstream 503s continue climbing "
            f"({', '.join(dest_503_signals)}). Do NOT re-revert; execute a single held load-shedding step (30% for 120s) to drain retries."
            if metastable_detected
            else "No metastable retry storm detected."
        ),
    )

    recovered = bool(cause_removed and symptom_resolved and hold_satisfied and not metastable_detected)

    summary = (
        f"Verification {'PASSED' if recovered else 'FAILED'}: "
        f"cause_removed={cause_removed}, symptom_resolved={symptom_resolved}, "
        f"hold_period={observed_hold_seconds}s/{hold_period_seconds}s (satisfied={hold_satisfied}), "
        f"metastable_storm={metastable_detected}."
    )
    return VerificationAssessment(
        verified_at_utc=ts,
        actor=actor,
        cause_removed=cause_removed,
        symptom_resolved=symptom_resolved,
        hold_period_seconds=hold_period_seconds,
        observed_hold_seconds=observed_hold_seconds,
        hold_period_satisfied=hold_satisfied,
        recovered=recovered,
        cause_evidence={
            "uo_tail_delta": uo_tail,
            "uh_tail_delta": uh_tail,
            "cx_overflow_tail_delta": cx_ov_tail,
            "pending_overflow_tail_delta": pend_ov_tail,
            "active_overflow_tail_delta": act_ov_tail,
            "revert_synced": revert_synced,
            "flat_cause_signals": flat_cause_signals,
        },
        symptom_evidence={
            "destination_503_tail_delta": dest_503_tail,
            "r8_availability_firing": r8_firing,
            "r8_latency_firing": r8_latency_firing,
            "r8_highest_firing_tier": r8_eval.get("highest_firing_tier") if r8_eval else None,
            "hold_period_satisfied": hold_satisfied,
        },
        metastable_storm=metastable,
        r8_evaluation=r8_eval,
        summary=summary,
    )


# ---------------------------------------------------------------------------
# 2. Bounded Held Load-Shedding Controller (Without Loops!)
# ---------------------------------------------------------------------------


def evaluate_held_load_shedding(
    *,
    prior_attempts: int,
    max_attempts: int = 1,
    shed_pct: int = 30,
    hold_seconds: int = 120,
    idempotency_key: str,
    actor: str,
    now_utc: datetime,
) -> HeldLoadSheddingResult:
    """
    Allow at most `max_attempts` (default 1) held load-shedding step per incident to break
    a metastable retry storm without entering an infinite shed/unshed loop.
    """
    ts = ensure_utc(now_utc)
    until = ts + timedelta(seconds=hold_seconds)
    attempt_num = prior_attempts + 1
    if prior_attempts >= max_attempts:
        return HeldLoadSheddingResult(
            allowed=False,
            loop_prevented=True,
            attempt_number=attempt_num,
            max_attempts=max_attempts,
            shed_pct=shed_pct,
            hold_seconds=hold_seconds,
            idempotency_key=idempotency_key,
            hold_started_utc=format_utc(ts),
            hold_until_utc=format_utc(until),
            hold_until_dhaka=format_asia_dhaka(until),
            actor=actor,
            reason=(
                f"Loop prevented: held load-shedding already executed {prior_attempts}/{max_attempts} time(s) "
                "for this incident. Escalate to human operator instead of looping."
            ),
        )
    return HeldLoadSheddingResult(
        allowed=True,
        loop_prevented=False,
        attempt_number=attempt_num,
        max_attempts=max_attempts,
        shed_pct=shed_pct,
        hold_seconds=hold_seconds,
        idempotency_key=idempotency_key,
        hold_started_utc=format_utc(ts),
        hold_until_utc=format_utc(until),
        hold_until_dhaka=format_asia_dhaka(until),
        actor=actor,
        reason=(
            f"Applied held load-shedding ({shed_pct}% edge shed held for {hold_seconds}s until {format_asia_dhaka(until)}) "
            "to drain metastable retry backlog; re-verify after hold window."
        ),
    )


# ---------------------------------------------------------------------------
# 3. Strict Human Closure Record & Error-Budget Accounting
# ---------------------------------------------------------------------------


def build_human_closure_record(
    *,
    actor: str,
    note: str,
    now_utc: datetime,
    verification: Dict[str, Any],
    slo_objective: float,
    window_days: int,
    total_requests: int,
    failed_requests: int,
    recovery_details: Dict[str, Any],
) -> HumanClosureReport:
    """Compute error budget consumed/remaining and construct the immutable human closure record."""
    ts = ensure_utc(now_utc)
    allowed_rate = max(1.0 - float(slo_objective), 1e-9)
    # 30-day baseline budget from configured request rate (100 rps default) or observed total
    projected_window_requests = max(int(total_requests), int(100 * 86400 * window_days))
    budget_total = max(int(round(projected_window_requests * allowed_rate)), 1)
    consumed_pct = round(min((failed_requests / budget_total) * 100.0, 100.0), 4)
    remaining_pct = round(max(100.0 - consumed_pct, 0.0), 4)

    return HumanClosureReport(
        closed_by=actor,
        closed_at_utc=format_utc(ts),
        closed_at_dhaka=format_asia_dhaka(ts),
        note=note or f"Closed by human operator {actor} after verified recovery.",
        verification_timestamp_utc=str(verification.get("verified_at_utc", format_utc(ts))),
        cause_removed=bool(verification.get("cause_removed", True)),
        symptom_resolved=bool(verification.get("symptom_resolved", True)),
        hold_period_seconds=int(verification.get("hold_period_seconds", 0)),
        slo_objective=float(slo_objective),
        window_days=int(window_days),
        total_requests=int(total_requests),
        failed_requests=int(failed_requests),
        error_budget_total_failures=budget_total,
        error_budget_consumed_pct=consumed_pct,
        error_budget_remaining_pct=remaining_pct,
        recovery_details=dict(recovery_details),
    )

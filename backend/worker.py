"""
Section 14A/14B/14C Runtime Operations State:
- Separate worker state (running/stalled) & queued remediation execution
- Platform self-observability (request count, measured latency percentiles, action counts)
- Three required Section 14B alerts with condition, window, recovery condition, firing/clearing evidence
- Dual telemetry path failover (primary -> backup -> labelled read-only degraded mode)
- Fail-closed state store check & bounded polling tracking
"""
import time
from collections import deque
from typing import Any, Callable, Deque, Dict, List, Optional

from backend.domain.time_utils import to_bst_iso, to_utc_iso


class OpsRuntime:
    def __init__(self) -> None:
        # 14A Worker & Queue
        self.worker_running: bool = True
        self.worker_stopped_at_monotonic: Optional[float] = None
        self.action_queue: Deque[Dict[str, Any]] = deque()
        self.action_success_count: int = 0
        self.action_failure_count: int = 0

        # 14C Telemetry paths & Fail-closed
        self.primary_telemetry_up: bool = True   # Path 1: request_observations
        self.backup_telemetry_up: bool = True    # Path 2: metric_series
        self.state_store_reachable: bool = True  # Fail-closed guard
        self.ai_mode: str = "semantic"           # semantic | llm | unavailable
        self.max_polls_per_cycle: int = 4        # Bounded amplification cap
        self.last_cycle_poll_count: int = 0

        # 14B Self-observability latency & request tracking
        self.total_api_requests: int = 0
        self.latency_samples_ms: Deque[float] = deque(maxlen=500)
        self.last_measured_route: str = "/api/incidents"

        # 14B Alert history (firing/clearing evidence)
        self.alert_history: List[Dict[str, Any]] = []
        self._alert_states: Dict[str, bool] = {
            "SLO_PAGE_BURN_ALERT": False,
            "WORKER_STALL_OR_QUEUE_AGE_ALERT": False,
            "CONTROLLER_REVERT_CONFLICT_ALERT": False,
        }

    def record_request_latency(self, route: str, elapsed_ms: float) -> None:
        self.total_api_requests += 1
        self.latency_samples_ms.append(round(elapsed_ms, 3))
        self.last_measured_route = route

    def get_active_telemetry_path(self) -> Dict[str, Any]:
        if self.primary_telemetry_up:
            return {
                "mode": "PRIMARY",
                "active_path": "primary:request_observations",
                "failover_active": False,
                "degraded_read_only": False,
            }
        if self.backup_telemetry_up:
            return {
                "mode": "BACKUP_FAILOVER",
                "active_path": "backup:metric_series",
                "failover_active": True,
                "degraded_read_only": False,
            }
        return {
            "mode": "DEGRADED_READ_ONLY",
            "active_path": None,
            "failover_active": True,
            "degraded_read_only": True,
        }

    def set_worker_running(self, running: bool, drain_callback: Optional[Callable[[Dict[str, Any]], Any]] = None) -> Dict[str, Any]:
        self.worker_running = running
        drained: List[Dict[str, Any]] = []
        if not running:
            self.worker_stopped_at_monotonic = time.monotonic()
        else:
            self.worker_stopped_at_monotonic = None
            if drain_callback:
                while self.action_queue:
                    job = self.action_queue.popleft()
                    try:
                        res = drain_callback(job)
                        drained.append({"job_id": job["job_id"], "status": "completed", "replayed": res.get("replayed", False)})
                    except Exception as exc:
                        self.action_failure_count += 1
                        drained.append({"job_id": job["job_id"], "status": "failed", "error": str(exc)})
        return {
            "worker_running": self.worker_running,
            "queue_depth": len(self.action_queue),
            "drained_jobs": drained,
        }

    def enqueue_action(self, incident_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        # Deduplicate queued items by idempotency_key so interrupted/replayed jobs never double-apply
        idem = payload.get("idempotency_key")
        for existing in self.action_queue:
            if existing["payload"].get("idempotency_key") == idem:
                return {"queued": True, "duplicate_suppressed": True, "job_id": existing["job_id"], "queue_depth": len(self.action_queue)}
        job = {
            "job_id": f"JOB-{int(time.time() * 1000)}-{len(self.action_queue) + 1}",
            "incident_id": incident_id,
            "payload": payload,
            "enqueued_at_monotonic": time.monotonic(),
            "enqueued_at_bst": to_bst_iso(),
        }
        self.action_queue.append(job)
        return {"queued": True, "duplicate_suppressed": False, "job_id": job["job_id"], "queue_depth": len(self.action_queue)}

    def get_queue_age_seconds(self) -> float:
        if not self.action_queue:
            if not self.worker_running and self.worker_stopped_at_monotonic is not None:
                return round(time.monotonic() - self.worker_stopped_at_monotonic, 2)
            return 0.0
        oldest = self.action_queue[0]["enqueued_at_monotonic"]
        return round(time.monotonic() - oldest, 2)

    def _percentile(self, vals: List[float], p: float) -> float:
        if not vals:
            return 0.0
        s = sorted(vals)
        idx = min(int(round((p / 100.0) * (len(s) - 1))), len(s) - 1)
        return round(s[idx], 3)

    def evaluate_alerts(self, incidents: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        """Evaluate the three required Section 14B alerts and log firing/clearing transitions."""
        open_incidents = [i for i in incidents if not i.get("closed")]

        # Alert 1: Indicator crosses page burn threshold
        burning_ids = [
            i["id"] for i in open_incidents
            if i.get("r1", {}).get("burn_rate", {}).get("is_burning_page_threshold")
        ]
        a1_firing = len(burning_ids) > 0

        # Alert 2: Worker stalls or action queue age exceeds threshold (30s or worker stopped)
        q_age = self.get_queue_age_seconds()
        a2_firing = (not self.worker_running) or (q_age > 30.0)

        # Alert 3: Self-healing controller reverts/contends with a platform action
        conflict_ids = [
            i["id"] for i in open_incidents
            if i.get("r4", {}).get("controller_conflict")
        ]
        a3_firing = len(conflict_ids) > 0

        definitions = [
            {
                "id": "SLO_PAGE_BURN_ALERT",
                "name": "Edge SLO Page Burn Threshold Exceeded",
                "condition": "User-visible burn rate >= 14.4x on 1h & 5m windows simultaneously",
                "observation_window": "1h long / 5m short",
                "recovery_condition": "Incident verified & closed or burn rate drops below 14.4x",
                "status": "FIRING" if a1_firing else "CLEARED",
                "evidence": f"Burning incidents: {', '.join(burning_ids)}" if a1_firing else "No open incidents burning Tier-1 threshold",
            },
            {
                "id": "WORKER_STALL_OR_QUEUE_AGE_ALERT",
                "name": "Analysis/Remediation Worker Stall or Queue Age",
                "condition": "Worker stopped OR oldest queued action age > 30s",
                "observation_window": "30s rolling check",
                "recovery_condition": "Worker healthy AND queue age <= 30s",
                "status": "FIRING" if a2_firing else "CLEARED",
                "evidence": f"worker_running={self.worker_running}, queue_depth={len(self.action_queue)}, queue_age_s={q_age}",
            },
            {
                "id": "CONTROLLER_REVERT_CONFLICT_ALERT",
                "name": "Self-Healing GitOps Controller Conflict",
                "condition": "Self-healing controller (e.g. ArgoCD) owns target mesh object and reverts out-of-band fix",
                "observation_window": "Immediate on plan/action evaluation",
                "recovery_condition": "Conflict escalated and resolved via GitOps PR",
                "status": "FIRING" if a3_firing else "CLEARED",
                "evidence": f"Contending incidents: {', '.join(conflict_ids)}" if a3_firing else "No active controller conflicts",
            },
        ]

        now_bst = to_bst_iso()
        for d in definitions:
            aid = d["id"]
            is_now = d["status"] == "FIRING"
            was = self._alert_states.get(aid, False)
            if is_now != was:
                self._alert_states[aid] = is_now
                self.alert_history.append({
                    "alert_id": aid,
                    "transition": "FIRED" if is_now else "CLEARED",
                    "timestamp_bst": now_bst,
                    "evidence": d["evidence"],
                })
        return definitions

    def get_observability_snapshot(self, incidents: List[Dict[str, Any]]) -> Dict[str, Any]:
        alerts = self.evaluate_alerts(incidents)
        samples = list(self.latency_samples_ms)
        return {
            "timestamp_utc": to_utc_iso(),
            "timestamp_bst": to_bst_iso(),
            "worker": {
                "running": self.worker_running,
                "queue_depth": len(self.action_queue),
                "queue_age_seconds": self.get_queue_age_seconds(),
                "action_success_count": self.action_success_count,
                "action_failure_count": self.action_failure_count,
            },
            "telemetry_paths": {
                "primary_request_path_up": self.primary_telemetry_up,
                "backup_metric_path_up": self.backup_telemetry_up,
                **self.get_active_telemetry_path(),
                "bounded_polling_max_per_cycle": self.max_polls_per_cycle,
                "last_cycle_poll_count": self.last_cycle_poll_count,
            },
            "resilience": {
                "state_store_reachable": self.state_store_reachable,
                "fail_closed_active": not self.state_store_reachable,
                "ai_mode": self.ai_mode,
            },
            "platform_performance": {
                "total_requests": self.total_api_requests,
                "sample_count": len(samples),
                "p50_latency_ms": self._percentile(samples, 50),
                "p95_latency_ms": self._percentile(samples, 95),
                "p99_latency_ms": self._percentile(samples, 99),
                "measurement_method": "FastAPI ASGI middleware wall-clock timer (in-process, concurrency=live)",
                "last_measured_route": self.last_measured_route,
            },
            "alerts": alerts,
            "alert_transitions": self.alert_history[-20:],
        }

    def reset(self) -> None:
        self.worker_running = True
        self.worker_stopped_at_monotonic = None
        self.action_queue.clear()
        self.action_success_count = 0
        self.action_failure_count = 0
        self.primary_telemetry_up = True
        self.backup_telemetry_up = True
        self.state_store_reachable = True
        self.ai_mode = "semantic"
        self.alert_history.clear()
        for k in self._alert_states:
            self._alert_states[k] = False

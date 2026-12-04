"""
Remediation port implementations (Section 19):
- SimulatedClusterRemediationAdapter (simulated cluster state ledger)
- GitPullRequestRemediationAdapter (GitOps-safe revert PR Saga step — never fights ArgoCD/Flux)
"""
from __future__ import annotations

from typing import Any, Dict, List

from chabagan.domain.models import RemediationAction, RemediationResult


class SimulatedClusterRemediationAdapter:
    def __init__(self) -> None:
        self.applied_log: List[Dict[str, Any]] = []

    def apply(self, action: RemediationAction, *, dry_run: bool = False) -> RemediationResult:
        details = {
            "mode": "simulated-cluster",
            "field": action.field,
            "from_value": action.from_value,
            "to_value": action.to_value,
            "dry_run": dry_run,
        }
        if not dry_run:
            self.applied_log.append({"idempotency_key": action.idempotency_key, **details})
        return RemediationResult(
            idempotency_key=action.idempotency_key,
            status="DRY_RUN_OK" if dry_run else "APPLIED",
            dry_run=dry_run,
            target=action.target,
            details=details,
        )

    def compensate(self, action: RemediationAction, prior_result: RemediationResult) -> RemediationResult:
        return RemediationResult(
            idempotency_key=f"{action.idempotency_key}:undo",
            status="COMPENSATED",
            dry_run=False,
            target=action.target,
            details={"reverted_from": action.to_value, "restored_to": action.from_value},
        )


class GitPullRequestRemediationAdapter:
    """GitOps-native remediation adapter: opens a field-level revert PR in infra/mesh."""

    def __init__(self, repo_name: str = "infra/mesh") -> None:
        self.repo_name = repo_name
        self.pull_requests: List[Dict[str, Any]] = []

    def apply(self, action: RemediationAction, *, dry_run: bool = False) -> RemediationResult:
        pr_number = len(self.pull_requests) + 101
        pr_record = {
            "pr_number": pr_number,
            "repository": self.repo_name,
            "branch": f"remediate/{action.idempotency_key}",
            "title": f"fix(mesh): restore {action.target} {action.field} ({action.from_value} -> {action.to_value})",
            "field_level_patch": True,
            "state": "PREVIEW" if dry_run else "OPEN_AWAITING_APPROVAL_AND_CI",
        }
        if not dry_run:
            self.pull_requests.append(pr_record)
        return RemediationResult(
            idempotency_key=action.idempotency_key,
            status="DRY_RUN_OK" if dry_run else "PR_OPENED",
            dry_run=dry_run,
            target=action.target,
            details=pr_record,
        )

    def compensate(self, action: RemediationAction, prior_result: RemediationResult) -> RemediationResult:
        return RemediationResult(
            idempotency_key=f"{action.idempotency_key}:close-pr",
            status="COMPENSATED",
            dry_run=False,
            target=action.target,
            details={"closed_pr": prior_result.details.get("pr_number"), "reason": "Saga compensation triggered"},
        )

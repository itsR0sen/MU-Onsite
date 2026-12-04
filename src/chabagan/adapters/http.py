"""
Driving HTTP Adapter (FastAPI) delegating exclusively to the IncidentCommand driving port.

Exposes all 14 docs/API.md endpoints at both root paths (`/services`, `/slo`, `/observations`,
`/incidents/...`, `/revisions`, `/history/{entity_id}`) and `/api/...` prefixes, with exact
Section 12 error envelope (`{"error", "message", "detail"}`) and strict field-type validation
before identifier resolution.
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional, Union

from fastapi import APIRouter, FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, StrictBool, StrictFloat, StrictInt, StrictStr

from chabagan.bootstrap import build_incident_command
from chabagan.domain.ports import IncidentCommand
from chabagan.domain.services import DomainError


class ReplayBody(BaseModel):
    scenario_id: StrictStr
    actor: StrictStr = "sre-demo@kolapata.example"
    corrected: StrictBool = True


class SloPatchBody(BaseModel):
    objective: Optional[Union[StrictFloat, StrictInt]] = None
    window_days: Optional[StrictInt] = None
    exclusions: Optional[Dict[str, StrictBool]] = None
    actor: StrictStr = "sre-demo@kolapata.example"


class PatchIncidentBody(BaseModel):
    severity: Optional[StrictStr] = None
    reason: Optional[StrictStr] = None
    move_to_review: StrictBool = False
    actor: StrictStr = "sre-demo@kolapata.example"


class AttributionBody(BaseModel):
    actor: StrictStr = "sre-demo@kolapata.example"
    decline: StrictBool = False
    reason: Optional[StrictStr] = None
    object_kind: Optional[StrictStr] = None
    object_name: Optional[StrictStr] = None
    field: Optional[StrictStr] = None
    previous_value: Optional[StrictStr] = None
    current_value: Optional[StrictStr] = None
    change_event: Optional[StrictStr] = None
    ruled_out: Optional[List[StrictStr]] = None
    mode: Optional[StrictStr] = None


class CreatePlanBody(BaseModel):
    actor: StrictStr = "sre-demo@kolapata.example"
    ladder_level: Optional[StrictStr] = None
    target: Optional[StrictStr] = None
    field: Optional[StrictStr] = None
    to_value: Optional[StrictStr] = None
    note: StrictStr = ""
    reject: StrictBool = False


class ApprovalBody(BaseModel):
    decision: StrictStr
    actor: StrictStr = "sre-demo@kolapata.example"
    note: StrictStr = ""
    plan_id: Optional[StrictStr] = None
    action_id: Optional[StrictStr] = None


class TakeoverBody(BaseModel):
    actor: StrictStr = "sre-demo@kolapata.example"
    note: StrictStr = ""


class ControlsBody(BaseModel):
    autonomy_level: Optional[StrictStr] = None
    kill_switch: Optional[StrictBool] = None
    actor: StrictStr = "sre-demo@kolapata.example"
    reason: StrictStr = ""


class ExecuteBody(BaseModel):
    plan_id: Optional[StrictStr] = None
    action_id: StrictStr = "ACT-1"
    action: Optional[StrictStr] = None
    target: Optional[StrictStr] = None
    actor: StrictStr = "sre-demo@kolapata.example"
    idempotency_key: StrictStr
    dry_run: StrictBool = False


class VerifyBody(BaseModel):
    actor: StrictStr = "sre-demo@kolapata.example"
    recovered: StrictBool = True
    reason: StrictStr = ""
    cause_removed: Optional[StrictBool] = None
    symptom_resolved: Optional[StrictBool] = None
    hold_period_seconds: StrictInt = 300
    observed_hold_seconds: StrictInt = 300
    use_r8_evaluator: StrictBool = False


class LoadShedBody(BaseModel):
    actor: StrictStr = "sre-demo@kolapata.example"
    idempotency_key: StrictStr
    shed_pct: StrictInt = 30
    hold_seconds: StrictInt = 120


class ClosureBody(BaseModel):
    actor: StrictStr = "sre-demo@kolapata.example"
    note: StrictStr = ""


class AgentRunBody(BaseModel):
    actor: StrictStr = "sre-demo@kolapata.example"
    dry_run: StrictBool = True


class GitOpsSagaBody(BaseModel):
    actor: StrictStr = "sre-demo@kolapata.example"
    idempotency_key: StrictStr
    ci_passed: StrictBool = True
    sync_status: StrictStr = "Synced"
    synced_revision: Optional[StrictStr] = None
    cause_removed: StrictBool = True
    symptom_resolved: StrictBool = True
    observation_elapsed_seconds: Optional[StrictInt] = None
    post_sync_regression_detected: StrictBool = False
    whole_commit_revert: StrictBool = False
    uncertain: StrictBool = False
    uncertainty_reason: StrictStr = ""


def _build_router(cmd: IncidentCommand) -> APIRouter:
    router = APIRouter()

    @router.get("/health")
    def health() -> Dict[str, Any]:
        return cmd.get_health()

    @router.get("/health/live")
    def health_live() -> Dict[str, Any]:
        return cmd.get_liveness()

    @router.get("/health/ready")
    def health_ready() -> JSONResponse:
        status = cmd.get_readiness()
        return JSONResponse(status_code=200 if status.get("ready") else 503, content=status)

    @router.get("/observability")
    def observability() -> Dict[str, Any]:
        return cmd.get_observability()

    @router.get("/metrics")
    def metrics_prometheus() -> PlainTextResponse:
        return PlainTextResponse(
            content=cmd.get_metrics_prometheus(),
            media_type="text/plain; version=0.0.4; charset=utf-8",
        )

    @router.get("/controls")
    def get_controls() -> Dict[str, Any]:
        return cmd.get_controls()

    @router.post("/controls")
    def update_controls(body: ControlsBody) -> Dict[str, Any]:
        return cmd.update_controls(
            autonomy_level=body.autonomy_level,
            kill_switch=body.kill_switch,
            actor=body.actor,
            reason=body.reason,
        )

    @router.get("/scenarios")
    def scenarios(corrected: bool = Query(default=True)) -> Dict[str, Any]:
        return {"scenarios": cmd.list_scenarios(corrected=corrected), "corrected": corrected}

    @router.post("/scenarios/replay")
    def replay(body: ReplayBody) -> Dict[str, Any]:
        return cmd.replay_scenario(body.scenario_id, actor=body.actor, corrected=body.corrected)

    # 1. GET /services
    @router.get("/services")
    def list_services() -> Dict[str, Any]:
        return cmd.list_services()

    # 2. GET /slo & PATCH /slo/{service}
    @router.get("/slo")
    def get_slo() -> Dict[str, Any]:
        return cmd.get_slo_config()

    @router.patch("/slo/{service}")
    def patch_slo(service: str, body: SloPatchBody) -> Dict[str, Any]:
        return cmd.update_slo_config(
            service,
            objective=float(body.objective) if body.objective is not None else None,
            window_days=body.window_days,
            exclusions=body.exclusions,
            actor=body.actor,
        )

    # 3. GET /observations
    @router.get("/observations")
    def get_observations(
        scenario_id: Optional[str] = Query(default=None),
        incident_id: Optional[str] = Query(default=None),
        corrected: bool = Query(default=True),
        limit: int = Query(default=20, ge=1, le=500),
    ) -> Dict[str, Any]:
        return cmd.get_observations(
            scenario_id=scenario_id,
            incident_id=incident_id,
            corrected=corrected,
            limit=limit,
        )

    # 4. GET /incidents
    @router.get("/incidents")
    def list_incidents(
        severity: Optional[str] = Query(default=None),
        status: Optional[str] = Query(default=None),
        service: Optional[str] = Query(default=None),
    ) -> Dict[str, Any]:
        return {"incidents": cmd.list_incidents(severity=severity, status=status, service=service)}

    # 5. GET /incidents/{incident_id} & evidence-graph
    @router.get("/incidents/{incident_id}")
    def get_incident(incident_id: str) -> Dict[str, Any]:
        return cmd.get_incident(incident_id)

    @router.get("/incidents/{incident_id}/evidence-graph")
    def get_evidence_graph(incident_id: str) -> Dict[str, Any]:
        return cmd.get_evidence_graph(incident_id)

    @router.get("/incidents/{incident_id}/attribution")
    def get_r10_attribution(incident_id: str) -> Dict[str, Any]:
        return cmd.get_r10_attribution(incident_id)

    @router.get("/incidents/{incident_id}/blast-radius")
    def get_blast_radius(incident_id: str) -> Dict[str, Any]:
        return cmd.get_blast_radius(incident_id)

    @router.post("/incidents/{incident_id}/agent/run")
    def run_agent(incident_id: str, body: AgentRunBody) -> Dict[str, Any]:
        return cmd.run_agent_loop(incident_id, actor=body.actor, dry_run=body.dry_run)

    @router.get("/incidents/{incident_id}/trajectory")
    def get_trajectory(incident_id: str) -> Dict[str, Any]:
        return cmd.get_trajectory(incident_id)

    @router.get("/recovery-ladder")
    def get_recovery_ladder() -> Dict[str, Any]:
        return cmd.get_recovery_ladder()

    @router.get("/incidents/{incident_id}/safety-check")
    def get_safety_check(
        incident_id: str,
        execution_mode: str = Query(default="out_of_band"),
        ladder_level: str = Query(default="roll_back"),
    ) -> Dict[str, Any]:
        return cmd.get_safety_check(
            incident_id,
            execution_mode=execution_mode,
            ladder_level=ladder_level,
        )

    @router.post("/incidents/{incident_id}/saga")
    def run_gitops_saga(incident_id: str, body: GitOpsSagaBody) -> Dict[str, Any]:
        return cmd.execute_gitops_saga(
            incident_id,
            actor=body.actor,
            idempotency_key=body.idempotency_key,
            ci_passed=body.ci_passed,
            sync_status=body.sync_status,
            synced_revision=body.synced_revision,
            cause_removed=body.cause_removed,
            symptom_resolved=body.symptom_resolved,
            observation_elapsed_seconds=body.observation_elapsed_seconds,
            post_sync_regression_detected=body.post_sync_regression_detected,
            whole_commit_revert=body.whole_commit_revert,
            uncertain=body.uncertain,
            uncertainty_reason=body.uncertainty_reason,
        )

    @router.get("/incidents/{incident_id}/saga")
    def get_gitops_saga(incident_id: str) -> Dict[str, Any]:
        return cmd.get_saga(incident_id)

    # 6. POST /incidents/{incident_id}/attribution
    @router.post("/incidents/{incident_id}/attribution")
    def submit_attribution(incident_id: str, body: AttributionBody) -> Dict[str, Any]:
        return cmd.submit_attribution(
            incident_id,
            actor=body.actor,
            decline=body.decline,
            reason=body.reason,
            object_kind=body.object_kind,
            object_name=body.object_name,
            field=body.field,
            previous_value=body.previous_value,
            current_value=body.current_value,
            change_event=body.change_event,
            ruled_out=body.ruled_out,
            mode=body.mode,
        )

    # 7. PATCH /incidents/{incident_id}
    @router.patch("/incidents/{incident_id}")
    def patch_incident(incident_id: str, body: PatchIncidentBody) -> Dict[str, Any]:
        return cmd.patch_incident(
            incident_id,
            severity=body.severity,
            reason=body.reason,
            move_to_review=body.move_to_review,
            actor=body.actor,
        )

    # 8. POST & PATCH /incidents/{incident_id}/plans
    @router.post("/incidents/{incident_id}/plans")
    @router.patch("/incidents/{incident_id}/plans")
    def create_plan(incident_id: str, body: CreatePlanBody) -> Dict[str, Any]:
        return cmd.create_plan(
            incident_id,
            actor=body.actor,
            ladder_level=body.ladder_level,
            target=body.target,
            field=body.field,
            to_value=body.to_value,
            note=body.note,
            reject=body.reject,
        )

    # 9. POST /incidents/{incident_id}/approvals & takeover
    @router.post("/incidents/{incident_id}/approvals")
    def approve(incident_id: str, body: ApprovalBody) -> Dict[str, Any]:
        return cmd.approve_or_reject(
            incident_id,
            decision=body.decision,
            actor=body.actor,
            note=body.note,
            plan_id=body.plan_id,
            action_id=body.action_id,
        )

    @router.post("/incidents/{incident_id}/takeover")
    def takeover(incident_id: str, body: TakeoverBody) -> Dict[str, Any]:
        return cmd.takeover_incident(
            incident_id,
            actor=body.actor,
            note=body.note,
        )

    # 10. POST /incidents/{incident_id}/actions
    @router.post("/incidents/{incident_id}/actions")
    def execute(incident_id: str, body: ExecuteBody) -> Dict[str, Any]:
        return cmd.execute_remediation(
            incident_id,
            plan_id=body.plan_id,
            action_id=body.action_id,
            action=body.action,
            target=body.target,
            actor=body.actor,
            idempotency_key=body.idempotency_key,
            dry_run=body.dry_run,
        )

    # 11. POST /incidents/{incident_id}/verification & held load-shedding
    @router.post("/incidents/{incident_id}/verification")
    def verify(incident_id: str, body: VerifyBody) -> Dict[str, Any]:
        return cmd.verify_recovery(
            incident_id,
            actor=body.actor,
            recovered=body.recovered,
            reason=body.reason,
            cause_removed=body.cause_removed,
            symptom_resolved=body.symptom_resolved,
            hold_period_seconds=body.hold_period_seconds,
            observed_hold_seconds=body.observed_hold_seconds,
            use_r8_evaluator=body.use_r8_evaluator,
        )

    @router.post("/incidents/{incident_id}/load-shed")
    def load_shed(incident_id: str, body: LoadShedBody) -> Dict[str, Any]:
        return cmd.apply_held_load_shedding(
            incident_id,
            actor=body.actor,
            idempotency_key=body.idempotency_key,
            shed_pct=body.shed_pct,
            hold_seconds=body.hold_seconds,
        )

    @router.get("/outbox")
    def list_outbox(
        aggregate_id: Optional[str] = Query(default=None),
        status: Optional[str] = Query(default=None),
    ) -> Dict[str, Any]:
        return cmd.list_outbox(aggregate_id=aggregate_id, status=status)

    @router.post("/outbox/dispatch")
    def dispatch_outbox(limit: int = Query(default=20, ge=1, le=200)) -> Dict[str, Any]:
        return cmd.dispatch_outbox(limit=limit)

    # 12. POST /incidents/{incident_id}/closure
    @router.post("/incidents/{incident_id}/closure")
    def close(incident_id: str, body: ClosureBody) -> Dict[str, Any]:
        return cmd.close_incident(incident_id, actor=body.actor, note=body.note)

    # 13. GET /revisions
    @router.get("/revisions")
    def list_revisions(
        repository: Optional[str] = Query(default=None),
        path: Optional[str] = Query(default=None),
        scenario_id: Optional[str] = Query(default=None),
        corrected: bool = Query(default=True),
    ) -> Dict[str, Any]:
        return cmd.list_revisions(
            repository=repository,
            path=path,
            scenario_id=scenario_id,
            corrected=corrected,
        )

    # 14. GET /history/{entity_id}
    @router.get("/history/{entity_id}")
    def get_history(entity_id: str) -> Dict[str, Any]:
        return cmd.get_history(entity_id)

    return router


def create_hexagonal_app(command: Optional[IncidentCommand] = None) -> FastAPI:
    app = FastAPI(
        title="CHA-BAGAN OPS AI (Hexagonal API)",
        version="0.3.0",
        description="Hexagonal FastAPI driving adapter implementing all 14 docs/API.md endpoints.",
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )
    cmd = command or build_incident_command()
    app.state.command = cmd

    @app.middleware("http")
    async def observe_http_requests(request: Request, call_next):  # type: ignore[no-untyped-def]
        response = await call_next(request)
        rec = getattr(cmd, "telemetry_recorder", None)
        if rec is not None:
            rec.record_http_request(response.status_code)
            response.headers["X-Instance-Id"] = rec.instance_id
        return response

    @app.exception_handler(DomainError)
    async def handle_domain_error(_req: Request, exc: DomainError) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={"error": exc.code, "message": exc.message, "detail": exc.detail},
        )

    @app.exception_handler(RequestValidationError)
    async def handle_request_validation_error(_req: Request, exc: RequestValidationError) -> JSONResponse:
        first = exc.errors()[0] if exc.errors() else {}
        loc = ".".join(str(p) for p in first.get("loc", []))
        msg = first.get("msg", "Request payload failed schema/type validation.")
        return JSONResponse(
            status_code=422,
            content={
                "error": "INVALID_INPUT",
                "message": f"Invalid field '{loc}': {msg}" if loc else msg,
                "detail": "Field presence and types are validated before identifier resolution; fix the request body and retry.",
            },
        )

    router = _build_router(cmd)
    app.include_router(router)
    app.include_router(router, prefix="/api")

    return app


app = create_hexagonal_app()

"""FastAPI application for CHA-BAGAN OPS AI (Complete Sections 1-16)."""
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, Query, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from backend.service import ChaBaganService, PlatformError

ROOT_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = ROOT_DIR / "static"


class ReplayRequest(BaseModel):
    scenario_id: str
    actor: str = "sre-demo@kolapata.example"
    corrected: bool = False
    ai_mode: Optional[str] = None
    custom_override: Optional[Dict[str, Any]] = None


class SloUpdateRequest(BaseModel):
    objective: Optional[float] = None
    window_days: Optional[int] = None
    exclusions: Optional[Dict[str, bool]] = None
    actor: str = "sre-demo@kolapata.example"


class AttributionRequest(BaseModel):
    decline: bool = False
    reason: Optional[str] = None
    object_kind: Optional[str] = None
    object_name: Optional[str] = None
    field: Optional[str] = None
    previous_value: Optional[str] = None
    current_value: Optional[str] = None
    change_event: Optional[str] = None
    actor: str = "sre-demo@kolapata.example"
    ruled_out: Optional[List[str]] = None


class PatchIncidentRequest(BaseModel):
    severity: Optional[str] = None
    reason: Optional[str] = None
    move_to_review: bool = False
    actor: str = "sre-demo@kolapata.example"


class PlanRequest(BaseModel):
    actor: str = "sre-demo@kolapata.example"


class ApprovalRequest(BaseModel):
    decision: str
    actor: str = "sre-demo@kolapata.example"
    note: str = ""


class ExecuteActionRequest(BaseModel):
    plan_id: str
    action_id: str
    action: str
    actor: str
    idempotency_key: str
    target: Optional[str] = None


class VerifyRequest(BaseModel):
    actor: str = "platform-verifier"


class ClosureRequest(BaseModel):
    actor: str = "sre-demo@kolapata.example"
    note: str = ""


class ReopenRequest(BaseModel):
    actor: str = "sre-demo@kolapata.example"
    reason: str = "Recovery did not hold"


class AnalyzeTextRequest(BaseModel):
    fault_description: str
    commit_message: str = ""
    author: str = "operator@kolapata.example"


class WorkerToggleRequest(BaseModel):
    running: bool


class TelemetryToggleRequest(BaseModel):
    primary_up: bool = True
    backup_up: bool = True


class FailClosedToggleRequest(BaseModel):
    state_store_reachable: bool = True


class AiModeToggleRequest(BaseModel):
    mode: str = "semantic"  # semantic | llm | unavailable


def create_app(db_path: Optional[Path] = None) -> FastAPI:
    app = FastAPI(
        title="CHA-BAGAN OPS AI",
        description="Agentic AI Incident Commander for a Service Mesh (Sections 1-16)",
        version="2.0.0",
    )
    svc = ChaBaganService(ROOT_DIR, db_path=db_path)
    app.state.service = svc

    @app.middleware("http")
    async def latency_middleware(request: Request, call_next):
        t0 = time.perf_counter()
        response = await call_next(request)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        if request.url.path.startswith("/api/"):
            svc.ops.record_request_latency(request.url.path, elapsed_ms)
        return response

    @app.exception_handler(PlatformError)
    async def platform_error_handler(_request: Request, exc: PlatformError) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={"error": exc.code, "message": exc.message, "detail": exc.detail},
        )

    # --- Health & Readiness (14A / R6) ---
    @app.get("/api/health")
    def get_health() -> Dict[str, Any]:
        return svc.get_health()

    @app.get("/api/ready")
    def get_ready() -> JSONResponse:
        h = svc.get_health()
        code = 200 if h["ready"] else 503
        return JSONResponse(status_code=code, content=h)

    # --- Section 11: All 14 Suggested Endpoints ---
    @app.get("/api/services")
    def get_services() -> Dict[str, Any]:
        cfg = svc.get_config()
        return {
            "edge_request_path": cfg["edge_request_path"],
            "services": cfg["services"],
            "dependencies": cfg["dependencies"],
            "demo_roles": cfg["demo_roles"],
        }

    @app.get("/api/slo")
    def get_slo() -> Dict[str, Any]:
        cfg = svc.get_config()
        return {
            "slo_defaults": cfg["slo_defaults"],
            "service_slos": cfg["service_slos"],
            "platform": cfg["platform"],
        }

    @app.patch("/api/slo/{service}")
    def patch_slo(service: str, body: SloUpdateRequest) -> Dict[str, Any]:
        return svc.update_slo_config(
            service=service,
            objective=body.objective,
            window_days=body.window_days,
            exclusions=body.exclusions,
            actor=body.actor,
        )

    @app.get("/api/observations")
    def get_observations(
        scenario_id: Optional[str] = Query(default=None),
        incident_id: Optional[str] = Query(default=None),
        limit: int = Query(default=20, ge=1, le=200),
    ) -> Dict[str, Any]:
        return svc.get_observations_for_window(scenario_id=scenario_id, incident_id=incident_id, limit=limit)

    @app.get("/api/revisions")
    def get_revisions(
        repository: Optional[str] = Query(default=None),
        path: Optional[str] = Query(default=None),
        scenario_id: Optional[str] = Query(default=None),
    ) -> Dict[str, Any]:
        return svc.list_revisions(repository=repository, path=path, scenario_id=scenario_id)

    @app.get("/api/scenarios")
    def get_scenarios(corrected: bool = Query(default=False)) -> Dict[str, Any]:
        return {"scenarios": svc.list_scenarios(corrected=corrected), "corrected": corrected}

    @app.post("/api/scenarios/replay")
    def replay_scenario(body: ReplayRequest) -> Dict[str, Any]:
        return svc.replay_scenario(
            scenario_id=body.scenario_id,
            actor=body.actor,
            custom_override=body.custom_override,
            corrected=body.corrected,
            ai_mode=body.ai_mode,
        )

    @app.get("/api/incidents")
    def list_incidents(
        severity: Optional[str] = Query(default=None),
        status: Optional[str] = Query(default=None),
        service: Optional[str] = Query(default=None),
    ) -> Dict[str, Any]:
        items = svc.store.list_incidents(severity=severity, status=status, service=service)
        return {"incidents": items}

    @app.get("/api/incidents/{incident_id}")
    def get_incident(incident_id: str) -> Dict[str, Any]:
        return svc.get_incident_detail(incident_id)

    @app.patch("/api/incidents/{incident_id}")
    def patch_incident(incident_id: str, body: PatchIncidentRequest) -> Dict[str, Any]:
        return svc.patch_incident(incident_id, body.model_dump())

    @app.post("/api/incidents/{incident_id}/attribution")
    def post_attribution(incident_id: str, body: AttributionRequest) -> Dict[str, Any]:
        return svc.update_attribution(incident_id, body.model_dump())

    @app.post("/api/incidents/{incident_id}/plans")
    def post_plan(incident_id: str, body: PlanRequest) -> Dict[str, Any]:
        return svc.create_plan(incident_id, actor=body.actor)

    @app.post("/api/incidents/{incident_id}/approvals")
    def post_approval(incident_id: str, body: ApprovalRequest) -> Dict[str, Any]:
        return svc.handle_approval(incident_id, body.decision, body.actor, body.note)

    @app.post("/api/incidents/{incident_id}/actions")
    def post_action(incident_id: str, body: ExecuteActionRequest) -> Dict[str, Any]:
        return svc.execute_action(incident_id, body.model_dump())

    @app.post("/api/incidents/{incident_id}/verification")
    def post_verification(incident_id: str, body: VerifyRequest) -> Dict[str, Any]:
        return svc.verify_recovery(incident_id, actor=body.actor)

    @app.post("/api/incidents/{incident_id}/closure")
    def post_closure(incident_id: str, body: ClosureRequest) -> Dict[str, Any]:
        return svc.close_incident(incident_id, actor=body.actor, note=body.note)

    @app.post("/api/incidents/{incident_id}/reopen")
    def post_reopen(incident_id: str, body: ReopenRequest) -> Dict[str, Any]:
        return svc.reopen_incident(incident_id, actor=body.actor, reason=body.reason)

    @app.get("/api/history/{entity_id}")
    def get_history(entity_id: str) -> Dict[str, Any]:
        return {"entity_id": entity_id, "events": svc.store.get_history(entity_id)}

    # --- Section 7 AI Rephrasing & Adapter Control ---
    @app.post("/api/ai/analyze-text")
    def post_analyze_text(body: AnalyzeTextRequest) -> Dict[str, Any]:
        return svc.analyze_text(body.fault_description, body.commit_message, body.author)

    # --- Section 14A/14B/14C Live Observability & Resilience Controls ---
    @app.get("/api/observability")
    def get_observability() -> Dict[str, Any]:
        return svc.ops.get_observability_snapshot(svc.store.list_incidents())

    @app.post("/api/ops/worker")
    def post_ops_worker(body: WorkerToggleRequest) -> Dict[str, Any]:
        return svc.toggle_worker(body.running)

    @app.post("/api/ops/telemetry")
    def post_ops_telemetry(body: TelemetryToggleRequest) -> Dict[str, Any]:
        svc.ops.primary_telemetry_up = body.primary_up
        svc.ops.backup_telemetry_up = body.backup_up
        return svc.ops.get_active_telemetry_path()

    @app.post("/api/ops/fail-closed")
    def post_ops_fail_closed(body: FailClosedToggleRequest) -> Dict[str, Any]:
        svc.ops.state_store_reachable = body.state_store_reachable
        return {"state_store_reachable": svc.ops.state_store_reachable, "fail_closed_active": not svc.ops.state_store_reachable}

    @app.post("/api/ops/ai-mode")
    def post_ops_ai_mode(body: AiModeToggleRequest) -> Dict[str, Any]:
        if body.mode not in ("semantic", "llm", "unavailable"):
            raise PlatformError(422, "INVALID_AI_MODE", f"Unknown AI mode '{body.mode}'.", "Use semantic, llm, or unavailable.")
        svc.ops.ai_mode = body.mode
        return {"ai_mode": svc.ops.ai_mode}

    @app.post("/api/reset")
    def reset_demo() -> Dict[str, Any]:
        svc.store.reset_all()
        svc.ops.reset()
        return {"status": "reset_complete"}

    if STATIC_DIR.exists():
        app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    @app.get("/")
    def index() -> FileResponse:
        return FileResponse(str(STATIC_DIR / "index.html"))

    return app


app = create_app()

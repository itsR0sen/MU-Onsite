import express from "express";
import { createRequestLoggerMiddleware } from "./middleware/requestLogger.js";

// Wrap async Express route handlers to forward rejections to error middleware
function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/**
 * Express REST API (stateless). Mounted at both `/api` and `/` so nginx, Vite,
 * and direct curl/supertest requests all resolve identically.
 */
export function createApp(container) {
  const { incidentService, instanceId, selfTelemetry, logger } = container;
  const app = express();

  app.use(createRequestLoggerMiddleware({ logger, instanceId }));
  app.use(express.json({ limit: "2mb" }));
  app.use((req, res, next) => {
    if (selfTelemetry) selfTelemetry.recordHttpRequest();
    next();
  });

  const router = express.Router();

  // Health, readiness, OpenMetrics, service catalog, and SLO routes
  router.get("/healthz", (req, res) => {
    res.json({ ok: true, instanceId });
  });

  router.get("/metrics", (req, res) => {
    const body = selfTelemetry ? selfTelemetry.renderOpenMetrics() : "";
    res.type("text/plain; version=0.0.4; charset=utf-8").send(body);
  });

  router.get(
    "/readyz",
    asyncHandler(async (req, res) => {
      const status = await incidentService.getReadyz();
      res.status(status.ok ? 200 : 503).json(status);
    })
  );

  router.get("/services", (req, res) => {
    res.json(incidentService.getServices());
  });

  router.get(
    "/slo",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.getSlo());
    })
  );

  router.patch(
    "/slo",
    asyncHandler(async (req, res) => {
      const actor = req.header("X-Actor-Role") || "SRE";
      res.json(await incidentService.patchSlo(req.body || {}, actor));
    })
  );

  router.get(
    "/slo/export",
    asyncHandler(async (req, res) => {
      const format = req.query.format || "openslo";
      const yamlText = await incidentService.exportSlo(format);
      res.type("text/yaml").send(yamlText);
    })
  );

  // Scenario replay and raw observation/revision inspection routes
  router.post(
    "/scenarios/:id/replay",
    asyncHandler(async (req, res) => {
      const actor = req.header("X-Actor-Role") || "SRE";
      const readingMode = req.body?.readingMode ?? req.body?.reading_mode ?? "corrected";
      const inc = await incidentService.replayScenario(req.params.id, {
        readingMode,
        actor,
        fixturesDir: req.body?.fixturesDir,
      });
      res.status(200).json(inc);
    })
  );

  router.get(
    "/observations",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.getObservations(req.query.incidentId));
    })
  );

  router.get(
    "/revisions",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.getRevisions());
    })
  );

  // Incident lifecycle routes: list, inspect, attribute, approve, act, verify, and close
  router.get(
    "/incidents",
    asyncHandler(async (req, res) => {
      res.json(
        await incidentService.listIncidents({
          status: req.query.status,
          severity: req.query.severity,
          service: req.query.service,
        })
      );
    })
  );

  router.get(
    "/incidents/:id",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.getIncident(req.params.id));
    })
  );

  router.patch(
    "/incidents/:id",
    asyncHandler(async (req, res) => {
      const actor = req.header("X-Actor-Role") || "SRE";
      res.json(await incidentService.patchIncident(req.params.id, req.body || {}, actor));
    })
  );

  router.post(
    "/incidents/:id/attribution",
    asyncHandler(async (req, res) => {
      const actor = req.header("X-Actor-Role") || "SRE";
      res.json(await incidentService.submitAttribution(req.params.id, req.body || {}, actor));
    })
  );

  router.post(
    "/incidents/:id/plans",
    asyncHandler(async (req, res) => {
      const actor = req.header("X-Actor-Role") || "SRE";
      res.json(await incidentService.approvePlan(req.params.id, req.body || {}, actor));
    })
  );

  router.post(
    "/incidents/:id/approvals",
    asyncHandler(async (req, res) => {
      const role = req.header("X-Actor-Role") || "SRE";
      res.json(await incidentService.approvePlan(req.params.id, { ...(req.body || {}), role }, role));
    })
  );

  router.post(
    "/incidents/:id/actions",
    asyncHandler(async (req, res) => {
      const role = req.header("X-Actor-Role") || "SRE";
      const result = await incidentService.executeAction(req.params.id, req.body || {}, {
        role,
        actor: req.body?.actor || role,
      });
      res.status(200).json(result);
    })
  );

  router.post(
    "/incidents/:id/verification",
    asyncHandler(async (req, res) => {
      const actor = req.header("X-Actor-Role") || "SRE";
      res.json(await incidentService.verifyRecovery(req.params.id, req.body || {}, actor));
    })
  );

  router.post(
    "/incidents/:id/closure",
    asyncHandler(async (req, res) => {
      const actor = req.header("X-Actor-Role") || "SRE";
      res.json(await incidentService.closeIncident(req.params.id, req.body || {}, actor));
    })
  );

  router.get(
    "/incidents/:id/trajectory",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.getTrajectory(req.params.id));
    })
  );

  router.get(
    "/incidents/:id/pir",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.getPir(req.params.id));
    })
  );

  // Audit history, global kill switch, and platform meta-health routes
  router.get(
    "/history/:entityId",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.getHistory(req.params.entityId));
    })
  );

  router.post(
    "/agent/kill-switch",
    asyncHandler(async (req, res) => {
      const actor = req.body?.actor || req.header("X-Actor-Role") || "SRE";
      res.json(await incidentService.setKillSwitch({ ...(req.body || {}), actor }));
    })
  );

  router.get(
    "/meta/health",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.getMetaHealth());
    })
  );

  router.post(
    "/meta/collector-outage",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.reportCollectorOutage(req.body || {}));
    })
  );

  app.use("/api", router);
  app.use("/", router);

  // Standard structured error handler: { error, message, detail }
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    const payload = err.payload || {
      error: err.code || `HTTP_${status}`,
      message: err.message || "Internal server error",
      detail: err.detail || "",
    };
    res.status(status).json(payload);
  });

  return app;
}

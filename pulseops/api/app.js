import express from "express";
import { createRequestLoggerMiddleware } from "./middleware/requestLogger.js";
import { roleContextMiddleware } from "./middleware/roleContext.js";
import { createErrorHandler } from "./middleware/errorHandler.js";
import { createEvaluationController } from "./controllers/evaluationController.js";
import { createEvidenceController } from "./controllers/evidenceController.js";
import { createPlatformController } from "./controllers/platformController.js";
import { createEvaluationRoutes } from "./routes/evaluationRoutes.js";
import { createEvidenceRoutes } from "./routes/evidenceRoutes.js";
import { createIncidentRoutes } from "./routes/incidentRoutes.js";
import { createPlatformRoutes } from "./routes/platformRoutes.js";

/**
 * Express REST API (stateless). Mounted at both `/api` and `/` so nginx, Vite,
 * and direct curl/supertest requests all resolve identically.
 * Controllers never talk to PostgreSQL, Prometheus, Git, or the LLM directly;
 * all dependencies enter through `container`.
 */
export function createApp(container) {
  const { incidentService, evaluationService, instanceId, selfTelemetry, logger } = container;
  const app = express();

  app.use(createRequestLoggerMiddleware({ logger, instanceId }));
  app.use(roleContextMiddleware);
  app.use(express.json({ limit: "5mb" }));
  app.use((req, res, next) => {
    if (selfTelemetry) selfTelemetry.recordHttpRequest();
    next();
  });

  const evaluationController = createEvaluationController({ evaluationService });
  const evidenceController = createEvidenceController({ evaluationService });
  const platformController = createPlatformController({
    incidentService,
    instanceId,
    selfTelemetry,
  });

  const router = express.Router();
  router.use(createEvaluationRoutes({ evaluationController }));
  router.use(createEvidenceRoutes({ evidenceController }));
  router.use(createIncidentRoutes({ incidentService, evaluationService }));
  router.use(createPlatformRoutes({ platformController }));

  app.use("/api", router);
  app.use("/", router);

  // Unknown route handler returning contract-compliant ErrorResponse
  app.use((req, res) => {
    res.status(404).json({
      error: "NOT_FOUND",
      message: `Route ${req.method} ${req.originalUrl || req.url} not found.`,
      detail: "",
    });
  });

  app.use(createErrorHandler({ logger }));
  return app;
}

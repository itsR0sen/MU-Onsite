import express from "express";
import { requireActorRole } from "../middleware/roleContext.js";
import { asyncHandler, validateRequestBody } from "../middleware/requestValidation.js";

export function createPlatformRoutes({ platformController }) {
  const router = express.Router();

  router.get("/healthz", platformController.healthz);
  router.get("/metrics", platformController.metrics);
  router.get("/readyz", asyncHandler(platformController.readyz));
  router.get("/services", platformController.services);
  router.get("/slo", asyncHandler(platformController.getSlo));
  router.patch("/slo", asyncHandler(platformController.patchSlo));
  router.get("/slo/export", asyncHandler(platformController.exportSlo));
  router.post(
    "/agent/kill-switch",
    requireActorRole(["SRE", "Platform Engineer", "Service Owner", "Manager"]),
    validateRequestBody("KillSwitchRequest"),
    asyncHandler(platformController.setKillSwitch)
  );
  router.get("/meta/health", asyncHandler(platformController.metaHealth));
  router.post("/meta/collector-outage", asyncHandler(platformController.reportCollectorOutage));
  router.get("/history/:entityId", asyncHandler(platformController.history));

  return router;
}

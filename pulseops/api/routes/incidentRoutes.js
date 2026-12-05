import express from "express";
import { asyncHandler } from "../middleware/requestValidation.js";

export function createIncidentRoutes({ incidentService, evaluationService }) {
  const router = express.Router();

  router.post(
    "/scenarios/:id/replay",
    asyncHandler(async (req, res) => {
      const readingMode = req.body?.readingMode ?? req.body?.reading_mode ?? "corrected";
      const inc = await incidentService.replayScenario(req.params.id, {
        readingMode,
        actor: req.actorRole,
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
      res.json(await incidentService.patchIncident(req.params.id, req.body || {}, req.actorRole));
    })
  );

  router.post(
    "/incidents/:id/attribution",
    asyncHandler(async (req, res) => {
      res.json(
        await incidentService.submitAttribution(req.params.id, req.body || {}, req.actorRole)
      );
    })
  );

  router.post(
    "/incidents/:id/plans",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.approvePlan(req.params.id, req.body || {}, req.actorRole));
    })
  );

  router.post(
    "/incidents/:id/approvals",
    asyncHandler(async (req, res) => {
      const role = req.actorRole;
      res.json(await incidentService.approvePlan(req.params.id, { ...(req.body || {}), role }, role));
    })
  );

  router.post(
    "/incidents/:id/actions",
    asyncHandler(async (req, res) => {
      const role = req.actorRole;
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
      res.json(await incidentService.verifyRecovery(req.params.id, req.body || {}, req.actorRole));
    })
  );

  router.post(
    "/incidents/:id/closure",
    asyncHandler(async (req, res) => {
      res.json(await incidentService.closeIncident(req.params.id, req.body || {}, req.actorRole));
    })
  );

  router.get(
    "/incidents/:id/trajectory",
    asyncHandler(async (req, res) => {
      if (req.params.id.startsWith("EVAL-") && evaluationService) {
        const evalRun = await evaluationService.getEvaluation(req.params.id);
        return res.json({ incidentId: evalRun.id, steps: evalRun.trajectorySteps });
      }
      return res.json(await incidentService.getTrajectory(req.params.id));
    })
  );

  router.get(
    "/incidents/:id/pir",
    asyncHandler(async (req, res) => {
      if (req.params.id.startsWith("EVAL-") && evaluationService) {
        const evalRun = await evaluationService.getEvaluation(req.params.id);
        return res.json(
          evalRun.pir || {
            incidentId: evalRun.id,
            status: evalRun.status,
            markdown: `# Post-Incident Review: ${evalRun.title}\n\n- Severity: ${evalRun.severity}\n- Verification State: ${evalRun.verification?.state || "proposed"}\n`,
          }
        );
      }
      return res.json(await incidentService.getPir(req.params.id));
    })
  );

  return router;
}

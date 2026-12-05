import express from "express";
import { createMultipartUploadMiddleware } from "../middleware/multipartUpload.js";
import { requireActorRole } from "../middleware/roleContext.js";
import {
  asyncHandler,
  validateParamId,
  validateRequestBody,
} from "../middleware/requestValidation.js";

const AUTHORIZING_ROLES = ["SRE", "Platform Engineer", "Service Owner"];

export function createEvaluationRoutes({ evaluationController }) {
  const router = express.Router();
  const upload = createMultipartUploadMiddleware();

  router.post(
    "/evaluations",
    upload,
    requireActorRole(),
    asyncHandler(evaluationController.createEvaluation)
  );

  router.get(
    "/evaluations",
    requireActorRole(),
    asyncHandler(evaluationController.listEvaluations)
  );

  router.get(
    "/evaluations/:id",
    validateParamId("id"),
    requireActorRole(),
    asyncHandler(evaluationController.getEvaluation)
  );

  router.get(
    "/evaluations/:id/progress",
    validateParamId("id"),
    requireActorRole(),
    asyncHandler(evaluationController.getEvaluationProgress)
  );

  router.post(
    "/evaluations/:id/approvals",
    validateParamId("id"),
    requireActorRole(AUTHORIZING_ROLES),
    validateRequestBody("ApprovalRequest"),
    asyncHandler(evaluationController.submitApproval)
  );

  router.post(
    "/evaluations/:id/actions",
    validateParamId("id"),
    requireActorRole(AUTHORIZING_ROLES),
    validateRequestBody("ExecuteActionRequest"),
    asyncHandler(evaluationController.executeAction)
  );

  router.post(
    "/evaluations/:id/verification",
    validateParamId("id"),
    requireActorRole(AUTHORIZING_ROLES),
    validateRequestBody("VerificationRequest"),
    asyncHandler(evaluationController.verifyRecovery)
  );

  router.post(
    "/evaluations/:id/closure",
    validateParamId("id"),
    requireActorRole(AUTHORIZING_ROLES),
    validateRequestBody("ClosureRequest"),
    asyncHandler(evaluationController.closeEvaluation)
  );

  router.get(
    "/evaluations/:id/pir",
    validateParamId("id"),
    requireActorRole(),
    asyncHandler(evaluationController.getPir)
  );

  router.post(
    "/evaluations/:id/corrections",
    validateParamId("id"),
    requireActorRole(AUTHORIZING_ROLES),
    validateRequestBody("CorrectionRequest"),
    asyncHandler(evaluationController.recordCorrection)
  );

  return router;
}

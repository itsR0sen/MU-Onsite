import express from "express";
import { createMultipartUploadMiddleware } from "../middleware/multipartUpload.js";
import { requireActorRole } from "../middleware/roleContext.js";
import { asyncHandler } from "../middleware/requestValidation.js";

export function createEvidenceRoutes({ evidenceController }) {
  const router = express.Router();
  const upload = createMultipartUploadMiddleware();

  router.post(
    "/evidence/validate",
    upload,
    requireActorRole(),
    asyncHandler(evidenceController.validateEvidence)
  );

  return router;
}

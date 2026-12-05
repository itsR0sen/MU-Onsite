function extractFilesFromRequest(req) {
  if (Array.isArray(req.uploadedFiles) && req.uploadedFiles.length > 0) {
    return req.uploadedFiles;
  }
  if (Array.isArray(req.body?.files)) {
    return req.body.files.map((f, idx) => {
      const name = f.name || f.originalName || `artifact-${idx + 1}.json`;
      const dotIdx = name.lastIndexOf(".");
      const ext = f.extension || (dotIdx > 0 ? name.slice(dotIdx).toLowerCase() : "");
      const contentStr =
        typeof f.content === "string"
          ? f.content
          : f.content !== undefined
          ? JSON.stringify(f.content)
          : "";
      const buffer = Buffer.from(contentStr, "utf8");
      return {
        id: f.id || `file-${idx + 1}`,
        originalName: name,
        extension: ext,
        mimeType: f.mimeType || "application/json",
        sizeBytes: f.sizeBytes ?? buffer.length,
        buffer,
      };
    });
  }
  return [];
}

export function createEvaluationController({ evaluationService }) {
  return {
    async createEvaluation(req, res) {
      const files = extractFilesFromRequest(req);
      const profileKey = req.body?.profileKey || "live";
      const created = await evaluationService.createEvaluation({
        files,
        profileKey,
        actor: req.actorRole,
        options: req.body || {},
      });
      res.status(201).json(created);
    },

    async listEvaluations(req, res) {
      const list = await evaluationService.listEvaluations();
      res.status(200).json(list);
    },

    async getEvaluation(req, res) {
      const run = await evaluationService.getEvaluation(req.params.id);
      res.status(200).json(run);
    },

    async getEvaluationProgress(req, res) {
      const progress = await evaluationService.getEvaluationProgress(req.params.id);
      res.status(200).json(progress);
    },

    async submitApproval(req, res) {
      const updated = await evaluationService.submitApproval(
        req.params.id,
        req.body || {},
        req.actorRole
      );
      res.status(200).json(updated);
    },

    async executeAction(req, res) {
      const result = await evaluationService.executeAction(
        req.params.id,
        req.body || {},
        req.actorRole
      );
      res.status(200).json(result);
    },

    async verifyRecovery(req, res) {
      const updated = await evaluationService.verifyRecovery(
        req.params.id,
        req.body || {},
        req.actorRole
      );
      res.status(200).json(updated);
    },

    async closeEvaluation(req, res) {
      const updated = await evaluationService.closeEvaluation(
        req.params.id,
        req.body || {},
        req.actorRole
      );
      res.status(200).json(updated);
    },

    async getPir(req, res) {
      const pir = await evaluationService.getPir(req.params.id);
      res.status(200).json(pir);
    },

    async recordCorrection(req, res) {
      const updated = await evaluationService.recordCorrection(
        req.params.id,
        req.body || {},
        req.actorRole
      );
      res.status(200).json(updated);
    },
  };
}

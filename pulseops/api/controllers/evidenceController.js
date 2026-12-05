export function createEvidenceController({ evaluationService }) {
  return {
    async validateEvidence(req, res) {
      let clientIds = [];
      if (typeof req.body?.fileIds === "string") {
        try {
          const parsed = JSON.parse(req.body.fileIds);
          if (Array.isArray(parsed)) clientIds = parsed;
        } catch {
          clientIds = [];
        }
      }
      const files =
        Array.isArray(req.uploadedFiles) && req.uploadedFiles.length > 0
          ? req.uploadedFiles.map((f, idx) => ({
              ...f,
              id: f.id || clientIds[idx] || `file-${idx + 1}`,
            }))
          : Array.isArray(req.body?.files)
          ? req.body.files.map((f, idx) => {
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
            })
          : [];
      const report = await evaluationService.validateEvidence({
        files,
        errataPolicy: req.body?.errataPolicy,
      });
      res.status(200).json(report);
    },
  };
}

/**
 * Evaluation Service Abstraction (Sprint 2 Live Backend Client).
 * ---------------------------------------------------------------------------
 * UI components import ONLY this service for evidence validation, evaluation
 * execution, progress polling, results, and run history.
 *
 * All persistence, 8-stage execution, safety enforcement, approvals, actions,
 * and hold verification are executed on the PulseOps Express + PostgreSQL backend.
 */

import {
  FILE_STATUSES,
  LOCAL_VALIDATION_DISCLAIMER,
  MAX_INSPECT_BYTES,
  MAX_PREVIEW_LINES,
  SUPPORTED_EXTENSIONS,
  WARN_SIZE_BYTES,
} from "../contracts/evaluationContracts.js";

const API_BASE = (
  (typeof import.meta !== "undefined" && import.meta.env?.VITE_API_BASE_URL) ||
  "/api"
).replace(/\/$/, "");

const LIVE_PROFILES = Object.freeze([
  {
    key: "live",
    label: "Standard Reading (Apply Errata)",
    description:
      "Normalizes uploaded artifacts with Section 17 errata applied and runs all 8 backend stages.",
    isMock: false,
  },
  {
    key: "use_original",
    label: "Part I Original Reading",
    description:
      "Preserves original Part I bundle values alongside errata comparisons during normalization.",
    isMock: false,
  },
]);

function getExtension(filename = "") {
  const idx = filename.lastIndexOf(".");
  if (idx <= 0) return "";
  return filename.slice(idx).toLowerCase();
}

function makePreview(text) {
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const truncated = lines.length > MAX_PREVIEW_LINES;
  const sliced = truncated ? lines.slice(0, MAX_PREVIEW_LINES) : lines;
  return {
    previewText: sliced.join("\n"),
    previewTruncated: truncated,
    previewLineCount: sliced.length,
  };
}

async function readFileSliceText(rawFile) {
  if (typeof rawFile === "string") return rawFile.slice(0, MAX_INSPECT_BYTES);
  if (rawFile && typeof rawFile.slice === "function") {
    const slice = rawFile.slice(0, MAX_INSPECT_BYTES);
    if (typeof slice.text === "function") {
      return await slice.text();
    }
  }
  if (rawFile && typeof rawFile.text === "function") {
    const full = await rawFile.text();
    return full.slice(0, MAX_INSPECT_BYTES);
  }
  return "";
}

async function extractLocalPreview(file) {
  const ext = file.extension || getExtension(file.name);
  const sizeBytes = Number(file.sizeBytes ?? file.rawFile?.size ?? 0);
  if (!ext || !SUPPORTED_EXTENSIONS.includes(ext) || ext === ".zip" || sizeBytes === 0) {
    return {
      previewText: sizeBytes === 0 ? "" : null,
      previewTruncated: false,
      previewLineCount: 0,
    };
  }
  try {
    const text = await readFileSliceText(file.rawFile);
    const preview = makePreview(text);
    return {
      previewText: preview.previewText,
      previewTruncated: preview.previewTruncated || sizeBytes > MAX_INSPECT_BYTES,
      previewLineCount: preview.previewLineCount,
    };
  } catch {
    return { previewText: null, previewTruncated: false, previewLineCount: 0 };
  }
}

function buildApiError(status, payload, fallbackMessage) {
  const code = payload?.error || `HTTP_${status}`;
  const message = payload?.message || fallbackMessage || `Request failed (${status})`;
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.detail = payload?.detail || "";
  err.payload = payload || { error: code, message, detail: "" };
  return err;
}

async function requestJson(path, { method = "GET", body, role = "SRE", isFormData = false, timeoutMs = 15000 } = {}) {
  const headers = {
    "X-Actor-Role": role || "SRE",
  };
  if (!isFormData) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: isFormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    throw buildApiError(res.status, json, text || res.statusText);
  }
  return json;
}

export const evaluationService = {
  getMockProfiles() {
    return LIVE_PROFILES.map((p) => ({ ...p }));
  },

  /**
   * Extract local truncated previews for the UI inspector and validate uploaded
   * artifacts on the backend `POST /api/evidence/validate` endpoint.
   */
  async validate(files, { role = "SRE" } = {}) {
    const list = Array.isArray(files) ? files : [];
    if (list.length === 0) {
      return {
        files: [],
        results: {},
        summary: {
          total: 0,
          validCount: 0,
          warningCount: 0,
          invalidCount: 0,
          unsupportedCount: 0,
          localOnly: false,
          disclaimer: LOCAL_VALIDATION_DISCLAIMER,
        },
      };
    }

    const previews = new Map();
    const formData = new FormData();
    const fileIds = [];

    for (const file of list) {
      previews.set(file.id, await extractLocalPreview(file));
      const blob =
        file.rawFile instanceof Blob
          ? file.rawFile
          : new Blob([typeof file.rawFile === "string" ? file.rawFile : ""], {
              type: file.mimeType || "application/octet-stream",
            });
      formData.append("files", blob, file.name || "artifact.json");
      fileIds.push(file.id);
    }
    formData.append("fileIds", JSON.stringify(fileIds));

    const serverReport = await requestJson("/evidence/validate", {
      method: "POST",
      body: formData,
      role,
      isFormData: true,
      timeoutMs: 30000,
    });

    const results = {};
    const updatedFiles = list.map((file, idx) => {
      const srvFile = serverReport.files?.[idx];
      const srvRes =
        serverReport.results?.[file.id] ||
        (srvFile ? serverReport.results?.[srvFile.id] : null) ||
        Object.values(serverReport.results || {})[idx] ||
        {};
      const preview = previews.get(file.id) || {
        previewText: null,
        previewTruncated: false,
        previewLineCount: 0,
      };
      const sizeBytes = Number(file.sizeBytes ?? file.rawFile?.size ?? 0);
      const warnings = [...(srvRes.warnings || [])];
      if (sizeBytes > WARN_SIZE_BYTES && !warnings.some((w) => w.includes("Large file"))) {
        warnings.push(`Large file (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB).`);
      }

      results[file.id] = {
        fileId: file.id,
        status: srvRes.status || FILE_STATUSES.READY,
        detectedFormat: srvRes.detectedFormat || "unknown",
        isValidForSubmit: Boolean(srvRes.isValidForSubmit),
        isArchiveOnly: Boolean(srvRes.isArchiveOnly),
        warnings,
        errors: srvRes.errors || [],
        keyReport: srvRes.keyReport || {},
        errataReadingUsed: srvRes.errataReadingUsed || serverReport.errataPolicyUsed || "apply_errata",
        previewText: preview.previewText,
        previewTruncated: preview.previewTruncated,
        previewLineCount: preview.previewLineCount,
        note: srvRes.note || "Validated by PulseOps backend.",
        localOnly: false,
      };

      return {
        ...file,
        detectedFormat: results[file.id].detectedFormat,
        status: results[file.id].status,
      };
    });

    return {
      files: updatedFiles,
      results,
      summary: {
        ...(serverReport.summary || {}),
        localOnly: false,
      },
    };
  },

  /**
   * Submit raw evidence artifacts as multipart/form-data to start a durable
   * backend evaluation run.
   */
  async start(files, options = {}) {
    const validFiles = (files || []).filter(
      (f) => f.status !== FILE_STATUSES.INVALID && f.status !== FILE_STATUSES.UNSUPPORTED
    );
    if (validFiles.length === 0) {
      throw new Error("Cannot start evaluation without at least one valid evidence artifact.");
    }

    const formData = new FormData();
    const profileKey = options.profileKey && options.profileKey !== "standard" ? options.profileKey : "live";
    formData.append("profileKey", profileKey);
    for (const file of validFiles) {
      const blob =
        file.rawFile instanceof Blob
          ? file.rawFile
          : new Blob([typeof file.rawFile === "string" ? file.rawFile : ""], {
              type: file.mimeType || "application/octet-stream",
            });
      formData.append("files", blob, file.name || "artifact.json");
    }

    return requestJson("/evaluations", {
      method: "POST",
      body: formData,
      role: options.role || "SRE",
      isFormData: true,
      timeoutMs: 30000,
    });
  },

  async getProgress(id, { role = "SRE" } = {}) {
    return requestJson(`/evaluations/${encodeURIComponent(id)}/progress`, { role });
  },

  async getResults(id, { role = "SRE" } = {}) {
    return requestJson(`/evaluations/${encodeURIComponent(id)}`, { role });
  },

  async listRuns({ role = "SRE" } = {}) {
    return requestJson("/evaluations", { role });
  },

  async approvePlan(runId, { decision, role = "SRE", rationale = "" } = {}) {
    return requestJson(`/evaluations/${encodeURIComponent(runId)}/approvals`, {
      method: "POST",
      role,
      body: { decision, role, rationale },
    });
  },

  async executeAction(runId, { step = 1, idempotencyKey, role = "SRE", dryRun = false } = {}) {
    return requestJson(`/evaluations/${encodeURIComponent(runId)}/actions`, {
      method: "POST",
      role,
      body: { step, idempotencyKey, role, dryRun },
    });
  },

  async verifyRecovery(runId, { recovered = false, role = "SRE", note = "", forceFreshSample = false } = {}) {
    return requestJson(`/evaluations/${encodeURIComponent(runId)}/verification`, {
      method: "POST",
      role,
      body: { recovered, role, note, forceFreshSample },
    });
  },

  async closeEvaluation(runId, { role = "SRE", rationale = "", pirSummary = "" } = {}) {
    return requestJson(`/evaluations/${encodeURIComponent(runId)}/closure`, {
      method: "POST",
      role,
      body: { role, rationale, pirSummary },
    });
  },
};

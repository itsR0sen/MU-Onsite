/**
 * Evaluation Service Abstraction (Sprint 1 Mock Implementation).
 * ---------------------------------------------------------------------------
 * UI components import ONLY this service for evidence validation, evaluation
 * execution, progress polling, results, and run history.
 *
 * Sprint 2 replaces the internal mock store below with real PulseOps REST calls
 * without rewriting React components.
 */

import {
  FILE_STATUSES,
  LOCAL_VALIDATION_DISCLAIMER,
  MAX_INSPECT_BYTES,
  MAX_PREVIEW_LINES,
  SUPPORTED_EXTENSIONS,
  WARN_SIZE_BYTES,
} from "../contracts/evaluationContracts.js";
import {
  MOCK_PROFILES,
  buildMockEvaluationRun,
  createPreseededDemoRuns,
} from "../mock/evaluationData.js";

const runStore = new Map();
const activeTimers = new Map();
let runCounter = 200;

// Seed realistic demonstration runs for immediate Evaluation History exploration
for (const seeded of createPreseededDemoRuns()) {
  runStore.set(seeded.id, seeded);
}

function getExtension(filename = "") {
  const idx = filename.lastIndexOf(".");
  if (idx <= 0) return "";
  return filename.slice(idx).toLowerCase();
}

function detectFormatFromExt(ext) {
  switch (ext) {
    case ".json":
      return "json";
    case ".jsonl":
      return "jsonl";
    case ".yaml":
    case ".yml":
      return "yaml";
    case ".csv":
      return "csv";
    case ".txt":
      return "text";
    case ".zip":
      return "zip";
    default:
      return "unknown";
  }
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
    totalInspectedLines: lines.length,
  };
}

function looksLikeJsonl(trimmed) {
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return false;
  return lines.slice(0, 5).every((line) => {
    try {
      JSON.parse(line);
      return true;
    } catch {
      return false;
    }
  });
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

async function validateSingleFile(file) {
  const ext = file.extension || getExtension(file.name);
  const sizeBytes = Number(file.sizeBytes ?? file.rawFile?.size ?? 0);
  const warnings = [];
  const errors = [];
  let detectedFormat = detectFormatFromExt(ext);
  let status = FILE_STATUSES.READY;
  let isArchiveOnly = false;
  let previewText = null;
  let previewTruncated = false;
  let previewLineCount = 0;

  if (!ext || !SUPPORTED_EXTENSIONS.includes(ext)) {
    status = FILE_STATUSES.UNSUPPORTED;
    errors.push(
      `Unsupported file type (${ext || "no extension"}). Supported extensions: ${SUPPORTED_EXTENSIONS.join(", ")}.`
    );
    return {
      fileId: file.id,
      status,
      detectedFormat: "unsupported",
      isValidForSubmit: false,
      isArchiveOnly: false,
      warnings,
      errors,
      previewText: null,
      previewTruncated: false,
      previewLineCount: 0,
      note: "Unsupported extension rejected locally. Remove or replace with a supported format.",
      localOnly: true,
    };
  }

  if (sizeBytes === 0) {
    status = FILE_STATUSES.INVALID;
    errors.push("File is empty (0 bytes). Provide non-empty operational evidence.");
    return {
      fileId: file.id,
      status,
      detectedFormat,
      isValidForSubmit: false,
      isArchiveOnly: false,
      warnings,
      errors,
      previewText: "",
      previewTruncated: false,
      previewLineCount: 0,
      note: "Empty artifact detected locally.",
      localOnly: true,
    };
  }

  if (sizeBytes > WARN_SIZE_BYTES) {
    warnings.push(
      `Large file (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB). Only the first ${Math.round(
        MAX_INSPECT_BYTES / 1024
      )} KB was inspected locally.`
    );
  }

  // ZIP archives: record filename + size only; never claim contents were unpacked or parsed
  if (ext === ".zip") {
    isArchiveOnly = true;
    status = FILE_STATUSES.READY;
    return {
      fileId: file.id,
      status,
      detectedFormat: "zip",
      isValidForSubmit: true,
      isArchiveOnly: true,
      warnings,
      errors,
      previewText: null,
      previewTruncated: false,
      previewLineCount: 0,
      note: "Archive staged (filename and size recorded only; ZIP contents are not unpacked or parsed in the browser).",
      localOnly: true,
    };
  }

  let text = "";
  try {
    text = await readFileSliceText(file.rawFile);
  } catch (err) {
    return {
      fileId: file.id,
      status: FILE_STATUSES.INVALID,
      detectedFormat,
      isValidForSubmit: false,
      isArchiveOnly: false,
      warnings,
      errors: [`Could not read file locally: ${err?.message || "read error"}`],
      previewText: null,
      previewTruncated: false,
      previewLineCount: 0,
      note: "Local file read failed.",
      localOnly: true,
    };
  }

  const trimmed = text.trim();
  if (!trimmed) {
    return {
      fileId: file.id,
      status: FILE_STATUSES.INVALID,
      detectedFormat,
      isValidForSubmit: false,
      isArchiveOnly: false,
      warnings,
      errors: ["File contains only whitespace."],
      previewText: text,
      previewTruncated: false,
      previewLineCount: 1,
      note: "Whitespace-only file cannot be evaluated.",
      localOnly: true,
    };
  }

  const preview = makePreview(text);
  previewText = preview.previewText;
  previewTruncated = preview.previewTruncated || sizeBytes > MAX_INSPECT_BYTES;
  previewLineCount = preview.previewLineCount;
  if (previewTruncated) {
    warnings.push(`Preview truncated to the first ${previewLineCount} lines.`);
  }

  // Format-specific local syntax checks
  if (ext === ".json") {
    if (sizeBytes > MAX_INSPECT_BYTES) {
      status = FILE_STATUSES.WARNING;
      warnings.push("Full JSON syntax check skipped because file exceeds local 256 KB inspection cap.");
    } else {
      try {
        JSON.parse(trimmed);
        status = warnings.length > 0 ? FILE_STATUSES.WARNING : FILE_STATUSES.PARSED_LOCALLY;
      } catch (jsonErr) {
        if (looksLikeJsonl(trimmed)) {
          detectedFormat = "jsonl-in-json";
          status = FILE_STATUSES.WARNING;
          warnings.push(
            "File has a .json extension but contains newline-delimited JSON objects (likely JSONL)."
          );
        } else {
          status = FILE_STATUSES.INVALID;
          errors.push(`JSON syntax error: ${jsonErr.message}`);
        }
      }
    }
  } else if (ext === ".jsonl") {
    const nonEmptyLines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const badLineIdx = nonEmptyLines.findIndex((line) => {
      try {
        JSON.parse(line);
        return false;
      } catch {
        return true;
      }
    });
    if (badLineIdx !== -1) {
      status = FILE_STATUSES.INVALID;
      errors.push(`Invalid JSON object on non-empty line ${badLineIdx + 1} of JSONL input.`);
    } else {
      status = warnings.length > 0 ? FILE_STATUSES.WARNING : FILE_STATUSES.PARSED_LOCALLY;
    }
  } else if (ext === ".yaml" || ext === ".yml") {
    if (trimmed.includes("\t")) {
      status = FILE_STATUSES.WARNING;
      warnings.push("Tab characters detected in YAML; YAML indentation requires spaces.");
    } else if (!/[:\-]/.test(trimmed)) {
      status = FILE_STATUSES.WARNING;
      warnings.push("No key-value colons or list markers detected in inspected YAML slice.");
    } else {
      status = warnings.length > 0 ? FILE_STATUSES.WARNING : FILE_STATUSES.PARSED_LOCALLY;
    }
  } else if (ext === ".csv") {
    const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) {
      status = FILE_STATUSES.WARNING;
      warnings.push("CSV contains fewer than 2 non-empty lines (header only or single row).");
    } else if (!lines[0].includes(",") && !lines[0].includes(";")) {
      status = FILE_STATUSES.WARNING;
      warnings.push("No comma or semicolon delimiter detected on header row.");
    } else {
      status = warnings.length > 0 ? FILE_STATUSES.WARNING : FILE_STATUSES.PARSED_LOCALLY;
    }
  } else {
    // .txt plain logs / unstructured text
    status = warnings.length > 0 ? FILE_STATUSES.WARNING : FILE_STATUSES.PARSED_LOCALLY;
  }

  const isValidForSubmit = status !== FILE_STATUSES.INVALID && status !== FILE_STATUSES.UNSUPPORTED;
  const note =
    errors[0] ||
    warnings[0] ||
    `Locally verified ${detectedFormat.toUpperCase()} syntax (${LOCAL_VALIDATION_DISCLAIMER})`;

  return {
    fileId: file.id,
    status,
    detectedFormat,
    isValidForSubmit,
    isArchiveOnly,
    warnings,
    errors,
    previewText,
    previewTruncated,
    previewLineCount,
    note,
    localOnly: true,
  };
}

function advanceRunSimulation(runId, profileKey) {
  const run = runStore.get(runId);
  if (!run) return;

  let currentIdx = 0;

  const stepTimer = setInterval(() => {
    const latest = runStore.get(runId);
    if (!latest) {
      clearInterval(stepTimer);
      activeTimers.delete(runId);
      return;
    }

    const stages = latest.stages.map((s) => ({ ...s }));
    const log = [...latest.executionLog];
    const now = new Date().toISOString();

    // Complete previous running stage if any
    if (currentIdx > 0 && currentIdx - 1 < stages.length) {
      const prev = stages[currentIdx - 1];
      if (prev.status === "running") {
        if (profileKey === "stage_halt" && prev.id === "remediate") {
          prev.status = "failed";
          prev.finishedAt = now;
          prev.durationMs = 310;
          prev.detail = "Blocked by HumanRecencyGuard (<30m EMERGENCY- commit) and GitOpsSelfHealGuard.";
          log.push({
            id: `${runId}-log-${log.length}`,
            timestamp: now,
            stageId: prev.id,
            level: "error",
            message: `${prev.label} failed: ${prev.detail}`,
          });
        } else {
          prev.status = "done";
          prev.finishedAt = now;
          prev.durationMs = 240 + (currentIdx - 1) * 45;
          prev.detail = `Completed mock ${prev.label.toLowerCase()} stage.`;
          log.push({
            id: `${runId}-log-${log.length}`,
            timestamp: now,
            stageId: prev.id,
            level: "info",
            message: `${prev.label} completed (${prev.durationMs} ms).`,
          });
        }
      }
    }

    // Handle Verify skip when Remediate failed in stage_halt profile
    if (currentIdx < stages.length && profileKey === "stage_halt" && stages[currentIdx].id === "verify") {
      const verifyStage = stages[currentIdx];
      verifyStage.status = "skipped";
      verifyStage.startedAt = now;
      verifyStage.finishedAt = now;
      verifyStage.durationMs = 0;
      verifyStage.detail = "Skipped because Remediate failed / did not execute.";
      log.push({
        id: `${runId}-log-${log.length}`,
        timestamp: now,
        stageId: verifyStage.id,
        level: "warn",
        message: "Verify skipped: no remediation mutation was applied.",
      });
      currentIdx += 1;
    }

    if (currentIdx < stages.length) {
      const next = stages[currentIdx];
      next.status = "running";
      next.startedAt = now;
      next.detail = `Running mock ${next.label.toLowerCase()} step...`;
      log.push({
        id: `${runId}-log-${log.length}`,
        timestamp: now,
        stageId: next.id,
        level: "info",
        message: `Started ${next.label}: ${next.description}`,
      });
      currentIdx += 1;
      runStore.set(runId, { ...latest, stages, executionLog: log });
    } else {
      clearInterval(stepTimer);
      activeTimers.delete(runId);
      runStore.set(runId, {
        ...latest,
        status: profileKey === "stage_halt" ? "halted" : "completed",
        completedAt: now,
        stages,
        executionLog: log,
      });
    }
  }, 520);

  // Immediately mark Collect as running so the UI never starts idle
  const initialStages = run.stages.map((s, idx) =>
    idx === 0
      ? {
          ...s,
          status: "running",
          startedAt: new Date().toISOString(),
          detail: "Running mock collect step...",
        }
      : s
  );
  runStore.set(runId, { ...run, stages: initialStages });
  currentIdx = 1;
  activeTimers.set(runId, stepTimer);
}

export const evaluationService = {
  getMockProfiles() {
    return MOCK_PROFILES.map((p) => ({ ...p, isMock: true }));
  },

  /**
   * Perform lightweight client-side validation & truncated preview extraction.
   * Local validation never guarantees backend compatibility.
   */
  async validate(files) {
    const list = Array.isArray(files) ? files : [];
    const results = {};
    const updatedFiles = [];

    for (const file of list) {
      const res = await validateSingleFile(file);
      results[file.id] = res;
      updatedFiles.push({
        ...file,
        detectedFormat: res.detectedFormat,
        status: res.status,
      });
    }

    const values = Object.values(results);
    const summary = {
      total: values.length,
      validCount: values.filter((r) => r.isValidForSubmit).length,
      warningCount: values.filter((r) => r.status === FILE_STATUSES.WARNING).length,
      invalidCount: values.filter((r) => r.status === FILE_STATUSES.INVALID).length,
      unsupportedCount: values.filter((r) => r.status === FILE_STATUSES.UNSUPPORTED).length,
      localOnly: true,
      disclaimer: LOCAL_VALIDATION_DISCLAIMER,
    };

    return { files: updatedFiles, results, summary };
  },

  /**
   * Start a simulated 8-stage evaluation run (Sprint 1 mock).
   */
  async start(files, options = {}) {
    const validFiles = (files || []).filter(
      (f) => f.status !== FILE_STATUSES.INVALID && f.status !== FILE_STATUSES.UNSUPPORTED
    );
    if (validFiles.length === 0) {
      throw new Error("Cannot start evaluation without at least one valid evidence artifact.");
    }

    runCounter += 1;
    const runId = `EVAL-MOCK-${runCounter}`;
    const profileKey = options.profileKey || "standard";
    const run = buildMockEvaluationRun({
      runId,
      submittedFiles: validFiles,
      profileKey,
    });
    runStore.set(runId, run);
    advanceRunSimulation(runId, profileKey);

    return { runId, isMock: true };
  },

  async getProgress(id) {
    const run = runStore.get(id);
    if (!run) {
      throw new Error(`Evaluation run ${id} not found.`);
    }
    const completedStages = run.stages.filter((s) =>
      ["done", "failed", "skipped"].includes(s.status)
    ).length;

    return {
      runId: run.id,
      status: run.status,
      profileKey: run.profileKey,
      stages: run.stages.map((s) => ({ ...s })),
      executionLog: [...run.executionLog],
      completedStages,
      totalStages: run.stages.length,
      completedAt: run.completedAt,
      isMock: true,
    };
  },

  async getResults(id) {
    const run = runStore.get(id);
    if (!run) {
      throw new Error(`Evaluation results for ${id} not found.`);
    }
    return { ...run, isMock: true };
  },

  async listRuns() {
    return Array.from(runStore.values())
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((run) => ({
        id: run.id,
        title: run.title,
        profileKey: run.profileKey,
        severity: run.severity,
        status: run.status,
        createdAt: run.createdAt,
        completedAt: run.completedAt,
        fileCount: run.submittedFiles?.length || 0,
        findingCount: run.findings?.length || 0,
        verificationState: run.verification?.state || "proposed",
        isMock: true,
      }));
  },
};

const BUNDLE_EVIDENCE_KEYS = [
  "request_observations",
  "metric_series",
  "log_lines",
  "trace_spans",
  "config_revisions",
  "counters",
  "otlp",
  "change_events",
  "context",
  "errata",
];

const SUPPORTED_EXTS = new Set([".json", ".jsonl", ".yaml", ".yml", ".csv", ".txt", ".zip"]);

export function getFileExtension(name = "") {
  const idx = String(name).lastIndexOf(".");
  if (idx <= 0) return "";
  return String(name).slice(idx).toLowerCase();
}

export function isScenarioBundleObject(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  if (!obj.window || typeof obj.window !== "object") return false;
  return BUNDLE_EVIDENCE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(obj, k));
}

/**
 * Pure format detector combining file extension + decoded content sniff.
 */
export function detectEvidenceFormat({ name = "", extension = "", parsedObj = null, text = "" } = {}) {
  const ext = (extension || getFileExtension(name)).toLowerCase();
  if (!ext || !SUPPORTED_EXTS.has(ext)) {
    return { format: "unsupported", isScenarioBundle: false, extension: ext };
  }
  if (ext === ".zip") {
    return { format: "zip", isScenarioBundle: false, extension: ext };
  }
  if (isScenarioBundleObject(parsedObj)) {
    return { format: "scenario_bundle", isScenarioBundle: true, extension: ext };
  }
  if (ext === ".jsonl") return { format: "jsonl", isScenarioBundle: false, extension: ext };
  if (ext === ".yaml" || ext === ".yml") return { format: "yaml", isScenarioBundle: false, extension: ext };
  if (ext === ".csv") return { format: "csv", isScenarioBundle: false, extension: ext };
  if (ext === ".txt") return { format: "text", isScenarioBundle: false, extension: ext };

  // Sniff JSONL inside .json if needed
  const trimmed = String(text || "").trim();
  if (trimmed && !parsedObj && trimmed.includes("\n")) {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 2 && lines.slice(0, 3).every((l) => l.startsWith("{"))) {
      return { format: "jsonl", isScenarioBundle: false, extension: ext };
    }
  }
  return { format: "json", isScenarioBundle: false, extension: ext };
}

import { detectEvidenceFormat } from "./detectFormat.js";
import { DEFAULT_ERRATA_POLICY, normalizeErrataKey } from "./errata.js";
import { NORMALIZER_VERSION } from "./normalizers/envelope.js";
import { normalizeScenarioBundle } from "./normalizers/bundle.js";
import {
  normalizeCsvContent,
  normalizeJsonlContent,
  normalizeTextContent,
} from "./normalizers/tabularAndText.js";
import { normalizeMetricsKey } from "./normalizers/metrics.js";
import { normalizeLogsKey } from "./normalizers/logs.js";
import { normalizeTracesKey } from "./normalizers/traces.js";
import { normalizeChangesKey } from "./normalizers/changes.js";

/**
 * Pure §5A evidence validation and normalization across decoded uploaded artifacts.
 * Decoded inputs (`parsedObj`, `text`, `archiveEntries`, `parseError`) come from
 * `adapters/evidenceParser.js` so `core/` remains 100% pure with zero I/O or third-party imports.
 */
export function validateAndNormalizeArtifacts(
  decodedFiles = [],
  { evaluationId = "EVAL", errataPolicy = DEFAULT_ERRATA_POLICY } = {}
) {
  const results = {};
  const outFiles = [];
  const allEnvelopes = [];
  const merged = {
    window: null,
    context: {},
    observations: [],
    metrics: [],
    counters: [],
    logs: [],
    traces: [],
    changes: [],
    orphanSpanIds: [],
    cycleSpanIds: [],
    unmatchedTraceIds: [],
    errataItems: [],
  };

  let validCount = 0;
  let warningCount = 0;
  let invalidCount = 0;
  let unsupportedCount = 0;
  let errataUsed = errataPolicy === "use_original" ? "use_original" : DEFAULT_ERRATA_POLICY;

  for (let idx = 0; idx < decodedFiles.length; idx += 1) {
    const f = decodedFiles[idx];
    const fileId = f.id || `file-${idx + 1}`;
    const name = f.originalName || f.name || `artifact-${idx + 1}`;
    const sizeBytes = Number(f.sizeBytes ?? 0);
    const detection = detectEvidenceFormat({
      name,
      extension: f.extension,
      parsedObj: f.parsedObj,
      text: f.text,
    });

    if (detection.format === "unsupported") {
      unsupportedCount += 1;
      results[fileId] = {
        fileId,
        status: "Unsupported",
        detectedFormat: "unsupported",
        isValidForSubmit: false,
        isArchiveOnly: false,
        warnings: [],
        errors: [`Unsupported extension "${detection.extension || "none"}".`],
        keyReport: {},
        errataReadingUsed: errataUsed,
        note: "Unsupported file extension.",
        localOnly: false,
      };
      outFiles.push({
        id: fileId,
        name,
        extension: detection.extension,
        sizeBytes,
        status: "Unsupported",
      });
      continue;
    }

    if (sizeBytes <= 0 && !f.parsedObj && !(f.text && f.text.trim())) {
      invalidCount += 1;
      results[fileId] = {
        fileId,
        status: "Invalid",
        detectedFormat: detection.format,
        isValidForSubmit: false,
        isArchiveOnly: false,
        warnings: [],
        errors: ["Empty file (0 bytes)."],
        keyReport: {},
        errataReadingUsed: errataUsed,
        note: "Empty artifact rejected.",
        localOnly: false,
      };
      outFiles.push({
        id: fileId,
        name,
        extension: detection.extension,
        sizeBytes,
        status: "Invalid",
      });
      continue;
    }

    if (f.parseError) {
      invalidCount += 1;
      results[fileId] = {
        fileId,
        status: "Invalid",
        detectedFormat: detection.format,
        isValidForSubmit: false,
        isArchiveOnly: detection.format === "zip",
        warnings: [],
        errors: [f.parseError],
        keyReport: {},
        errataReadingUsed: errataUsed,
        note: f.parseError,
        localOnly: false,
      };
      outFiles.push({
        id: fileId,
        name,
        extension: detection.extension,
        sizeBytes,
        status: "Invalid",
      });
      continue;
    }

    if (detection.format === "zip" && Array.isArray(f.archiveEntries)) {
      const subReport = validateAndNormalizeArtifacts(f.archiveEntries, {
        evaluationId,
        errataPolicy: errataUsed,
      });
      allEnvelopes.push(...subReport.normalized.envelopes);
      if (subReport.normalized.window && !merged.window) merged.window = subReport.normalized.window;
      merged.context = { ...merged.context, ...subReport.normalized.context };
      merged.observations.push(...subReport.normalized.observations);
      merged.metrics.push(...subReport.normalized.metrics);
      merged.counters.push(...subReport.normalized.counters);
      merged.logs.push(...subReport.normalized.logs);
      merged.traces.push(...subReport.normalized.traces);
      merged.changes.push(...subReport.normalized.changes);
      merged.orphanSpanIds.push(...subReport.normalized.orphanSpanIds);
      merged.cycleSpanIds.push(...subReport.normalized.cycleSpanIds);

      const zipWarnings = [...(f.warnings || [])];
      for (const subRes of Object.values(subReport.results)) {
        zipWarnings.push(...(subRes.warnings || []), ...(subRes.errors || []));
      }
      const hasWarnings = zipWarnings.length > 0;
      if (hasWarnings) warningCount += 1;
      validCount += 1;

      results[fileId] = {
        fileId,
        status: hasWarnings ? "Warning" : "Ready",
        detectedFormat: "zip",
        isValidForSubmit: true,
        isArchiveOnly: false,
        warnings: zipWarnings,
        errors: [],
        keyReport: {
          archive_entries: {
            present: true,
            status: "present",
            recordCount: f.archiveEntries.length,
            normalizedCount: subReport.summary.validCount,
            rejectedCount: subReport.summary.invalidCount + subReport.summary.unsupportedCount,
            warnings: zipWarnings,
          },
        },
        errataReadingUsed: errataUsed,
        note: `Unpacked ${f.archiveEntries.length} ZIP entry(ies) safely.`,
        localOnly: false,
      };
      outFiles.push({
        id: fileId,
        name,
        extension: detection.extension,
        sizeBytes,
        status: results[fileId].status,
      });
      continue;
    }

    const warnings = [...(f.warnings || [])];
    const errors = [];
    let keyReport = {};

    if (detection.isScenarioBundle && f.parsedObj) {
      const b = normalizeScenarioBundle(f.parsedObj, {
        evaluationId,
        sourceFileId: fileId,
      });
      const errRes = normalizeErrataKey(f.parsedObj, {
        evaluationId,
        sourceFileId: fileId,
        errataPolicy: errataUsed,
        windowStartUtc: b.window?.startUtc ?? null,
      });
      errataUsed = errRes.errataPolicyUsed;
      keyReport = {
        ...b.keyReport,
        errata: {
          present: errRes.present,
          status: errRes.present ? "present" : "not provided",
          recordCount: errRes.recordCount,
          normalizedCount: errRes.normalizedCount,
          rejectedCount: errRes.rejectedCount,
          warnings: errRes.warnings,
          readingUsed: errRes.readingLabel,
        },
      };
      warnings.push(...b.warnings, ...errRes.warnings);
      allEnvelopes.push(...b.envelopes, ...errRes.records);

      if (b.window && !merged.window) merged.window = b.window;
      merged.context = { ...merged.context, ...b.context };
      merged.observations.push(...b.observations);
      merged.metrics.push(...b.metrics);
      merged.counters.push(...b.counters);
      merged.logs.push(...b.logs);
      merged.traces.push(...b.traces);
      merged.changes.push(...b.changes);
      merged.orphanSpanIds.push(...b.orphanSpanIds);
      merged.cycleSpanIds.push(...b.cycleSpanIds);
      merged.unmatchedTraceIds.push(...b.unmatchedTraceIds);
      merged.errataItems.push(...errRes.items);
    } else if (detection.format === "json" || detection.format === "yaml") {
      const obj = f.parsedObj;
      if (!obj || typeof obj !== "object") {
        errors.push(`Expected object/array inside ${detection.format.toUpperCase()} artifact.`);
      } else if (Array.isArray(obj)) {
        // Generic array: classify items by shape
        const met = normalizeMetricsKey(obj.filter((x) => typeof x?.value === "number" && x?.name), {
          evaluationId,
          sourceFileId: fileId,
        });
        const log = normalizeLogsKey(obj.filter((x) => x?.message !== undefined && !x?.commit_sha), {
          evaluationId,
          sourceFileId: fileId,
        });
        const trc = normalizeTracesKey(obj.filter((x) => x?.span_id && x?.trace_id), {
          evaluationId,
          sourceFileId: fileId,
        });
        const chg = normalizeChangesKey(obj.filter((x) => x?.commit_sha || x?.object_kind), {
          evaluationId,
          sourceFileId: fileId,
        });
        allEnvelopes.push(...met.records, ...log.records, ...trc.records, ...chg.records);
        merged.metrics.push(...met.metrics);
        merged.logs.push(...log.logs);
        merged.traces.push(...trc.traces);
        merged.changes.push(...chg.changes);
        warnings.push(...met.warnings, ...log.warnings, ...trc.warnings, ...chg.warnings);
        keyReport = {
          array_records: {
            present: true,
            status: "present",
            recordCount: obj.length,
            normalizedCount: met.normalizedCount + log.normalizedCount + trc.normalizedCount + chg.normalizedCount,
            rejectedCount: met.rejectedCount + log.rejectedCount + trc.rejectedCount + chg.rejectedCount,
            warnings: [],
          },
        };
      } else {
        // Partial bundle without `window`
        const b = normalizeScenarioBundle(obj, { evaluationId, sourceFileId: fileId });
        const errRes = normalizeErrataKey(obj, {
          evaluationId,
          sourceFileId: fileId,
          errataPolicy: errataUsed,
        });
        keyReport = b.keyReport;
        warnings.push("window key not provided; normalizing available evidence keys.", ...b.warnings, ...errRes.warnings);
        allEnvelopes.push(...b.envelopes, ...errRes.records);
        merged.context = { ...merged.context, ...b.context };
        merged.observations.push(...b.observations);
        merged.metrics.push(...b.metrics);
        merged.counters.push(...b.counters);
        merged.logs.push(...b.logs);
        merged.traces.push(...b.traces);
        merged.changes.push(...b.changes);
        merged.orphanSpanIds.push(...b.orphanSpanIds);
        merged.cycleSpanIds.push(...b.cycleSpanIds);
      }
    } else if (detection.format === "jsonl") {
      const res = normalizeJsonlContent(f.text, { evaluationId, sourceFileId: fileId });
      warnings.push(...res.warnings);
      allEnvelopes.push(...res.records);
      merged.logs.push(...res.logs);
      merged.metrics.push(...res.metrics);
      merged.changes.push(...res.changes);
      keyReport = {
        jsonl_lines: {
          present: true,
          status: "present",
          recordCount: res.recordCount,
          normalizedCount: res.normalizedCount,
          rejectedCount: res.rejectedCount,
          warnings: res.warnings,
        },
      };
    } else if (detection.format === "csv") {
      const res = normalizeCsvContent(f.text, { evaluationId, sourceFileId: fileId });
      warnings.push(...res.warnings);
      allEnvelopes.push(...res.records);
      merged.observations.push(...res.observations);
      keyReport = {
        csv_rows: {
          present: true,
          status: "present",
          recordCount: res.recordCount,
          normalizedCount: res.normalizedCount,
          rejectedCount: res.rejectedCount,
          warnings: res.warnings,
        },
      };
    } else {
      const res = normalizeTextContent(f.text, { evaluationId, sourceFileId: fileId });
      warnings.push(...res.warnings);
      allEnvelopes.push(...res.records);
      merged.logs.push(...res.logs);
      keyReport = {
        text_lines: {
          present: true,
          status: "present",
          recordCount: res.recordCount,
          normalizedCount: res.normalizedCount,
          rejectedCount: res.rejectedCount,
          warnings: res.warnings,
        },
      };
    }

    if (errors.length > 0) {
      invalidCount += 1;
      results[fileId] = {
        fileId,
        status: "Invalid",
        detectedFormat: detection.format,
        isValidForSubmit: false,
        isArchiveOnly: false,
        warnings,
        errors,
        keyReport,
        errataReadingUsed: errataUsed,
        note: errors[0],
        localOnly: false,
      };
      outFiles.push({
        id: fileId,
        name,
        extension: detection.extension,
        sizeBytes,
        status: "Invalid",
      });
      continue;
    }

    const hasWarnings = warnings.length > 0;
    if (hasWarnings) warningCount += 1;
    validCount += 1;
    const status = hasWarnings ? "Warning" : "Ready";
    results[fileId] = {
      fileId,
      status,
      detectedFormat: detection.format,
      isValidForSubmit: true,
      isArchiveOnly: false,
      warnings,
      errors: [],
      keyReport,
      errataReadingUsed: errataUsed,
      note: hasWarnings
        ? warnings[0]
        : `Normalized ${detection.format.toUpperCase()} (${allEnvelopes.length} evidence records).`,
      localOnly: false,
    };
    outFiles.push({
      id: fileId,
      name,
      extension: detection.extension,
      sizeBytes,
      status,
    });
  }

  const overallState =
    unsupportedCount > 0 && validCount === 0
      ? "unsupported"
      : invalidCount > 0 && validCount === 0
      ? "invalid"
      : warningCount > 0
      ? "warning"
      : "ready";

  return {
    normalizerVersion: NORMALIZER_VERSION,
    errataPolicyUsed: errataUsed,
    files: outFiles,
    results,
    summary: {
      total: decodedFiles.length,
      validCount,
      warningCount,
      invalidCount,
      unsupportedCount,
      overallState,
      localOnly: false,
      disclaimer: "Server-side §5A normalization and structural validation report.",
    },
    normalized: {
      ...merged,
      envelopes: allEnvelopes,
    },
    isMock: false,
  };
}

import { DEFAULT_LIMITS, createEvidenceEnvelope, parseUtcIso } from "./envelope.js";

/**
 * Normalize `request_observations` (`columns` + `rows` or array of objects).
 * Rejects rows whose length differs from `columns`, derives `REQ-00001` IDs,
 * and computes UTC timestamps from `window.start + offsetSeconds`.
 */
export function normalizeRequestsKey(
  rawObs,
  { evaluationId, sourceFileId, windowStartUtc = null, windowStartOriginal = null, maxRecords = DEFAULT_LIMITS.maxRecordsPerKey } = {}
) {
  const warnings = [];
  if (rawObs === undefined || rawObs === null) {
    return {
      present: false,
      recordCount: 0,
      normalizedCount: 0,
      rejectedCount: 0,
      warnings,
      observations: [],
      records: [],
    };
  }

  const baseMs = windowStartUtc ? Date.parse(windowStartUtc) : NaN;
  const observations = [];
  const records = [];
  const seenIds = new Set();
  let rejectedCount = 0;

  if (Array.isArray(rawObs)) {
    const limit = Math.min(rawObs.length, maxRecords);
    if (rawObs.length > maxRecords) {
      warnings.push(`request_observations truncated at ${maxRecords} records.`);
    }
    for (let i = 0; i < limit; i += 1) {
      const row = rawObs[i];
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        rejectedCount += 1;
        warnings.push(`request_observations row ${i} is not a valid object.`);
        continue;
      }
      const derivedId = row.id ? String(row.id) : `REQ-${String(i + 1).padStart(5, "0")}`;
      if (seenIds.has(derivedId)) {
        warnings.push(`Duplicate request_observations id "${derivedId}" at index ${i}; kept first.`);
        continue;
      }
      seenIds.add(derivedId);

      let tsUtc = null;
      let tsOrig = row.timestamp !== undefined ? String(row.timestamp) : null;
      if (typeof row.timestamp === "number" && Number.isFinite(baseMs)) {
        tsUtc = new Date(baseMs + row.timestamp * 1000).toISOString();
        tsOrig = windowStartOriginal ? `${windowStartOriginal}+${row.timestamp}s` : String(row.timestamp);
      } else if (typeof row.timestamp === "string") {
        tsUtc = parseUtcIso(row.timestamp);
      }

      const item = { ...row, id: derivedId, timestamp: tsUtc };
      observations.push(item);
      records.push(
        createEvidenceEnvelope({
          evidenceId: `${evaluationId}-${derivedId}`,
          evaluationId,
          sourceFileId,
          sourcePath: `/request_observations/${i}`,
          kind: "request",
          timestamp: tsUtc,
          originalTimestamp: tsOrig,
          service: row.service || null,
          attributes: item,
          raw: row,
        })
      );
    }
    return {
      present: true,
      recordCount: rawObs.length,
      normalizedCount: observations.length,
      rejectedCount,
      warnings,
      observations,
      records,
    };
  }

  if (typeof rawObs !== "object" || !Array.isArray(rawObs.columns) || !Array.isArray(rawObs.rows)) {
    return {
      present: true,
      recordCount: 1,
      normalizedCount: 0,
      rejectedCount: 1,
      warnings: ["request_observations must be an array or an object with columns and rows arrays."],
      observations: [],
      records: [],
    };
  }

  const cols = rawObs.columns;
  const rows = rawObs.rows;
  const limit = Math.min(rows.length, maxRecords);
  if (rows.length > maxRecords) {
    warnings.push(`request_observations rows truncated at ${maxRecords}.`);
  }

  for (let i = 0; i < limit; i += 1) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length !== cols.length) {
      rejectedCount += 1;
      warnings.push(
        `request_observations row ${i} length (${Array.isArray(row) ? row.length : typeof row}) does not match columns length (${cols.length}); rejected.`
      );
      continue;
    }

    const item = {};
    for (let c = 0; c < cols.length; c += 1) {
      item[cols[c]] = row[c];
    }
    const derivedId = item.id ? String(item.id) : `REQ-${String(i + 1).padStart(5, "0")}`;
    item.id = derivedId;

    if (seenIds.has(derivedId)) {
      warnings.push(`Duplicate request_observations id "${derivedId}" at row ${i}; kept first.`);
      continue;
    }
    seenIds.add(derivedId);

    let tsUtc = null;
    let tsOrig = item.timestamp !== undefined ? String(item.timestamp) : null;
    if (typeof item.timestamp === "number" && Number.isFinite(baseMs)) {
      tsUtc = new Date(baseMs + item.timestamp * 1000).toISOString();
      tsOrig = windowStartOriginal ? `${windowStartOriginal}+${item.timestamp}s` : String(item.timestamp);
      item.timestamp = tsUtc;
    } else if (typeof item.timestamp === "string") {
      tsUtc = parseUtcIso(item.timestamp);
      if (tsUtc) item.timestamp = tsUtc;
    }

    observations.push(item);
    // Keep envelope array bounded in memory while keeping all observations for SLI math
    if (records.length < 500) {
      records.push(
        createEvidenceEnvelope({
          evidenceId: `${evaluationId}-${derivedId}`,
          evaluationId,
          sourceFileId,
          sourcePath: `/request_observations/rows/${i}`,
          kind: "request",
          timestamp: tsUtc,
          originalTimestamp: tsOrig,
          service: item.service || null,
          attributes: item,
          raw: row,
        })
      );
    }
  }

  return {
    present: true,
    recordCount: rows.length,
    normalizedCount: observations.length,
    rejectedCount,
    warnings,
    observations,
    records,
  };
}

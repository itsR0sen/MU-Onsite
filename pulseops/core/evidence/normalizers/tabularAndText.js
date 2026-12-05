import { DEFAULT_LIMITS, createEvidenceEnvelope, parseUtcIso } from "./envelope.js";

function splitCsvLine(line, delimiter = ",") {
  const cells = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

export function normalizeJsonlContent(text, { evaluationId, sourceFileId } = {}) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const warnings = [];
  const records = [];
  const logs = [];
  const metrics = [];
  const changes = [];
  let rejectedCount = 0;

  for (let i = 0; i < Math.min(lines.length, DEFAULT_LIMITS.maxRecordsPerKey); i += 1) {
    try {
      const obj = JSON.parse(lines[i]);
      if (!obj || typeof obj !== "object") {
        rejectedCount += 1;
        warnings.push(`JSONL line ${i + 1} is not a JSON object.`);
        continue;
      }
      const tsOrig = obj.timestamp || obj.committed_at || obj.window_end || null;
      const tsUtc = parseUtcIso(tsOrig);
      let kind = "log";
      if (obj.span_id && obj.trace_id) kind = "trace_span";
      else if (typeof obj.value === "number" && obj.name) kind = "metric";
      else if (obj.commit_sha || obj.object_kind) kind = "change";

      const id = String(obj.id || `JSL-${String(i + 1).padStart(4, "0")}`);
      if (kind === "metric") metrics.push({ ...obj, id });
      else if (kind === "change") changes.push({ ...obj, id, source: obj.source || "git" });
      else logs.push({ ...obj, id, message: obj.message ?? JSON.stringify(obj) });

      records.push(
        createEvidenceEnvelope({
          evidenceId: `${evaluationId}-${id}`,
          evaluationId,
          sourceFileId,
          sourcePath: `/jsonl/${i}`,
          kind,
          timestamp: tsUtc,
          originalTimestamp: tsOrig,
          service: obj.service || obj.object_name || null,
          attributes: obj,
          raw: obj,
        })
      );
    } catch {
      rejectedCount += 1;
      warnings.push(`JSONL line ${i + 1} failed JSON parse; skipped.`);
    }
  }

  return {
    recordCount: lines.length,
    normalizedCount: records.length,
    rejectedCount,
    warnings,
    records,
    logs,
    metrics,
    changes,
  };
}

export function normalizeCsvContent(text, { evaluationId, sourceFileId } = {}) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const warnings = [];
  const records = [];
  const observations = [];
  let rejectedCount = 0;

  if (lines.length === 0) {
    return {
      recordCount: 0,
      normalizedCount: 0,
      rejectedCount: 0,
      warnings: ["CSV file has no rows."],
      records: [],
      observations: [],
    };
  }

  const delimiter = lines[0].includes(";") && !lines[0].includes(",") ? ";" : ",";
  const headers = splitCsvLine(lines[0], delimiter);

  for (let i = 1; i < Math.min(lines.length, DEFAULT_LIMITS.maxRecordsPerKey); i += 1) {
    const cells = splitCsvLine(lines[i], delimiter);
    if (cells.length !== headers.length) {
      rejectedCount += 1;
      warnings.push(`CSV row ${i} column count (${cells.length}) != header count (${headers.length}); rejected.`);
      continue;
    }
    const rowObj = {};
    for (let c = 0; c < headers.length; c += 1) {
      const val = cells[c];
      const num = Number(val);
      rowObj[headers[c]] = val !== "" && Number.isFinite(num) && /^-?\d+(\.\d+)?$/.test(val)
        ? num
        : val === "true"
        ? true
        : val === "false"
        ? false
        : val;
    }
    const id = String(rowObj.id || `CSV-${String(i).padStart(4, "0")}`);
    rowObj.id = id;
    const tsOrig = rowObj.timestamp || rowObj.ts || null;
    const tsUtc = parseUtcIso(tsOrig);
    observations.push({ ...rowObj, timestamp: tsUtc || tsOrig });
    records.push(
      createEvidenceEnvelope({
        evidenceId: `${evaluationId}-${id}`,
        evaluationId,
        sourceFileId,
        sourcePath: `/csv/${i}`,
        kind: rowObj.outcome ? "request" : "log",
        timestamp: tsUtc,
        originalTimestamp: tsOrig,
        service: rowObj.service ? String(rowObj.service) : null,
        attributes: rowObj,
        raw: lines[i],
      })
    );
  }

  return {
    recordCount: Math.max(0, lines.length - 1),
    normalizedCount: records.length,
    rejectedCount,
    warnings,
    records,
    observations,
  };
}

export function normalizeTextContent(text, { evaluationId, sourceFileId } = {}) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const warnings = [];
  const logs = [];
  const records = [];

  for (let i = 0; i < Math.min(lines.length, 2000); i += 1) {
    const line = lines[i];
    const tsMatch = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s+(.*)$/.exec(line);
    const tsOrig = tsMatch ? tsMatch[1] : null;
    const tsUtc = parseUtcIso(tsOrig);
    const msg = tsMatch ? tsMatch[2] : line;
    const id = `TXT-${String(i + 1).padStart(4, "0")}`;
    const level = /\berror\b|503|exception/i.test(msg)
      ? "error"
      : /\bwarn\b|overflow/i.test(msg)
      ? "warn"
      : "info";

    logs.push({
      id,
      timestamp: tsUtc,
      originalTimestamp: tsOrig,
      service: null,
      level,
      message: msg,
      response_flags: /overflow/i.test(msg) ? "UO" : "-",
    });
    records.push(
      createEvidenceEnvelope({
        evidenceId: `${evaluationId}-${id}`,
        evaluationId,
        sourceFileId,
        sourcePath: `/text/${i}`,
        kind: "log",
        timestamp: tsUtc,
        originalTimestamp: tsOrig,
        service: null,
        attributes: { id, level, message: msg },
        raw: line,
      })
    );
  }

  return {
    recordCount: lines.length,
    normalizedCount: records.length,
    rejectedCount: 0,
    warnings,
    logs,
    records,
  };
}

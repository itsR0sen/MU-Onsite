import { DEFAULT_LIMITS, createEvidenceEnvelope, parseUtcIso } from "./envelope.js";

/**
 * Normalize `log_lines` with safe, size-limited JSON parsing of `message`.
 * Never fails the entire file on malformed or oversized JSON log lines.
 */
export function normalizeLogsKey(
  rawLogs,
  { evaluationId, sourceFileId, maxMessageBytes = DEFAULT_LIMITS.maxLogMessageBytes } = {}
) {
  const warnings = [];
  if (rawLogs === undefined || rawLogs === null) {
    return {
      present: false,
      recordCount: 0,
      normalizedCount: 0,
      rejectedCount: 0,
      warnings,
      logs: [],
      records: [],
    };
  }

  if (!Array.isArray(rawLogs)) {
    return {
      present: true,
      recordCount: 1,
      normalizedCount: 0,
      rejectedCount: 1,
      warnings: ["log_lines must be an array."],
      logs: [],
      records: [],
    };
  }

  const logs = [];
  const records = [];
  const seenIds = new Set();
  let rejectedCount = 0;

  for (let i = 0; i < rawLogs.length; i += 1) {
    const l = rawLogs[i];
    if (!l || typeof l !== "object") {
      rejectedCount += 1;
      warnings.push(`log_lines[${i}] is not an object; rejected.`);
      continue;
    }

    const id = String(l.id || `LOG-${String(i + 1).padStart(4, "0")}`);
    if (seenIds.has(id)) {
      warnings.push(`Duplicate log_lines id "${id}" at index ${i}; kept first.`);
      continue;
    }
    seenIds.add(id);

    const tsOrig = l.timestamp ?? null;
    const tsUtc = parseUtcIso(tsOrig);
    if (tsOrig && !tsUtc) {
      warnings.push(`log_lines[${i}] (${id}) has unparseable timestamp "${tsOrig}".`);
    }

    const rawMsg = typeof l.message === "string" ? l.message : JSON.stringify(l.message ?? "");
    let parsedMessage = null;
    let messageTruncated = false;
    let inspectedMsg = rawMsg;

    if (rawMsg.length > maxMessageBytes) {
      messageTruncated = true;
      inspectedMsg = rawMsg.slice(0, maxMessageBytes);
      warnings.push(`log_lines[${i}] (${id}) message exceeds ${maxMessageBytes} bytes; skipped full JSON parse.`);
    } else if (inspectedMsg.trim().startsWith("{") || inspectedMsg.trim().startsWith("[")) {
      try {
        parsedMessage = JSON.parse(inspectedMsg);
      } catch {
        warnings.push(`log_lines[${i}] (${id}) message looked like JSON but failed to parse; kept raw string.`);
      }
    }

    const responseFlags =
      l.response_flags ||
      parsedMessage?.response_flags ||
      (/overflow/i.test(rawMsg) ? "UO" : /no healthy upstream/i.test(rawMsg) ? "UH" : "-");

    const norm = {
      ...l,
      id,
      timestamp: tsUtc || tsOrig,
      originalTimestamp: tsOrig,
      service: l.service ? String(l.service) : parsedMessage?.service || null,
      level: String(l.level || "info").toLowerCase(),
      message: rawMsg,
      parsedMessage,
      messageTruncated,
      trace_id: l.trace_id ?? parsedMessage?.trace_id ?? null,
      response_flags: responseFlags,
      reporter: l.reporter ?? parsedMessage?.reporter ?? null,
      upstream_cluster: l.upstream_cluster ?? parsedMessage?.upstream_cluster ?? null,
    };

    logs.push(norm);
    records.push(
      createEvidenceEnvelope({
        evidenceId: `${evaluationId}-${id}`,
        evaluationId,
        sourceFileId,
        sourcePath: `/log_lines/${i}`,
        kind: "log",
        timestamp: tsUtc,
        originalTimestamp: tsOrig,
        service: norm.service,
        attributes: {
          id,
          level: norm.level,
          message: inspectedMsg,
          parsedMessage,
          messageTruncated,
          trace_id: norm.trace_id,
          response_flags: norm.response_flags,
          reporter: norm.reporter,
          upstream_cluster: norm.upstream_cluster,
        },
        raw: l,
      })
    );
  }

  return {
    present: true,
    recordCount: rawLogs.length,
    normalizedCount: logs.length,
    rejectedCount,
    warnings,
    logs,
    records,
  };
}

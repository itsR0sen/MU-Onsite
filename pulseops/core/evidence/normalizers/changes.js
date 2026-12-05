import { createEvidenceEnvelope, parseUtcIso } from "./envelope.js";

/**
 * Normalize `config_revisions` / `change_events`: convert `committed_at` to UTC,
 * preserve all extra Section 10 fields, and keep claimed `is_emergency` separate
 * from `declared_emergency_pattern` matching.
 */
export function normalizeChangesKey(
  rawChanges,
  { evaluationId, sourceFileId, declaredEmergencyPattern = null } = {}
) {
  const warnings = [];
  if (rawChanges === undefined || rawChanges === null) {
    return {
      present: false,
      recordCount: 0,
      normalizedCount: 0,
      rejectedCount: 0,
      warnings,
      changes: [],
      records: [],
    };
  }

  if (!Array.isArray(rawChanges)) {
    return {
      present: true,
      recordCount: 1,
      normalizedCount: 0,
      rejectedCount: 1,
      warnings: ["config_revisions must be an array."],
      changes: [],
      records: [],
    };
  }

  let emergencyRx = null;
  if (declaredEmergencyPattern) {
    try {
      emergencyRx = new RegExp(declaredEmergencyPattern, "i");
    } catch {
      warnings.push(`Invalid declared_emergency_pattern "${declaredEmergencyPattern}".`);
    }
  }

  const changes = [];
  const records = [];
  const seenIds = new Set();
  let rejectedCount = 0;

  for (let i = 0; i < rawChanges.length; i += 1) {
    const ch = rawChanges[i];
    if (!ch || typeof ch !== "object") {
      rejectedCount += 1;
      warnings.push(`config_revisions[${i}] is not an object; rejected.`);
      continue;
    }

    const id = String(ch.id || `CHG-${String(i + 1).padStart(4, "0")}`);
    if (seenIds.has(id)) {
      warnings.push(`Duplicate config_revisions id "${id}" at index ${i}; kept first.`);
      continue;
    }
    seenIds.add(id);

    const tsOrig = ch.committed_at ?? ch.at ?? ch.timestamp ?? null;
    const tsUtc = parseUtcIso(tsOrig);
    if (tsOrig && !tsUtc) {
      warnings.push(`config_revisions[${i}] (${id}) has unparseable timestamp "${tsOrig}".`);
    }

    const msg = String(ch.message || "");
    const claimedIsEmergency = Boolean(ch.is_emergency);
    const matchesDeclaredPattern = emergencyRx ? emergencyRx.test(msg) : false;

    const norm = {
      ...ch,
      id,
      source: ch.source || "git",
      sha: ch.commit_sha || ch.sha || null,
      commit_sha: ch.commit_sha || ch.sha || null,
      author: ch.author || ch.user || ch.actor || null,
      committed_at: tsUtc || tsOrig,
      at: tsUtc || tsOrig,
      merged_at: ch.merged_at ? parseUtcIso(ch.merged_at) || ch.merged_at : undefined,
      synced_at: ch.synced_at ? parseUtcIso(ch.synced_at) || ch.synced_at : undefined,
      message: msg,
      is_emergency: claimedIsEmergency,
      claimedIsEmergency,
      matchesDeclaredPattern,
      previous: ch.previous_value ?? ch.previous,
      current: ch.current_value ?? ch.current,
    };

    changes.push(norm);
    records.push(
      createEvidenceEnvelope({
        evidenceId: `${evaluationId}-${id}`,
        evaluationId,
        sourceFileId,
        sourcePath: `/config_revisions/${i}`,
        kind: "change",
        timestamp: tsUtc,
        originalTimestamp: tsOrig,
        service: ch.object_name || ch.service || null,
        attributes: norm,
        raw: ch,
      })
    );
  }

  return {
    present: true,
    recordCount: rawChanges.length,
    normalizedCount: changes.length,
    rejectedCount,
    warnings,
    changes,
    records,
  };
}

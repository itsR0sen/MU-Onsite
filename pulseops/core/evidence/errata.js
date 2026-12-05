import { createEvidenceEnvelope } from "./normalizers/envelope.js";

export const ERRATA_POLICIES = Object.freeze(["apply_errata", "use_original"]);
export const DEFAULT_ERRATA_POLICY = "apply_errata";

/**
 * Normalize `errata` and `corrections` keys and compute the explicit reading
 * selected by `errataPolicy` (`apply_errata` vs `use_original`).
 */
export function normalizeErrataKey(
  rawBundle = {},
  { evaluationId, sourceFileId, errataPolicy = DEFAULT_ERRATA_POLICY, windowStartUtc = null } = {}
) {
  const policyUsed = ERRATA_POLICIES.includes(errataPolicy) ? errataPolicy : DEFAULT_ERRATA_POLICY;
  const rawErrata = rawBundle?.errata;
  const rawCorrections = rawBundle?.corrections;
  const items = [];

  if (typeof rawErrata === "string" && rawErrata.trim()) {
    items.push({ sourcePath: "/errata", text: rawErrata.trim(), kind: "errata" });
  } else if (Array.isArray(rawErrata)) {
    rawErrata.forEach((e, idx) => {
      items.push({
        sourcePath: `/errata/${idx}`,
        text: typeof e === "string" ? e : JSON.stringify(e),
        detail: typeof e === "object" ? e : null,
        kind: "errata",
      });
    });
  } else if (rawErrata && typeof rawErrata === "object") {
    items.push({
      sourcePath: "/errata",
      text: JSON.stringify(rawErrata),
      detail: rawErrata,
      kind: "errata",
    });
  }

  if (Array.isArray(rawCorrections)) {
    rawCorrections.forEach((c, idx) => {
      items.push({
        sourcePath: `/corrections/${idx}`,
        text: typeof c === "string" ? c : JSON.stringify(c),
        detail: typeof c === "object" ? c : null,
        kind: "correction",
      });
    });
  }

  const records = items.map((item, idx) =>
    createEvidenceEnvelope({
      evidenceId: `${evaluationId}-EV-ERR-${String(idx + 1).padStart(2, "0")}`,
      evaluationId,
      sourceFileId,
      sourcePath: item.sourcePath,
      kind: "erratum",
      timestamp: windowStartUtc,
      originalTimestamp: null,
      service: null,
      attributes: {
        policyUsed,
        readingApplied: policyUsed === "apply_errata" ? "corrected_section_17" : "part1_original",
        originalReading: rawBundle?.reading || "Part I",
        erratumText: item.text,
        detail: item.detail || null,
      },
      raw: item.detail || item.text,
    })
  );

  return {
    present: items.length > 0,
    recordCount: items.length,
    normalizedCount: records.length,
    rejectedCount: 0,
    warnings: [],
    errataPolicyUsed: policyUsed,
    readingLabel: policyUsed === "apply_errata" ? "Corrected (Section 17 errata applied)" : "Original (Part I)",
    items,
    records,
  };
}

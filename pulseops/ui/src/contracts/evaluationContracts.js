/**
 * Sprint 1 Data Contracts for PulseOps Evidence Ingestion & Evaluation UI.
 * All shapes are defined with JSDoc typedefs so both UI components and Sprint 2
 * backend API adapters share one stable contract.
 */

export const SUPPORTED_EXTENSIONS = [".json", ".jsonl", ".yaml", ".yml", ".csv", ".txt", ".zip"];

export const FILE_STATUSES = {
  READY: "Ready",
  PROCESSING: "Processing",
  PARSED_LOCALLY: "Parsed locally",
  WARNING: "Warning",
  INVALID: "Invalid",
  UNSUPPORTED: "Unsupported",
};

export const PIPELINE_STAGES = [
  { id: "collect", label: "Collect", description: "Receive and stage raw operational artifacts" },
  { id: "observe", label: "Observe", description: "Compute user-visible SLI and multi-window burn" },
  { id: "correlate", label: "Correlate", description: "Cross-link metrics, logs, traces, and change events" },
  { id: "attribute", label: "Attribute", description: "Rank causal mechanisms and flag missing evidence" },
  { id: "decide", label: "Decide", description: "Assess blast radius and enforce safety chain policies" },
  { id: "remediate", label: "Remediate", description: "Prepare or execute bounded, idempotent recovery actions" },
  { id: "verify", label: "Verify", description: "Check hold-period recovery stability before closure" },
  { id: "learn", label: "Learn", description: "Persist audit timeline, corrections, and post-incident summary" },
];

export const VERIFICATION_STATES = [
  { id: "proposed", label: "Proposed" },
  { id: "approved", label: "Approved" },
  { id: "executed", label: "Executed" },
  { id: "recovery_verified", label: "Recovery Verified" },
  { id: "recovery_not_verified", label: "Recovery Not Verified" },
];

export const WARN_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB size warning threshold
export const MAX_INSPECT_BYTES = 256 * 1024; // 256 KiB async slice read cap
export const MAX_PREVIEW_LINES = 200;

export const LOCAL_VALIDATION_DISCLAIMER =
  "Local browser inspection only — checks file extension, byte size, and basic syntax. It does not normalize telemetry or guarantee PulseOps backend compatibility.";

/**
 * @typedef {Object} EvidenceFile
 * @property {string} id - Unique client-side identifier
 * @property {string} name - Original filename or virtual pasted artifact name
 * @property {string} extension - Lowercase extension including dot (e.g. ".json") or ""
 * @property {number} sizeBytes - File size in bytes
 * @property {string} mimeType - Browser-reported MIME type
 * @property {"upload" | "paste"} source - How the evidence entered the workspace
 * @property {string} addedAt - ISO-8601 timestamp when staged
 * @property {string} [detectedFormat] - Locally detected format label (json, jsonl, yaml, csv, text, zip, unknown)
 * @property {string} [status] - One of Ready | Processing | Parsed locally | Warning | Invalid | Unsupported
 * @property {File | Blob} [rawFile] - Underlying browser File/Blob reference (not serialized)
 */

/**
 * @typedef {Object} ValidationResult
 * @property {string} fileId - Matching EvidenceFile.id
 * @property {"Ready" | "Processing" | "Parsed locally" | "Warning" | "Invalid" | "Unsupported"} status
 * @property {string} detectedFormat - Detected format identifier
 * @property {boolean} isValidForSubmit - Whether this file can be included in an evaluation run
 * @property {boolean} isArchiveOnly - True for .zip files (name + size only, contents not parsed)
 * @property {string[]} warnings - Non-fatal local warnings (size, JSONL hint, truncated inspection)
 * @property {string[]} errors - Blocking local issues (syntax error, empty file, unsupported extension)
 * @property {string | null} previewText - Truncated text preview (null for ZIP/binary/unsupported)
 * @property {boolean} previewTruncated - True when preview exceeded MAX_PREVIEW_LINES or MAX_INSPECT_BYTES
 * @property {number} previewLineCount - Number of lines included in previewText
 * @property {string} note - Human-readable summary of local inspection
 * @property {boolean} localOnly - Always true for client-side inspection
 */

/**
 * @typedef {Object} PipelineStageState
 * @property {string} id - One of collect|observe|correlate|attribute|decide|remediate|verify|learn
 * @property {string} label - Display title
 * @property {"pending" | "running" | "done" | "failed" | "skipped"} status
 * @property {string} description - Stage purpose
 * @property {string} [detail] - Outcome or failure/skip reason
 * @property {number | null} [durationMs] - Simulated/recorded duration in ms
 * @property {string | null} [startedAt] - ISO-8601 timestamp
 * @property {string | null} [finishedAt] - ISO-8601 timestamp
 */

/**
 * @typedef {Object} Finding
 * @property {string} id
 * @property {string} title
 * @property {"SEV-1" | "SEV-2" | "SEV-3" | "INFO" | "NEEDS_REVIEW"} severity
 * @property {string} category - e.g. "SLO Burn" | "Traffic Exclusion" | "Correlation" | "Pipeline Health"
 * @property {string} summary
 * @property {string} impact
 * @property {string[]} evidenceIds - References EvidenceRecord.id
 * @property {boolean} isMock
 */

/**
 * @typedef {Object} EvidenceRecord
 * @property {string} id
 * @property {"metrics" | "logs" | "traces" | "changes"} category
 * @property {string} title
 * @property {string} source - e.g. "Prometheus", "Loki", "Tempo", "GitOps"
 * @property {string} timestamp - ISO-8601 timestamp
 * @property {string} queryOrRef - PromQL/LogQL/TraceQL query or commit/audit ref
 * @property {string} summary
 * @property {string[]} [flags] - e.g. ["orphan_client_span", "response_flag:UO"]
 * @property {Object} payload - Structured detail shown in inspector
 * @property {boolean} isMock
 */

/**
 * @typedef {Object} Hypothesis
 * @property {string} id
 * @property {number} rank
 * @property {string} title
 * @property {string} mechanism
 * @property {number} confidence - 0..1 numeric value displayed alongside evidence counts
 * @property {string} confidenceBasis - Concrete evidence count label (never bare %)
 * @property {"attributed" | "candidate" | "ruled_out" | "needs_review"} status
 * @property {string} [objectKind]
 * @property {string} [objectName]
 * @property {string} [field]
 * @property {string} [previousValue]
 * @property {string} [currentValue]
 * @property {string} [commitSha]
 * @property {string} [principal]
 * @property {string[]} evidenceIds
 * @property {string[]} [unknowns]
 * @property {string} [ruledOutReason]
 * @property {boolean} isMock
 */

/**
 * @typedef {Object} Decision
 * @property {string} id
 * @property {string} recommendedAction
 * @property {string} target
 * @property {string} reasoning
 * @property {string} expectedOutcome
 * @property {string} autonomyLevel - "L0" | "L1" | "L2" | "L3"
 * @property {boolean} reversible
 * @property {string} idempotencyClass
 * @property {boolean} actionable - True only when service response permits execution/approval
 * @property {string | null} blockedReason - Present when Safety Chain blocks actionability
 * @property {{ status: "pending" | "approved" | "rejected" | "escalated", decidedBy: string | null, decidedAt: string | null, rationale: string | null }} approval
 * @property {Array<{ step: number, action: string, target: string, idempotencyKey: string, executedAt: string, message: string, isMock: boolean }>} executedActions
 * @property {{ affectedServices: string[], affectedRoutes: string[], excludedOffPath: string[] }} blastRadius
 * @property {Array<{ step: number, action: string, target: string, autonomy: string, reversible: boolean, status: string }>} ladder
 * @property {Array<{ option: string, reasonRejected: string }>} rejectedAlternatives
 * @property {boolean} isMock
 */

/**
 * @typedef {Object} SafetyCheck
 * @property {string} id
 * @property {string} guard - Guardrail or policy check name
 * @property {"passed" | "approval_required" | "blocked"} status
 * @property {string} category - "Policy Check" | "Autonomy Limit" | "Approval Gate" | "Blocked Action"
 * @property {string} reason
 * @property {string} [policyRef]
 * @property {boolean} isMock
 */

/**
 * @typedef {Object} VerificationState
 * @property {"proposed" | "approved" | "executed" | "recovery_verified" | "recovery_not_verified"} state
 * @property {string} summary
 * @property {string | null} causeRemovedAt
 * @property {string | null} symptomResolvedAt
 * @property {string} holdWindowLabel
 * @property {boolean} canCloseIncident
 * @property {string[]} prerequisites
 * @property {boolean} isMock
 */

/**
 * @typedef {Object} AuditEvent
 * @property {number} seq
 * @property {string} entityId
 * @property {string} eventType
 * @property {string} actor
 * @property {string} occurredAt
 * @property {Object} payload
 * @property {boolean} [isMock]
 */

/**
 * @typedef {Object} EvaluationRun
 * @property {string} id
 * @property {string} title
 * @property {string} profileKey
 * @property {"SEV-1" | "SEV-2" | "SEV-3" | "UNATTRIBUTED"} severity
 * @property {"running" | "completed" | "halted"} status
 * @property {string} createdAt
 * @property {string | null} completedAt
 * @property {Array<{ name: string, extension: string, sizeBytes: number, status: string }>} submittedFiles
 * @property {PipelineStageState[]} stages
 * @property {Array<{ id: string, timestamp: string, stageId: string, level: "info" | "warn" | "error", message: string }>} executionLog
 * @property {Finding[]} findings
 * @property {Object | null} sliSummary
 * @property {EvidenceRecord[]} evidence
 * @property {Hypothesis[]} hypotheses
 * @property {Array<{ source: string, hits: number }>} sourcesSearched
 * @property {Array<{ source: string, snippet: string }>} promptInjections
 * @property {string[]} unknowns
 * @property {Decision | null} decision
 * @property {SafetyCheck[]} safetyChecks
 * @property {VerificationState | null} verification
 * @property {AuditEvent[]} auditEvents
 * @property {Array<Object>} trajectorySteps
 * @property {boolean} isMock
 */

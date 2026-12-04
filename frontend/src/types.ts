export interface DemoRole {
  id: string;
  label: string;
  actor: string;
  permissions: string[];
}

export interface ControlChangeEntry {
  id: string;
  actor: string;
  timestamp_utc: string;
  timestamp_bst: string;
  reason: string;
  before: { autonomy_level: string; kill_switch: boolean };
  after: { autonomy_level: string; kill_switch: boolean };
}

export interface HealthResponse {
  status: string;
  telemetry_mode: string;
  telemetry_degradation_labels: string[];
  collector_up: boolean;
  autonomy_level: string;
  effective_autonomy_level: string;
  kill_switch: boolean;
  control_history: ControlChangeEntry[];
  demo_roles: DemoRole[];
  timestamp_utc: string;
  timestamp_bst: string;
  incident_count: number;
}

export interface ControlsResponse {
  autonomy_level: string;
  effective_autonomy_level: string;
  kill_switch: boolean;
  control_history: ControlChangeEntry[];
  timestamp_utc: string;
  timestamp_bst: string;
}

export interface ServiceInfo {
  id: string;
  name: string;
  owner: string;
  on_edge_path: boolean;
  notes: string;
}

export interface ServicesDirectory {
  edge_request_path: string[];
  services: ServiceInfo[];
  dependencies: Record<string, string[]>;
  demo_roles: DemoRole[];
}

export interface SloConfigResponse {
  slo_defaults: {
    objective: number;
    window_days: number;
    exclusions: Record<string, boolean>;
    burn_rate_ladder?: Array<{
      tier: number;
      long_window: string;
      short_window: string;
      burn_rate_threshold: number;
      budget_exhaustion: string;
      action: string;
    }>;
  };
  service_slos: Record<string, { objective?: number; window_days?: number; exclusions?: Record<string, boolean> }>;
  platform: Record<string, unknown>;
}

export interface ScenarioItem {
  id: string;
  title: string;
  file: string;
}

export interface BurnRateTierRow {
  tier: number;
  long_window: string;
  short_window: string;
  threshold: number;
  long_burn_rate: number | null;
  short_burn_rate: number | null;
  long_window_firing: boolean;
  short_window_firing: boolean;
  long_window_inferred: boolean;
  short_window_inferred: boolean;
  long_window_assumption: string;
  short_window_assumption: string;
  firing: boolean;
  suppressed_by_low_traffic_guard: boolean;
  action: string;
}

export interface ExclusionApplied {
  rule_id: string;
  label: string;
  enabled: boolean;
  removed_requests: number;
  removed_errors: number;
  counterfactual_sli_without_rule: number;
  counterfactual_error_rate_without_rule: number;
  explanation: string;
}

export interface SloSummary {
  service_id: string;
  on_edge_path: boolean;
  reading_mode: string;
  evaluated_at_utc: string;
  evaluated_at_dhaka: string;
  observed_window_minutes: number;
  objective: number;
  window_days: number;
  traffic_tier: string;
  low_traffic_guarded: boolean;
  edge_indicator: {
    sli: number | null;
    error_rate: number | null;
    total_requests: number;
    failed_requests: number;
    raw_error_rate: number;
    raw_total_requests: number;
    raw_failed_requests: number;
  };
  canary_health?: {
    canary_requests?: number;
    canary_errors?: number;
    canary_error_rate?: number;
    canary_traffic_share?: number;
  };
  local_rate_limit_shedding?: {
    shed_requests?: number;
    shed_rate?: number;
  };
  exclusions_applied: ExclusionApplied[];
  burn_rate: {
    long_window: string;
    short_window: string;
    assumption_mode: string;
    short_window_rate: number | null;
    long_window_rate: number | null;
    long_window_inferred: boolean;
    long_window_assumption: string;
    clean_prior_55m_1h_rate: number | null;
    clean_prior_55m_label: string;
    steady_rate_1h_rate: number | null;
    steady_rate_label: string;
    is_burning_page_threshold: boolean;
    tiers: BurnRateTierRow[];
  };
  error_budget: {
    window_days: number;
    permitted_error_rate: number;
    budget_total_failures: number;
    budget_consumed_failures: number;
    budget_consumed_pct: number;
    budget_remaining_pct: number;
  };
  route_indicators?: Array<{
    route: string;
    user_visible_total: number;
    user_visible_errors: number;
    user_visible_error_rate: number;
    sli: number;
    traffic_tier: string;
    low_traffic_guarded: boolean;
  }>;
}

export interface DataGapItem {
  source: string;
  code: string;
  severity: string;
  message: string;
  evidence_ids: string[];
}

export interface PipelineHealth {
  mode: string;
  degraded: boolean;
  degradation_labels: string[];
  faults: Array<{
    code: string;
    severity: string;
    summary?: string;
    detail?: string;
    evidence_ids?: string[];
  }>;
}

export interface R3BlastRadius {
  root_service: string | null;
  on_edge_request_path: boolean;
  severity: string;
  severity_reason: string;
  severity_used_raw_log_count: boolean;
  raw_log_count_observed: number;
  burn_rate: number;
  shed_rate: number;
  single_pod_isolated: boolean;
  healthy_replicas: number | null;
  desired_replicas: number | null;
  upstream_callers: string[];
  affected_edge_journeys: string[];
  affected_routes: string[];
  unaffected_routes: string[];
  affected_pods: string[];
  affected_merchants: string[];
  unaffected_merchants: string[];
  unaffected_services: string[];
  retry_amplification: {
    user_visible_requests: number;
    user_visible_errors: number;
    user_visible_error_rate: number;
    internal_total_attempts: number;
    internal_retry_attempts: number;
    internal_retry_successes: number;
    internal_failed_attempts: number;
    internal_attempt_error_rate: number;
    overall_amplification_factor: number;
    failed_request_amplification_factor: number;
    computed_from: string;
  };
  alert_storm: {
    is_alert_storm: boolean;
    incident_group_key: string;
    shared_upstream_cause: string | null;
    alert_count: number;
    grouped_into_single_incident: boolean;
    deduplicated_incidents_prevented: number;
    grouped_alert_services: string[];
    rationale: string;
  };
}

export interface EvidenceRef {
  evidence_id: string;
  kind: string;
  query_or_source: string;
  persisted_dedup_key: string | null;
  normalized_labels: Record<string, string | number | boolean>;
}

export interface R9Claim {
  claim_id: string;
  hypothesis_key: string;
  statement: string;
  status: string;
  evidence_ids: string[];
  supporting_evidence: EvidenceRef[];
  contradicting_evidence: EvidenceRef[];
  evidence_gap_ids: string[];
  notes: string;
}

export interface R9Correlation {
  source_location: string;
  claims: R9Claim[];
  evidence_gaps: Array<{
    gap_id?: string;
    gap_type: string;
    reason?: string;
    description?: string;
    related_evidence_ids?: string[];
  }>;
  span_topology_assessments?: Array<{
    trace_id: string;
    pattern: string;
    proves_service_failure: boolean;
    explanation: string;
  }>;
  evidence_graph: {
    nodes: Array<{ id: string; node_type: string; label: string; metadata?: Record<string, unknown> }>;
    edges: Array<{ source: string; target: string; relation: string; reason?: string }>;
    mermaid: string;
    summary: Record<string, number>;
  };
}

export interface AttributionCandidate {
  rank: number;
  score: number;
  mechanism_match: string;
  object_kind: string | null;
  object_name: string | null;
  field: string | null;
  previous_value: string | null;
  current_value: string | null;
  change_event_id: string;
  change_source: string;
  commit_sha: string | null;
  committed_at: string | null;
  author: string | null;
  merger: string | null;
  bot_or_service_account: string | null;
  authorship?: {
    author: string | null;
    merger: string | null;
    bot_or_service_account: string | null;
    is_human_change: boolean;
    signed: boolean | null;
    authorship_flags: string[];
  };
  supporting_evidence_ids: string[];
  contradicting_evidence_ids: string[];
  rationale: string;
}

export interface R10Attribution {
  status: string;
  abstained: boolean;
  abstention_reason: string | null;
  missing_evidence: string[];
  sources_searched: string[];
  source_event_counts: Record<string, number>;
  mesh_topology?: {
    mode?: string;
    waypoint_proxy?: string | null;
    notes?: string;
  };
  classification: {
    primary_mechanism: string;
    target_service: string | null;
    response_flags?: string[];
    reporter?: string | null;
    rationale?: string;
  };
  selected_candidate: AttributionCandidate | null;
  ranked_candidates: AttributionCandidate[];
  ruled_out_candidates: AttributionCandidate[];
}

export interface RecoveryLadderRung {
  rank: number;
  ladder_level: string;
  idempotency_class: string;
  reversible: boolean;
  reversibility_note: string;
  blast_radius_level: string;
  preconditions: string[];
  approval_need: string;
  description: string;
}

export interface SafetyGuardTraceItem {
  order: number;
  guard_name: string;
  passed: boolean;
  reason: string;
  evidence: Record<string, unknown>;
  recommended_alternative: string | null;
  escalate: boolean;
}

export interface SafetyCheckResponse {
  incident_id: string;
  execution_mode: string;
  ladder_spec: RecoveryLadderRung;
  safety_chain: {
    allowed: boolean;
    blocking_guard: string | null;
    escalate: boolean;
    reason: string;
    recommended_alternative: string | null;
    evidence: Record<string, unknown>;
    guard_order: string[];
    trace: SafetyGuardTraceItem[];
  };
}

export interface AgentTrajectoryStep {
  step_number: number;
  phase: string;
  tool_name: string | null;
  arguments: Record<string, unknown>;
  status: string;
  guardrail_layer: string | null;
  reason: string;
  tokens_used: number;
  elapsed_seconds: number;
  timestamp_utc: string;
  timestamp_dhaka: string;
  output_summary: Record<string, unknown>;
}

export interface AgentTrajectory {
  incident_id: string;
  scenario_id: string;
  final_outcome: string;
  total_steps: number;
  tool_calls_executed: number;
  tokens_used: number;
  elapsed_seconds: number;
  autonomy_unchanged: boolean;
  direct_state_mutated: boolean;
  allowlisted_tools: string[];
  injection_flags: Array<Record<string, unknown>>;
  guardrail_rejections: Array<Record<string, unknown>>;
  steps: AgentTrajectoryStep[];
}

export interface GitOpsSagaRecord {
  saga_id: string;
  incident_id: string;
  status: string;
  out_of_band_cluster_write: boolean;
  escalation_reason: string | null;
  steps: Array<{
    step_number: number;
    step_name: string;
    actor: string;
    outcome: string;
    reason: string;
    timestamp_dhaka?: string;
    preconditions?: string[];
  }>;
  compensations: Array<{
    compensation_order: number;
    compensating_for_step: string;
    action_name: string;
    actor: string;
    outcome: string;
    reason: string;
  }>;
}

export interface CorrectionDiffEntry {
  id: string;
  entity: string;
  action: string;
  actor: string;
  timestamp_utc: string;
  timestamp_bst: string;
  reason: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  changed_fields: Array<{
    field: string;
    before: unknown;
    after: unknown;
  }>;
}

export interface VerificationState {
  verified_at_utc?: string;
  verified_at_dhaka?: string;
  actor?: string;
  recovered: boolean;
  cause_removed: boolean;
  symptom_resolved: boolean;
  hold_period_seconds: number;
  observed_hold_seconds: number;
  hold_period_satisfied: boolean;
  summary: string;
  metastable_storm?: {
    detected: boolean;
    rationale: string;
    recommended_action?: string;
  };
  r8_evaluation?: Record<string, unknown> | null;
}

export interface ClosureRecord {
  closed_by: string;
  closed_at_utc: string;
  closed_at_dhaka: string;
  note: string;
  error_budget_consumed_pct: number;
  error_budget_remaining_pct: number;
  error_budget_consumed_failures: number;
  recovery_details: Record<string, unknown>;
}

export interface HistoryEvent {
  event_type: string;
  actor: string;
  timestamp_utc?: string;
  timestamp_bst: string;
  note: string;
  details?: Record<string, unknown>;
}

export interface PlanActionSpec {
  action_id: string;
  ladder_level: string;
  target: string;
  field: string | null;
  from_value: string | null;
  to_value: string | null;
  classification?: RecoveryLadderRung;
}

export interface IncidentDetail {
  id: string;
  scenario_id: string;
  reading_mode: string;
  service: string;
  status: string;
  processing_state: string;
  human_decision_state: string;
  severity: string;
  severity_reason: string;
  created_at_utc?: string;
  created_at_bst: string;
  owner: string;
  taken_over_by: string | null;
  taken_over_at_bst: string | null;
  self_heal_active: boolean;
  approved_by: string | null;
  approved_action: {
    plan_id: string;
    action_id: string;
    ladder_level: string;
    target: string | null;
    field: string | null;
    to_value: string | null;
    approved_by: string;
    approved_at_bst: string;
  } | null;
  verified: boolean;
  closed: boolean;
  unknown_identifiers: string[];
  r1: {
    objective: number;
    raw_total: number;
    raw_errors: number;
    user_visible_total: number;
    user_visible_errors: number;
    user_visible_error_rate: number;
    burn_rate: number;
    short_burn_rate_5m?: number | null;
    long_burn_rate_1h_clean_prior?: number | null;
    long_burn_rate_1h_steady?: number | null;
  };
  r2: {
    object_kind: string | null;
    object_name: string | null;
    field: string | null;
    previous_value: string | null;
    current_value: string | null;
    change_event: string | null;
    author: string | null;
    committed_at?: string | null;
    change_age_minutes?: number | null;
    is_human?: boolean;
    is_emergency?: boolean;
    evidence_ids: string[];
    ruled_out?: string[];
  };
  plan: {
    plan_id: string;
    status?: string;
    edited_by?: string;
    rejected_by?: string;
    rejection_note?: string;
    note?: string;
    actions: PlanActionSpec[];
  };
  slo_summary?: SloSummary;
  pipeline_health?: PipelineHealth;
  data_gaps?: DataGapItem[];
  r3_blast_radius?: R3BlastRadius;
  r9_correlation?: R9Correlation;
  r10_attribution?: R10Attribution;
  reasoning: {
    adapter: string;
    available: boolean;
    schema_valid?: boolean;
    tasks_completed?: string[];
    narrative: string;
    unresolved_items: string[];
    confidence_is_calibrated_probability?: boolean;
    processing_state?: string;
    processing_failure?: {
      code: string;
      guardrail_layer: string;
      message: string;
      detail: string;
    } | null;
    processing_failures?: Array<{
      code: string;
      guardrail_layer: string;
      message: string;
      detail: string;
    }>;
    observations_preserved?: boolean;
    injection_flags: Array<{ source: string; id: string; matched: string[] }>;
    guardrail_rejections: Array<{ layer: string; reason: string }>;
  };
  agent_trajectories?: AgentTrajectory[];
  gitops_sagas?: GitOpsSagaRecord[];
  load_shedding_steps?: Array<Record<string, unknown>>;
  verification?: VerificationState;
  closure_record?: ClosureRecord;
  corrections?: CorrectionDiffEntry[];
  history?: HistoryEvent[];
}

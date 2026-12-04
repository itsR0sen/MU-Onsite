import type {
  AgentTrajectory,
  ControlsResponse,
  GitOpsSagaRecord,
  HealthResponse,
  IncidentDetail,
  RecoveryLadderRung,
  SafetyCheckResponse,
  ScenarioItem,
  ServicesDirectory,
  SloConfigResponse,
} from "./types";

const API_BASE = import.meta.env.VITE_API_BASE || "";

export class ApiError extends Error {
  status: number;
  code: string;
  detail: string;

  constructor(status: number, code: string, message: string, detail = "") {
    super(`[${code}] ${message}`);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new ApiError(
      res.status,
      String(data.error ?? res.status),
      String(data.message ?? "Request failed"),
      String(data.detail ?? "")
    );
  }
  return data as T;
}

export const opsApi = {
  health: () => request<HealthResponse>("/api/health"),

  services: () => request<ServicesDirectory>("/api/services"),

  getSlo: () => request<SloConfigResponse>("/api/slo"),

  patchSlo: (
    service: string,
    payload: {
      objective?: number;
      window_days?: number;
      exclusions?: Record<string, boolean>;
      actor: string;
    }
  ) =>
    request<{ service: string; slo: SloConfigResponse; recomputed_incidents: string[] }>(`/api/slo/${service}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  getControls: () => request<ControlsResponse>("/api/controls"),

  updateControls: (payload: {
    autonomy_level?: string;
    kill_switch?: boolean;
    actor: string;
    reason?: string;
  }) =>
    request<ControlsResponse>("/api/controls", {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  recoveryLadder: () => request<{ ladder: RecoveryLadderRung[]; guard_order: string[] }>("/api/recovery-ladder"),

  scenarios: (corrected = true) => request<{ scenarios: ScenarioItem[] }>(`/api/scenarios?corrected=${corrected}`),

  replay: (scenario_id: string, corrected: boolean, actor: string) =>
    request<IncidentDetail>("/api/scenarios/replay", {
      method: "POST",
      body: JSON.stringify({ scenario_id, corrected, actor }),
    }),

  listIncidents: (filters?: { severity?: string; status?: string; service?: string }) => {
    const params = new URLSearchParams();
    if (filters?.severity) params.set("severity", filters.severity);
    if (filters?.status) params.set("status", filters.status);
    if (filters?.service) params.set("service", filters.service);
    const qs = params.toString() ? `?${params.toString()}` : "";
    return request<{ incidents: IncidentDetail[] }>(`/api/incidents${qs}`);
  },

  getIncident: (id: string) => request<IncidentDetail>(`/api/incidents/${id}`),

  patchIncident: (
    id: string,
    payload: { severity?: string; reason?: string; move_to_review?: boolean; actor: string }
  ) =>
    request<IncidentDetail>(`/api/incidents/${id}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  submitAttribution: (
    id: string,
    payload: {
      actor: string;
      decline?: boolean;
      mode?: "confirm" | "correct" | "decline";
      reason?: string;
      object_kind?: string;
      object_name?: string;
      field?: string;
      previous_value?: string;
      current_value?: string;
      change_event?: string;
      ruled_out?: string[];
    }
  ) =>
    request<IncidentDetail>(`/api/incidents/${id}/attribution`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  editOrRejectPlan: (
    id: string,
    payload: {
      actor: string;
      ladder_level?: string;
      target?: string;
      field?: string;
      to_value?: string;
      note?: string;
      reject?: boolean;
    }
  ) =>
    request<IncidentDetail>(`/api/incidents/${id}/plans`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  approveExactAction: (
    id: string,
    payload: {
      decision: "approve" | "reject" | "escalate";
      actor: string;
      note?: string;
      plan_id?: string;
      action_id?: string;
    }
  ) =>
    request<IncidentDetail>(`/api/incidents/${id}/approvals`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  takeover: (id: string, actor: string, note = "") =>
    request<IncidentDetail>(`/api/incidents/${id}/takeover`, {
      method: "POST",
      body: JSON.stringify({ actor, note }),
    }),

  safetyCheck: (id: string, executionMode: "out_of_band" | "gitops_pr", ladderLevel: string) =>
    request<SafetyCheckResponse>(
      `/api/incidents/${id}/safety-check?execution_mode=${encodeURIComponent(executionMode)}&ladder_level=${encodeURIComponent(ladderLevel)}`
    ),

  execute: (
    id: string,
    payload: {
      plan_id?: string;
      action_id: string;
      action?: string;
      target?: string;
      actor: string;
      idempotency_key: string;
      dry_run?: boolean;
    }
  ) =>
    request<{ replayed: boolean; result: Record<string, unknown>; incident: IncidentDetail }>(
      `/api/incidents/${id}/actions`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  runSaga: (
    id: string,
    payload: {
      actor: string;
      idempotency_key: string;
      ci_passed?: boolean;
      sync_status?: string;
      cause_removed?: boolean;
      symptom_resolved?: boolean;
    }
  ) =>
    request<{ replayed: boolean; saga: GitOpsSagaRecord; incident: IncidentDetail }>(
      `/api/incidents/${id}/saga`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  applyLoadShedding: (
    id: string,
    payload: { actor: string; idempotency_key: string; shed_pct: number; hold_seconds: number }
  ) =>
    request<{ replayed: boolean; load_shedding: Record<string, unknown>; incident: IncidentDetail }>(
      `/api/incidents/${id}/load-shed`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    ),

  verify: (
    id: string,
    payload: {
      actor: string;
      recovered?: boolean;
      reason?: string;
      cause_removed?: boolean;
      symptom_resolved?: boolean;
      hold_period_seconds?: number;
      observed_hold_seconds?: number;
      use_r8_evaluator?: boolean;
    }
  ) =>
    request<IncidentDetail>(`/api/incidents/${id}/verification`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  close: (id: string, actor: string, note = "") =>
    request<IncidentDetail>(`/api/incidents/${id}/closure`, {
      method: "POST",
      body: JSON.stringify({ actor, note }),
    }),

  runAgent: (id: string, actor: string, dry_run = true) =>
    request<AgentTrajectory>(`/api/incidents/${id}/agent/run`, {
      method: "POST",
      body: JSON.stringify({ actor, dry_run }),
    }),
};

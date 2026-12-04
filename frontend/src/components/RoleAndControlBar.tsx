import React, { useState } from "react";
import type { ControlChangeEntry, DemoRole, HealthResponse } from "../types";

interface Props {
  roles: DemoRole[];
  activeRole: DemoRole;
  onSelectRole: (role: DemoRole) => void;
  health: HealthResponse | null;
  onUpdateControls: (payload: { autonomy_level?: string; kill_switch?: boolean; reason: string }) => Promise<void>;
}

const LOWER_NEXT: Record<string, string> = {
  L3: "L2",
  L2: "L1",
  L1: "L0",
  L0: "L0",
};

export function RoleAndControlBar({ roles, activeRole, onSelectRole, health, onUpdateControls }: Props) {
  const [reason, setReason] = useState("Operator safety adjustment");
  const [showHistory, setShowHistory] = useState(false);

  const currentAutonomy = health?.autonomy_level ?? "L2";
  const effectiveAutonomy = health?.effective_autonomy_level ?? currentAutonomy;
  const killSwitchOn = Boolean(health?.kill_switch);
  const controlHistory: ControlChangeEntry[] = health?.control_history ?? [];
  const lowerTarget = LOWER_NEXT[currentAutonomy] ?? "L0";

  return (
    <div className="controls-bar">
      <div className="control-group">
        <span className="xs muted" style={{ fontWeight: 700, textTransform: "uppercase" }}>
          Active Role:
        </span>
        <select
          className="select"
          aria-label="Demo Role Switcher"
          value={activeRole.id}
          onChange={(e) => {
            const next = roles.find((r) => r.id === e.target.value);
            if (next) onSelectRole(next);
          }}
        >
          {roles.map((r) => (
            <option key={r.id} value={r.id}>
              {r.label} ({r.actor})
            </option>
          ))}
        </select>
        <div className="control-group" style={{ gap: 4 }}>
          {activeRole.permissions.map((perm) => (
            <span key={perm} className="badge badge-info">
              {perm}
            </span>
          ))}
        </div>
      </div>

      <div className="control-group">
        <span className={`badge ${killSwitchOn ? "badge-danger" : "badge-ok"}`}>
          Autonomy: {currentAutonomy} (Effective: {effectiveAutonomy})
        </span>

        <input
          className="input"
          style={{ width: 170 }}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Control change reason"
          aria-label="Control change reason"
        />

        <button
          className="btn btn-warn"
          disabled={currentAutonomy === "L0"}
          onClick={() =>
            onUpdateControls({
              autonomy_level: lowerTarget,
              reason: reason || `Lower autonomy ${currentAutonomy} -> ${lowerTarget}`,
            })
          }
        >
          Lower Autonomy ({currentAutonomy} → {lowerTarget})
        </button>

        <select
          className="select"
          aria-label="Set Autonomy Level"
          value={currentAutonomy}
          onChange={(e) =>
            onUpdateControls({
              autonomy_level: e.target.value,
              reason: reason || `Set autonomy to ${e.target.value}`,
            })
          }
        >
          <option value="L0">L0 (Observe only)</option>
          <option value="L1">L1 (Suggest only)</option>
          <option value="L2">L2 (Act with approval)</option>
          <option value="L3">L3 (Act within guardrails)</option>
        </select>

        <button
          className={`btn ${killSwitchOn ? "btn-ok" : "btn-danger"}`}
          onClick={() =>
            onUpdateControls({
              kill_switch: !killSwitchOn,
              reason: reason || (killSwitchOn ? "Disengage kill switch" : "Emergency kill switch engaged"),
            })
          }
        >
          {killSwitchOn ? "Kill Switch: ON (Disengage)" : "Engage Kill Switch"}
        </button>

        {controlHistory.length > 0 && (
          <button className="btn" onClick={() => setShowHistory((v) => !v)}>
            Control Changes ({controlHistory.length})
          </button>
        )}
      </div>

      {showHistory && controlHistory.length > 0 && (
        <div style={{ width: "100%", marginTop: 6 }}>
          {controlHistory
            .slice()
            .reverse()
            .map((entry) => (
              <div key={entry.id} className="diff-card">
                <div>
                  <strong>{entry.id}</strong> · <code>{entry.timestamp_bst}</code> · <strong>{entry.actor}</strong> —{" "}
                  {entry.reason}
                </div>
                <div className="xs" style={{ marginTop: 4 }}>
                  Autonomy: <span className="diff-before">{entry.before.autonomy_level}</span> →{" "}
                  <span className="diff-after">{entry.after.autonomy_level}</span> · Kill Switch:{" "}
                  <span className="diff-before">{String(entry.before.kill_switch)}</span> →{" "}
                  <span className="diff-after">{String(entry.after.kill_switch)}</span>
                </div>
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

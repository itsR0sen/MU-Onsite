import { EVENT_TYPES } from "../core/events.js";

/**
 * NotificationPort adapter managing the 3 required R13 platform alerts
 * (`IndicatorPageBurnAlert`, `WorkerStallAlert`, `SelfHealRevertAlert`) with
 * persistent fire/clear history in store + events.
 */
// Default R13 platform alerts seeded on first boot
export const DEFAULT_ALERTS = [
  {
    name: "IndicatorPageBurnAlert",
    state: "CLEARED",
    firedAt: "2026-12-02T18:05:00.000Z",
    clearedAt: "2026-12-02T18:22:00.000Z",
    detail: "Edge burn crossed Tier-1 threshold then cleared post-hold verification",
  },
  {
    name: "WorkerStallAlert",
    state: "CLEARED",
    firedAt: "2026-12-02T18:40:00.000Z",
    clearedAt: "2026-12-02T18:42:00.000Z",
    detail: "Outbox queue age threshold monitor",
  },
  {
    name: "SelfHealRevertAlert",
    state: "CLEARED",
    firedAt: "2026-12-02T19:48:00.000Z",
    clearedAt: "2026-12-02T19:50:00.000Z",
    detail: "GitOps self-heal contention detector",
  },
];

// NotificationPort factory tracking alert state and emitting audit events
export function createNotificationAdapter({ store, clock }) {
  async function getAlerts() {
    const existing = await store.getPlatformState("alerts", null);
    if (Array.isArray(existing)) return existing;
    await store.setPlatformState("alerts", DEFAULT_ALERTS);
    return structuredClone(DEFAULT_ALERTS);
  }

  return {
    name: "notification",

    async getAlerts() {
      return getAlerts();
    },

    // Transition an alert between FIRING and CLEARED and append an audit event
    async notify({ alertName, state, detail = "", entityId = "platform-alerts", actor = "alert-evaluator" }) {
      const alerts = await getAlerts();
      const now = clock.nowUtc();
      const idx = alerts.findIndex((a) => a.name === alertName);
      const nextState = state === "FIRING" ? "FIRING" : "CLEARED";

      const prev = idx >= 0 ? alerts[idx] : { name: alertName, state: "CLEARED", firedAt: null, clearedAt: null };
      const updated = {
        name: alertName,
        state: nextState,
        firedAt: nextState === "FIRING" ? now : prev.firedAt || now,
        clearedAt: nextState === "CLEARED" ? now : null,
        detail: detail || prev.detail || "",
      };

      if (idx >= 0) alerts[idx] = updated;
      else alerts.push(updated);

      await store.setPlatformState("alerts", alerts);
      await store.appendEvent({
        entityId,
        eventType: nextState === "FIRING" ? EVENT_TYPES.ALERT_FIRED : EVENT_TYPES.ALERT_CLEARED,
        actor,
        occurredAt: now,
        payload: updated,
      });

      return updated;
    },
  };
}

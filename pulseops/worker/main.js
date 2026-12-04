import { fileURLToPath } from "node:url";
import { EVENT_TYPES } from "../core/events.js";

/**
 * Transactional Outbox Dispatcher & Dead-Man's Switch Worker.
 * Polls `outbox` using `FOR UPDATE SKIP LOCKED` (in Postgres) so multiple
 * API instances / worker ticks never execute an action twice.
 */
export async function runWorkerTick(container) {
  const { store, remediation, notification, clock } = container;
  const now = clock.nowUtc();

  // Update dead-man's switch heartbeat + WorkerStallAlert evaluation
  try {
    await store.setPlatformState("worker_heartbeat", { ts: now });
    const stats = await store.getOutboxStats();
    if (notification && stats.queueAgeMs > 15000) {
      await notification.notify({
        alertName: "WorkerStallAlert",
        state: "FIRING",
        detail: `Outbox queue age ${stats.queueAgeMs}ms exceeded 15,000ms threshold`,
        entityId: "worker",
      });
    }
  } catch {
    // Store unreachable; fail safely without crashing worker loop
    return { processed: false, reason: "store_unreachable" };
  }

  // Claim next pending outbox entry atomically (SKIP LOCKED in Postgres)
  const row = await store.claimNextOutbox();
  if (!row) {
    return { processed: false };
  }

  // Execute remediation action, transition incident to VERIFYING, and append audit event
  const payload = row.payload || {};
  try {
    if (row.topic === "remediation.execute") {
      const outcome = await remediation.execute(payload);
      await store.updateActionOutcome(payload.incidentId, payload.actionId, "EXECUTED", outcome);

      const inc = await store.getIncident(payload.incidentId);
      if (inc) {
        inc.causeRemovedAt = inc.causeRemovedAt || clock.nowUtc();
        inc.status = "VERIFYING";
        inc.updatedAt = clock.nowUtc();
        await store.saveIncident(inc);
      }

      await store.appendEvent({
        entityId: payload.incidentId,
        eventType: EVENT_TYPES.ACTION_EXECUTED,
        actor: payload.actor || "worker",
        occurredAt: clock.nowUtc(),
        payload: {
          actionId: payload.actionId,
          action: payload.action,
          target: payload.target,
          idempotencyKey: payload.idempotencyKey,
          outcome,
        },
      });
    }

    await store.completeOutbox(row.id);
    return { processed: true, outboxId: row.id, actionId: payload.actionId };
  } catch (err) {
    await store.failOutbox(row.id);
    if (payload.incidentId) {
      await store.updateActionOutcome(payload.incidentId, payload.actionId, "FAILED", { error: err.message });
    }
    return { processed: false, error: err.message };
  }
}

// Standalone worker entrypoint polling the outbox every second with graceful shutdown
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const { createContainer } = await import("../api/container.js");
  const container = createContainer({ instanceId: "worker" });
  console.log(`[PulseOps Worker] started (store=${container.store.kind})`);

  const timer = setInterval(() => {
    runWorkerTick(container).catch((err) => {
      console.error("[PulseOps Worker] tick error:", err.message);
    });
  }, 1000);

  const stop = async () => {
    clearInterval(timer);
    if (typeof container.store.close === "function") {
      await container.store.close().catch(() => {});
    }
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

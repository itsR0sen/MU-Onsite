import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
import { createMemoryStore } from "../../adapters/memoryStore.js";

test("Phase 0 Security: fail-closed READ-ONLY mode refuses mutating actions when store is down", async () => {
  const store = createMemoryStore();
  store.setHealthy(false);
  const container = createContainer({ store, logLevel: "silent" });
  const app = createApp(container);

  const readyRes = await request(app).get("/api/readyz");
  assert.equal(readyRes.status, 503);
  assert.equal(readyRes.body.mode, "READ-ONLY");

  const mutRes = await request(app)
    .post("/api/agent/kill-switch")
    .set("X-Actor-Role", "SRE")
    .send({ enabled: true, reason: "test outage block" });

  assert.equal(mutRes.status, 503);
  assert.equal(mutRes.body.error, "STORE_UNREACHABLE");
  assert.equal("stack" in mutRes.body, false);
});

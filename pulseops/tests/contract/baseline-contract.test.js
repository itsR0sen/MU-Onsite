import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createContainer } from "../../api/container.js";
import { createApp } from "../../api/app.js";
import { createStructuredLogger } from "../../api/middleware/requestLogger.js";

test("Phase 0 Contract: GET /api/readyz returns 200 LIVE and echoes structured X-Request-Id", async () => {
  const entries = [];
  const logger = createStructuredLogger({
    instanceId: "contract-test",
    sink: (entry) => entries.push(entry),
  });
  const container = createContainer({ instanceId: "contract-test", logger });
  const app = createApp(container);

  const res = await request(app)
    .get("/api/readyz")
    .set("X-Request-Id", "req-phase0-check-01")
    .set("X-Actor-Role", "SRE");

  assert.equal(res.status, 200);
  assert.equal(res.headers["x-request-id"], "req-phase0-check-01");
  assert.equal(res.body.ok, true);
  assert.ok(["LIVE", "DEGRADED", "READ-ONLY"].includes(res.body.mode));

  assert.equal(entries.length, 1);
  assert.equal(entries[0].event, "http_request");
  assert.equal(entries[0].requestId, "req-phase0-check-01");
  assert.equal(entries[0].method, "GET");
  assert.equal(entries[0].path, "/api/readyz");
  assert.equal(entries[0].status, 200);
  assert.equal(entries[0].actorRole, "SRE");
  assert.equal(typeof entries[0].durationMs, "number");
});

test("Phase 0 Contract: malformed X-Request-Id is replaced with a safe generated UUID", async () => {
  const container = createContainer({ instanceId: "contract-test", logLevel: "silent" });
  const app = createApp(container);

  const res = await request(app)
    .get("/api/healthz")
    .set("X-Request-Id", "bad header value with spaces !@#$");

  assert.equal(res.status, 200);
  assert.match(
    res.headers["x-request-id"],
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import { createPgStore } from "../../adapters/pgStore.js";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL || "postgres://pulseops:pulseops@127.0.0.1:5432/pulseops_test";

test("Phase 0 Integration: PostgreSQL store connects, pings, and roundtrips platform state", async () => {
  const store = createPgStore({ connectionString: TEST_DB_URL });
  try {
    const reachable = await store.ping();
    assert.equal(reachable, true, "Expected local PostgreSQL pulseops_test database to be reachable");

    const marker = { checkedAt: new Date().toISOString(), phase: 0 };
    await store.setPlatformState("phase0_smoke", marker);
    const loaded = await store.getPlatformState("phase0_smoke", null);
    assert.deepEqual(loaded, marker);
  } finally {
    await store.close();
  }
});

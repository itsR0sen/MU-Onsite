import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createContainer } from "./container.js";
import { createApp } from "./app.js";
import { runWorkerTick } from "../worker/main.js";

function loadDotEnv() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const envPath = path.resolve(__dirname, "../.env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      val = val.replace(/\s+#.*$/, "").trim();
    }
    process.env[key] = val;
  }
}

loadDotEnv();

const port = Number(process.env.PORT || 8080);
const instanceId = process.env.INSTANCE_ID || `dev-api-${port}`;
const databaseUrl =
  process.env.DATABASE_URL ?? "postgres://pulseops:pulseops@127.0.0.1:5432/pulseops";

const container = createContainer({
  instanceId,
  databaseUrl,
  dispatchMode: process.env.OUTBOX_ASYNC === "false" ? "inline" : "async",
});
const app = createApp(container);

const dbReachable = await container.store.ping().catch(() => false);
if (dbReachable && typeof container.store.ensureMigrated === "function") {
  await container.store.ensureMigrated();
  await container.store.requeueInterruptedJobs?.();
}
container.logger.info("dev_startup", {
  port,
  storeKind: container.store.kind,
  dbReachable,
});

let workerBusy = false;
const workerInterval = setInterval(async () => {
  if (workerBusy) return;
  workerBusy = true;
  try {
    await runWorkerTick(container);
  } catch (err) {
    container.logger.error("worker_tick_error", { error: err?.message || String(err) });
  } finally {
    workerBusy = false;
  }
}, Number(process.env.WORKER_POLL_MS || 250));

const server = app.listen(port, "0.0.0.0", () => {
  container.logger.info("server_listening", {
    port,
    storeKind: container.store.kind,
    dbReachable,
  });
});

function shutdown() {
  clearInterval(workerInterval);
  server.close(async () => {
    if (typeof container.store.close === "function") {
      await container.store.close().catch(() => {});
    }
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

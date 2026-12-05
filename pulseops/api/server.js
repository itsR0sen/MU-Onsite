import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createContainer } from "./container.js";
import { createApp } from "./app.js";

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

// Compose hexagonal container and start stateless Express HTTP server
const port = Number(process.env.PORT || 8080);
const instanceId = process.env.INSTANCE_ID || `api-${port}`;

const container = createContainer({ instanceId });
if (typeof container.store.ensureMigrated === "function") {
  const ok = await container.store.ping().catch(() => false);
  if (ok) {
    await container.store.ensureMigrated();
  }
}
const app = createApp(container);

const server = app.listen(port, "0.0.0.0", () => {
  console.log(`[PulseOps ${instanceId}] listening on :${port} (store=${container.store.kind})`);
});

// Gracefully drain HTTP connections and close database pool on SIGINT/SIGTERM
function shutdown() {
  server.close(async () => {
    if (typeof container.store.close === "function") {
      await container.store.close().catch(() => {});
    }
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

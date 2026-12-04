import { createContainer } from "./container.js";
import { createApp } from "./app.js";

const port = Number(process.env.PORT || 8001);
const instanceId = process.env.INSTANCE_ID || `api-${port}`;

const container = createContainer({ instanceId });
const app = createApp(container);

const server = app.listen(port, "0.0.0.0", () => {
  console.log(`[PulseOps ${instanceId}] listening on :${port} (store=${container.store.kind})`);
});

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

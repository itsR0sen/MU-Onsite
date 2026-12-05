import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.join(rootDir, "ui");
const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";

const children = [
  {
    name: "backend",
    proc: spawn(process.execPath, ["api/dev.js"], {
      cwd: rootDir,
      stdio: "inherit",
      env: process.env,
    }),
  },
  {
    name: "frontend",
    proc: spawn(npmCmd, ["run", "dev"], {
      cwd: uiDir,
      stdio: "inherit",
      env: process.env,
    }),
  },
];

let shuttingDown = false;
let exitCode = 0;

function shutdown(signal = "SIGTERM", code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  exitCode = code;

  for (const { proc } of children) {
    if (proc.exitCode === null && !proc.killed) {
      proc.kill(signal);
    }
  }

  const forceTimer = setTimeout(() => {
    for (const { proc } of children) {
      if (proc.exitCode === null && !proc.killed) {
        proc.kill("SIGKILL");
      }
    }
    process.exit(exitCode);
  }, 3000);
  forceTimer.unref();
}

let remaining = children.length;

for (const { name, proc } of children) {
  proc.on("error", (err) => {
    console.error(`[dev] Failed to start ${name}:`, err.message);
    shutdown("SIGTERM", 1);
  });

  proc.on("exit", (code, signal) => {
    remaining -= 1;
    if (!shuttingDown) {
      const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      console.error(`[dev] ${name} exited (${reason}), stopping remaining processes...`);
      shutdown("SIGTERM", code ?? (signal ? 1 : 0));
    }
    if (remaining === 0) {
      process.exit(exitCode);
    }
  });
}

process.on("SIGINT", () => shutdown("SIGINT", 0));
process.on("SIGTERM", () => shutdown("SIGTERM", 0));

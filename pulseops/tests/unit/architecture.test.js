import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertPortContract, createReplayClock, createSystemClock } from "../../ports/index.js";
import { createFixtureTelemetryAdapter, loadScenarioFixture } from "../../adapters/fixtureTelemetry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_DIR = path.resolve(__dirname, "../../core");

function collectJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsFiles(full));
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out;
}

function extractSpecifiers(source) {
  const specs = [];
  const importRegex = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  const dynamicImportRegex = /import\(\s*['"]([^'"]+)['"]\s*\)/g;
  const requireRegex = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const rx of [importRegex, dynamicImportRegex, requireRegex]) {
    let m;
    while ((m = rx.exec(source)) !== null) {
      specs.push(m[1]);
    }
  }
  return specs;
}

test("Hexagonal boundary: core/ has zero external, Node built-in, or outer-layer imports", () => {
  const files = collectJsFiles(CORE_DIR);
  assert.ok(files.length >= 10, `Expected >=10 core modules, found ${files.length}`);

  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const specs = extractSpecifiers(src);
    for (const spec of specs) {
      const isInternalCoreRelative = spec.startsWith("./") && !spec.includes("../");
      assert.ok(
        isInternalCoreRelative,
        `Architecture violation in ${path.basename(file)}: forbidden import '${spec}'. core/ may only import sibling files under core/.`
      );
      const resolved = path.resolve(path.dirname(file), spec);
      assert.ok(
        resolved.startsWith(CORE_DIR + path.sep),
        `Architecture violation in ${path.basename(file)}: import '${spec}' escapes core/.`
      );
    }
  }
});

test("Port contracts: fixtureTelemetry and Clocks satisfy driven port contracts", () => {
  const loaded = loadScenarioFixture("A", { readingMode: "corrected" });
  const adapter = createFixtureTelemetryAdapter(loaded);
  assertPortContract("MetricsQuery", adapter);
  assertPortContract("LogQuery", adapter);
  assertPortContract("TraceQuery", adapter);
  assertPortContract("ChangeEventPort", adapter);
  assertPortContract("Clock", createReplayClock("2026-12-03T02:05:00+06:00"));
  assertPortContract("Clock", createSystemClock());
});

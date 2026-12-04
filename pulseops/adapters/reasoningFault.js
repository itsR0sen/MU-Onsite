import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createReasoningRulesAdapter } from "./reasoningRules.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FAULTS_PATH = path.resolve(__dirname, "../fixtures/agentic/llm-faults.json");

/**
 * Faulty ReasoningPort adapter (Scenario R): replays `fixtures/agentic/llm-faults.json`
 * raw outputs so code guardrails prove they reject every faulty model response.
 */
export function createReasoningFaultAdapter({ faultsPath = DEFAULT_FAULTS_PATH } = {}) {
  const data = JSON.parse(fs.readFileSync(faultsPath, "utf8"));
  const rules = createReasoningRulesAdapter();
  let cursor = 0;

  return {
    name: "fault",

    // Return all pre-recorded faulty LLM outputs for guardrail verification
    getAllFaultOutputs() {
      return data.outputs || [];
    },

    resetCursor() {
      cursor = 0;
    },

    nextRawOutput() {
      const outputs = data.outputs || [];
      if (outputs.length === 0) return null;
      const item = outputs[cursor % outputs.length];
      cursor += 1;
      return item;
    },

    // Run baseline rules reasoning while attaching fault fixtures for Scenario R
    async classifyAndExplain(input = {}) {
      const base = await rules.classifyAndExplain(input);
      return {
        ...base,
        adapter: "fault",
        faultOutputs: data.outputs || [],
      };
    },
  };
}

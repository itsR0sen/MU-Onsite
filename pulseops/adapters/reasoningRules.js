import { DEFAULT_SERVICES } from "../core/config.js";
import { attributeIncident, classifyFailureMode } from "../core/attribution.js";
import { buildRecoveryLadder } from "../core/safetyChain.js";

/**
 * Deterministic ReasoningPort adapter (always works offline and serves as Circuit Breaker fallback).
 */
export function createReasoningRulesAdapter() {
  return {
    name: "rules",

    // Run deterministic failure-mode classification, attribution, and recovery ladder generation
    async classifyAndExplain(input = {}) {
      const {
        metrics = [],
        logs = [],
        traces = [],
        observations = [],
        changeEvents = [],
        sourcesSearched = null,
        evaluator72h = null,
        sli = null,
        context = {},
        decisionTimeUtc = null,
        corrections = [],
        readingMode = "corrected",
      } = input;

      const failureMode = classifyFailureMode({
        metrics,
        logs,
        traces,
        observations,
        evaluator72h,
        sli,
        context,
      });

      const attribution = attributeIncident({
        failureMode,
        metrics,
        logs,
        traces,
        changeEvents,
        sourcesSearched,
        services: DEFAULT_SERVICES,
        evaluator72h,
        context,
        decisionTimeUtc,
        corrections,
        readingMode,
      });

      const ladder = buildRecoveryLadder({
        attribution,
        failureMode,
        context,
      });

      return {
        adapter: "rules",
        degraded: false,
        failureMode,
        attribution,
        ladder,
      };
    },
  };
}

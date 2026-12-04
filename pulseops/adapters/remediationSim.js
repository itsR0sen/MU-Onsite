/**
 * Simulated Cluster RemediationPort adapter (dryRun, execute, compensate).
 */
export function createRemediationSimAdapter() {
  const clusterObjects = new Map();
  const executionHistory = [];

  return {
    name: "sim",

    // Simulate a remediation diff without mutating cluster state
    async dryRun(req = {}) {
      return {
        ok: true,
        dryRun: true,
        adapter: "sim",
        action: req.action,
        target: req.target,
        diff: {
          field: req.field || "trafficPolicy.connectionPool.tcp.maxConnections",
          from: req.fromValue ?? "20",
          to: req.toValue ?? "200",
        },
        message: `Dry-run validated: ${req.action} on ${req.target}`,
      };
    },

    // Apply remediation value to simulated cluster map and record history
    async execute(req = {}) {
      const targetKey = req.target || "DestinationRule/ledger-service";
      const prevState = clusterObjects.get(targetKey) ?? req.fromValue ?? "20";
      const nextState = req.toValue ?? "200";
      clusterObjects.set(targetKey, nextState);

      const record = {
        applied: true,
        adapter: "sim",
        action: req.action,
        target: targetKey,
        previousValue: prevState,
        appliedValue: nextState,
        idempotencyKey: req.idempotencyKey,
        message: `${req.action} applied once cleanly in simulated cluster (${prevState} -> ${nextState})`,
      };
      executionHistory.push(record);
      return record;
    },

    // Roll back simulated cluster key to its pre-remediation value
    async compensate(req = {}) {
      const targetKey = req.target || "DestinationRule/ledger-service";
      const restoreTo = req.previousValue ?? "20";
      clusterObjects.set(targetKey, restoreTo);
      return {
        compensated: true,
        adapter: "sim",
        target: targetKey,
        restoredValue: restoreTo,
        message: `Compensated ${targetKey} back to ${restoreTo}`,
      };
    },

    getStateSnapshot() {
      return Object.fromEntries(clusterObjects.entries());
    },

    getExecutionHistory() {
      return [...executionHistory];
    },
  };
}

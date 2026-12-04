import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Local bare-Git-repository RemediationPort adapter (R11).
 * Creates real field-level revert PR branches in a local bare repo (`infra/mesh`)
 * and supports compensation by deleting the PR branch.
 */
export function createRemediationGitAdapter({
  bareRepoDir = process.env.GITOPS_BARE_REPO || "/tmp/pulseops-gitops-bare.git",
  workBaseDir = "/tmp/pulseops-gitops-work",
} = {}) {
  // Execute a git CLI command synchronously inside the specified repo directory
  function runGit(args, cwd) {
    return execFileSync(
      "git",
      ["-c", "user.name=pulseops-bot", "-c", "user.email=pulseops-bot@kolapata.example", ...args],
      { cwd, encoding: "utf8", stdio: "pipe" }
    ).trim();
  }

  // Seed a local bare GitOps repository with initial DestinationRule manifests if absent
  function ensureBareRepoInitialized() {
    if (fs.existsSync(path.join(bareRepoDir, "HEAD"))) {
      return;
    }
    fs.mkdirSync(bareRepoDir, { recursive: true });
    runGit(["init", "--bare", "--initial-branch=main"], bareRepoDir);

    const seedDir = `${workBaseDir}-seed-${Date.now()}`;
    fs.mkdirSync(seedDir, { recursive: true });
    try {
      runGit(["clone", bareRepoDir, "."], seedDir);
      runGit(["checkout", "-b", "main"], seedDir);
      const meshFile = path.join(seedDir, "destinationrules/ledger-service.yaml");
      fs.mkdirSync(path.dirname(meshFile), { recursive: true });
      fs.writeFileSync(
        meshFile,
        [
          "apiVersion: networking.istio.io/v1beta1",
          "kind: DestinationRule",
          "metadata:",
          "  name: ledger-service",
          "spec:",
          "  host: ledger-service",
          "  trafficPolicy:",
          "    connectionPool:",
          "      tcp:",
          "        maxConnections: 20",
          "      http:",
          "        http1MaxPendingRequests: 10",
          "",
        ].join("\n"),
        "utf8"
      );
      runGit(["add", "."], seedDir);
      runGit(["commit", "-m", "seed: current DestinationRule/ledger-service"], seedDir);
      runGit(["push", "-u", "origin", "main"], seedDir);
    } finally {
      fs.rmSync(seedDir, { recursive: true, force: true });
    }
  }

  return {
    name: "git",

    // Preview the field-level Git PR branch and diff without pushing commits
    async dryRun(req = {}) {
      ensureBareRepoInitialized();
      const field = req.field || "maxConnections";
      const toValue = req.toValue ?? "200";
      return {
        ok: true,
        dryRun: true,
        adapter: "git",
        repo: bareRepoDir,
        branch: `revert/${req.incidentId || "INC"}-${req.idempotencyKey || "fix"}`,
        strategy: "field_level_patch",
        diff: { field, to: toValue },
        message: `Dry-run field-level Git PR ready (${field} -> ${toValue})`,
      };
    },

    // Clone main, patch only the target YAML field, commit, and push a revert PR branch
    async execute(req = {}) {
      ensureBareRepoInitialized();
      const safeKey = String(req.idempotencyKey || Date.now()).replace(/[^a-zA-Z0-9._-]/g, "-");
      const branch = `revert/${req.incidentId || "INC"}-${safeKey}`;
      const workDir = `${workBaseDir}-${safeKey}-${Date.now()}`;
      const relPath = req.changePath || "destinationrules/ledger-service.yaml";
      const fieldLeaf = String(req.field || "maxConnections").split(".").pop();
      const toValue = String(req.toValue ?? "200");

      fs.mkdirSync(workDir, { recursive: true });
      try {
        runGit(["clone", "--branch", "main", bareRepoDir, "."], workDir);
        runGit(["checkout", "-b", branch], workDir);

        const targetFile = path.join(workDir, relPath);
        fs.mkdirSync(path.dirname(targetFile), { recursive: true });
        let content = fs.existsSync(targetFile)
          ? fs.readFileSync(targetFile, "utf8")
          : `${fieldLeaf}: 20\n`;

        const rx = new RegExp(`(${fieldLeaf}\\s*:\\s*)([^\\s#]+)`, "m");
        if (rx.test(content)) {
          content = content.replace(rx, `$1${toValue}`);
        } else {
          content += `\n${fieldLeaf}: ${toValue}\n`;
        }
        fs.writeFileSync(targetFile, content, "utf8");

        runGit(["add", relPath], workDir);
        runGit(
          ["commit", "-m", `fix(${relPath}): field-level revert ${fieldLeaf} -> ${toValue}`],
          workDir
        );
        const sha = runGit(["rev-parse", "--short", "HEAD"], workDir);
        runGit(["push", "origin", branch], workDir);

        return {
          applied: true,
          adapter: "git",
          prId: `PR-${sha}`,
          branch,
          commitSha: sha,
          mode: "field_level_patch",
          message: `Opened field-level revert PR ${branch} (${sha}): ${fieldLeaf} -> ${toValue}`,
        };
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    },

    // Compensate by deleting the pushed revert PR branch from the bare repository
    async compensate(req = {}) {
      ensureBareRepoInitialized();
      const branch =
        req.branch ||
        `revert/${req.incidentId || "INC"}-${String(req.idempotencyKey || "").replace(/[^a-zA-Z0-9._-]/g, "-")}`;
      try {
        runGit(["branch", "-D", branch], bareRepoDir);
      } catch {
        // branch may already be removed
      }
      return {
        compensated: true,
        adapter: "git",
        closedBranch: branch,
        message: `Closed revert PR branch ${branch}`,
      };
    },
  };
}

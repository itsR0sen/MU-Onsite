import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STORAGE_ROOT = path.resolve(__dirname, "../.data/evidence");

function sanitizeSegment(seg = "") {
  const cleaned = String(seg).replace(/[^A-Za-z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Unsafe storage segment: "${seg}"`);
  }
  return cleaned;
}

/**
 * Local disk EvidenceStorage adapter storing untouched raw uploaded artifacts
 * under `<rootDir>/<evaluationId>/<fileId>.bin` with path-traversal protection.
 */
export function createDiskEvidenceStorage({ rootDir = DEFAULT_STORAGE_ROOT } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });

  function resolveRefPath(storageRef) {
    const resolved = path.resolve(resolvedRoot, storageRef);
    if (!resolved.startsWith(resolvedRoot + path.sep)) {
      throw new Error(`Path traversal rejected for storageRef "${storageRef}"`);
    }
    return resolved;
  }

  return {
    kind: "disk",
    rootDir: resolvedRoot,

    async putArtifact({ evaluationId, fileId, buffer }) {
      const safeEval = sanitizeSegment(evaluationId);
      const safeFile = sanitizeSegment(fileId);
      const rawBuf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || "");
      const relRef = path.posix.join(safeEval, `${safeFile}.bin`);
      const absPath = resolveRefPath(relRef);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, rawBuf);
      const sha256 = crypto.createHash("sha256").update(rawBuf).digest("hex");
      return {
        storageRef: relRef,
        sha256,
        sizeBytes: rawBuf.length,
      };
    },

    async getArtifact(storageRef) {
      const absPath = resolveRefPath(storageRef);
      if (!fs.existsSync(absPath)) return null;
      return fs.readFileSync(absPath);
    },

    async deleteArtifacts(evaluationId) {
      const safeEval = sanitizeSegment(evaluationId);
      const evalDir = path.resolve(resolvedRoot, safeEval);
      if (!evalDir.startsWith(resolvedRoot + path.sep)) {
        throw new Error(`Path traversal rejected for evaluationId "${evaluationId}"`);
      }
      if (fs.existsSync(evalDir)) {
        fs.rmSync(evalDir, { recursive: true, force: true });
      }
    },
  };
}

/**
 * In-memory EvidenceStorage adapter for fast isolated unit/contract tests.
 */
export function createMemoryEvidenceStorage() {
  const blobs = new Map();

  return {
    kind: "memory",

    async putArtifact({ evaluationId, fileId, buffer }) {
      const safeEval = sanitizeSegment(evaluationId);
      const safeFile = sanitizeSegment(fileId);
      const rawBuf = Buffer.isBuffer(buffer) ? Buffer.from(buffer) : Buffer.from(buffer || "");
      const storageRef = `${safeEval}/${safeFile}.bin`;
      blobs.set(storageRef, rawBuf);
      const sha256 = crypto.createHash("sha256").update(rawBuf).digest("hex");
      return {
        storageRef,
        sha256,
        sizeBytes: rawBuf.length,
      };
    },

    async getArtifact(storageRef) {
      const buf = blobs.get(storageRef);
      return buf ? Buffer.from(buf) : null;
    },

    async deleteArtifacts(evaluationId) {
      const safeEval = sanitizeSegment(evaluationId);
      const prefix = `${safeEval}/`;
      for (const key of [...blobs.keys()]) {
        if (key.startsWith(prefix)) blobs.delete(key);
      }
    },
  };
}

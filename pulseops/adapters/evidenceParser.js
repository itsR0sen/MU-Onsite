import path from "node:path";
import zlib from "node:zlib";
import yaml from "js-yaml";
import { getFileExtension } from "../core/evidence/detectFormat.js";

const DEFAULT_MAX_ZIP_ENTRIES = 32;
const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MiB
const DEFAULT_MAX_ZIP_RATIO = 50;
const DEFAULT_MAX_TEXT_BYTES = 25 * 1024 * 1024;

function isSafeArchiveEntryPath(entryName) {
  if (!entryName || typeof entryName !== "string") return false;
  if (entryName.includes("\0") || entryName.includes("\\")) return false;
  if (entryName.startsWith("/")) return false;
  const normalized = path.posix.normalize(entryName);
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    return false;
  }
  return true;
}

/**
 * Safely unpack a ZIP buffer using End-of-Central-Directory + Central Directory headers,
 * rejecting path traversal, symlinks, decompression bombs, and oversized archives.
 */
export function unpackZipBufferSafely(
  zipBuffer,
  {
    maxEntries = DEFAULT_MAX_ZIP_ENTRIES,
    maxTotalUncompressedBytes = DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES,
    maxCompressionRatio = DEFAULT_MAX_ZIP_RATIO,
  } = {}
) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer || "");
  if (buf.length < 22) {
    throw new Error("Invalid ZIP archive: too small.");
  }

  // Locate End of Central Directory record (0x06054b50)
  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: missing EOCD signature.");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries > maxEntries) {
    throw new Error(`ZIP archive rejected: ${totalEntries} entries exceed limit (${maxEntries}).`);
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error("Invalid ZIP archive: corrupt central directory bounds.");
  }

  const entries = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: corrupt central directory header.");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttr = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const entryName = buf.toString("utf8", cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;

    if (!isSafeArchiveEntryPath(entryName)) {
      throw new Error(`ZIP entry rejected due to unsafe path "${entryName}".`);
    }
    if (entryName.endsWith("/")) continue; // Skip directory entry

    // Check Unix symlink bit (0120000 << 16)
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`ZIP symlink entry rejected: "${entryName}".`);
    }

    if (uncompressedSize > maxTotalUncompressedBytes || totalUncompressed + uncompressedSize > maxTotalUncompressedBytes) {
      throw new Error("ZIP archive rejected: uncompressed size exceeds safety limit (zip bomb protection).");
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > maxCompressionRatio) {
      throw new Error(
        `ZIP entry "${entryName}" rejected: compression ratio exceeds ${maxCompressionRatio}:1 limit.`
      );
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header for "${entryName}".`);
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`ZIP entry "${entryName}" exceeds archive bounds.`);
    }
    const compressedSlice = buf.subarray(dataStart, dataEnd);

    let outBuf;
    if (method === 0) {
      outBuf = Buffer.from(compressedSlice);
    } else if (method === 8) {
      outBuf = zlib.inflateRawSync(compressedSlice, {
        maxOutputLength: Math.max(1024, maxTotalUncompressedBytes - totalUncompressed),
      });
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for "${entryName}".`);
    }

    totalUncompressed += outBuf.length;
    if (totalUncompressed > maxTotalUncompressedBytes) {
      throw new Error("ZIP archive rejected: total inflated bytes exceed safety limit.");
    }

    entries.push({
      id: `zip-${idx + 1}`,
      originalName: path.posix.basename(entryName),
      extension: getFileExtension(entryName),
      sizeBytes: outBuf.length,
      buffer: outBuf,
    });
  }

  return entries;
}

/**
 * Decode raw uploaded file buffers into pre-parsed structures for pure `core/evidence/validate.js`.
 */
export function decodeUploadedArtifact(file) {
  const id = file.id || undefined;
  const name = file.originalName || file.name || "artifact.json";
  const ext = (file.extension || getFileExtension(name)).toLowerCase();
  const rawBuf = Buffer.isBuffer(file.buffer)
    ? file.buffer
    : Buffer.from(file.buffer || "", "utf8");
  const sizeBytes = Number(file.sizeBytes ?? rawBuf.length);

  if (sizeBytes > DEFAULT_MAX_TEXT_BYTES && ext !== ".zip") {
    return {
      id,
      originalName: name,
      extension: ext,
      sizeBytes,
      parseError: `Artifact exceeds ${Math.round(DEFAULT_MAX_TEXT_BYTES / (1024 * 1024))} MiB limit.`,
    };
  }

  if (ext === ".zip") {
    try {
      const rawEntries = unpackZipBufferSafely(rawBuf);
      const archiveEntries = rawEntries.map((ent, idx) =>
        decodeUploadedArtifact({ ...ent, id: `${id || "file"}-entry-${idx + 1}` })
      );
      return {
        id,
        originalName: name,
        extension: ext,
        sizeBytes,
        archiveEntries,
      };
    } catch (err) {
      return {
        id,
        originalName: name,
        extension: ext,
        sizeBytes,
        parseError: err?.message || "Failed to unpack ZIP archive safely.",
      };
    }
  }

  if (ext !== ".zip" && rawBuf.includes(0)) {
    return {
      id,
      originalName: name,
      extension: ext,
      sizeBytes,
      parseError: "Binary content disguised as text artifact rejected.",
    };
  }

  const text = rawBuf.toString("utf8");
  const trimmed = text.trim();
  if (!trimmed) {
    return { id, originalName: name, extension: ext, sizeBytes, text: "" };
  }

  if (ext === ".json") {
    try {
      const parsedObj = JSON.parse(trimmed);
      return { id, originalName: name, extension: ext, sizeBytes, text, parsedObj };
    } catch (err) {
      const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const looksJsonl =
        lines.length >= 2 &&
        lines.slice(0, 3).every((l) => {
          try {
            JSON.parse(l);
            return true;
          } catch {
            return false;
          }
        });
      if (looksJsonl) {
        return {
          id,
          originalName: name,
          extension: ext,
          sizeBytes,
          text,
          warnings: ["File uses .json extension but contains newline-delimited JSON objects (JSONL)."],
        };
      }
      return {
        id,
        originalName: name,
        extension: ext,
        sizeBytes,
        text,
        parseError: `JSON syntax error: ${err.message}`,
      };
    }
  }

  if (ext === ".yaml" || ext === ".yml") {
    try {
      const parsedObj = yaml.load(trimmed, { schema: yaml.JSON_SCHEMA });
      return { id, originalName: name, extension: ext, sizeBytes, text, parsedObj };
    } catch (err) {
      return {
        id,
        originalName: name,
        extension: ext,
        sizeBytes,
        text,
        parseError: `YAML syntax error: ${err.message}`,
      };
    }
  }

  return { id, originalName: name, extension: ext, sizeBytes, text };
}

export function decodeUploadedArtifacts(files = []) {
  return (files || []).map((f) => decodeUploadedArtifact(f));
}

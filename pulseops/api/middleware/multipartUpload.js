import path from "node:path";
import { createApiError } from "./errorHandler.js";

const DEFAULT_MAX_TOTAL_BYTES = 25 * 1024 * 1024; // 25 MiB
const DEFAULT_MAX_FILES = 20;

function sanitizeFilename(rawName = "artifact.json") {
  const cleaned = String(rawName)
    .replace(/\0/g, "")
    .replace(/\\/g, "/")
    .trim();
  const base = path.posix.basename(cleaned) || "artifact.json";
  if (base === "." || base === "..") return "artifact.json";
  return base.slice(0, 255);
}

function getExtension(filename = "") {
  const idx = filename.lastIndexOf(".");
  if (idx <= 0) return "";
  return filename.slice(idx).toLowerCase();
}

function indexOfSubbuffer(haystack, needle, fromIndex = 0) {
  return haystack.indexOf(needle, fromIndex);
}

function parsePartHeaders(headerText) {
  const headers = {};
  for (const line of headerText.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[key] = val;
  }
  const disposition = headers["content-disposition"] || "";
  const nameMatch = /name="([^"]+)"/i.exec(disposition);
  const fileMatch = /filename="([^"]*)"/i.exec(disposition);
  return {
    fieldName: nameMatch ? nameMatch[1] : "file",
    hasFile: Boolean(fileMatch),
    filename: fileMatch ? fileMatch[1] : null,
    contentType: headers["content-type"] || "application/octet-stream",
  };
}

export function parseMultipartBuffer(rawBuffer, boundary, { maxFiles = DEFAULT_MAX_FILES } = {}) {
  const delimiter = Buffer.from(`--${boundary}`);
  const crlfCrlf = Buffer.from("\r\n\r\n");
  const files = [];
  const fields = {};

  let cursor = indexOfSubbuffer(rawBuffer, delimiter, 0);
  if (cursor === -1) {
    throw createApiError(400, "INVALID_MULTIPART", "Multipart payload missing boundary delimiter.");
  }

  while (cursor !== -1) {
    const partStart = cursor + delimiter.length;
    if (rawBuffer.slice(partStart, partStart + 2).equals(Buffer.from("--"))) {
      break; // Final `--boundary--`
    }
    const bodyOffset = rawBuffer.slice(partStart, partStart + 2).equals(Buffer.from("\r\n"))
      ? partStart + 2
      : partStart;

    const nextBoundary = indexOfSubbuffer(rawBuffer, delimiter, bodyOffset);
    if (nextBoundary === -1) break;

    const headerEnd = indexOfSubbuffer(rawBuffer, crlfCrlf, bodyOffset);
    if (headerEnd === -1 || headerEnd >= nextBoundary) {
      cursor = nextBoundary;
      continue;
    }

    const headerText = rawBuffer.slice(bodyOffset, headerEnd).toString("utf8");
    // Strip trailing \r\n preceding the next `--boundary`
    let contentEnd = nextBoundary;
    if (
      contentEnd >= 2 &&
      rawBuffer[contentEnd - 2] === 0x0d &&
      rawBuffer[contentEnd - 1] === 0x0a
    ) {
      contentEnd -= 2;
    }
    const contentBuf = rawBuffer.slice(headerEnd + 4, contentEnd);
    const meta = parsePartHeaders(headerText);

    if (meta.hasFile && meta.filename !== "") {
      if (files.length >= maxFiles) {
        throw createApiError(
          422,
          "VALIDATION_ERROR",
          `Too many uploaded files (maximum ${maxFiles} files per request).`
        );
      }
      const originalName = sanitizeFilename(meta.filename);
      files.push({
        fieldName: meta.fieldName,
        rawFilename: meta.filename,
        originalName,
        extension: getExtension(originalName),
        mimeType: meta.contentType,
        sizeBytes: contentBuf.length,
        buffer: Buffer.from(contentBuf),
      });
    } else {
      fields[meta.fieldName] = contentBuf.toString("utf8");
    }

    cursor = nextBoundary;
  }

  return { files, fields };
}

/**
 * Express middleware parsing `multipart/form-data` uploads into `req.uploadedFiles`
 * and merging text fields into `req.body`. Passes non-multipart requests through untouched.
 */
export function createMultipartUploadMiddleware({
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
} = {}) {
  return function multipartUpload(req, res, next) {
    const contentType = req.header("Content-Type") || "";
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      return next();
    }

    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
    const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2]) : null;
    if (!boundary) {
      return next(
        createApiError(400, "INVALID_MULTIPART", "Missing boundary parameter in multipart/form-data header.")
      );
    }

    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxTotalBytes) {
        aborted = true;
        next(
          createApiError(
            413,
            "PAYLOAD_TOO_LARGE",
            `Multipart upload exceeds maximum allowed size (${Math.round(maxTotalBytes / (1024 * 1024))} MiB).`
          )
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on("error", (err) => {
      if (!aborted) {
        aborted = true;
        next(err);
      }
    });

    req.on("end", () => {
      if (aborted) return;
      try {
        const fullBuf = Buffer.concat(chunks, totalBytes);
        const { files, fields } = parseMultipartBuffer(fullBuf, boundary, { maxFiles });
        req.uploadedFiles = files;
        req.body = { ...(req.body || {}), ...fields };
        next();
      } catch (err) {
        next(err);
      }
    });
  };
}

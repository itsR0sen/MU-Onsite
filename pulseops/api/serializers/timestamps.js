const UTC_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

/**
 * Check whether a string is already a strict UTC ISO-8601 timestamp ending in Z.
 */
export function isUtcIsoString(value) {
  return typeof value === "string" && UTC_ISO_RE.test(value) && !Number.isNaN(Date.parse(value));
}

/**
 * Convert a Date, epoch ms, or ISO-8601 timestamp (including timezone offsets like +06:00)
 * into a strict UTC ISO-8601 string (`YYYY-MM-DDTHH:mm:ss.sssZ` or `YYYY-MM-DDTHH:mm:ssZ`).
 * Returns null for null/undefined/empty values unless `strict` is true.
 */
export function toUtcIso(value, { strict = false } = {}) {
  if (value === null || value === undefined || value === "") {
    if (strict) {
      throw new Error("Expected valid timestamp, received empty value");
    }
    return null;
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      if (strict) throw new Error("Invalid Date instance");
      return null;
    }
    return value.toISOString();
  }
  if (typeof value === "number") {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) {
      if (strict) throw new Error(`Invalid numeric timestamp: ${value}`);
      return null;
    }
    return d.toISOString();
  }
  if (typeof value === "string") {
    const parsedMs = Date.parse(value.trim());
    if (Number.isNaN(parsedMs)) {
      if (strict) throw new Error(`Unparseable ISO-8601 timestamp: ${value}`);
      return null;
    }
    return new Date(parsedMs).toISOString();
  }
  if (strict) {
    throw new Error(`Unsupported timestamp type: ${typeof value}`);
  }
  return null;
}

export function nowUtcIso(clock = null) {
  if (clock && typeof clock.nowUtc === "function") {
    return toUtcIso(clock.nowUtc(), { strict: true });
  }
  if (clock && typeof clock.iso === "function") {
    return toUtcIso(clock.iso(), { strict: true });
  }
  if (clock && typeof clock.now === "function") {
    return toUtcIso(clock.now(), { strict: true });
  }
  return new Date().toISOString();
}

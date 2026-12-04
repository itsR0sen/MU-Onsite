/**
 * Format a UTC ISO-8601 timestamp into Bangladesh Standard Time (UTC+06:00).
 */
export function formatBst(isoString) {
  if (!isoString) return "—";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return String(isoString);

  const bstMs = date.getTime() + 6 * 60 * 60 * 1000;
  const d = new Date(bstMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} BST`;
}

// Format a UTC ISO timestamp as short HH:MM:SS +06 time string
export function formatBstTime(isoString) {
  if (!isoString) return "—";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return String(isoString);
  const bstMs = date.getTime() + 6 * 60 * 60 * 1000;
  const d = new Date(bstMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} +06`;
}

// Format a 0..1 ratio as a percentage string
export function formatPct(ratio, digits = 2) {
  if (ratio === null || ratio === undefined || Number.isNaN(Number(ratio))) return "—";
  return `${(Number(ratio) * 100).toFixed(digits)}%`;
}

// Format integers/numbers with US locale thousands separators
export function formatNumber(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
  return Number(n).toLocaleString("en-US");
}

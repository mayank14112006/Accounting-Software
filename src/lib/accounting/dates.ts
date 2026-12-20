import { ValidationError } from "./errors.ts";

/**
 * Validates that a string is a real ISO calendar date `YYYY-MM-DD`.
 * Rejects impossible dates like `2026-02-31`, `2026-04-31`, `2026-02-29` (non-leap year).
 */
export function isValidIsoDate(value: string): boolean {
  const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number.parseInt(m[1]!, 10);
  const mo = Number.parseInt(m[2]!, 10);
  const d = Number.parseInt(m[3]!, 10);
  if (y < 1900 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Throws a plain-English ValidationError if `value` is not a valid calendar date.
 */
export function assertValidIsoDate(value: string, label = "Date"): string {
  const clean = value.trim();
  if (!isValidIsoDate(clean)) {
    throw new ValidationError(`${label} "${clean}" is not a valid calendar date.`);
  }
  return clean;
}

const istDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Returns today's date as `YYYY-MM-DD` in Indian Standard Time (`Asia/Kolkata`).
 */
export function getTodayIST(now: Date = new Date()): string {
  return istDateFormatter.format(now);
}

/**
 * Returns the current month as `YYYY-MM` in Indian Standard Time (`Asia/Kolkata`).
 */
export function getCurrentYearMonthIST(now: Date = new Date()): string {
  return getTodayIST(now).slice(0, 7);
}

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

/**
 * Returns the current Indian Financial Year (Apr–Mar) start/end dates based on `Asia/Kolkata` today.
 */
export function getCurrentFyDatesIST(now: Date = new Date()): {
  label: string;
  startDate: string;
  endDate: string;
} {
  const today = getTodayIST(now);
  const year = Number.parseInt(today.slice(0, 4), 10);
  const month = Number.parseInt(today.slice(5, 7), 10);
  const startYear = month >= 4 ? year : year - 1;
  const endYear = startYear + 1;
  return {
    label: `${startYear}-${String(endYear).slice(-2)}`,
    startDate: `${startYear}-04-01`,
    endDate: `${endYear}-03-31`,
  };
}

/**
 * Returns true if `isoDate` is outside the current financial year (based on `todayIso`)
 * OR more than `maxFutureDays` days ahead of `todayIso`.
 */
export function checkUnusualVoucherDate(
  isoDate: string,
  todayIso = getTodayIST(),
  maxFutureDays = 60
): { unusual: boolean; reason: string | null } {
  const fy = getCurrentFyDatesIST(new Date(`${todayIso}T00:00:00+05:30`));
  const dMs = new Date(`${isoDate}T00:00:00Z`).getTime();
  const tMs = new Date(`${todayIso}T00:00:00Z`).getTime();
  const daysAhead = Math.floor((dMs - tMs) / (24 * 60 * 60 * 1000));
  const dd = `${isoDate.slice(8, 10)}/${isoDate.slice(5, 7)}/${isoDate.slice(0, 4)}`;

  if (daysAhead > maxFutureDays) {
    return {
      unusual: true,
      reason: `This date (${dd}) is more than ${maxFutureDays} days ahead of today. Confirm to save with this date.`,
    };
  }
  if (isoDate < fy.startDate || isoDate > fy.endDate) {
    return {
      unusual: true,
      reason: `This date (${dd}) is outside the current financial year (FY ${fy.label}). Confirm to save with this date.`,
    };
  }
  return { unusual: false, reason: null };
}

import { sqliteOf, type AppDb } from "@/db/index.ts";
import { AccountingError, ValidationError } from "../accounting/errors.ts";
import { formatINR } from "../accounting/money.ts";
import type { Actor } from "../permissions.ts";

/**
 * Round 6 B7: what a person may do when making a bill, set by the owner for each role in Users.
 * Nothing is limited until the owner sets a limit. The owner is never limited. The check runs on
 * the server for every address that saves a bill; a refused bill can be sent for approval.
 */
export interface RoleLimits {
  /** How far back a new entry may be dated: 0 is today only, null is no limit. */
  earliestDaysBack: number | null;
  /** The lowest selling price: no limit, not below cost, or not more than a percentage under the item's price. */
  minPrice: "none" | "cost" | "under_price";
  underPricePct: number;
  /** The largest discount on a line, as a percentage of the line. null is no limit. */
  maxDiscountPct: number | null;
}

export const LIMITED_ROLES = ["accountant", "billing"] as const;
export type LimitedRole = (typeof LIMITED_ROLES)[number];

const NO_LIMITS: RoleLimits = { earliestDaysBack: null, minPrice: "none", underPricePct: 0, maxDiscountPct: null };
const LIMITS_KEY = "role_limits";
const CREDIT_KEY = "credit_limit";

function readSetting<T>(db: AppDb, businessId: string, key: string): T | null {
  const row = sqliteOf(db).prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = ?").get(businessId, key) as { v: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.v) as T;
  } catch {
    return null;
  }
}

function writeSetting(db: AppDb, businessId: string, key: string, value: unknown): void {
  const sqlite = sqliteOf(db);
  const now = new Date().toISOString();
  const val = JSON.stringify(value);
  const done = sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE business_id = ? AND key = ?").run(val, now, businessId, key);
  if (done.changes === 0) {
    sqlite
      .prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(`set_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`, businessId, key, val, now);
  }
}

function cleanLimits(raw: unknown): RoleLimits {
  const r = (raw ?? {}) as Partial<RoleLimits>;
  const whole = (v: unknown, min: number, max: number, what: string): number => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ValidationError(`${what} must be a whole number from ${min} to ${max}.`);
    return v;
  };
  const minPrice = r.minPrice === "cost" || r.minPrice === "under_price" ? r.minPrice : "none";
  return {
    earliestDaysBack: r.earliestDaysBack === null || r.earliestDaysBack === undefined ? null : whole(r.earliestDaysBack, 0, 365, "Days back"),
    minPrice,
    underPricePct: minPrice === "under_price" ? whole(r.underPricePct, 0, 100, "The percentage under the item's price") : 0,
    maxDiscountPct: r.maxDiscountPct === null || r.maxDiscountPct === undefined ? null : whole(r.maxDiscountPct, 0, 100, "The highest discount"),
  };
}

export function getRoleLimits(db: AppDb, businessId: string): Record<LimitedRole, RoleLimits> {
  const saved = readSetting<Partial<Record<LimitedRole, unknown>>>(db, businessId, LIMITS_KEY) ?? {};
  const out = {} as Record<LimitedRole, RoleLimits>;
  for (const role of LIMITED_ROLES) {
    try {
      out[role] = saved[role] ? cleanLimits(saved[role]) : { ...NO_LIMITS };
    } catch {
      out[role] = { ...NO_LIMITS };
    }
  }
  return out;
}

export function saveRoleLimits(db: AppDb, businessId: string, input: Partial<Record<LimitedRole, unknown>>): Record<LimitedRole, RoleLimits> {
  const current = getRoleLimits(db, businessId);
  for (const role of LIMITED_ROLES) {
    if (input[role] !== undefined) current[role] = cleanLimits(input[role]);
  }
  writeSetting(db, businessId, LIMITS_KEY, current);
  return current;
}

export type CreditLimitPolicy = "warn" | "block";

export function getCreditLimitPolicy(db: AppDb, businessId: string): CreditLimitPolicy {
  return readSetting<{ policy?: string }>(db, businessId, CREDIT_KEY)?.policy === "block" ? "block" : "warn";
}

export function setCreditLimitPolicy(db: AppDb, businessId: string, policy: CreditLimitPolicy): void {
  if (policy !== "warn" && policy !== "block") throw new ValidationError("Choose Warn or Block.");
  writeSetting(db, businessId, CREDIT_KEY, { policy });
}

/** A bill stopped by a limit. The person may send it for approval instead. */
export class LimitError extends AccountingError {
  readonly canSendForApproval = true;
  constructor(code: "ROLE_LIMIT" | "CREDIT_LIMIT_BLOCK", message: string) {
    super(code, message, 409);
    this.name = "LimitError";
  }
}

const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

interface LimitLine {
  itemId?: string | null;
  qtyMilli?: number;
  rateTenK?: number;
  discountPaise?: number;
  gstRateBps?: number;
  isTaxInclusive?: boolean;
}

/**
 * Why this person may not save this entry as it stands, in plain words, or null when they may.
 * Never names a cost figure: a billing clerk may not be allowed to see what goods cost.
 */
export function roleLimitRefusal(
  db: AppDb,
  businessId: string,
  actor: Pick<Actor, "role">,
  entry: { voucherType: string; voucherDate: string; lines?: readonly LimitLine[] | null },
  today: string
): string | null {
  if (actor.role !== "accountant" && actor.role !== "billing") return null;
  const limits = getRoleLimits(db, businessId)[actor.role];

  if (limits.earliestDaysBack !== null && entry.voucherDate < today && daysBetween(entry.voucherDate, today) > limits.earliestDaysBack) {
    return limits.earliestDaysBack === 0
      ? `Your sign-in can make entries dated today only. This one is dated ${ddmmyyyy(entry.voucherDate)}.`
      : `Your sign-in can make entries up to ${limits.earliestDaysBack} days back. This one is dated ${ddmmyyyy(entry.voucherDate)}.`;
  }

  const isSale = entry.voucherType === "sales" || entry.voucherType === "bill_of_supply";
  if (!isSale || (limits.minPrice === "none" && limits.maxDiscountPct === null)) return null;

  const itemStmt = sqliteOf(db).prepare(
    "SELECT name, sale_rate_ten_k AS price, purchase_rate_ten_k AS bought, avg_cost_ten_k AS avg, is_tax_inclusive_sale AS incl, gst_rate_bps AS gst FROM items WHERE id = ? AND business_id = ?"
  );
  let lineNo = 0;
  for (const line of entry.lines ?? []) {
    lineNo += 1;
    const qty = Number(line.qtyMilli ?? 0);
    const rate = Number(line.rateTenK ?? 0);
    if (!Number.isFinite(qty) || !Number.isFinite(rate) || qty <= 0) continue; // refused elsewhere, in its own words
    const grossPaise = (qty * rate) / 100_000;
    const discountPaise = Math.max(0, Number(line.discountPaise ?? 0) || 0);

    if (limits.maxDiscountPct !== null && grossPaise > 0) {
      const pct = (discountPaise / grossPaise) * 100;
      if (pct > limits.maxDiscountPct + 1e-9) {
        return `Line ${lineNo}: a discount of ${Math.round(pct * 100) / 100}% is more than the ${limits.maxDiscountPct}% your sign-in allows.`;
      }
    }

    if (limits.minPrice === "none" || !line.itemId) continue;
    const item = itemStmt.get(line.itemId, businessId) as { name: string; price: number; bought: number; avg: number; incl: number; gst: number } | undefined;
    if (!item) continue;
    // What one unit is really sold for, before tax.
    let unitNet = ((grossPaise - discountPaise) * 100_000) / qty;
    if (line.isTaxInclusive) unitNet = (unitNet * 10_000) / (10_000 + Number(line.gstRateBps ?? 0));
    if (limits.minPrice === "cost") {
      const cost = item.avg > 0 ? item.avg : item.bought;
      if (cost > 0 && unitNet < cost - 0.5) return `Line ${lineNo}: ${item.name} is priced below what it cost. Your sign-in cannot sell below cost.`;
    } else {
      const listed = item.incl ? (item.price * 10_000) / (10_000 + item.gst) : item.price;
      const floor = (listed * (100 - limits.underPricePct)) / 100;
      if (listed > 0 && unitNet < floor - 0.5) {
        return `Line ${lineNo}: ${item.name} is priced more than ${limits.underPricePct}% under its price of ${formatINR(Math.round(item.price / 100))}. Your sign-in cannot go that low.`;
      }
    }
  }
  return null;
}

/** Throws when the entry is beyond this person's limits. */
export function assertRoleLimits(
  db: AppDb,
  businessId: string,
  actor: Pick<Actor, "role">,
  entry: { voucherType: string; voucherDate: string; lines?: readonly LimitLine[] | null },
  today: string
): void {
  const why = roleLimitRefusal(db, businessId, actor, entry, today);
  if (why) throw new LimitError("ROLE_LIMIT", why);
}

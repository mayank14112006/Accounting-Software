import { sqliteOf, type AppDb } from "@/db/index.ts";
import { newId } from "../accounting/engine.ts";
import { ValidationError } from "../accounting/errors.ts";

/**
 * "About my business": a few plain answers from the owner that let the app (and the AI, when one
 * is set up) understand bank lines and bills the way the owner would. The answers work without
 * AI too: an owner's or family member's name in a bank line means "my own money", a staff name
 * means salary, and so on.
 */
export interface AboutBusiness {
  sells: "goods" | "services" | "both" | null;
  /** True when many customers simply pay without a bill being made in this app. */
  manyCustomersWithoutBill: boolean | null;
  /** Food, fuel and travel paid from the business account. */
  dailySpendIs: "business" | "personal" | null;
  /** Owners and family: their transfers are the owner's own money, never sales. */
  ownerNames: string[];
  staffNames: string[];
  /** Loans and EMIs, in the owner's words (for example "Bajaj Finance EMI 12,500"). */
  loans: string[];
  /** Other bank accounts and cards that belong to the business or the owner. */
  ownAccounts: string[];
  /** Anything else, in the owner's words. */
  notes: string;
  answeredAt: string | null;
}

const KEY = "about_business";
export const EMPTY_ABOUT: AboutBusiness = { sells: null, manyCustomersWithoutBill: null, dailySpendIs: null, ownerNames: [], staffNames: [], loans: [], ownAccounts: [], notes: "", answeredAt: null };

const cleanList = (v: unknown, max = 40): string[] =>
  (Array.isArray(v) ? v : typeof v === "string" ? v.split(/[\n,;]+/) : [])
    .map((x) => String(x).trim().replace(/\s+/g, " "))
    .filter((x) => x.length > 0)
    .slice(0, max)
    .map((x) => x.slice(0, 80));

export function getAboutBusiness(db: AppDb, businessId: string): AboutBusiness {
  const row = sqliteOf(db).prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = ?").get(businessId, KEY) as { v: string } | undefined;
  if (!row) return { ...EMPTY_ABOUT };
  try {
    return { ...EMPTY_ABOUT, ...(JSON.parse(row.v) as Partial<AboutBusiness>) };
  } catch {
    return { ...EMPTY_ABOUT };
  }
}

export function saveAboutBusiness(db: AppDb, businessId: string, input: Partial<Record<keyof AboutBusiness, unknown>>): AboutBusiness {
  const notes = typeof input.notes === "string" ? input.notes.trim() : "";
  if (notes.length > 2000) throw new ValidationError("Please keep the free note under 2,000 letters.");
  const pick = <T extends string>(v: unknown, allowed: readonly T[]): T | null => (allowed.includes(v as T) ? (v as T) : null);
  const next: AboutBusiness = {
    sells: pick(input.sells, ["goods", "services", "both"] as const),
    manyCustomersWithoutBill: typeof input.manyCustomersWithoutBill === "boolean" ? input.manyCustomersWithoutBill : null,
    dailySpendIs: pick(input.dailySpendIs, ["business", "personal"] as const),
    ownerNames: cleanList(input.ownerNames),
    staffNames: cleanList(input.staffNames),
    loans: cleanList(input.loans),
    ownAccounts: cleanList(input.ownAccounts),
    notes,
    answeredAt: new Date().toISOString(),
  };
  const sqlite = sqliteOf(db);
  const existing = sqlite.prepare("SELECT id FROM settings WHERE business_id = ? AND key = ?").get(businessId, KEY) as { id: string } | undefined;
  if (existing) sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(next), next.answeredAt, existing.id);
  else sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)").run(newId("set"), businessId, KEY, JSON.stringify(next), next.answeredAt);
  return next;
}

/** The owner's answers as a few plain sentences, sent with every AI request. Null when nothing was answered. */
export function aboutBusinessText(db: AppDb, businessId: string): string | null {
  const a = getAboutBusiness(db, businessId);
  if (!a.answeredAt) return null;
  const lines: string[] = [];
  if (a.sells) lines.push(`The business sells ${a.sells === "both" ? "goods and services" : a.sells}.`);
  if (a.manyCustomersWithoutBill === true) lines.push("Many customers pay without a bill being made; small receipts from unknown people are usually walk-in sales.");
  if (a.manyCustomersWithoutBill === false) lines.push("A bill is made for every sale, so money received normally settles a customer's bill.");
  if (a.dailySpendIs) lines.push(`Food, fuel and travel paid from the business account are ${a.dailySpendIs === "business" ? "business expenses" : "the owner's personal spending"}.`);
  if (a.ownerNames.length) lines.push(`Owners and family (their money is the owner's own money, never sales): ${a.ownerNames.join(", ")}.`);
  if (a.staffNames.length) lines.push(`Staff (payments to them are salary or advances): ${a.staffNames.join(", ")}.`);
  if (a.loans.length) lines.push(`Loans and EMIs: ${a.loans.join("; ")}.`);
  if (a.ownAccounts.length) lines.push(`Other accounts and cards of the business or owner (moves to or from them are transfers, not income or expense): ${a.ownAccounts.join("; ")}.`);
  if (a.notes) lines.push(`In the owner's words: ${a.notes}`);
  return lines.length ? lines.join("\n") : null;
}

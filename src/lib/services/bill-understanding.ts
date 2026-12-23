import { and, eq } from "drizzle-orm";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { accountGroups, accounts } from "@/db/schema/accounting.ts";
import type { BillSide, ExtractedBill } from "../ai/schemas.ts";
import { newId } from "../accounting/engine.ts";
import { ValidationError } from "../accounting/errors.ts";
import { validateGstin } from "../accounting/gst.ts";
import { categoryByKey, categoryFromKeywords, DEFAULT_CATEGORIES, EXPENSE_CATEGORY_KEYS, type Category } from "../understand/categories.ts";
import { cleanGstin, closeBusinessName, sameBusinessName, stateCodeFromGstin } from "../understand/names.ts";
import { lookupLearnedSupplier } from "./bill-learning.ts";

/* ------------------------------------------------------------------ whose bill is it */

export type BillKind = "purchase" | "sales" | "not_ours";

export interface OurBusiness {
  name: string;
  gstin?: string | null;
  stateCode?: string | null;
}

function isUs(side: BillSide | null | undefined, us: OurBusiness): boolean {
  if (!side) return false;
  const theirs = cleanGstin(side.gstin);
  const ours = cleanGstin(us.gstin);
  // A GSTIN on both sides settles it either way; otherwise the name does.
  if (theirs && ours) return theirs === ours;
  return sameBusinessName(side.name, us.name);
}

/**
 * Decides, in code, what an uploaded bill is to us: a bill we have to pay (we are the buyer), a
 * bill of our own (we are the seller), or a bill made out to somebody else. The AI only reports
 * what is printed on each side.
 */
export function decideBillKind(
  bill: ExtractedBill,
  us: OurBusiness
): { kind: BillKind; counterparty: BillSide | null; madeOutTo: string | null } {
  // A bill read before both sides were asked for carries only the other party's name.
  if (!bill.seller && !bill.buyer) {
    return {
      kind: bill.documentKind === "sales_bill" ? "sales" : "purchase",
      counterparty: bill.partyName || bill.partyGstin ? { name: bill.partyName ?? null, gstin: bill.partyGstin ?? null } : null,
      madeOutTo: null,
    };
  }
  const seller = bill.seller ?? (bill.partyName || bill.partyGstin ? { name: bill.partyName ?? null, gstin: bill.partyGstin ?? null } : null);
  const buyer = bill.buyer ?? null;
  if (isUs(buyer, us)) return { kind: "purchase", counterparty: seller, madeOutTo: null };
  if (isUs(seller, us)) return { kind: "sales", counterparty: buyer, madeOutTo: null };
  const buyerNamed = Boolean(buyer && ((buyer.name ?? "").trim() || cleanGstin(buyer.gstin)));
  if (buyerNamed) return { kind: "not_ours", counterparty: seller, madeOutTo: (buyer!.name ?? "").trim() || cleanGstin(buyer!.gstin) };
  // No buyer written (a cash memo): it is a purchase from whoever issued it.
  return { kind: "purchase", counterparty: seller, madeOutTo: null };
}

/* ------------------------------------------------------------------ finding the party */

export interface PartyFinding {
  /** Filled in only when the app is sure: GSTIN, a name the user confirmed before, or the exact cleaned name. */
  partyId: string | null;
  partyName: string | null;
  how: "gstin" | "remembered" | "name" | null;
  /** A party that might be the same. Shown as a question; never filled in by itself. */
  ask: { partyId: string; name: string; why: "close_name" | "other_gstin" | "other_role" } | null;
}

/**
 * Finds the supplier (or customer) printed on a bill among the parties in the books, in this
 * order: GSTIN, a name the user confirmed before, the exact name after cleaning. Anything less
 * is returned as a question for the user.
 */
export function findPartyForBill(
  db: AppDb,
  businessId: string,
  side: { name?: string | null; gstin?: string | null } | null,
  role: "supplier" | "customer"
): PartyFinding {
  const none: PartyFinding = { partyId: null, partyName: null, how: null, ask: null };
  if (!side) return none;
  const all = sqliteOf(db)
    .prepare("SELECT id, name, gstin, type FROM parties WHERE business_id = ? AND is_active = 1")
    .all(businessId) as Array<{ id: string; name: string; gstin: string | null; type: string }>;
  const gstin = cleanGstin(side.gstin);
  if (gstin) {
    const hit = all.find((p) => cleanGstin(p.gstin) === gstin);
    if (hit) return { partyId: hit.id, partyName: hit.name, how: "gstin", ask: null };
  }
  const rememberedId = lookupLearnedSupplier(db, businessId, side.name, gstin);
  if (rememberedId) {
    const hit = all.find((p) => p.id === rememberedId);
    if (hit) return { partyId: hit.id, partyName: hit.name, how: "remembered", ask: null };
  }
  const name = (side.name ?? "").trim();
  if (!name) return none;
  const rightRole = (p: { type: string }) => p.type === role || p.type === "both";
  const same = all.filter((p) => sameBusinessName(p.name, name));
  // The same name with a different GSTIN is a different party (a branch in another state).
  const otherGstin = same.find((p) => gstin && cleanGstin(p.gstin) && cleanGstin(p.gstin) !== gstin);
  const exact = same.find((p) => !(gstin && cleanGstin(p.gstin) && cleanGstin(p.gstin) !== gstin));
  if (exact) {
    if (rightRole(exact)) return { partyId: exact.id, partyName: exact.name, how: "name", ask: null };
    // In the books only as the other kind of party: ask before using it.
    return { ...none, ask: { partyId: exact.id, name: exact.name, why: "other_role" } };
  }
  if (otherGstin) return { ...none, ask: { partyId: otherGstin.id, name: otherGstin.name, why: "other_gstin" } };
  const close = all.filter((p) => closeBusinessName(p.name, name)).sort((a, b) => Number(rightRole(b)) - Number(rightRole(a)))[0];
  if (close) return { ...none, ask: { partyId: close.id, name: close.name, why: "close_name" } };
  return none;
}

/* ------------------------------------------------------------------ a party ready to be created */

export interface ProposedParty {
  name: string;
  type: "supplier" | "customer";
  gstin: string | null;
  stateCode: string;
  billingAddress: string | null;
  city: string | null;
  pincode: string | null;
  phone: string | null;
  email: string | null;
  pan: string | null;
  notes: string | null;
}

/** Everything a bill says about the other party, tidied into a party that can be added as it is. */
export function proposedPartyFromBill(side: BillSide, role: "supplier" | "customer", ourStateCode = "07"): ProposedParty {
  // Only a GSTIN that passes its own check digit is saved; a misread one is noted, not stored.
  const printedGstin = cleanGstin(side.gstin) ?? (side.gstin ?? "").trim().toUpperCase();
  const gstin = printedGstin && validateGstin(printedGstin).valid ? printedGstin : null;
  const printedState = (side.stateCode ?? "").replace(/\D/g, "");
  const stateCode = stateCodeFromGstin(gstin) ?? (printedState ? printedState.padStart(2, "0").slice(-2) : ourStateCode);
  const pincode = (side.pincode ?? "").replace(/\D/g, "");
  const email = (side.email ?? "").trim();
  const pan = (side.pan ?? "").trim().toUpperCase();
  const bank = [side.bankName, side.bankAccountLast4 ? `account ending ${String(side.bankAccountLast4).replace(/\D/g, "").slice(-4)}` : null, side.ifsc ? `IFSC ${side.ifsc}` : null]
    .filter(Boolean)
    .join(", ");
  // Bills print names in capitals; the party is offered with ordinary capital letters.
  const printed = (side.name ?? "").trim().replace(/\s+/g, " ");
  const name =
    printed && printed === printed.toUpperCase()
      ? printed.toLowerCase().replace(/(^|[\s.&/(-])([a-z])/g, (_m, pre: string, ch: string) => pre + ch.toUpperCase()).replace(/\b(Llp|Huf|Opc)\b/g, (w) => w.toUpperCase()).replace(/\s(Of|And|The)\s/g, (w) => w.toLowerCase())
      : printed;
  return {
    name: name.slice(0, 160),
    type: role,
    gstin,
    stateCode,
    billingAddress: (side.address ?? "").trim().slice(0, 500) || null,
    city: (side.city ?? "").trim().slice(0, 80) || null,
    pincode: /^\d{6}$/.test(pincode) ? pincode : null,
    phone: (side.phone ?? "").trim().slice(0, 24) || null,
    email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : null,
    pan: /^[A-Z]{5}\d{4}[A-Z]$/.test(pan) ? pan : gstin ? gstin.slice(2, 12) : null,
    notes:
      [bank ? `Bank details printed on their bill: ${bank}.` : null, printedGstin && !gstin ? `The GSTIN on the bill (${printedGstin}) could not be read for certain. Please check it.` : null]
        .filter(Boolean)
        .join(" ") || null,
  };
}

/* ------------------------------------------------------------------ what was hard to read */

/** Below this the reader itself said it was unsure (a blurred or handwritten bill). */
export const DOUBTFUL_BELOW = 0.6;

/**
 * The parts of a bill the reader was unsure of, in plain words. Nothing doubtful is posted until
 * the user has said they checked it against the bill.
 */
export function doubtfulParts(bill: ExtractedBill): string[] {
  const out: string[] = [];
  const c = bill.confidence;
  if (c.partyName < DOUBTFUL_BELOW) out.push("the name on the bill");
  if (c.partyGstin < DOUBTFUL_BELOW && (bill.seller?.gstin || bill.partyGstin)) out.push("the GSTIN");
  if (c.billNumber < DOUBTFUL_BELOW) out.push("the bill number");
  if (c.billDate < DOUBTFUL_BELOW) out.push("the bill date");
  if (c.extractedTotal < DOUBTFUL_BELOW) out.push("the total");
  const lines = bill.lines.map((l, i) => (l.confidence < DOUBTFUL_BELOW ? i + 1 : 0)).filter(Boolean);
  if (lines.length) out.push(`line${lines.length === 1 ? "" : "s"} ${lines.join(", ")}`);
  return out;
}

/* ------------------------------------------------------------------ what a line is */

export type LineKind = "goods" | "expense" | "equipment";

/**
 * A first answer to "is this something you sell, something you use up, or equipment you keep?".
 * The supplier's own name can settle it (everything on an electricity company's bill is
 * electricity); otherwise the words of the line do. Goods to sell is the default.
 */
export function guessLineKind(lineName: string, supplierName: string | null, hsnSac?: string | null): { kind: LineKind; categoryKey: string | null } {
  const equipment = categoryFromKeywords(lineName, "out", DEFAULT_CATEGORIES, ["equipment"]);
  if (equipment) return { kind: "equipment", categoryKey: "equipment" };
  // A line with a goods HSN code is goods, whatever words its name holds ("Toor Dal Premium" is
  // dal, not an insurance premium). Codes that start with 99 are services.
  const hsn = (hsnSac ?? "").replace(/\D/g, "");
  if (hsn.length >= 4 && !hsn.startsWith("99")) return { kind: "goods", categoryKey: null };
  // Only utilities and services decide by the supplier's name; a shop called "Hotel Supplies" still sells goods.
  const bySupplier = supplierName ? categoryFromKeywords(supplierName, "out", DEFAULT_CATEGORIES, ["electricity", "phone", "insurance", "freight", "professional"]) : null;
  if (bySupplier) return { kind: "expense", categoryKey: bySupplier.key };
  const byLine = categoryFromKeywords(lineName, "out", DEFAULT_CATEGORIES, EXPENSE_CATEGORY_KEYS.filter((k) => !["food", "shopping", "bank_charges", "insurance", "salary", "office"].includes(k)));
  if (byLine) return { kind: "expense", categoryKey: byLine.key };
  return { kind: "goods", categoryKey: null };
}

/* ------------------------------------------------------------------ the account behind a category */

/** The account a category posts to. It is added, under the right heading, the first time it is needed. */
export function ensureCategoryLedger(db: AppDb, businessId: string, categoryKey: string): { id: string; name: string } {
  const category: Category | null = categoryByKey(categoryKey);
  if (!category) throw new ValidationError("Choose what this is from the list.");
  if (category.ledgerCode) {
    const acc = db.select({ id: accounts.id, name: accounts.name }).from(accounts).where(and(eq(accounts.businessId, businessId), eq(accounts.code, category.ledgerCode))).get();
    if (acc) return acc;
  }
  const wanted = category.newLedger ?? { name: category.label, groupCode: "INDIRECT_EXP" };
  const code = `CAT_${category.key.toUpperCase()}`;
  const byCode = db.select({ id: accounts.id, name: accounts.name }).from(accounts).where(and(eq(accounts.businessId, businessId), eq(accounts.code, code))).get();
  if (byCode) return byCode;
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  const byName = db
    .select({ id: accounts.id, name: accounts.name, isPartyLedger: accounts.isPartyLedger })
    .from(accounts)
    .where(eq(accounts.businessId, businessId))
    .all()
    .find((a) => a.isPartyLedger === 0 && norm(a.name) === norm(wanted.name));
  if (byName) return { id: byName.id, name: byName.name };
  const group = db.select({ id: accountGroups.id }).from(accountGroups).where(and(eq(accountGroups.businessId, businessId), eq(accountGroups.code, wanted.groupCode))).get();
  if (!group) throw new ValidationError("This kind of entry cannot be recorded yet. Please choose another.");
  const id = newId("acc");
  const now = new Date().toISOString();
  db.insert(accounts)
    .values({ id, businessId, groupId: group.id, code, name: wanted.name, isSystem: 0, isPartyLedger: 0, isBankAccount: 0, openingBalancePaise: 0, openingBalanceSide: "dr", isActive: 1, isDemo: 0, createdAt: now, updatedAt: now })
    .run();
  return { id, name: wanted.name };
}

/** The category whose account this is, when a remembered account has to be shown in plain words. */
export function categoryOfLedger(db: AppDb, businessId: string, accountId: string): { kind: LineKind; categoryKey: string | null; label: string } | null {
  const acc = sqliteOf(db)
    .prepare("SELECT a.code AS code, a.name AS name, g.code AS groupCode FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.id = ? AND a.business_id = ?")
    .get(accountId, businessId) as { code: string; name: string; groupCode: string } | undefined;
  if (!acc) return null;
  if (acc.groupCode === "FIXED_ASSETS") return { kind: "equipment", categoryKey: "equipment", label: acc.name };
  const cat = DEFAULT_CATEGORIES.find((c) => c.expense && (c.ledgerCode === acc.code || `CAT_${c.key.toUpperCase()}` === acc.code));
  return { kind: "expense", categoryKey: cat?.key ?? null, label: cat?.label ?? acc.name };
}

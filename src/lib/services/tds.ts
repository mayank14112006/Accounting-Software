import { sqliteOf, type AppDb } from "@/db/index.ts";
import { getAccountByCode, newId } from "../accounting/engine.ts";
import { assertValidIsoDate } from "../accounting/dates.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import { assertAmountInRange } from "../accounting/limits.ts";
import { createLedgerAccount } from "./masters.ts";
import { createReceiptOrPayment } from "./vouchers.ts";
import { createChargeDefinition, listChargeDefinitions } from "./customisation.ts";

/**
 * Tax deducted at source (TDS) and tax collected at source (TCS).
 * - TDS we deduct from a supplier: the supplier is debited and "TDS Payable" credited.
 * - TDS a customer deducts from us: "TDS Receivable" is debited and the customer credited.
 * - TCS we collect on a sale: a charge on the bill credited to "TCS Payable".
 * Each of these is an ordinary voucher, so the party's bills and the trial balance stay in step.
 */

export type TdsKind = "tds" | "tcs";
export type TdsEntryKind = "deducted_by_us" | "deducted_by_customer";
export const TCS_LEDGER_NAME = "TCS Payable";

export interface TdsSectionDTO {
  id: string;
  kind: TdsKind;
  code: string;
  description: string;
  rateBps: number;
  isActive: boolean;
}

/** A starting list. Rates and limits change with each Budget; the business must check and edit them. */
const DEFAULT_SECTIONS: Array<{ kind: TdsKind; code: string; description: string; rateBps: number }> = [
  { kind: "tds", code: "194C", description: "Payment to contractors", rateBps: 100 },
  { kind: "tds", code: "194J", description: "Professional or technical fees", rateBps: 1000 },
  { kind: "tds", code: "194I", description: "Rent", rateBps: 1000 },
  { kind: "tds", code: "194H", description: "Commission or brokerage", rateBps: 200 },
  { kind: "tds", code: "194A", description: "Interest other than on securities", rateBps: 1000 },
  { kind: "tds", code: "194Q", description: "Purchase of goods", rateBps: 10 },
  { kind: "tcs", code: "206C", description: "Tax collected at source on sales", rateBps: 100 },
];

export function listTdsSections(db: AppDb, businessId: string): TdsSectionDTO[] {
  const sqlite = sqliteOf(db);
  const count = (sqlite.prepare("SELECT COUNT(*) AS n FROM tds_sections WHERE business_id = ?").get(businessId) as { n: number }).n;
  if (Number(count) === 0) {
    const ins = sqlite.prepare(
      "INSERT INTO tds_sections (id, business_id, kind, code, description, rate_bps, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)"
    );
    for (const s of DEFAULT_SECTIONS) ins.run(newId("tds"), businessId, s.kind, s.code, s.description, s.rateBps);
  }
  return (
    sqlite
      .prepare(
        "SELECT id, kind, code, description, rate_bps AS rateBps, is_active AS isActive FROM tds_sections WHERE business_id = ? ORDER BY kind, code"
      )
      .all(businessId) as Array<Omit<TdsSectionDTO, "isActive"> & { isActive: number }>
  ).map((s) => ({ ...s, isActive: s.isActive === 1 }));
}

export function saveTdsSection(
  db: AppDb,
  businessId: string,
  input: { id?: string | null; kind: TdsKind; code: string; description: string; rateBps: number; isActive?: boolean }
): TdsSectionDTO[] {
  listTdsSections(db, businessId);
  const code = (input.code ?? "").trim().toUpperCase();
  const description = (input.description ?? "").trim();
  if (!code) throw new ValidationError("Enter the section, for example 194C.");
  if (code.length > 20) throw new ValidationError("The section can be up to 20 characters.");
  if (!description) throw new ValidationError("Describe what the section is for.");
  if (!Number.isInteger(input.rateBps) || input.rateBps < 0 || input.rateBps > 5000) {
    throw new ValidationError("Enter a rate between 0 and 50 percent.");
  }
  const sqlite = sqliteOf(db);
  const clash = sqlite
    .prepare("SELECT id FROM tds_sections WHERE business_id = ? AND kind = ? AND code = ? AND id <> ?")
    .get(businessId, input.kind, code, input.id ?? "") as { id: string } | undefined;
  if (clash) throw new ConflictError(`Section ${code} is already in the list.`);
  if (input.id) {
    const res = sqlite
      .prepare("UPDATE tds_sections SET code = ?, description = ?, rate_bps = ?, is_active = ? WHERE id = ? AND business_id = ?")
      .run(code, description.slice(0, 100), input.rateBps, input.isActive === false ? 0 : 1, input.id, businessId);
    if (res.changes === 0) throw new NotFoundError("That section no longer exists.");
  } else {
    sqlite
      .prepare("INSERT INTO tds_sections (id, business_id, kind, code, description, rate_bps, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)")
      .run(newId("tds"), businessId, input.kind, code, description.slice(0, 100), input.rateBps);
  }
  return listTdsSections(db, businessId);
}

/** Tax on an amount at a section's rate, rounded to the nearest rupee, as tax is paid in whole rupees. */
export function computeTdsPaise(basePaise: number, rateBps: number): number {
  return Math.round((basePaise * rateBps) / 10000 / 100) * 100;
}

/**
 * Records tax deducted at source as a voucher.
 * `deducted_by_us`: we held back tax from a supplier's payment (Dr supplier, Cr TDS Payable).
 * `deducted_by_customer`: a customer held back tax from what it paid us (Dr TDS Receivable, Cr customer).
 */
/**
 * The payment or receipt behind a TDS entry cannot be edited: the entry's section, base amount
 * and tax would no longer match it. It is cancelled and recorded again instead.
 */
export function isTdsVoucher(db: AppDb, voucherId: string): boolean {
  return Boolean(sqliteOf(db).prepare("SELECT 1 FROM tds_entries WHERE voucher_id = ?").get(voucherId));
}

export function assertNotTdsVoucher(db: AppDb, voucherId: string): void {
  if (isTdsVoucher(db, voucherId)) {
    throw new ValidationError("A TDS entry cannot be changed. Cancel it and record it again with the right figures.");
  }
}

/** The kind of voucher a TDS entry posts: a payment when we deducted, a receipt when the customer did. */
export function tdsVoucherType(kind: "deducted_by_us" | "deducted_by_customer"): "payment" | "receipt" {
  return kind === "deducted_by_us" ? "payment" : "receipt";
}

export function recordTds(
  db: AppDb,
  businessId: string,
  input: {
    kind: TdsEntryKind;
    partyId: string;
    entryDate: string;
    sectionId: string;
    /** The amount the tax is worked out on. */
    basePaise: number;
    /** Left out: worked out from the section's rate. */
    taxPaise?: number | null;
    /** Sent by the screen so that a double click records one entry. */
    idempotencyKey?: string | null;
    /** The bill being settled by this deduction; otherwise it is kept on account. */
    billReferenceId?: string | null;
  }
): { voucherId: string; voucherNumber: string; taxPaise: number } {
  assertValidIsoDate(input.entryDate, "Date");
  if (!Number.isInteger(input.basePaise) || input.basePaise <= 0) {
    throw new ValidationError("Enter the amount the tax is worked out on.");
  }
  assertAmountInRange(input.basePaise, "Amount");
  const section = listTdsSections(db, businessId).find((s) => s.id === input.sectionId && s.kind === "tds");
  if (!section) throw new ValidationError("Choose a TDS section.");
  const taxPaise = input.taxPaise ?? computeTdsPaise(input.basePaise, section.rateBps);
  if (!Number.isInteger(taxPaise) || taxPaise <= 0) throw new ValidationError("The tax must be more than zero.");
  if (taxPaise > input.basePaise) throw new ValidationError("The tax cannot be more than the amount it is worked out on.");

  const byUs = input.kind === "deducted_by_us";
  const ledger = getAccountByCode(db, businessId, byUs ? "TDS_PAYABLE" : "TDS_RECEIVABLE");
  const baseText = (input.basePaise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 });
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const voucher = createReceiptOrPayment(tdb, {
      businessId,
      // "Paid" out of the TDS ledger instead of cash: the party's balance falls by the tax held back.
      voucherType: tdsVoucherType(input.kind),
      voucherDate: input.entryDate,
      cashBankAccountId: ledger.id,
      partyId: input.partyId,
      amountPaise: taxPaise,
      idempotencyKey: input.idempotencyKey ? `tds:${input.idempotencyKey}` : undefined,
      narration: `TDS under section ${section.code} on ${baseText}`,
      allocations: input.billReferenceId
        ? [{ allocationType: "against_ref", billReferenceId: input.billReferenceId, amountPaise: taxPaise }]
        : [],
    });
    // The same save sent twice returns the entry already made.
    const already = sqliteOf(tdb).prepare("SELECT tax_paise AS t FROM tds_entries WHERE voucher_id = ?").get(voucher.id) as { t: number } | undefined;
    if (already) return { voucherId: voucher.id, voucherNumber: voucher.voucherNumber, taxPaise: Number(already.t) };
    sqliteOf(tdb)
      .prepare(
        `INSERT INTO tds_entries (id, business_id, voucher_id, kind, party_id, section_code, entry_date, base_paise, tax_paise, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        newId("tde"), businessId, voucher.id, input.kind, input.partyId, section.code, input.entryDate, input.basePaise, taxPaise,
        new Date().toISOString()
      );
    return { voucherId: voucher.id, voucherNumber: voucher.voucherNumber, taxPaise };
  });
}

export interface TdsReportRow {
  kind: TdsEntryKind;
  sectionCode: string;
  partyId: string;
  partyName: string;
  partyPan: string | null;
  entries: number;
  basePaise: number;
  taxPaise: number;
}

function ledgerMovement(db: AppDb, accountId: string, fromDate: string, toDate: string): { debitPaise: number; creditPaise: number } {
  const r = sqliteOf(db)
    .prepare(
      `SELECT COALESCE(SUM(jl.debit_paise), 0) AS d, COALESCE(SUM(jl.credit_paise), 0) AS c FROM journal_lines jl
       JOIN vouchers v ON v.id = jl.voucher_id
       WHERE jl.account_id = ? AND v.voucher_date >= ? AND v.voucher_date <= ? AND v.status = 'posted' AND jl.is_reversal = 0`
    )
    .get(accountId, fromDate, toDate) as { d: number; c: number };
  return { debitPaise: Number(r.d), creditPaise: Number(r.c) };
}

/** TDS by section and party for a period (cancelled entries left out), with the ledger figures beside it. */
export function getTdsReport(db: AppDb, businessId: string, fromDate: string, toDate: string) {
  assertValidIsoDate(fromDate, "From date");
  assertValidIsoDate(toDate, "To date");
  const rows = sqliteOf(db)
    .prepare(
      `SELECT e.kind, e.section_code AS sectionCode, e.party_id AS partyId, p.name AS partyName, p.pan AS partyPan,
              COUNT(*) AS entries, SUM(e.base_paise) AS basePaise, SUM(e.tax_paise) AS taxPaise
       FROM tds_entries e JOIN vouchers v ON v.id = e.voucher_id AND v.status = 'posted' JOIN parties p ON p.id = e.party_id
       WHERE e.business_id = ? AND e.entry_date >= ? AND e.entry_date <= ?
       GROUP BY e.kind, e.section_code, e.party_id ORDER BY e.kind, e.section_code, p.name COLLATE NOCASE`
    )
    .all(businessId, fromDate, toDate) as TdsReportRow[];
  const sum = (kind: TdsEntryKind) => rows.filter((r) => r.kind === kind).reduce((s, r) => s + Number(r.taxPaise), 0);
  return {
    rows: rows.map((r) => ({ ...r, entries: Number(r.entries), basePaise: Number(r.basePaise), taxPaise: Number(r.taxPaise) })),
    deductedByUsPaise: sum("deducted_by_us"),
    deductedByCustomersPaise: sum("deducted_by_customer"),
    /** What the TDS Payable ledger was credited and debited in the period (debits are deposits to the government). */
    payableLedger: ledgerMovement(db, getAccountByCode(db, businessId, "TDS_PAYABLE").id, fromDate, toDate),
    receivableLedger: ledgerMovement(db, getAccountByCode(db, businessId, "TDS_RECEIVABLE").id, fromDate, toDate),
  };
}

/** The ledger TCS is collected into, created the first time it is needed. */
export function ensureTcsLedger(db: AppDb, businessId: string): { id: string; name: string } {
  const sqlite = sqliteOf(db);
  const existing = sqlite
    .prepare("SELECT id, name FROM accounts WHERE business_id = ? AND LOWER(name) = LOWER(?)")
    .get(businessId, TCS_LEDGER_NAME) as { id: string; name: string } | undefined;
  if (existing) return existing;
  const group = sqlite.prepare("SELECT id FROM account_groups WHERE business_id = ? AND code = 'DUTIES_TAXES'").get(businessId) as
    | { id: string }
    | undefined;
  if (!group) throw new NotFoundError("The Duties & Taxes group is missing from the chart of accounts.");
  const acc = createLedgerAccount(db, businessId, { name: TCS_LEDGER_NAME, groupId: group.id });
  return { id: acc.id, name: acc.name };
}

/** Sets up TCS on sales: the ledger, and a "TCS" charge that can be added below the items of a bill. */
export function setupTcsCharge(db: AppDb, businessId: string): { chargeId: string; ledgerId: string } {
  const ledger = ensureTcsLedger(db, businessId);
  const existing = listChargeDefinitions(db, businessId, true).find((c) => c.accountId === ledger.id);
  if (existing) return { chargeId: existing.id, ledgerId: ledger.id };
  const section = listTdsSections(db, businessId).find((s) => s.kind === "tcs" && s.isActive);
  const charge = createChargeDefinition(db, businessId, {
    name: "TCS",
    accountId: ledger.id,
    calcType: "percentage",
    defaultValue: section?.rateBps ?? 100,
    effect: "add",
    timing: "after_tax",
  });
  return { chargeId: charge.id, ledgerId: ledger.id };
}

/** TCS collected on sales in a period, by customer, with the ledger figure beside it. */
export function getTcsReport(db: AppDb, businessId: string, fromDate: string, toDate: string) {
  assertValidIsoDate(fromDate, "From date");
  assertValidIsoDate(toDate, "To date");
  const sqlite = sqliteOf(db);
  const ledger = sqlite
    .prepare("SELECT id FROM accounts WHERE business_id = ? AND LOWER(name) = LOWER(?)")
    .get(businessId, TCS_LEDGER_NAME) as { id: string } | undefined;
  if (!ledger) return { rows: [], collectedPaise: 0, ledger: { debitPaise: 0, creditPaise: 0 }, isSetUp: false };
  const rows = sqlite
    .prepare(
      `SELECT v.party_id AS partyId, p.name AS partyName, p.pan AS partyPan, COUNT(DISTINCT v.id) AS bills,
              SUM(jl.credit_paise - jl.debit_paise) AS tcsPaise
       FROM journal_lines jl JOIN vouchers v ON v.id = jl.voucher_id LEFT JOIN parties p ON p.id = v.party_id
       WHERE jl.account_id = ? AND v.business_id = ? AND v.voucher_type IN ('sales', 'bill_of_supply', 'credit_note')
         AND v.voucher_date >= ? AND v.voucher_date <= ?
       GROUP BY v.party_id HAVING SUM(jl.credit_paise - jl.debit_paise) <> 0 ORDER BY p.name COLLATE NOCASE`
    )
    .all(ledger.id, businessId, fromDate, toDate) as Array<{
    partyId: string | null;
    partyName: string | null;
    partyPan: string | null;
    bills: number;
    tcsPaise: number;
  }>;
  return {
    rows: rows.map((r) => ({ ...r, bills: Number(r.bills), tcsPaise: Number(r.tcsPaise) })),
    collectedPaise: rows.reduce((s, r) => s + Number(r.tcsPaise), 0),
    ledger: ledgerMovement(db, ledger.id, fromDate, toDate),
    isSetUp: true,
  };
}

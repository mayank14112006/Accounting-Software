import { sqliteOf, type AppDb } from "@/db/index.ts";
import { newId, postJournalVoucher, type PostJournalVoucherInput } from "../accounting/engine.ts";
import { ValidationError } from "../accounting/errors.ts";
import { assertCashNotBelowZero } from "./cash-guard.ts";

/**
 * Round 6 A4: journals and contras typed by a person.
 *
 * Two rules the whole app depends on can be broken by a free journal, so they are checked here,
 * on the server, for every way a journal or contra is saved:
 *  - the Stock-in-Hand ledger always equals the stock summary, so Stock-in-Hand and Cost of Goods
 *    Sold take entries only from stock movements (bills, returns, stock adjustments);
 *  - each party's ledger always equals its open bills less advances and on-account amounts, so a
 *    line on a party's ledger carries that party and says what it is against.
 * A contra moves money between cash and bank, so it needs two different cash or bank accounts.
 */
export type BillChoice =
  | { kind: "on_account" }
  | { kind: "advance" }
  | { kind: "new_ref"; refNumber?: string | null; dueDate?: string | null }
  | { kind: "against_ref"; billReferenceId: string };

export interface ManualJournalLine {
  accountId: string;
  partyId?: string | null;
  debitPaise: number;
  creditPaise: number;
  narration?: string | null;
  /** For a line on a party's ledger: what the amount is against. On account when left out. */
  billChoice?: BillChoice | null;
}

interface Checked extends ManualJournalLine {
  partyId: string | null;
}

/** Checks the lines and fills in the party of every party-ledger line. Throws a plain message when a rule is broken. */
export function checkManualJournalLines(db: AppDb, businessId: string, voucherType: "journal" | "contra", lines: readonly ManualJournalLine[]): Checked[] {
  const sqlite = sqliteOf(db);
  const info = sqlite.prepare(
    `SELECT a.id, a.name, a.code, a.is_party_ledger AS isParty, a.is_active AS isActive, g.code AS groupCode,
            (SELECT p.id FROM parties p WHERE p.account_id = a.id) AS partyId
     FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.id = ? AND a.business_id = ?`
  );
  const totalDr = lines.reduce((s, l) => s + l.debitPaise, 0);
  const totalCr = lines.reduce((s, l) => s + l.creditPaise, 0);
  if (lines.length < 2 || totalDr <= 0 || totalDr !== totalCr) {
    throw new ValidationError(voucherType === "contra" ? "A contra needs two lines of the same amount: money out of one account and into another." : "A journal needs at least two lines, and its debits must equal its credits.");
  }
  const out: Checked[] = [];
  const moneyAccounts = new Set<string>();
  for (const [i, l] of lines.entries()) {
    const acc = info.get(l.accountId, businessId) as { id: string; name: string; code: string; isParty: number; isActive: number; groupCode: string; partyId: string | null } | undefined;
    if (!acc) throw new ValidationError(`Line ${i + 1}: choose a ledger from the list.`);
    if (acc.isActive !== 1) throw new ValidationError(`Line ${i + 1}: "${acc.name}" is switched off. Choose another ledger.`);
    if ((l.debitPaise > 0) === (l.creditPaise > 0)) throw new ValidationError(`Line ${i + 1}: enter an amount on one side only, debit or credit.`);
    if (acc.groupCode === "STOCK_IN_HAND" || acc.code === "COGS") {
      throw new ValidationError(
        `"${acc.name}" changes only when goods are bought, sold, returned or adjusted, so it cannot be used in a ${voucherType}. To correct stock, use a stock adjustment on the Items screen.`
      );
    }
    const isMoney = acc.groupCode === "CASH_IN_HAND" || acc.groupCode === "BANK_ACCOUNTS";
    if (voucherType === "contra") {
      if (!isMoney) throw new ValidationError(`A contra moves money between cash and bank accounts. "${acc.name}" is neither. Use a journal, a receipt or a payment instead.`);
      moneyAccounts.add(acc.id);
    }
    if (acc.isParty === 1) {
      if (!acc.partyId) throw new ValidationError(`Line ${i + 1}: "${acc.name}" is a party's ledger but its party could not be found.`);
      if (l.partyId && l.partyId !== acc.partyId) throw new ValidationError(`Line ${i + 1}: the party chosen does not match the ledger "${acc.name}".`);
      out.push({ ...l, partyId: acc.partyId });
    } else {
      out.push({ ...l, partyId: null, billChoice: null });
    }
  }
  if (voucherType === "contra" && moneyAccounts.size < 2) {
    throw new ValidationError("A contra needs two different cash or bank accounts. Money cannot move from an account to itself.");
  }
  return out;
}

/** Records what each party line of a journal is against, so the party's ledger keeps equalling its bills. */
export function recordJournalPartyChoices(db: AppDb, businessId: string, voucher: { id: string; voucherNumber: string; voucherDate: string }, lines: readonly Checked[]): void {
  const sqlite = sqliteOf(db);
  const now = new Date().toISOString();
  const addAlloc = sqlite.prepare(
    "INSERT INTO bill_allocations (id, business_id, voucher_id, party_id, bill_reference_id, allocation_type, amount_paise, direction, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  let n = 0;
  for (const l of lines) {
    if (!l.partyId) continue;
    const amount = l.debitPaise || l.creditPaise;
    const direction = l.debitPaise > 0 ? "dr" : "cr";
    const choice: BillChoice = l.billChoice ?? { kind: "on_account" };
    if (choice.kind === "on_account" || choice.kind === "advance") {
      addAlloc.run(newId("bal"), businessId, voucher.id, l.partyId, null, choice.kind, amount, direction, now);
      continue;
    }
    if (choice.kind === "new_ref") {
      // A debit to a party is money they owe us (receivable); a credit is money we owe them (payable).
      const refId = newId("brf");
      n += 1;
      sqlite
        .prepare(
          `INSERT INTO bill_references (id, business_id, party_id, voucher_id, ref_number, ref_date, due_date, direction, original_amount_paise, settled_amount_paise, status, is_opening, is_demo, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'open', 0, 0, ?, ?)`
        )
        .run(refId, businessId, l.partyId, voucher.id, (choice.refNumber ?? "").trim() || `${voucher.voucherNumber}${n > 1 ? `-${n}` : ""}`, voucher.voucherDate, choice.dueDate || voucher.voucherDate, direction === "dr" ? "receivable" : "payable", amount, now, now);
      addAlloc.run(newId("bal"), businessId, voucher.id, l.partyId, refId, "new_ref", amount, direction, now);
      continue;
    }
    // Against a bill: a credit settles what the party owes us, a debit settles what we owe them.
    const bill = sqlite
      .prepare("SELECT id, ref_number AS refNumber, direction, original_amount_paise AS original, settled_amount_paise AS settled FROM bill_references WHERE id = ? AND business_id = ? AND party_id = ? AND status IN ('open', 'partial')")
      .get(choice.billReferenceId, businessId, l.partyId) as { id: string; refNumber: string; direction: string; original: number; settled: number } | undefined;
    if (!bill) throw new ValidationError("Choose one of this party's unpaid bills.");
    if ((bill.direction === "receivable") !== (direction === "cr")) {
      throw new ValidationError(`Bill ${bill.refNumber} cannot be settled by this line: a customer's bill is settled by a credit to their account, and a supplier's bill by a debit.`);
    }
    const pending = bill.original - bill.settled;
    if (amount > pending) throw new ValidationError(`Bill ${bill.refNumber} has only Rs ${(pending / 100).toFixed(2)} left to settle.`);
    const settled = bill.settled + amount;
    sqlite.prepare("UPDATE bill_references SET settled_amount_paise = ?, status = ?, updated_at = ? WHERE id = ?").run(settled, settled >= bill.original ? "settled" : "partial", now, bill.id);
    addAlloc.run(newId("bal"), businessId, voucher.id, l.partyId, bill.id, "against_ref", amount, direction, now);
  }
}

/** Saves a journal or contra typed by a person: checked, posted, and its party lines recorded, in one save. */
export function postManualJournal(db: AppDb, input: Omit<PostJournalVoucherInput, "lines" | "voucherType"> & { voucherType: "journal" | "contra"; lines: readonly ManualJournalLine[]; confirmCashBelowZero?: boolean }) {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const checked = checkManualJournalLines(tdb, input.businessId, input.voucherType, input.lines);
    const voucher = postJournalVoucher(tdb, { ...input, cashGuard: { check: assertCashNotBelowZero, confirm: input.confirmCashBelowZero }, lines: checked.map((l) => ({ accountId: l.accountId, partyId: l.partyId, debitPaise: l.debitPaise, creditPaise: l.creditPaise, narration: l.narration ?? null })) });
    // A repeated save (the same key) returns the earlier voucher, whose party lines are already recorded.
    const already = sqliteOf(tdb).prepare("SELECT 1 FROM bill_allocations WHERE voucher_id = ? LIMIT 1").get(voucher.id);
    if (!already) recordJournalPartyChoices(tdb, input.businessId, voucher, checked);
    return voucher;
  });
}

/** Stock-in-Hand and Cost of Goods Sold take entries only from stock movements: never from a receipt, a payment or a bank line. */
export function assertNotStockLedger(db: AppDb, businessId: string, accountId: string | null | undefined): void {
  if (!accountId) return;
  const acc = sqliteOf(db)
    .prepare("SELECT a.name, a.code, g.code AS groupCode FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.id = ? AND a.business_id = ?")
    .get(accountId, businessId) as { name: string; code: string; groupCode: string } | undefined;
  if (acc && (acc.groupCode === "STOCK_IN_HAND" || acc.code === "COGS")) {
    throw new ValidationError(`"${acc.name}" changes only when goods are bought, sold, returned or adjusted. Choose another ledger, or use a stock adjustment on the Items screen.`);
  }
}

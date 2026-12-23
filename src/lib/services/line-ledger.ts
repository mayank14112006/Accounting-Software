import { sqliteOf, type AppDb } from "@/db/index.ts";
import { ValidationError } from "../accounting/errors.ts";

/**
 * The ledgers a bill line may post to. A sales line (or a sales return) posts to an income
 * ledger; a purchase line (or a purchase return) to an expense ledger or a fixed asset. Stock,
 * cash, bank, party and GST ledgers are moved by the bill itself and can never be picked for a
 * line, or the stock and profit figures would stop agreeing with the books.
 * The same rule the ledger search box on a bill line uses, checked again when the bill is saved.
 */
const NEVER = ["CASH_IN_HAND", "BANK_ACCOUNTS", "STOCK_IN_HAND", "TAX_CREDITS", "DUTIES_TAXES"];
const SALES_SIDE = new Set(["sales", "bill_of_supply", "credit_note"]);
const PURCHASE_SIDE = new Set(["purchase", "debit_note"]);

export function assertBillLineLedger(db: AppDb, businessId: string, voucherType: string, accountId: string): void {
  const refusal = billLineLedgerRefusal(db, businessId, voucherType, accountId);
  if (refusal) throw new ValidationError(refusal);
}

/** Why this ledger cannot be used on a line of this kind of bill, or null when it can. */
export function billLineLedgerRefusal(db: AppDb, businessId: string, voucherType: string, accountId: string): string | null {
  const side = SALES_SIDE.has(voucherType) ? "sales" : PURCHASE_SIDE.has(voucherType) ? "purchase" : null;
  if (!side) return null;
  const row = sqliteOf(db)
    .prepare(
      `SELECT a.name AS name, a.is_party_ledger AS party, g.nature AS nature, g.code AS groupCode
       FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.id = ? AND a.business_id = ?`
    )
    .get(accountId, businessId) as { name: string; party: number; nature: string; groupCode: string } | undefined;
  if (!row) return "Choose a ledger from the list.";
  const natureOk = side === "sales" ? row.nature === "income" : row.nature === "expense" || row.groupCode === "FIXED_ASSETS";
  if (row.party === 1 || NEVER.includes(row.groupCode) || !natureOk) {
    return side === "sales"
      ? `"${row.name}" cannot be used on a sales bill line. Choose an income ledger.`
      : `"${row.name}" cannot be used on a purchase bill line. Choose an expense or fixed asset ledger.`;
  }
  return null;
}

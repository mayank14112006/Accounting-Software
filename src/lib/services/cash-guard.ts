import { sqliteOf, type AppDb } from "@/db/index.ts";
import { ConflictError, ValidationError } from "../accounting/errors.ts";
import { formatINR } from "../accounting/money.ts";

/**
 * Round 6 B2: Cash in hand cannot really be less than nothing. An entry that would take a cash
 * account below zero, on its own date or as the books stand today, is asked about (the default),
 * refused (Block) or saved (Allow), as the owner chose in Settings. Bank accounts may be overdrawn
 * and are never checked here.
 */
export type CashBelowZeroPolicy = "ask" | "block" | "allow";
const KEY = "cash_below_zero";

export function getCashBelowZeroPolicy(db: AppDb, businessId: string): CashBelowZeroPolicy {
  const row = sqliteOf(db).prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = ?").get(businessId, KEY) as { v: string } | undefined;
  if (!row) return "ask";
  try {
    const p = (JSON.parse(row.v) as { policy?: string }).policy;
    return p === "block" || p === "allow" ? p : "ask";
  } catch {
    return "ask";
  }
}

export function setCashBelowZeroPolicy(db: AppDb, businessId: string, policy: CashBelowZeroPolicy): void {
  if (policy !== "ask" && policy !== "block" && policy !== "allow") throw new ValidationError("Choose Ask, Block or Allow.");
  const sqlite = sqliteOf(db);
  const now = new Date().toISOString();
  const val = JSON.stringify({ policy });
  const done = sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE business_id = ? AND key = ?").run(val, now, businessId, KEY);
  if (done.changes === 0) {
    sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)").run(`set_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`, businessId, KEY, val, now);
  }
}

const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/**
 * Call inside the save, after the entry's lines are written. `lines` are the lines of this entry;
 * only cash accounts that this entry takes money out of are looked at.
 */
export function assertCashNotBelowZero(
  db: AppDb,
  businessId: string,
  voucherDate: string,
  lines: ReadonlyArray<{ accountId: string; debitPaise: number; creditPaise: number }>,
  confirm?: boolean
): void {
  const out = new Map<string, number>();
  for (const l of lines) out.set(l.accountId, (out.get(l.accountId) ?? 0) + l.creditPaise - l.debitPaise);
  const taken = [...out].filter(([, net]) => net > 0);
  if (taken.length === 0) return;
  const sqlite = sqliteOf(db);
  const accStmt = sqlite.prepare(
    "SELECT a.name AS name, a.opening_balance_paise AS o, a.opening_balance_side AS s FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.id = ? AND a.business_id = ? AND g.code = 'CASH_IN_HAND'"
  );
  const onDate = sqlite.prepare("SELECT COALESCE(SUM(debit_paise - credit_paise), 0) AS n FROM journal_lines WHERE business_id = ? AND account_id = ? AND line_date <= ?");
  const today = sqlite.prepare("SELECT COALESCE(SUM(debit_paise - credit_paise), 0) AS n FROM journal_lines WHERE business_id = ? AND account_id = ?");
  let policy: CashBelowZeroPolicy | null = null;
  for (const [accountId, net] of taken) {
    const acc = accStmt.get(accountId, businessId) as { name: string; o: number; s: string } | undefined;
    if (!acc) continue; // not a cash account
    const opening = acc.s === "cr" ? -acc.o : acc.o;
    const afterOnDate = opening + (onDate.get(businessId, accountId, voucherDate) as { n: number }).n;
    const afterToday = opening + (today.get(businessId, accountId) as { n: number }).n;
    const useDate = afterOnDate <= afterToday;
    const after = useDate ? afterOnDate : afterToday;
    if (after >= 0) continue;
    policy ??= getCashBelowZeroPolicy(db, businessId);
    if (policy === "allow" || (policy === "ask" && confirm)) continue;
    const before = after + net;
    const when = useDate ? `on ${ddmmyyyy(voucherDate)}` : "as the books stand today";
    const text = `${acc.name} has only ${formatINR(Math.max(0, before))} ${when}. This entry would take it ${formatINR(-after)} below zero.`;
    if (policy === "block") throw new ValidationError(`${text} Taking cash below zero is blocked in Settings.`);
    const err = new ConflictError(`${text} Check the amount, or confirm to save anyway.`);
    (err as unknown as { code: string }).code = "CASH_BELOW_ZERO_CONFIRM";
    throw err;
  }
}

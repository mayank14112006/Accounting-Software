import { and, eq } from "drizzle-orm";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { accounts } from "@/db/schema/accounting.ts";
import { getAccountByCode } from "./engine.ts";

/**
 * Every opening balance has its other side in Opening Balance Equity.
 *
 * A ledger's opening balance is one figure on that ledger. For the trial balance to stay equal,
 * the same amount must sit on the other side somewhere, and that place is Opening Balance Equity.
 * This sets Opening Balance Equity's own opening figure to exactly balance all the others. It is
 * called in the same save as any change to a ledger's or bank account's opening balance, so the
 * trial balance can never show a difference from openings.
 *
 * Party and item openings are entered as vouchers against Opening Balance Equity already and are
 * not touched here.
 */
export function syncOpeningBalanceEquity(db: AppDb, businessId: string): { changed: boolean; beforePaise: number; afterPaise: number } {
  const equity = getAccountByCode(db, businessId, "OPENING_BALANCE_EQUITY");
  const sqlite = sqliteOf(db);
  // Debit openings less credit openings of every other ledger.
  const others = Number(
    (
      sqlite
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN opening_balance_side = 'dr' THEN opening_balance_paise ELSE -opening_balance_paise END), 0) AS net
           FROM accounts WHERE business_id = ? AND id <> ?`
        )
        .get(businessId, equity.id) as { net: number }
    ).net
  );
  const before = (equity.openingBalanceSide === "dr" ? equity.openingBalancePaise : -equity.openingBalancePaise) || 0;
  const after = -others || 0;
  if (before === after) return { changed: false, beforePaise: before, afterPaise: after };
  db.update(accounts)
    .set({ openingBalancePaise: Math.abs(after), openingBalanceSide: after > 0 ? "dr" : "cr", updatedAt: new Date().toISOString() })
    .where(and(eq(accounts.id, equity.id), eq(accounts.businessId, businessId)))
    .run();
  return { changed: true, beforePaise: before, afterPaise: after };
}

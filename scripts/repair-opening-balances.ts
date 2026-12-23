/**
 * One-time repair for round 6 (A1): books where a ledger or bank account was given an opening
 * balance with nothing on the other side, so the trial balance showed a difference.
 *
 * It sets Opening Balance Equity to balance the openings of every company on this computer and
 * prints what it changed. Running it again changes nothing.
 *
 *   npm run repair-opening-balances
 */
import { createDatabase, sqliteOf } from "../src/db/index.ts";
import { syncOpeningBalanceEquity } from "../src/lib/accounting/opening.ts";
import { getTrialBalance } from "../src/lib/accounting/engine.ts";

const rupees = (paise: number) => `Rs ${(Math.abs(paise) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })} ${paise < 0 ? "Cr" : "Dr"}`;
const { sqlite, db } = createDatabase();
try {
  const businesses = sqliteOf(db).prepare("SELECT id, name FROM businesses").all() as Array<{ id: string; name: string }>;
  for (const b of businesses) {
    const before = getTrialBalance(db, { businessId: b.id }).differencePaise;
    const res = syncOpeningBalanceEquity(db, b.id);
    const after = getTrialBalance(db, { businessId: b.id }).differencePaise;
    console.log(
      res.changed
        ? `${b.name}: Opening Balance Equity changed from ${rupees(res.beforePaise)} to ${rupees(res.afterPaise)}. Trial balance difference was Rs ${(Math.abs(before) / 100).toFixed(2)}, now Rs ${(Math.abs(after) / 100).toFixed(2)}.`
        : `${b.name}: nothing to repair.`
    );
  }
} finally {
  sqlite.close();
}

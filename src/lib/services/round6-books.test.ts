import { describe, expect, it } from "vitest";
import { getAccountByCode, getTrialBalance } from "../accounting/engine.ts";
import { syncOpeningBalanceEquity } from "../accounting/opening.ts";
import { createBankAccount } from "./bank-import.ts";
import { createLedgerAccount, updateLedgerAccount } from "./masters.ts";
import { BIZ, assertAllInvariants, setupTempDb } from "./test-kit.ts";

const tb = (db: Parameters<typeof getTrialBalance>[0]) => getTrialBalance(db, { businessId: BIZ });

describe("Round 6 A1: an opening balance never unbalances the trial balance", () => {
  it("a bank account opened with ₹5,00,000 and Cash set to ₹25,000 leave the trial balance equal", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      expect(tb(db)).toMatchObject({ isBalanced: true, differencePaise: 0 });
      const bank = createBankAccount(db, BIZ, { bankName: "HDFC Bank", openingBalancePaise: 50_000_000 });
      expect(tb(db)).toMatchObject({ isBalanced: true, differencePaise: 0, totalDebitPaise: 50_000_000 });
      const cash = getAccountByCode(db, BIZ, "CASH");
      updateLedgerAccount(db, BIZ, cash.id, { openingBalancePaise: 2_500_000, openingBalanceSide: "dr" });
      expect(tb(db)).toMatchObject({ isBalanced: true, differencePaise: 0, totalDebitPaise: 52_500_000 });
      // The other side is Opening Balance Equity, and it follows a later change.
      const equity = () => sqlite.prepare("SELECT opening_balance_paise AS p, opening_balance_side AS s FROM accounts WHERE code = 'OPENING_BALANCE_EQUITY'").get();
      expect(equity()).toEqual({ p: 52_500_000, s: "cr" });
      updateLedgerAccount(db, BIZ, cash.id, { openingBalancePaise: 1_000_000 });
      expect(equity()).toEqual({ p: 51_000_000, s: "cr" });
      // A new ledger with an opening balance on the credit side (a loan brought forward).
      const loans = sqlite.prepare("SELECT id FROM account_groups WHERE code = 'LOANS_LIAB'").get() as { id: string };
      createLedgerAccount(db, BIZ, { name: "Old Bank Loan", groupId: loans.id, openingBalancePaise: 60_000_000, openingBalanceSide: "cr" });
      expect(equity()).toEqual({ p: 9_000_000, s: "dr" });
      expect(tb(db)).toMatchObject({ isBalanced: true, differencePaise: 0 });
      assertAllInvariants(db, sqlite);
      expect(bank.id).toBeTruthy();
    } finally {
      cleanup();
    }
  });

  it("the one-time repair balances books that were already wrong and says what it changed", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      // Books as the fault left them: openings set with nothing on the other side.
      sqlite.prepare("UPDATE accounts SET opening_balance_paise = 2500000, opening_balance_side = 'dr' WHERE code = 'CASH'").run();
      expect(tb(db).differencePaise).not.toBe(0);
      const res = syncOpeningBalanceEquity(db, BIZ);
      expect(res).toEqual({ changed: true, beforePaise: 0, afterPaise: -2_500_000 });
      expect(tb(db)).toMatchObject({ isBalanced: true, differencePaise: 0 });
      expect(syncOpeningBalanceEquity(db, BIZ).changed).toBe(false);
    } finally {
      cleanup();
    }
  });
});

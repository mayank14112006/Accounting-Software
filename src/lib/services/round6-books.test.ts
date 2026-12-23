import { describe, expect, it } from "vitest";
import { getAccountByCode, getTrialBalance } from "../accounting/engine.ts";
import { syncOpeningBalanceEquity } from "../accounting/opening.ts";
import { createBankAccount } from "./bank-import.ts";
import { createLedgerAccount, updateLedgerAccount } from "./masters.ts";
import { cancelVoucherWithSettlements, createItemVoucher, editPostedVoucher } from "./vouchers.ts";
import { BIZ, assertAllInvariants, makeGoods, makeParty, setupTempDb } from "./test-kit.ts";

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

const setPolicy = (sqlite: import("better-sqlite3").Database, policy: "block" | "warn" | "allow") => sqlite.prepare("UPDATE businesses SET negative_stock_policy = ? WHERE id = ?").run(policy, BIZ);
const stockOf = (sqlite: import("better-sqlite3").Database, itemId: string) => (sqlite.prepare("SELECT current_qty_milli AS q FROM items WHERE id = ?").get(itemId) as { q: number }).q / 1000;

describe("Round 6 A2: the server decides whether stock may go below zero", () => {
  const sell = (db: Parameters<typeof createItemVoucher>[0], partyId: string, itemId: string, qty: number, extra: Record<string, unknown> = {}) =>
    createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId, lines: [{ itemId, qtyMilli: qty * 1000, rateTenK: 1_000_000, gstRateBps: 0 }], ...extra }).voucher;
  const buy = (db: Parameters<typeof createItemVoucher>[0], partyId: string, itemId: string, qty: number, date = "2026-12-05") =>
    createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: date, partyId, partyBillNo: `B/${date}/${qty}`, lines: [{ itemId, qtyMilli: qty * 1000, rateTenK: 500_000, gstRateBps: 0 }] }).voucher;

  it("Block: 5 in stock, a sale of 50 is refused with the item's name and what is in stock; nothing is saved", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      setPolicy(sqlite, "block");
      const cust = makeParty(db, "Stock Customer", "customer");
      const item = makeGoods(db, "Blocked Item", 0, 5_000);
      const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;
      expect(() => sell(db, cust.id, item.id, 50)).toThrow(/Not enough stock of Blocked Item: 5 in stock, and this would leave it 45 short/);
      // "Yes, go negative" does not get past Block.
      expect(() => sell(db, cust.id, item.id, 50, { confirmNegativeStock: true })).toThrow(/blocked in Settings/);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n).toBe(before);
      expect(stockOf(sqlite, item.id)).toBe(5);
      // Twenty bills for one piece each, one after another as the database takes them: five are saved, fifteen refused.
      let saved = 0;
      for (let i = 0; i < 20; i++) {
        try {
          sell(db, cust.id, item.id, 1);
          saved += 1;
        } catch {
          // refused
        }
      }
      expect(saved).toBe(5);
      expect(stockOf(sqlite, item.id)).toBe(0);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("Warn: refused unless the save carries the user's yes. Allow: saved", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Warn Customer", "customer");
      const item = makeGoods(db, "Warned Item", 0, 5_000);
      setPolicy(sqlite, "warn");
      let code = "";
      try {
        sell(db, cust.id, item.id, 8);
      } catch (e) {
        code = (e as { code?: string }).code ?? "";
      }
      expect(code).toBe("NEGATIVE_STOCK_CONFIRM");
      expect(stockOf(sqlite, item.id)).toBe(5);
      sell(db, cust.id, item.id, 8, { confirmNegativeStock: true });
      expect(stockOf(sqlite, item.id)).toBe(-3);
      setPolicy(sqlite, "allow");
      sell(db, cust.id, item.id, 2);
      expect(stockOf(sqlite, item.id)).toBe(-5);
      // Stock that is already below zero can still be put right under Block.
      setPolicy(sqlite, "block");
      const sup = makeParty(db, "Warn Supplier", "supplier");
      buy(db, sup.id, item.id, 3, "2026-12-11");
      expect(stockOf(sqlite, item.id)).toBe(-2);
    } finally {
      cleanup();
    }
  });

  it("Block also covers a purchase cancelled after its goods were sold, a return of more than was bought, and a sale dated before the stock arrived", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      setPolicy(sqlite, "block");
      const cust = makeParty(db, "Edge Customer", "customer");
      const sup = makeParty(db, "Edge Supplier", "supplier");
      const item = makeGoods(db, "Edge Item", 0, 0);
      const purchase = buy(db, sup.id, item.id, 30, "2026-12-05");
      sell(db, cust.id, item.id, 27);
      // The goods are sold: the purchase cannot be cancelled or cut down.
      expect(() => cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: purchase.id, reason: "wrong bill" })).toThrow(/Not enough stock of Edge Item/);
      expect(() => editPostedVoucher(db, BIZ, purchase.id, { voucherDate: "2026-12-05", partyId: sup.id, partyBillNo: "B/x", lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 500_000, gstRateBps: 0 }] })).toThrow(/Not enough stock of Edge Item/);
      // A purchase return for more than is in stock.
      expect(() => createItemVoucher(db, { businessId: BIZ, voucherType: "debit_note", voucherDate: "2026-12-12", partyId: sup.id, lines: [{ itemId: item.id, qtyMilli: 5_000_000, rateTenK: 500_000, gstRateBps: 0 }] })).toThrow(/Not enough stock of Edge Item/);
      // A sale dated before the goods arrived: there is stock today, but there was none on that day.
      expect(() => createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-01", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 2_000, rateTenK: 1_000_000, gstRateBps: 0 }] })).toThrow(/Not enough stock of Edge Item/);
      expect(stockOf(sqlite, item.id)).toBe(3);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});


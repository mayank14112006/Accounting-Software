import { describe, expect, it } from "vitest";
import { getAccountByCode } from "../accounting/engine.ts";
import { updateLedgerAccount } from "./masters.ts";
import { createReceiptOrPayment } from "./vouchers.ts";
import { postManualJournal } from "./journals.ts";
import { getCashBelowZeroPolicy, setCashBelowZeroPolicy } from "./cash-guard.ts";
import { BIZ, assertAllInvariants, setupTempDb } from "./test-kit.ts";

const balanceOf = (sqlite: ReturnType<typeof setupTempDb>["sqlite"], accountId: string) => {
  const acc = sqlite.prepare("SELECT opening_balance_paise AS o, opening_balance_side AS s FROM accounts WHERE id = ?").get(accountId) as { o: number; s: string };
  const mv = sqlite.prepare("SELECT COALESCE(SUM(debit_paise - credit_paise), 0) AS n FROM journal_lines WHERE account_id = ?").get(accountId) as { n: number };
  return (acc.s === "cr" ? -acc.o : acc.o) + mv.n;
};

describe("Round 6 B2: Cash does not go below zero without a word", () => {
  it("₹50,00,000 paid from Cash holding ₹900 is asked about, blocked when the owner says so, and never applies to a bank", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      setCashBelowZeroPolicy(db, BIZ, "ask");
      const cash = getAccountByCode(db, BIZ, "CASH");
      const rent = getAccountByCode(db, BIZ, "RENT");
      updateLedgerAccount(db, BIZ, cash.id, { openingBalancePaise: 90_000, openingBalanceSide: "dr" });
      const pay = (extra: Record<string, unknown> = {}) =>
        createReceiptOrPayment(db, { businessId: BIZ, voucherType: "payment", voucherDate: "2026-12-22", cashBankAccountId: cash.id, counterAccountId: rent.id, amountPaise: 500_000_000, ...extra });

      // Ask: refused with the figures until the user says yes.
      let thrown: unknown;
      try { pay(); } catch (e) { thrown = e; }
      expect((thrown as { code?: string }).code).toBe("CASH_BELOW_ZERO_CONFIRM");
      expect((thrown as Error).message).toMatch(/Cash/);
      expect((thrown as Error).message).toMatch(/900\.00/);
      expect((thrown as Error).message).toMatch(/49,99,100\.00/);
      expect(balanceOf(sqlite, cash.id)).toBe(90_000);

      // A journal out of Cash is the same question.
      expect(() => postManualJournal(db, { businessId: BIZ, voucherType: "journal", voucherDate: "2026-12-22", lines: [{ accountId: rent.id, debitPaise: 100_000, creditPaise: 0 }, { accountId: cash.id, debitPaise: 0, creditPaise: 100_000 }] })).toThrow(/Cash/);

      // An amount Cash can bear is saved with no question.
      pay({ amountPaise: 40_000 });
      expect(balanceOf(sqlite, cash.id)).toBe(50_000);

      // Block: refused even with a yes.
      setCashBelowZeroPolicy(db, BIZ, "block");
      expect(getCashBelowZeroPolicy(db, BIZ)).toBe("block");
      expect(() => pay({ confirmCashBelowZero: true })).toThrow(/blocked in Settings/);
      expect(balanceOf(sqlite, cash.id)).toBe(50_000);

      // Ask, with the user's yes: saved.
      setCashBelowZeroPolicy(db, BIZ, "ask");
      pay({ confirmCashBelowZero: true });
      expect(balanceOf(sqlite, cash.id)).toBe(50_000 - 500_000_000);

      // A payment dated before the cash came in is caught on its own date.
      const { db: db2, sqlite: s2, cleanup: c2 } = setupTempDb();
      try {
        setCashBelowZeroPolicy(db2, BIZ, "ask");
        const cash2 = getAccountByCode(db2, BIZ, "CASH");
        const rent2 = getAccountByCode(db2, BIZ, "RENT");
        const sales2 = s2.prepare("SELECT a.id FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE g.code = 'SALES' LIMIT 1").get() as { id: string };
        createReceiptOrPayment(db2, { businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-20", cashBankAccountId: cash2.id, counterAccountId: sales2.id, amountPaise: 1_000_000 });
        expect(() => createReceiptOrPayment(db2, { businessId: BIZ, voucherType: "payment", voucherDate: "2026-12-10", cashBankAccountId: cash2.id, counterAccountId: rent2.id, amountPaise: 500_000 })).toThrow(/10\/12\/2026/);
        assertAllInvariants(db2, s2);
      } finally {
        c2();
      }

      // A bank account may be overdrawn: no question.
      const bankGroup = sqlite.prepare("SELECT id FROM account_groups WHERE code = 'BANK_ACCOUNTS'").get() as { id: string };
      const bank = sqlite.prepare("SELECT id FROM accounts WHERE group_id = ? LIMIT 1").get(bankGroup.id) as { id: string } | undefined;
      if (bank) pay({ cashBankAccountId: bank.id, amountPaise: 700_000 });
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 B11: a business with no GSTIN does not charge GST", () => {
  it("a sale by a business with no GSTIN carries no tax and is not called a tax invoice; with a GSTIN it is taxed as before", async () => {
    const { createItemVoucher } = await import("./vouchers.ts");
    const { makeGoods, makeParty } = await import("./test-kit.ts");
    const { chargesNoGstOnSales, usualSalesTitle } = await import("../print/roles.ts");
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const gstin = (sqlite.prepare("SELECT gstin FROM businesses WHERE id = ?").get(BIZ) as { gstin: string }).gstin;
      sqlite.prepare("UPDATE businesses SET gstin = NULL WHERE id = ?").run(BIZ);
      const cust = makeParty(db, "Plain Customer", "customer");
      const soap = makeGoods(db, "Plain Soap", 1800, 100_000);
      const sell = () => createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-22", partyId: cust.id, lines: [{ itemId: soap.id, qtyMilli: 2_000, rateTenK: 500_000, gstRateBps: 1800 }] }).voucher;
      const plain = sell();
      expect(plain.grandTotalPaise).toBe(10_000);
      expect(plain.cgstTotalPaise + plain.sgstTotalPaise + plain.igstTotalPaise).toBe(0);
      expect(chargesNoGstOnSales({ gstin: null, gstRegistrationType: "regular" })).toBe(true);
      expect(usualSalesTitle({ gstin: null, gstRegistrationType: "regular" })).toBe("Invoice");
      expect(usualSalesTitle({ gstin: null, gstRegistrationType: "composition" })).toBe("Bill of Supply");
      expect(usualSalesTitle({ gstin, gstRegistrationType: "regular" })).toBe("Tax Invoice");

      sqlite.prepare("UPDATE businesses SET gstin = ? WHERE id = ?").run(gstin, BIZ);
      const taxed = sell();
      expect(taxed.grandTotalPaise).toBe(11_800);
      expect(taxed.cgstTotalPaise).toBe(900);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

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

describe("Round 6 B7: what a billing clerk can do", () => {
  it("limits set for a role refuse an old date, a price under cost or far under the item's price, and too large a discount; the owner is never limited", async () => {
    const { roleLimitRefusal, saveRoleLimits, getRoleLimits } = await import("./role-limits.ts");
    const { makeGoods } = await import("./test-kit.ts");
    const { OWNER_ACTOR } = await import("../permissions.ts");
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const soap = makeGoods(db, "Limit Soap", 1800, 100_000);
      sqlite.prepare("UPDATE items SET sale_rate_ten_k = 1000000, purchase_rate_ten_k = 600000, avg_cost_ten_k = 600000, is_tax_inclusive_sale = 0 WHERE id = ?").run(soap.id);
      const clerk = { userId: "u1", name: "Clerk", role: "billing" as const, permissions: ["sales" as const] };
      const bill = (over: Record<string, unknown> = {}, line: Record<string, unknown> = {}) => ({
        voucherType: "sales", voucherDate: "2026-12-22", lines: [{ itemId: soap.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800, ...line }], ...over,
      });
      const today = "2026-12-22";
      // Nothing is limited until the owner sets a limit.
      expect(getRoleLimits(db, BIZ).billing).toEqual({ earliestDaysBack: null, minPrice: "none", underPricePct: 0, maxDiscountPct: null });
      expect(roleLimitRefusal(db, BIZ, clerk, bill({ voucherDate: "2026-11-01" }, { rateTenK: 100 }), today)).toBeNull();

      saveRoleLimits(db, BIZ, { billing: { earliestDaysBack: 0, minPrice: "cost", underPricePct: 0, maxDiscountPct: 10 } });
      expect(roleLimitRefusal(db, BIZ, clerk, bill(), today)).toBeNull();
      expect(roleLimitRefusal(db, BIZ, clerk, bill({ voucherDate: "2026-12-01" }), today)).toMatch(/dated today/);
      // ₹0.01 a piece is under the cost of ₹60.00.
      expect(roleLimitRefusal(db, BIZ, clerk, bill({}, { rateTenK: 100 }), today)).toMatch(/Limit Soap.*below what it cost/);
      // ₹100 less a discount of ₹15 is 15% off: over the 10% allowed.
      expect(roleLimitRefusal(db, BIZ, clerk, bill({}, { discountPaise: 1_500 }), today)).toMatch(/discount of 15%.*10%/);
      expect(roleLimitRefusal(db, BIZ, clerk, bill({}, { discountPaise: 1_000 }), today)).toBeNull();
      // A purchase bill is not a sale: price and discount limits do not apply, the date limit does.
      expect(roleLimitRefusal(db, BIZ, clerk, bill({ voucherType: "purchase" }, { rateTenK: 100 }), today)).toBeNull();

      saveRoleLimits(db, BIZ, { billing: { earliestDaysBack: 3, minPrice: "under_price", underPricePct: 20, maxDiscountPct: null } });
      expect(roleLimitRefusal(db, BIZ, clerk, bill({ voucherDate: "2026-12-19" }), today)).toBeNull();
      expect(roleLimitRefusal(db, BIZ, clerk, bill({ voucherDate: "2026-12-18" }), today)).toMatch(/3 days back/);
      expect(roleLimitRefusal(db, BIZ, clerk, bill({}, { rateTenK: 800_000 }), today)).toBeNull();
      expect(roleLimitRefusal(db, BIZ, clerk, bill({}, { rateTenK: 790_000 }), today)).toMatch(/more than 20% under its price of ₹100\.00/);
      // The same price reached through a discount is the same thing.
      expect(roleLimitRefusal(db, BIZ, clerk, bill({}, { discountPaise: 2_100 }), today)).toMatch(/more than 20% under/);

      expect(roleLimitRefusal(db, BIZ, OWNER_ACTOR, bill({ voucherDate: "2026-01-01" }, { rateTenK: 100 }), today)).toBeNull();
      expect(() => saveRoleLimits(db, BIZ, { billing: { earliestDaysBack: -1, minPrice: "none", underPricePct: 0, maxDiscountPct: 500 } })).toThrow();
    } finally {
      cleanup();
    }
  });

  it("with the credit limit set to Block a bill over the limit is refused, an approver can let it through, and Warn saves as before", async () => {
    const { createItemVoucher } = await import("./vouchers.ts");
    const { setCreditLimitPolicy } = await import("./role-limits.ts");
    const { makeGoods, makeParty } = await import("./test-kit.ts");
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Limited Customer", "customer");
      sqlite.prepare("UPDATE parties SET credit_limit_paise = 1000000 WHERE id = ?").run(cust.id);
      const soap = makeGoods(db, "Credit Soap", 1800, 1_000_000);
      const sell = (qty: number, extra: Record<string, unknown> = {}) =>
        createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-22", partyId: cust.id, lines: [{ itemId: soap.id, qtyMilli: qty, rateTenK: 1_000_000, gstRateBps: 1800 }], ...extra });
      // Warn (as before): ₹11,800 against a limit of ₹10,000 is saved with a warning.
      expect(sell(100_000).warnings.some((w) => w.code === "CREDIT_LIMIT")).toBe(true);
      setCreditLimitPolicy(db, BIZ, "block");
      let thrown: unknown;
      try { sell(10_000); } catch (e) { thrown = e; }
      expect((thrown as { code?: string }).code).toBe("CREDIT_LIMIT_BLOCK");
      expect((thrown as Error).message).toMatch(/Limited Customer.*credit limit of ₹10,000\.00/);
      const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;
      sell(10_000, { allowOverCreditLimit: true });
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n).toBe(before + 1);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 B8: a backup protected with a password", () => {
  it("cannot be read without the password, opens with it, and a wrong password or a damaged file is refused in plain words", async () => {
    const { protectBackup, isProtectedBackup, openProtectedBackup } = await import("../backup/protect.ts");
    const { createZipBuffer, readZipBuffer } = await import("../backup/zip.ts");
    const zip = createZipBuffer([{ name: "app.db", data: Buffer.from("SQLite format 3\u0000 the books of Asha Stores") }]);
    expect(isProtectedBackup(zip)).toBe(false);
    const locked = protectBackup(zip, "rice-and-dal-2026");
    expect(isProtectedBackup(locked)).toBe(true);
    expect(locked.includes(Buffer.from("Asha Stores"))).toBe(false);
    expect(locked.includes(Buffer.from("app.db"))).toBe(false);
    const opened = openProtectedBackup(locked, "rice-and-dal-2026");
    expect(opened.equals(zip)).toBe(true);
    expect(readZipBuffer(opened)[0]!.name).toBe("app.db");
    expect(() => openProtectedBackup(locked, "wrong-password")).toThrow(/password is not right/);
    expect(() => openProtectedBackup(locked, "")).toThrow(/protected with a password/);
    const damaged = Buffer.from(locked);
    damaged[damaged.length - 5] = damaged[damaged.length - 5]! ^ 0xff;
    expect(() => openProtectedBackup(damaged, "rice-and-dal-2026")).toThrow(/password is not right, or the file is damaged/);
    expect(() => protectBackup(zip, "short")).toThrow(/at least 8/);
    // Two backups with the same password do not look alike.
    expect(protectBackup(zip, "rice-and-dal-2026").equals(locked)).toBe(false);
  });

  it("a backup holding a file with an unsafe name is refused in plain words", async () => {
    const { readZipBuffer } = await import("../backup/zip.ts");
    const { createZipBuffer } = await import("../backup/zip.ts");
    const zip = createZipBuffer([{ name: "uploads/safe.txt", data: Buffer.from("x") }]);
    // Rename the entry inside the archive to climb out of the folder (same length, so the archive stays well formed).
    const bad = Buffer.from(zip.toString("latin1").split("uploads/safe.txt").join("../../../evil.tx"), "latin1");
    let thrown: unknown;
    try { readZipBuffer(bad); } catch (e) { thrown = e; }
    expect((thrown as { code?: string }).code).toBe("VALIDATION_ERROR");
    expect((thrown as Error).message).toMatch(/not a backup made by this app/);
  });
});

describe("Round 6 B12: quotations and orders that make no sense", () => {
  it("a quotation cannot be valid until a date before its own, and an order goes to the right kind of party", async () => {
    const { createTradeDoc } = await import("./trade-docs.ts");
    const { makeGoods, makeParty } = await import("./test-kit.ts");
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Order Customer", "customer");
      const sup = makeParty(db, "Order Supplier", "supplier");
      const item = makeGoods(db, "Order Tile", 1800, 100_000);
      const lines = [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 450_000, gstRateBps: 1800 }];
      expect(() => createTradeDoc(db, BIZ, { docType: "quotation", docDate: "2026-12-10", partyId: cust.id, validUntil: "2026-12-01", lines })).toThrow(/valid until 01\/12\/2026.*before.*10\/12\/2026/i);
      expect(() => createTradeDoc(db, BIZ, { docType: "purchase_order", docDate: "2026-12-10", partyId: cust.id, lines })).toThrow(/Order Customer is a customer.*purchase order.*supplier/i);
      expect(() => createTradeDoc(db, BIZ, { docType: "quotation", docDate: "2026-12-10", partyId: sup.id, lines })).toThrow(/Order Supplier is a supplier.*quotation.*customer/i);
      // The right ones are saved; a party that is both takes either.
      expect(createTradeDoc(db, BIZ, { docType: "quotation", docDate: "2026-12-10", partyId: cust.id, validUntil: "2026-12-10", lines }).docNumber).toBe("QTN/0001");
      expect(createTradeDoc(db, BIZ, { docType: "purchase_order", docDate: "2026-12-10", partyId: sup.id, lines }).docNumber).toBe("PO/0001");
      sqlite.prepare("UPDATE parties SET type = 'both' WHERE id = ?").run(cust.id);
      expect(createTradeDoc(db, BIZ, { docType: "purchase_order", docDate: "2026-12-10", partyId: cust.id, lines }).docNumber).toBe("PO/0002");
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 B12: a statement file that is not plain CSV", () => {
  it("a statement saved from Excel as Unicode text is read; a photo renamed .csv is refused in plain words", async () => {
    const { readSpreadsheetGrid } = await import("../bank/parser.ts");
    const text = "Date\tNarration\tDebit\tCredit\tBalance\r\n01/12/2026\tUPI/RAMESH KUMAR/pay\t\t1500.00\t11500.00\r\n02/12/2026\tATM WDL\t2000.00\t\t9500.00\r\n";
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    const grid = await readSpreadsheetGrid(utf16, "statement.csv");
    expect(grid).toHaveLength(3);
    expect(grid[0]).toEqual(["Date", "Narration", "Debit", "Credit", "Balance"]);
    expect(grid[1]![1]).toBe("UPI/RAMESH KUMAR/pay");
    // The same without the marker at the front, and in the other byte order.
    expect((await readSpreadsheetGrid(Buffer.from(text, "utf16le"), "statement.txt"))[2]![1]).toBe("ATM WDL");
    const be = Buffer.from(text, "utf16le").swap16();
    expect((await readSpreadsheetGrid(Buffer.concat([Buffer.from([0xfe, 0xff]), be]), "statement.csv"))[1]![3]).toBe("1500.00");

    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from("JFIF"), Buffer.alloc(400, 7)]);
    await expect(readSpreadsheetGrid(jpeg, "statement.csv")).rejects.toThrow(/is a picture, not a statement/);
    const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
    await expect(readSpreadsheetGrid(pdf, "statement.csv")).rejects.toThrow(/is a PDF/);
    const junk = Buffer.alloc(600, 0);
    await expect(readSpreadsheetGrid(junk, "statement.csv")).rejects.toThrow(/could not be read as a statement/);
    // An ordinary CSV is read as before.
    expect(await readSpreadsheetGrid(Buffer.from("Date,Narration,Amount\n01/12/2026,\"Rent, shop\",5000\n"), "a.csv")).toEqual([["Date", "Narration", "Amount"], ["01/12/2026", "Rent, shop", "5000"]]);
  });
});

describe("Round 6 B12: an answer that cannot apply says so", () => {
  it("answering money that came in with an expense, or with staff, is refused in plain words and nothing is changed", async () => {
    const { answerPayeeGroup, getBatchPayeeGroups } = await import("./payees.ts");
    const { getAboutBusiness } = await import("./about-business.ts");
    const { makeBankBatch } = await import("./test-kit.ts");
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      const id = batch.addRow({ txnDate: "2026-12-05", narration: "UPI/CR/402198765432/RAMESH KUMAR/SBIN/ramesh.kumar@oksbi", creditPaise: 250_000, debitPaise: 0, confirmed: false });
      const card = getBatchPayeeGroups(kit.db, BIZ, batch.batchId).groups.find((g) => g.payeeName.toLowerCase().includes("ramesh"))!;
      const before = kit.sqlite.prepare("SELECT review_status AS s, suggested_account_id AS a, raw_json AS j FROM bank_rows WHERE id = ?").get(id);
      expect(() => answerPayeeGroup(kit.db, BIZ, batch.batchId, card.key, { kind: "category", categoryKey: "rent" })).toThrow(/Rent.*money going out.*this money came in/);
      expect(() => answerPayeeGroup(kit.db, BIZ, batch.batchId, card.key, { kind: "staff", name: "Ramesh Kumar" })).toThrow(/money going out.*this money came in/);
      expect(kit.sqlite.prepare("SELECT review_status AS s, suggested_account_id AS a, raw_json AS j FROM bank_rows WHERE id = ?").get(id)).toEqual(before);
      // Nothing half done: the name was not added to the staff list either.
      expect(getAboutBusiness(kit.db, BIZ).staffNames).not.toContain("Ramesh Kumar");
      // The right kind of answer still works.
      expect(answerPayeeGroup(kit.db, BIZ, batch.batchId, card.key, { kind: "category", categoryKey: "walk_in_sales" }).appliedLines).toBe(1);
    } finally {
      kit.cleanup();
    }
  });
});

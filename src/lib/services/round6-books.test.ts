import { describe, expect, it } from "vitest";
import { getAccountByCode, getTrialBalance } from "../accounting/engine.ts";
import { syncOpeningBalanceEquity } from "../accounting/opening.ts";
import { createBankAccount } from "./bank-import.ts";
import { createLedgerAccount, updateLedgerAccount } from "./masters.ts";
import { cancelVoucherWithSettlements, createItemVoucher, editPostedVoucher, listOpenBillsForParty } from "./vouchers.ts";
import { postManualJournal } from "./journals.ts";
import { saveFeatureSwitches } from "./customisation.ts";
import { createGodown } from "./stock-depth.ts";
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
      // (3 are in stock; 30 were bought from this supplier, so a return of 10 passes the bill check and is stopped by the stock check.)
      expect(() => createItemVoucher(db, { businessId: BIZ, voucherType: "debit_note", voucherDate: "2026-12-12", partyId: sup.id, narration: "supplier takes them back", lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 500_000, gstRateBps: 0 }] })).toThrow(/Not enough stock of Edge Item/);
      // A sale dated before the goods arrived: there is stock today, but there was none on that day.
      expect(() => createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-01", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 2_000, rateTenK: 1_000_000, gstRateBps: 0 }] })).toThrow(/Not enough stock of Edge Item/);
      expect(stockOf(sqlite, item.id)).toBe(3);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 A3: a return is tied to what was sold or bought", () => {
  it("a credit note cannot return more than the bill holds, the same goods twice, or goods on another customer's bill", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const a = makeParty(db, "Return Customer A", "customer");
      const b = makeParty(db, "Return Customer B", "customer");
      const item = makeGoods(db, "Returned Item", 1800, 1_000_000);
      const other = makeGoods(db, "Unsold Item", 1800, 1_000_000);
      const bill = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: a.id, lines: [{ itemId: item.id, qtyMilli: 50_000, rateTenK: 900_000, gstRateBps: 1800 }] }).voucher;
      const ret = (partyId: string, qty: number, itemId = item.id, extra: Record<string, unknown> = {}) =>
        createItemVoucher(db, { businessId: BIZ, voucherType: "credit_note", voucherDate: "2026-12-12", partyId, referenceVoucherId: bill.id, lines: [{ itemId, qtyMilli: qty * 1000, rateTenK: 900_000, gstRateBps: 1800 }], ...extra }).voucher;
      // The measured fault: 500 returned against a bill of 50.
      expect(() => ret(a.id, 500)).toThrow(/has 50 of Returned Item, so 500 cannot be returned against it/);
      expect(() => ret(b.id, 5)).toThrow(/belongs to a different party/);
      expect(() => ret(a.id, 1, other.id)).toThrow(/Unsold Item is not on bill/);
      const first = ret(a.id, 30);
      expect(() => ret(a.id, 30)).toThrow(/Only 20 of Returned Item can still be returned against bill .*: it had 50 and 30 were returned earlier/);
      ret(a.id, 20);
      expect(() => ret(a.id, 1)).toThrow(/Only 0 of Returned Item can still be returned/);
      // Editing a return counts the others, not itself.
      expect(() => editPostedVoucher(db, BIZ, first.id, { voucherDate: "2026-12-12", partyId: a.id, referenceVoucherId: bill.id, lines: [{ itemId: item.id, qtyMilli: 31_000, rateTenK: 900_000, gstRateBps: 1800 }] })).toThrow(/Only 30 of Returned Item can still be returned/);
      editPostedVoucher(db, BIZ, first.id, { voucherDate: "2026-12-12", partyId: a.id, referenceVoucherId: bill.id, lines: [{ itemId: item.id, qtyMilli: 25_000, rateTenK: 900_000, gstRateBps: 1800 }] });
      // A cancelled return frees its quantity again.
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: first.id, reason: "entered twice", confirmNegativeStock: true });
      ret(a.id, 30);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("a return with no bill named needs a reason and cannot exceed what that party bought or sold", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const sup = makeParty(db, "Return Supplier", "supplier");
      const cust = makeParty(db, "Loose Return Customer", "customer");
      const item = makeGoods(db, "Loose Item", 0, 0);
      createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: "2026-12-05", partyId: sup.id, partyBillNo: "P/1", lines: [{ itemId: item.id, qtyMilli: 1_000_000, rateTenK: 500_000, gstRateBps: 0 }] });
      const debit = (qty: number, narration?: string) =>
        createItemVoucher(db, { businessId: BIZ, voucherType: "debit_note", voucherDate: "2026-12-12", partyId: sup.id, narration, lines: [{ itemId: item.id, qtyMilli: qty * 1000, rateTenK: 500_000, gstRateBps: 0 }] }).voucher;
      expect(() => debit(10)).toThrow(/does not name a bill.*write the reason/);
      // The measured fault: 5,000 returned when 1,000 were bought.
      expect(() => debit(5000, "damaged in transit")).toThrow(/Only 1000 of Loose Item have been bought from this party and not yet returned, so 5000 cannot be returned/);
      debit(400, "damaged in transit");
      expect(() => debit(700, "more damage")).toThrow(/Only 600 of Loose Item/);
      // Never sold to this customer at all.
      expect(() => createItemVoucher(db, { businessId: BIZ, voucherType: "credit_note", voucherDate: "2026-12-12", partyId: cust.id, narration: "customer says so", lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 900_000, gstRateBps: 0 }] })).toThrow(/Loose Item was never sold to this party/);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 A4: journals and contras cannot break the stock ledger or a party's account", () => {
  const acc = (db: Parameters<typeof getAccountByCode>[0], code: string) => getAccountByCode(db, BIZ, code).id;
  const journal = (db: Parameters<typeof postManualJournal>[0], voucherType: "journal" | "contra", lines: Parameters<typeof postManualJournal>[1]["lines"]) =>
    postManualJournal(db, { businessId: BIZ, voucherType, voucherDate: "2026-12-10", narration: "test", lines });

  it("a journal into Stock-in-Hand or Cost of Goods Sold is refused; a contra needs two different cash or bank accounts", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;
      expect(() => journal(db, "journal", [{ accountId: acc(db, "STOCK"), debitPaise: 5_000_000, creditPaise: 0 }, { accountId: acc(db, "OWNERS_CAPITAL"), debitPaise: 0, creditPaise: 5_000_000 }])).toThrow(/Stock-in-Hand.*changes only when goods are bought, sold, returned or adjusted/);
      expect(() => journal(db, "journal", [{ accountId: acc(db, "COGS"), debitPaise: 100, creditPaise: 0 }, { accountId: acc(db, "CASH"), debitPaise: 0, creditPaise: 100 }])).toThrow(/Cost of Goods Sold.*cannot be used in a journal/);
      expect(() => journal(db, "contra", [{ accountId: acc(db, "RENT"), debitPaise: 100, creditPaise: 0 }, { accountId: acc(db, "SALES_TAXABLE"), debitPaise: 0, creditPaise: 100 }])).toThrow(/A contra moves money between cash and bank accounts/);
      expect(() => journal(db, "contra", [{ accountId: acc(db, "CASH"), debitPaise: 100, creditPaise: 0 }, { accountId: acc(db, "CASH"), debitPaise: 0, creditPaise: 100 }])).toThrow(/two different cash or bank accounts/);
      expect(() => journal(db, "journal", [{ accountId: "acc_made_up", debitPaise: 100, creditPaise: 0 }, { accountId: acc(db, "CASH"), debitPaise: 0, creditPaise: 100 }])).toThrow(/Line 1: choose a ledger from the list/);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n).toBe(before);
      // A proper contra and a proper journal still work.
      const bank = createBankAccount(db, BIZ, { bankName: "Contra Bank" });
      journal(db, "journal", [{ accountId: acc(db, "CASH"), debitPaise: 20_000, creditPaise: 0 }, { accountId: acc(db, "OWNERS_CAPITAL"), debitPaise: 0, creditPaise: 20_000 }]);
      journal(db, "contra", [{ accountId: bank.accountId, debitPaise: 20_000, creditPaise: 0 }, { accountId: acc(db, "CASH"), debitPaise: 0, creditPaise: 20_000 }]);
      journal(db, "journal", [{ accountId: acc(db, "RENT"), debitPaise: 500_000, creditPaise: 0 }, { accountId: acc(db, "OWNERS_CAPITAL"), debitPaise: 0, creditPaise: 500_000 }]);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("a journal line on a party's account always carries the party and what it is against, so the account still equals its bills", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Journal Customer", "customer");
      const custAcc = (sqlite.prepare("SELECT account_id AS a FROM parties WHERE id = ?").get(cust.id) as { a: string }).a;
      const item = makeGoods(db, "Journal Item", 0, 100_000);
      const bill = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-05", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 1_000_000, gstRateBps: 0 }] }).voucher;
      // The measured fault: no party named on the line. The party is now taken from the ledger itself and the amount kept on account.
      const j1 = journal(db, "journal", [{ accountId: custAcc, debitPaise: 30_000, creditPaise: 0 }, { accountId: acc(db, "INTEREST_RECEIVED"), debitPaise: 0, creditPaise: 30_000 }]);
      expect(sqlite.prepare("SELECT party_id AS p FROM journal_lines WHERE voucher_id = ? AND account_id = ?").get(j1.id, custAcc)).toEqual({ p: cust.id });
      assertAllInvariants(db, sqlite);
      // A wrong party on the line is refused.
      const other = makeParty(db, "Other Customer", "customer");
      expect(() => journal(db, "journal", [{ accountId: custAcc, partyId: other.id, debitPaise: 100, creditPaise: 0 }, { accountId: acc(db, "INTEREST_RECEIVED"), debitPaise: 0, creditPaise: 100 }])).toThrow(/does not match the ledger/);
      // Written off against the customer's own bill: the bill is reduced.
      const ref = sqlite.prepare("SELECT id FROM bill_references WHERE voucher_id = ?").get(bill.id) as { id: string };
      const j2 = journal(db, "journal", [{ accountId: acc(db, "DISCOUNT_ALLOWED"), debitPaise: 20_000, creditPaise: 0 }, { accountId: custAcc, debitPaise: 0, creditPaise: 20_000, billChoice: { kind: "against_ref", billReferenceId: ref.id } }]);
      expect(listOpenBillsForParty(db, BIZ, cust.id).find((b) => b.id === ref.id)!.pendingAmountPaise).toBe(bill.grandTotalPaise - 20_000);
      // Not more than the bill has left, and not the wrong way round.
      expect(() => journal(db, "journal", [{ accountId: acc(db, "DISCOUNT_ALLOWED"), debitPaise: 99_000_000, creditPaise: 0 }, { accountId: custAcc, debitPaise: 0, creditPaise: 99_000_000, billChoice: { kind: "against_ref", billReferenceId: ref.id } }])).toThrow(/left to settle/);
      // A new amount due from the customer, as its own reference.
      journal(db, "journal", [{ accountId: custAcc, debitPaise: 45_000, creditPaise: 0, billChoice: { kind: "new_ref", refNumber: "DN-INT-1" } }, { accountId: acc(db, "INTEREST_RECEIVED"), debitPaise: 0, creditPaise: 45_000 }]);
      expect(listOpenBillsForParty(db, BIZ, cust.id).some((b) => b.refNumber === "DN-INT-1" && b.pendingAmountPaise === 45_000)).toBe(true);
      assertAllInvariants(db, sqlite);
      // Cancelling such a journal puts the bill back.
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: j2.id, reason: "entered by mistake" });
      expect(listOpenBillsForParty(db, BIZ, cust.id).find((b) => b.id === ref.id)!.pendingAmountPaise).toBe(bill.grandTotalPaise);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 A5: batches, expiry, godowns and serial numbers are real", () => {
  it("a serial number is in stock once and leaves once; a batch and a godown must exist and hold the quantity; dates are real dates", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { batches: true, godowns: true });
      setPolicy(sqlite, "block");
      const sup = makeParty(db, "Depth Supplier", "supplier");
      const cust = makeParty(db, "Depth Customer", "customer");
      const phone = makeGoods(db, "Phone X", 0, 0);
      const syrup = makeGoods(db, "Cough Syrup", 0, 0);
      let n = 0;
      const post = (voucherType: "purchase" | "sales" | "credit_note", itemId: string, qty: number, extras: Record<string, unknown>, more: Record<string, unknown> = {}) =>
        createItemVoucher(db, { businessId: BIZ, voucherType, voucherDate: "2026-12-10", partyId: voucherType === "purchase" ? sup.id : cust.id, partyBillNo: voucherType === "purchase" ? `D/${++n}` : null, narration: "test", lines: [{ itemId, qtyMilli: qty * 1000, rateTenK: 1_000_000, gstRateBps: 0, extras }], ...more } as never).voucher;

      // ---- Serial numbers
      expect(() => post("purchase", phone.id, 3, { serialNo: "SN1" })).toThrow(/has 1 serial number but a quantity of 3.*must be 1/);
      post("purchase", phone.id, 2, { serialNo: "SN1, SN2" });
      expect(() => post("purchase", phone.id, 1, { serialNo: "sn1" })).toThrow(/serial number sn1 of Phone X is already in stock. The same serial number cannot be bought twice/);
      expect(() => post("sales", phone.id, 1, { serialNo: "SN9" })).toThrow(/serial number SN9 of Phone X was never bought/);
      post("sales", phone.id, 1, { serialNo: "SN1" });
      expect(() => post("sales", phone.id, 1, { serialNo: "SN1" })).toThrow(/serial number SN1 of Phone X has already gone out/);
      expect(() => post("credit_note", phone.id, 1, { serialNo: "SN2" })).toThrow(/SN2 of Phone X is in stock, not with a customer/);
      post("credit_note", phone.id, 1, { serialNo: "SN1" });
      post("sales", phone.id, 1, { serialNo: "SN1" });

      // ---- Dates
      expect(() => post("purchase", syrup.id, 10, { batchNo: "B1", expiryDate: "31/12/2028" })).toThrow(/expiry date "31\/12\/2028" is not a date/);
      expect(() => post("purchase", syrup.id, 10, { batchNo: "B1", mfgDate: "2027-01-01", expiryDate: "2026-12-31" })).toThrow(/expiry date \(31\/12\/2026\) must be after the manufacturing date \(01\/01\/2027\)/);
      let code = "";
      try {
        post("purchase", syrup.id, 10, { batchNo: "OLD", expiryDate: "2026-06-01" });
      } catch (e) {
        code = (e as { code?: string }).code ?? "";
      }
      expect(code).toBe("EXPIRED_BATCH_CONFIRM");
      post("purchase", syrup.id, 100, { batchNo: "B1", mfgDate: "2026-11-01", expiryDate: "2028-10-31" });

      // ---- Batch and godown
      expect(() => post("sales", syrup.id, 5, { batchNo: "NOPE" })).toThrow(/batch NOPE of Cough Syrup was never bought/);
      expect(() => post("sales", syrup.id, 500, { batchNo: "B1" })).toThrow(/Not enough of Cough Syrup in batch B1 in the Main godown: 100 there, 500 on this bill/);
      expect(() => post("sales", syrup.id, 5, { batchNo: "B1", godown: "Moon Base" })).toThrow(/there is no godown named "Moon Base"/);
      createGodown(db, BIZ, "Shop Floor");
      expect(() => post("sales", syrup.id, 5, { batchNo: "B1", godown: "Shop Floor" })).toThrow(/Not enough of Cough Syrup in batch B1 in the Shop Floor godown: 0 there, 5 on this bill/);
      post("sales", syrup.id, 60, { batchNo: "B1" });
      expect(() => post("sales", syrup.id, 60, { batchNo: "B1" })).toThrow(/in batch B1 in the Main godown: 40 there, 60 on this bill/);
      post("sales", syrup.id, 40, { batchNo: "B1" });
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});


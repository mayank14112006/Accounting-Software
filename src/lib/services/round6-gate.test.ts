import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDatabase, setUpNewDataFile } from "@/db/index.ts";
import { getAccountByCode, getTrialBalance } from "../accounting/engine.ts";
import { AccountingError } from "../accounting/errors.ts";
import { createBankAccount } from "./bank-import.ts";
import { postCounterSale } from "./counter.ts";
import { recordStockAdjustment } from "./items.ts";
import { postManualJournal } from "./journals.ts";
import { updateLedgerAccount } from "./masters.ts";
import { cancelVoucherWithSettlements, createItemVoucher, createReceiptOrPayment, editPostedVoucher } from "./vouchers.ts";
import { BIZ, assertAllInvariants, makeGoods, makeParty, makeRandom, setupTempDb } from "./test-kit.ts";

/**
 * Round 6 Part C. The gate that guards the five invariants also tries the things a restless owner
 * tries, and each must be refused in plain words or leave the books balanced:
 * opening balances on ledgers and bank accounts; sales, returns, cancels and counter bills beyond
 * stock under each stock policy; returns beyond the bill; journals and contras into stock, cost of
 * goods and party accounts; the last unit sold many times at once; and nonsense input.
 */
const isPlainRefusal = (err: unknown) => err instanceof AccountingError || (err instanceof Error && err.name === "ZodError");

describe("Round 6 gate", () => {
  for (const policy of ["block", "warn", "allow"] as const) {
    it(`600 hostile operations under the "${policy}" stock policy keep every invariant`, () => {
      const { db, sqlite, cleanup } = setupTempDb();
      try {
        sqlite.prepare("UPDATE businesses SET negative_stock_policy = ? WHERE id = ?").run(policy, BIZ);
        const { rnd, pick } = makeRandom(policy === "block" ? 6101 : policy === "warn" ? 6202 : 6303);
        const customers = ["A", "B", "C"].map((n) => makeParty(db, `Hostile Cust ${n}`, "customer"));
        const suppliers = ["A", "B"].map((n) => makeParty(db, `Hostile Sup ${n}`, "supplier"));
        const goods = [makeGoods(db, "Hostile Item 1", 1800, 20_000), makeGoods(db, "Hostile Item 2", 500, 5_000)];
        const cash = getAccountByCode(db, BIZ, "CASH").id;
        const stock = getAccountByCode(db, BIZ, "STOCK").id;
        const cogs = getAccountByCode(db, BIZ, "COGS").id;
        const rent = getAccountByCode(db, BIZ, "RENT").id;
        const partyAccount = (id: string) => (sqlite.prepare("SELECT account_id AS a FROM parties WHERE id = ?").get(id) as { a: string }).a;
        const bills: Array<{ id: string; type: string; partyId: string; itemId: string }> = [];
        const stats = { saved: 0, refused: 0, serverErrors: [] as string[] };
        const attempt = (fn: () => void) => {
          try {
            fn();
            stats.saved += 1;
          } catch (err) {
            if (isPlainRefusal(err)) stats.refused += 1;
            else stats.serverErrors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
          }
        };
        let bankNo = 0;

        for (let i = 0; i < 600; i++) {
          const date = `2026-${String(4 + (Math.floor(i / 70) % 9)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`;
          const it = pick(goods);
          const op = rnd();
          const yes = rnd() < 0.3; // sometimes the user says "yes, go negative"
          if (op < 0.2) {
            // A sale, often for far more than is in stock.
            const c = pick(customers);
            attempt(() => {
              const v = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: date, partyId: c.id, confirmNegativeStock: yes, lines: [{ itemId: it.id, qtyMilli: 1000 * (1 + Math.floor(rnd() * 40)), rateTenK: 1_200_000, gstRateBps: it.gstRateBps }] }).voucher;
              bills.push({ id: v.id, type: "sales", partyId: c.id, itemId: it.id });
            });
          } else if (op < 0.32) {
            const s = pick(suppliers);
            attempt(() => {
              const v = createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: date, partyId: s.id, partyBillNo: `H-${i}`, lines: [{ itemId: it.id, qtyMilli: 1000 * (1 + Math.floor(rnd() * 20)), rateTenK: 600_000, gstRateBps: it.gstRateBps }] }).voucher;
              bills.push({ id: v.id, type: "purchase", partyId: s.id, itemId: it.id });
            });
          } else if (op < 0.4) {
            // A counter bill beyond stock.
            attempt(() => void postCounterSale(db, BIZ, { counterName: "Counter 1", saleDate: date, partyId: null, confirmNegativeStock: yes, cashPaise: 0, cardPaise: 0, upiPaise: 0, lines: [{ itemId: it.id, qtyMilli: 1000 * (1 + Math.floor(rnd() * 60)), rateTenK: 1_000_000, gstRateBps: it.gstRateBps }] } as never));
          } else if (op < 0.52 && bills.length > 0) {
            // A return: against the right bill, the wrong party's bill, or for far too much.
            const b = pick(bills);
            const wrongParty = rnd() < 0.25;
            attempt(() =>
              void createItemVoucher(db, {
                businessId: BIZ,
                voucherType: b.type === "sales" ? "credit_note" : "debit_note",
                voucherDate: date,
                partyId: wrongParty ? pick(b.type === "sales" ? customers : suppliers).id : b.partyId,
                referenceVoucherId: rnd() < 0.8 ? b.id : null,
                narration: rnd() < 0.7 ? "returned" : null,
                confirmNegativeStock: yes,
                lines: [{ itemId: rnd() < 0.85 ? b.itemId : pick(goods).id, qtyMilli: 1000 * (1 + Math.floor(rnd() * (rnd() < 0.3 ? 500 : 3))), rateTenK: b.type === "sales" ? 1_200_000 : 600_000, gstRateBps: it.gstRateBps }],
              })
            );
          } else if (op < 0.6 && bills.length > 0) {
            // Cancel anything, including a purchase whose goods are already sold.
            const b = bills.splice(Math.floor(rnd() * bills.length), 1)[0]!;
            attempt(() => void cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: b.id, reason: "hostile cancel", confirmNegativeStock: yes }));
          } else if (op < 0.66 && bills.length > 0) {
            const b = pick(bills);
            attempt(() => void editPostedVoucher(db, BIZ, b.id, { voucherDate: date, partyId: b.partyId, partyBillNo: b.type === "purchase" ? `HE-${i}` : null, confirmNegativeStock: yes, lines: [{ itemId: b.itemId, qtyMilli: 1000 * (1 + Math.floor(rnd() * 30)), rateTenK: b.type === "sales" ? 1_300_000 : 650_000, gstRateBps: it.gstRateBps }] }));
          } else if (op < 0.76) {
            // Journals and contras into stock, cost of goods, a party's account, or cash to cash.
            const amount = (1 + Math.floor(rnd() * 500)) * 100;
            const target = pick([stock, cogs, partyAccount(pick(customers).id), partyAccount(pick(suppliers).id), rent, cash]);
            const contra = rnd() < 0.3;
            attempt(() =>
              void postManualJournal(db, {
                businessId: BIZ,
                voucherType: contra ? "contra" : "journal",
                voucherDate: date,
                narration: "hostile",
                lines: rnd() < 0.5 ? [{ accountId: target, debitPaise: amount, creditPaise: 0 }, { accountId: contra ? cash : rent, debitPaise: 0, creditPaise: amount }] : [{ accountId: contra ? cash : rent, debitPaise: amount, creditPaise: 0 }, { accountId: target, debitPaise: 0, creditPaise: amount }],
              })
            );
          } else if (op < 0.82) {
            // Opening balances on ledgers and on new bank accounts.
            if (rnd() < 0.5) attempt(() => void updateLedgerAccount(db, BIZ, pick([cash, rent]), { openingBalancePaise: Math.floor(rnd() * 500_000) * 100, openingBalanceSide: pick(["dr", "cr"] as const) }));
            else attempt(() => void createBankAccount(db, BIZ, { bankName: `Hostile Bank ${++bankNo}`, openingBalancePaise: Math.floor(rnd() * 900_000) * 100 }));
          } else if (op < 0.9) {
            attempt(() => void recordStockAdjustment(db, BIZ, it.id, { adjustmentDate: date, adjustmentType: pick(["increase", "decrease"] as const), qtyMilli: 1000 * (1 + Math.floor(rnd() * 50)), rateTenK: rnd() < 0.5 ? 0 : 600_000, reason: "hostile" } as never, { confirmNegativeStock: yes, valueAtUsualCost: rnd() < 0.5 }));
          } else {
            const c = pick(customers);
            attempt(() => void createReceiptOrPayment(db, { businessId: BIZ, voucherType: "receipt", voucherDate: date, cashBankAccountId: cash, partyId: c.id, amountPaise: (50 + Math.floor(rnd() * 400)) * 100 }));
          }
          // Checked often, so a break is caught at the operation that caused it.
          if (i % 60 === 59) {
            expect(getTrialBalance(db, { businessId: BIZ }).differencePaise, `trial balance after operation ${i}`).toBe(0);
          }
        }

        expect(stats.serverErrors, "ordinary bad input must never be a server error").toEqual([]);
        expect(stats.saved).toBeGreaterThan(150);
        expect(stats.refused).toBeGreaterThan(policy === "allow" ? 60 : 120);
        assertAllInvariants(db, sqlite);
        // Under Block nothing may be below zero; under Warn only where the user said yes.
        const lowest = Math.min(...goods.map((g) => (sqlite.prepare("SELECT COALESCE(MIN(running_qty_milli), 0) AS m FROM stock_movements WHERE item_id = ? AND is_reversed = 0").get(g.id) as { m: number }).m));
        if (policy === "block") expect(lowest).toBeGreaterThanOrEqual(0);
        console.log(`[Round 6 gate ${policy}] saved=${stats.saved} refused=${stats.refused} lowestStock=${lowest / 1000}`);
      } finally {
        cleanup();
      }
    }, 240_000);
  }

  it("the last unit sold twenty times at the same instant is sold once (Block)", async () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      sqlite.prepare("UPDATE businesses SET negative_stock_policy = 'block' WHERE id = ?").run(BIZ);
      const cust = makeParty(db, "Instant Customer", "customer");
      const item = makeGoods(db, "Last Unit", 0, 1_000);
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, () => Promise.resolve().then(() => createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 0 }] })))
      );
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((sqlite.prepare("SELECT current_qty_milli AS q FROM items WHERE id = ?").get(item.id) as { q: number }).q).toBe(0);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("nonsense input: zero, negative, fractional, huge, missing and made-up values are refused in plain words and never break the books", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Nonsense Customer", "customer");
      const item = makeGoods(db, "Nonsense Item", 1800, 10_000);
      const cash = getAccountByCode(db, BIZ, "CASH").id;
      const NUMBERS = [0, -1, -5_000, 0.5, 1, 999_999_999_999_999, Number.NaN, Number.POSITIVE_INFINITY];
      const IDS = [cust.id, item.id, "", "made_up_id", "'; DROP TABLE vouchers; --", undefined, null];
      const errors: string[] = [];
      let tried = 0;
      const attempt = (what: string, fn: () => void) => {
        tried += 1;
        try {
          fn();
        } catch (err) {
          if (!isPlainRefusal(err)) errors.push(`${what}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
          else if (/SQLITE|undefined|NaN|\\bnull\\b|paise|Cannot read|is not a function/.test((err as Error).message)) errors.push(`${what}: technical wording: ${(err as Error).message}`);
        }
      };
      for (const qty of NUMBERS)
        for (const rate of NUMBERS) {
          attempt(`sale qty=${qty} rate=${rate}`, () => void createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: qty, rateTenK: rate, gstRateBps: 1800 }] }));
          attempt(`sale discount=${rate}`, () => void createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1_000_000, gstRateBps: 1800, discountPaise: rate }] }));
          attempt(`sale gst=${rate}`, () => void createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1_000_000, gstRateBps: rate }] }));
        }
      for (const id of IDS) {
        attempt(`sale party=${String(id)}`, () => void createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: id as string, lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1_000_000, gstRateBps: 1800 }] }));
        attempt(`sale item=${String(id)}`, () => void createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, lines: [{ itemId: id as string, qtyMilli: 1000, rateTenK: 1_000_000, gstRateBps: 1800 }] }));
        attempt(`return against=${String(id)}`, () => void createItemVoucher(db, { businessId: BIZ, voucherType: "credit_note", voucherDate: "2026-12-10", partyId: cust.id, referenceVoucherId: id as string, narration: "x", lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1_000_000, gstRateBps: 1800 }] }));
        attempt(`receipt party=${String(id)}`, () => void createReceiptOrPayment(db, { businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-10", cashBankAccountId: cash, partyId: id as string, amountPaise: 1000 }));
        attempt(`receipt cash=${String(id)}`, () => void createReceiptOrPayment(db, { businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-10", cashBankAccountId: id as string, partyId: cust.id, amountPaise: 1000 }));
        attempt(`journal account=${String(id)}`, () => void postManualJournal(db, { businessId: BIZ, voucherType: "journal", voucherDate: "2026-12-10", lines: [{ accountId: id as string, debitPaise: 100, creditPaise: 0 }, { accountId: cash, debitPaise: 0, creditPaise: 100 }] }));
        attempt(`cancel=${String(id)}`, () => void cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: id as string, reason: "x" }));
        attempt(`adjust item=${String(id)}`, () => void recordStockAdjustment(db, BIZ, id as string, { adjustmentDate: "2026-12-10", adjustmentType: "decrease", qtyMilli: 1000, rateTenK: 0, reason: "x" } as never));
      }
      for (const amount of NUMBERS) {
        attempt(`receipt amount=${amount}`, () => void createReceiptOrPayment(db, { businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-10", cashBankAccountId: cash, partyId: cust.id, amountPaise: amount }));
        attempt(`journal amount=${amount}`, () => void postManualJournal(db, { businessId: BIZ, voucherType: "journal", voucherDate: "2026-12-10", lines: [{ accountId: getAccountByCode(db, BIZ, "RENT").id, debitPaise: amount, creditPaise: 0 }, { accountId: cash, debitPaise: 0, creditPaise: amount }] }));
        attempt(`adjust qty=${amount}`, () => void recordStockAdjustment(db, BIZ, item.id, { adjustmentDate: "2026-12-10", adjustmentType: "decrease", qtyMilli: amount, rateTenK: 0, reason: "x" } as never));
      }
      for (const date of ["", "10/12/2026", "2026-13-45", "not a date", "2099-01-01", "1900-01-01"]) {
        attempt(`sale date=${date}`, () => void createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: date, partyId: cust.id, enforceDateGuard: true, lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1_000_000, gstRateBps: 1800 }] }));
      }
      expect(tried).toBeGreaterThan(250);
      expect(errors).toEqual([]);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("a brand-new data file is set up by itself", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-new-"));
    const { sqlite, db } = createDatabase(path.join(dir, "new.db"));
    try {
      expect(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'businesses'").get()).toBeUndefined();
      expect(setUpNewDataFile(sqlite, db)).toBe(true);
      expect(sqlite.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'businesses'").get()).toEqual({ x: 1 });
      expect(setUpNewDataFile(sqlite, db)).toBe(false);
    } finally {
      sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

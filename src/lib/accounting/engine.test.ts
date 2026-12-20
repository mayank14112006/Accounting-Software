import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { auditLogs } from "@/db/schema/core.ts";
import { accounts, journalLines, vouchers } from "@/db/schema/accounting.ts";
import {
  cancelVoucher,
  getAccountByCode,
  getAccountLedger,
  getTrialBalance,
  lockPeriod,
  postJournalVoucher,
  unlockPeriod,
} from "./engine.ts";
import { PeriodLockedError, UnbalancedJournalError } from "./errors.ts";
import { computeGstinCheckDigit } from "./gst.ts";
import { createParty, getPartyLedger, listParties, updateParty } from "../services/parties.ts";
import {
  createItem,
  getItemStockLedger,
  listUnits,
  recordStockAdjustment,
} from "../services/items.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-engine-test-"));
  const dbPath = path.join(tmpDir, "test.db");
  const { sqlite, db } = createDatabase(dbPath);
  runMigrations(db);
  seedChartOfAccounts(db, {
    businessId: DEFAULT_BUSINESS_ID,
    referenceDate: new Date("2026-12-19T00:00:00Z"),
  });
  return {
    db,
    cleanup: () => {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("Phase 1 accounting engine, audit trail, period lock, Parties & Items", () => {
  it("rejects unbalanced journal entries atomically and writes nothing", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");
      const sales = getAccountByCode(db, DEFAULT_BUSINESS_ID, "SALES_TAXABLE");

      expect(() => {
        postJournalVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "journal",
          voucherDate: "2026-04-10",
          lines: [
            { accountId: cash.id, debitPaise: 10000, creditPaise: 0 },
            { accountId: sales.id, debitPaise: 0, creditPaise: 9999 },
          ],
        });
      }).toThrow(UnbalancedJournalError);

      expect(db.select().from(vouchers).all().length).toBe(0);
      expect(db.select().from(journalLines).all().length).toBe(0);
    } finally {
      cleanup();
    }
  });

  it("enforces period locks on create and cancel, and logs lock/unlock audits", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");
      const rent = getAccountByCode(db, DEFAULT_BUSINESS_ID, "RENT");

      const v = postJournalVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "payment",
        voucherDate: "2026-04-15",
        narration: "April rent",
        lines: [
          { accountId: rent.id, debitPaise: 1500000, creditPaise: 0 },
          { accountId: cash.id, debitPaise: 0, creditPaise: 1500000 },
        ],
      });

      const lock = lockPeriod(db, {
        businessId: DEFAULT_BUSINESS_ID,
        fromDate: "2026-04-01",
        toDate: "2026-04-30",
        reason: "April closed",
      });

      // Blocked create inside locked period
      expect(() => {
        postJournalVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "payment",
          voucherDate: "2026-04-20",
          lines: [
            { accountId: rent.id, debitPaise: 1000, creditPaise: 0 },
            { accountId: cash.id, debitPaise: 0, creditPaise: 1000 },
          ],
        });
      }).toThrow(PeriodLockedError);

      // Blocked cancel inside locked period
      expect(() => {
        cancelVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherId: v.id,
          reason: "Try cancel while locked",
        });
      }).toThrow(PeriodLockedError);

      // Unlock and cancel -> keeps voucher number & zeros ledger effect
      unlockPeriod(db, {
        businessId: DEFAULT_BUSINESS_ID,
        lockId: lock.id,
        reason: "Audit adjustment",
      });
      const cancelled = cancelVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherId: v.id,
        reason: "Entered twice",
      });
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.voucherNumber).toBe(v.voucherNumber);

      const rentLedger = getAccountLedger(db, {
        businessId: DEFAULT_BUSINESS_ID,
        accountId: rent.id,
      });
      expect(rentLedger.closingBalancePaise).toBe(0);

      const audits = db.select().from(auditLogs).all();
      expect(audits.some((a) => a.action === "lock")).toBe(true);
      expect(audits.some((a) => a.action === "unlock")).toBe(true);
      expect(audits.some((a) => a.action === "cancel")).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("keeps Trial Balance strictly balanced after any random sequence of valid vouchers", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");
      const capital = getAccountByCode(db, DEFAULT_BUSINESS_ID, "OWNERS_CAPITAL");
      const sales = getAccountByCode(db, DEFAULT_BUSINESS_ID, "SALES_TAXABLE");
      const purchase = getAccountByCode(db, DEFAULT_BUSINESS_ID, "PURCHASE_TAXABLE");
      const rent = getAccountByCode(db, DEFAULT_BUSINESS_ID, "RENT");
      const gstOut = getAccountByCode(db, DEFAULT_BUSINESS_ID, "GST_OUT_IGST");
      const pool = [cash.id, capital.id, sales.id, purchase.id, rent.id, gstOut.id];

      // Deterministic pseudo-random generator
      let seed = 42;
      const rand = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed;
      };

      const postedIds: string[] = [];
      for (let i = 0; i < 40; i++) {
        const debitAcc = pool[rand() % pool.length]!;
        let creditAcc = pool[rand() % pool.length]!;
        if (creditAcc === debitAcc) creditAcc = pool[(pool.indexOf(debitAcc) + 1) % pool.length]!;
        const amt = (rand() % 50000) + 100;
        const day = String((i % 28) + 1).padStart(2, "0");

        const v = postJournalVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "journal",
          voucherDate: `2026-05-${day}`,
          lines: [
            { accountId: debitAcc, debitPaise: amt, creditPaise: 0 },
            { accountId: creditAcc, debitPaise: 0, creditPaise: amt },
          ],
        });
        postedIds.push(v.id);
      }

      // Cancel 5 random posted vouchers too
      for (let i = 0; i < 5; i++) {
        cancelVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherId: postedIds[i * 3]!,
          reason: "Random reversal test",
        });
      }

      const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID });
      expect(tb.isBalanced).toBe(true);
      expect(tb.differencePaise).toBe(0);
      expect(tb.totalDebitPaise).toBe(tb.totalCreditPaise);
    } finally {
      cleanup();
    }
  });

  it("supports Parties CRUD, GSTIN auto-derivation, ledger running balance, and Items + stock adjustment", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const gstinBase = "27AABCU9603R1Z";
      const validGstin = `${gstinBase}${computeGstinCheckDigit(gstinBase)}`;

      const customer = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Shree Ganesh Traders",
        gstin: validGstin,
        pan: null,
        gstRegistrationType: "regular",
        stateCode: "07", // overridden by GSTIN state 27
        creditLimitPaise: 5000000,
        creditDays: 30,
        openingBalancePaise: 1000000,
        openingBalanceSide: "dr",
        isActive: true,
      });

      expect(customer.stateCode).toBe("27");
      expect(customer.pan).toBe("AABCU9603R");
      expect(customer.balancePaise).toBe(1000000);
      expect(customer.balanceSide).toBe("dr");

      updateParty(db, DEFAULT_BUSINESS_ID, customer.id, { phone: "9876543210" });
      expect(listParties(db, DEFAULT_BUSINESS_ID).length).toBe(1);

      const sales = getAccountByCode(db, DEFAULT_BUSINESS_ID, "SALES_TAXABLE");
      postJournalVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-04-12",
        partyId: customer.id,
        narration: "Manual test sale",
        lines: [
          { accountId: customer.accountId, partyId: customer.id, debitPaise: 500000, creditPaise: 0 },
          { accountId: sales.id, debitPaise: 0, creditPaise: 500000 },
        ],
      });

      const { party, ledger } = getPartyLedger(db, DEFAULT_BUSINESS_ID, customer.id);
      expect(party.openingBalancePaise).toBe(1000000);
      expect(ledger.closingBalancePaise).toBe(1500000);
      expect(ledger.closingBalanceSide).toBe("dr");
      // Trial Balance remains balanced because party opening balance posts against Opening Balance Equity
      const tbCheck = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID, asOfDate: "2026-12-31" });
      expect(tbCheck.totalDebitPaise).toBe(tbCheck.totalCreditPaise);

      // Item + opening stock + adjustment (balanced journal posted)
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        name: "Cotton Shirt",
        sku: null,
        hsnSac: "6205",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 500,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 6000000,
        purchaseRateTenK: 4000000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 10000, // 10 pcs
        openingRateTenK: 4000000, // ₹400
        lowStockMilli: 5000,
        isActive: true,
      });

      const adj = recordStockAdjustment(db, DEFAULT_BUSINESS_ID, item.id, {
        adjustmentDate: "2026-04-18",
        adjustmentType: "decrease",
        qtyMilli: 6000, // damage 6 pcs -> 4 left (below lowStock 5!)
        rateTenK: 0,
        reason: "Water damage in warehouse",
      });

      expect(adj.item.currentQtyMilli).toBe(4000);
      expect(adj.item.isLowStock).toBe(true);
      expect(adj.voucherId).toBeTruthy();

      const stockLedger = getItemStockLedger(db, DEFAULT_BUSINESS_ID, item.id);
      expect(stockLedger.movements.length).toBe(2);

      // Verify journal lines written for the adjustment are strictly balanced
      const adjJl = db
        .select()
        .from(journalLines)
        .where(eq(journalLines.voucherId, adj.voucherId!))
        .all();
      const dr = adjJl.reduce((s, r) => s + r.debitPaise, 0);
      const cr = adjJl.reduce((s, r) => s + r.creditPaise, 0);
      expect(dr).toBe(cr);
      expect(dr).toBe(240000); // 6 × ₹400

      // Verify linked account row exists under accounts
      expect(
        db.select().from(accounts).where(eq(accounts.id, customer.accountId)).get()
      ).toBeTruthy();
    } finally {
      cleanup();
    }
  });
});

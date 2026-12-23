import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq, and } from "drizzle-orm";
import { createDatabase, type AppDb } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import {
  DEFAULT_BUSINESS_ID,
  seedChartOfAccounts,
} from "@/db/seed/chart-of-accounts.ts";
import { journalLines, vouchers } from "@/db/schema/accounting.ts";
import { stockMovements } from "@/db/schema/inventory.ts";
import {
  cancelVoucher,
  getAccountByCode,
  getAccountLedger,
  getTrialBalance,
} from "./engine.ts";
import { toSignedDrMinusCr } from "./money.ts";
import { createParty } from "../services/parties.ts";
import {
  createItem,
  getItemById,
  listItems,
  listUnits,
  recordStockAdjustment,
} from "../services/items.ts";
import { createItemVoucher } from "../services/vouchers.ts";
import { getProfitAndLoss } from "../services/reports.ts";
import { loadDemoData } from "../services/demo-data.ts";
import { repairDatabaseForPerpetualInventory } from "../../../scripts/repair-perpetual-inventory.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-fix1-test-"));
  const dbPath = path.join(tmpDir, "test.db");
  const { sqlite, db } = createDatabase(dbPath);
  runMigrations(db);
  seedChartOfAccounts(db, {
    businessId: DEFAULT_BUSINESS_ID,
    referenceDate: new Date("2026-12-20T00:00:00Z"),
  });
  // These tests sell more than is in stock on purpose to check other things; before round 6 that was saved without a question.
  (db as unknown as { $client: { prepare: (q: string) => { run: () => unknown } } }).$client.prepare("UPDATE businesses SET negative_stock_policy = 'allow'").run();
  return {
    db,
    cleanup: () => {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function getStockInHandSignedDr(db: AppDb): number {
  const stockAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "STOCK");
  const ledger = getAccountLedger(db, {
    businessId: DEFAULT_BUSINESS_ID,
    accountId: stockAcc.id,
  });
  return toSignedDrMinusCr(ledger.closingBalancePaise, ledger.closingBalanceSide);
}

function assertInvariants124(db: AppDb, fromDate: string, toDate: string) {
  // Invariant 1: Trial Balance debit total equals credit total
  const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID, asOfDate: toDate });
  expect(tb.totalDebitPaise, "Invariant 1: TB Dr !== Cr").toBe(tb.totalCreditPaise);

  // Invariant 2: Stock-in-Hand ledger balance equals Stock Summary total value
  const stockLedgerDr = getStockInHandSignedDr(db);
  const stockSummaryTotal = listItems(db, DEFAULT_BUSINESS_ID)
    .filter((i) => i.itemType === "goods")
    .reduce((sum, i) => sum + i.stockValuePaise, 0);
  expect(stockLedgerDr, "Invariant 2: Stock ledger !== Stock Summary").toBe(stockSummaryTotal);

  // Invariant 4: Gross profit equals sales minus sales returns minus COGS
  const pnl = getProfitAndLoss(db, DEFAULT_BUSINESS_ID, fromDate, toDate);
  const salesAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "SALES_TAXABLE");
  const salesExemptAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "SALES_EXEMPT");
  const salesRetAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "SALES_RETURN");
  const cogsAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "COGS");

  const ledgerNetCr = (accId: string) => {
    const l = getAccountLedger(db, {
      businessId: DEFAULT_BUSINESS_ID,
      accountId: accId,
      fromDate,
      toDate,
    });
    const net = -toSignedDrMinusCr(l.closingBalancePaise, l.closingBalanceSide);
    return net === 0 ? 0 : net;
  };
  const ledgerNetDr = (accId: string) => {
    const l = getAccountLedger(db, {
      businessId: DEFAULT_BUSINESS_ID,
      accountId: accId,
      fromDate,
      toDate,
    });
    return toSignedDrMinusCr(l.closingBalancePaise, l.closingBalanceSide);
  };

  const sales = ledgerNetCr(salesAcc.id) + ledgerNetCr(salesExemptAcc.id);
  const salesReturns = ledgerNetDr(salesRetAcc.id);
  const cogs = ledgerNetDr(cogsAcc.id);
  expect(pnl.grossProfitPaise, "Invariant 4: GP !== Sales - Sales Returns - COGS").toBe(
    sales - salesReturns - cogs
  );
}

describe("Fix 1: Perpetual inventory, COGS, sales returns, opening stock & cancel re-sync", () => {
  it("C1: buy 10 at ₹100, sell 4 at ₹150 (no GST) => GP ₹200 and Stock-in-Hand ₹600 Dr", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const supplier = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "supplier",
        name: "Vendor A",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "cr",
        isActive: true,
      });
      const customer = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Customer A",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "Widget",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 1500000, // ₹150
        purchaseRateTenK: 1000000, // ₹100
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 0,
        openingRateTenK: 0,
        lowStockMilli: 0,
        isActive: true,
      });

      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "purchase",
        voucherDate: "2026-05-01",
        partyId: supplier.id,
        lines: [{ itemId: item.id, qtyMilli: 10000, rateTenK: 1000000, gstRateBps: 0 }],
      });
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-05-02",
        partyId: customer.id,
        lines: [{ itemId: item.id, qtyMilli: 4000, rateTenK: 1500000, gstRateBps: 0 }],
      });

      const pnl = getProfitAndLoss(db, DEFAULT_BUSINESS_ID, "2026-04-01", "2027-03-31");
      expect(pnl.grossProfitPaise).toBe(20000); // ₹200
      expect(getStockInHandSignedDr(db)).toBe(60000); // ₹600 Dr
      assertInvariants124(db, "2026-04-01", "2027-03-31");
    } finally {
      cleanup();
    }
  });

  it("C2: sales return comes back at cost (₹100), not selling price (₹150): 7 units worth ₹700, avg ₹100", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const supplier = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "supplier",
        name: "Vendor B",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "cr",
        isActive: true,
      });
      const customer = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Customer B",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "Gadget",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 1500000,
        purchaseRateTenK: 1000000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 0,
        openingRateTenK: 0,
        lowStockMilli: 0,
        isActive: true,
      });

      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "purchase",
        voucherDate: "2026-05-01",
        partyId: supplier.id,
        lines: [{ itemId: item.id, qtyMilli: 10000, rateTenK: 1000000, gstRateBps: 0 }],
      });
      const sale = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-05-02",
        partyId: customer.id,
        lines: [{ itemId: item.id, qtyMilli: 4000, rateTenK: 1500000, gstRateBps: 0 }],
      });
      // Return 1 unit billed at selling price ₹150, referencing sale invoice
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "credit_note", narration: "Goods returned",
        voucherDate: "2026-05-03",
        partyId: customer.id,
        referenceVoucherId: sale.voucher.id,
        lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1500000, gstRateBps: 0 }],
      });

      const after = getItemById(db, DEFAULT_BUSINESS_ID, item.id);
      expect(after.currentQtyMilli).toBe(7000); // 7 units
      expect(after.stockValuePaise).toBe(70000); // ₹700
      expect(after.avgCostTenK).toBe(1000000); // ₹100
      assertInvariants124(db, "2026-04-01", "2027-03-31");
    } finally {
      cleanup();
    }
  });

  it("C3: opening stock posts Dr Stock-in-Hand / Cr Opening Balance Equity and keeps Trial Balance & Stock invariant", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "Opening Stock Item",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 2000000,
        purchaseRateTenK: 1200000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 5000, // 5 pcs
        openingRateTenK: 1200000, // ₹120 = ₹600
        lowStockMilli: 0,
        isActive: true,
      });

      expect(getStockInHandSignedDr(db)).toBe(60000);
      assertInvariants124(db, "2026-04-01", "2027-03-31");
    } finally {
      cleanup();
    }
  });

  it("C6: cancelling a back-dated purchase re-syncs later sale journal COGS to match stock record", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const supplier = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "supplier",
        name: "Vendor C",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "cr",
        isActive: true,
      });
      const customer = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Customer C",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "Cable",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 3000000,
        purchaseRateTenK: 1000000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 0,
        openingRateTenK: 0,
        lowStockMilli: 0,
        isActive: true,
      });

      const pEarly = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "purchase",
        voucherDate: "2026-05-01",
        partyId: supplier.id,
        lines: [{ itemId: item.id, qtyMilli: 10000, rateTenK: 2000000, gstRateBps: 0 }], // ₹200
      });
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "purchase",
        voucherDate: "2026-05-05",
        partyId: supplier.id,
        lines: [{ itemId: item.id, qtyMilli: 10000, rateTenK: 1000000, gstRateBps: 0 }], // ₹100 -> avg ₹150
      });
      const sale = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-05-10",
        partyId: customer.id,
        lines: [{ itemId: item.id, qtyMilli: 4000, rateTenK: 3000000, gstRateBps: 0 }], // COGS was ₹600
      });

      // Cancel the early ₹200 purchase -> avg becomes ₹100 -> sale COGS MUST become ₹400!
      cancelVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherId: pEarly.voucher.id,
        reason: "Wrong bill",
      });

      const cogsAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "COGS");
      const mov = db
        .select()
        .from(stockMovements)
        .where(and(eq(stockMovements.voucherId, sale.voucher.id), eq(stockMovements.isReversed, 0)))
        .get()!;
      const saleJl = db
        .select()
        .from(journalLines)
        .where(and(eq(journalLines.voucherId, sale.voucher.id), eq(journalLines.accountId, cogsAcc.id), eq(journalLines.isReversal, 0)))
        .get()!;

      expect(mov.cogsPaise).toBe(40000);
      expect(saleJl.debitPaise).toBe(40000);
      assertInvariants124(db, "2026-04-01", "2027-03-31");
    } finally {
      cleanup();
    }
  });

  it("invariants 1, 2 and 4 hold on demo company", () => {
    const { db, cleanup } = setupTempDb();
    try {
      loadDemoData(db, DEFAULT_BUSINESS_ID);
      assertInvariants124(db, "2026-04-01", "2027-03-31");
    } finally {
      cleanup();
    }
  });

  it("invariants 1, 2 and 4 hold after 200 random purchases, sales, returns, adjustments and cancellations", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const supplier = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "supplier",
        name: "Rand Supplier",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "cr",
        isActive: true,
      });
      const customer = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Rand Customer",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const itemPool = [0, 1, 2].map((idx) =>
        createItem(db, DEFAULT_BUSINESS_ID, {
          sku: `R-${idx}`,
          name: `Rand Item ${idx}`,
          itemType: "goods",
          taxability: "taxable",
          gstRateBps: 1800,
          cessRateBps: 0,
          baseUnitId: pcs.id,
          saleRateTenK: (200 + idx * 50) * 10000,
          purchaseRateTenK: (100 + idx * 30) * 10000,
          isTaxInclusiveSale: false,
          isTaxInclusivePurchase: false,
          openingQtyMilli: 20000, // 20 units opening
          openingRateTenK: (100 + idx * 30) * 10000,
          lowStockMilli: 0,
          isActive: true,
        })
      );

      let seed = 1337;
      const rand = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed;
      };

      const cancellableIds: string[] = [];
      const salesByItem = new Map<string, string[]>();

      for (let i = 0; i < 200; i++) {
        const it = itemPool[rand() % itemPool.length]!;
        const month = 4 + (rand() % 8); // Apr..Nov 2026
        const day = 1 + (rand() % 28);
        const date = `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        const op = rand() % 10;

        if (op < 4) {
          // Purchase
          const qty = (1 + (rand() % 10)) * 1000;
          const rate = (80 + (rand() % 120)) * 10000;
          const v = createItemVoucher(db, {
            businessId: DEFAULT_BUSINESS_ID,
            voucherType: "purchase",
            voucherDate: date,
            partyId: supplier.id,
            lines: [{ itemId: it.id, qtyMilli: qty, rateTenK: rate, gstRateBps: 1800 }],
          });
          cancellableIds.push(v.voucher.id);
        } else if (op < 7) {
          // Sale
          const qty = (1 + (rand() % 6)) * 1000;
          const rate = (180 + (rand() % 150)) * 10000;
          const v = createItemVoucher(db, {
            businessId: DEFAULT_BUSINESS_ID,
            voucherType: "sales",
            voucherDate: date,
            partyId: customer.id,
            lines: [{ itemId: it.id, qtyMilli: qty, rateTenK: rate, gstRateBps: 1800 }],
          });
          cancellableIds.push(v.voucher.id);
          const list = salesByItem.get(it.id) ?? [];
          list.push(v.voucher.id);
          salesByItem.set(it.id, list);
        } else if (op === 7) {
          // Credit Note (sales return)
          const itemSales = salesByItem.get(it.id) ?? [];
          const refId = itemSales.length > 0 ? itemSales[rand() % itemSales.length] : null;
          // Round 6: a return of goods that were never sold, or were already returned in full, is refused.
          try {
            const v = createItemVoucher(db, {
              businessId: DEFAULT_BUSINESS_ID,
              voucherType: "credit_note", narration: "Goods returned",
              voucherDate: date,
              partyId: customer.id,
              referenceVoucherId: refId,
              lines: [{ itemId: it.id, qtyMilli: 1000, rateTenK: 2000000, gstRateBps: 1800 }],
            });
            cancellableIds.push(v.voucher.id);
          } catch (err) {
            if (!(err instanceof Error) || !/returned/.test(err.message)) throw err;
          }
        } else if (op === 8) {
          // Stock adjustment
          recordStockAdjustment(
            db,
            DEFAULT_BUSINESS_ID,
            it.id,
            {
              adjustmentDate: date,
              adjustmentType: rand() % 2 === 0 ? "increase" : "decrease",
              qtyMilli: (1 + (rand() % 3)) * 1000,
              rateTenK: (100 + (rand() % 50)) * 10000,
              reason: `Random test adj ${i}`,
            },
            { confirmNegativeStock: true }
          );
        } else if (cancellableIds.length > 0) {
          // Cancel a previously posted live voucher
          const pickIdx = rand() % cancellableIds.length;
          const vId = cancellableIds.splice(pickIdx, 1)[0]!;
          const row = db.select().from(vouchers).where(eq(vouchers.id, vId)).get();
          if (row && row.status === "posted") {
            cancelVoucher(db, {
              businessId: DEFAULT_BUSINESS_ID,
              voucherId: vId,
              reason: "Random cancel",
            });
          }
        }
      }

      assertInvariants124(db, "2026-04-01", "2027-03-31");
    } finally {
      cleanup();
    }
  }, 30_000);

  it("repair script migrates pre-Fix-1 demo books to perpetual inventory and is idempotent", () => {
    const { db, cleanup } = setupTempDb();
    try {
      loadDemoData(db, DEFAULT_BUSINESS_ID);
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      createItem(db, DEFAULT_BUSINESS_ID, {
        sku: "OLD-OPEN-1",
        name: "Legacy Opening Item",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 1500000,
        purchaseRateTenK: 1000000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 10000,
        openingRateTenK: 1000000,
        lowStockMilli: 0,
        isActive: true,
      });

      const stockAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "STOCK");
      const purchAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "PURCHASE_TAXABLE");

      // Simulate pre-Fix-1 state: revert purchase Dr Stock -> Dr Purchases
      const purchaseVouchers = db
        .select()
        .from(vouchers)
        .where(eq(vouchers.voucherType, "purchase"))
        .all();
      for (const pv of purchaseVouchers) {
        db.update(journalLines)
          .set({ accountId: purchAcc.id })
          .where(and(eq(journalLines.voucherId, pv.id), eq(journalLines.accountId, stockAcc.id)))
          .run();
      }
      // Simulate pre-Fix-1 state: detach opening stock vouchers and delete them
      const openingMovs = db
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.movementType, "opening"))
        .all();
      for (const om of openingMovs) {
        if (om.voucherId) {
          db.update(stockMovements).set({ voucherId: null }).where(eq(stockMovements.id, om.id)).run();
          db.delete(journalLines).where(eq(journalLines.voucherId, om.voucherId)).run();
          db.delete(vouchers).where(eq(vouchers.id, om.voucherId)).run();
        }
      }

      // Confirm broken before repair
      const before = repairDatabaseForPerpetualInventory(db)[0]!;
      expect(before.before.stockLedgerDrPaise).not.toBe(before.before.stockSummaryPaise);
      expect(before.before.grossProfitPaise).not.toBe(before.before.expectedGrossProfitPaise);
      expect(before.openingVouchersCreated).toBe(1);
      expect(before.purchasesReposted).toBeGreaterThan(0);

      // Confirm all invariants hold after repair
      assertInvariants124(db, "2026-04-01", "2027-03-31");

      // Confirm idempotency on second run
      const second = repairDatabaseForPerpetualInventory(db)[0]!;
      expect(second.openingVouchersCreated).toBe(0);
      expect(second.purchasesReposted).toBe(0);
      expect(second.debitNotesReposted).toBe(0);
      expect(second.salesReturnsNormalized).toBe(0);
    } finally {
      cleanup();
    }
  });
});

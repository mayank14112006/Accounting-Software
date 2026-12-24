import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { eq, and } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import {
  cancelVoucher,
  ensureDefaultWorkspace,
  getAccountByCode,
  getAccountLedger,
  getTrialBalance,
  recalculateAndPersistItemStock,
} from "@/lib/accounting/engine.ts";
import { parties } from "@/db/schema/accounting.ts";
import { items, units } from "@/db/schema/inventory.ts";
import { createParty, listPartiesPaged } from "@/lib/services/parties.ts";
import { createItem, listItems, listItemsPaged } from "@/lib/services/items.ts";
import { createItemVoucher, listVouchersPaged } from "@/lib/services/vouchers.ts";
import { getDashboardSummary } from "@/lib/services/dashboard.ts";
import {
  getCashBankBookPaged,
  getDayBookPaged,
  getGstSummary,
  getOutstandingAgingPaged,
  getProfitAndLoss,
  getSalesPurchaseRegisterPaged,
} from "@/lib/services/reports.ts";
import { seed10k } from "../../../scripts/seed-10k.ts";

describe("Fix 6: Speed, SQL aggregates, incremental stock sync & server-side paging", () => {
  it("incremental stock recalc matches full replay bit-for-bit including back-dated purchase and cancel", () => {
    const dbPath = path.join(os.tmpdir(), `fix6-inc-${Date.now()}.db`);
    const { db, sqlite } = createDatabase(dbPath);
    try {
      runMigrations(db);
      const { businessId } = ensureDefaultWorkspace(db);
      const pcs = db
        .select()
        .from(units)
        .where(and(eq(units.businessId, businessId), eq(units.code, "PCS")))
        .get()!;

      const sup = createParty(db, businessId, {
        type: "supplier",
        name: "Alpha Supply",
        gstin: null,
        pan: null,
        stateCode: "07",
        gstRegistrationType: "unregistered",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "cr",
        isActive: true,
      });
      const cust = createParty(db, businessId, {
        type: "customer",
        name: "Beta Retail",
        gstin: null,
        pan: null,
        stateCode: "07",
        gstRegistrationType: "unregistered",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const item = createItem(db, businessId, {
        itemType: "goods",
        name: "Widget Pro",
        sku: null,
        baseUnitId: pcs.id,
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        saleRateTenK: 200 * 10000,
        purchaseRateTenK: 100 * 10000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 0,
        openingRateTenK: 0,
        lowStockMilli: 0,
        isActive: true,
      });

      // 1. Buy 10 @ ₹100 on 2026-04-10
      createItemVoucher(db, {
        businessId,
        voucherType: "purchase",
        voucherDate: "2026-04-10",
        partyId: sup.id,
        lines: [{ itemId: item.id, qtyMilli: 10000, rateTenK: 100 * 10000, gstRateBps: 0 }],
      });
      // 2. Sell 4 @ ₹200 on 2026-04-20
      createItemVoucher(db, {
        businessId,
        voucherType: "sales",
        voucherDate: "2026-04-20",
        partyId: cust.id,
        lines: [{ itemId: item.id, qtyMilli: 4000, rateTenK: 200 * 10000, gstRateBps: 0 }],
      });
      // 3. Back-dated purchase: buy 10 @ ₹140 on 2026-04-15 (avg cost becomes ₹120!)
      const backPurch = createItemVoucher(db, {
        businessId,
        voucherType: "purchase",
        voucherDate: "2026-04-15",
        partyId: sup.id,
        lines: [{ itemId: item.id, qtyMilli: 10000, rateTenK: 140 * 10000, gstRateBps: 0 }],
      });

      const tb1 = getTrialBalance(db, { businessId });
      expect(tb1.isBalanced).toBe(true);
      const stockAcc = getAccountByCode(db, businessId, "STOCK");
      const stockLedger1 = getAccountLedger(db, { businessId, accountId: stockAcc.id });
      const stockSummary1 = listItems(db, businessId).reduce((s, i) => s + i.stockValuePaise, 0);
      // 20 bought (10@100 + 10@140 = 2400), 4 sold @ 120 = 480 -> remaining 16 @ 120 = ₹1920
      expect(stockSummary1).toBe(192000);
      expect(stockLedger1.closingBalancePaise).toBe(192000);
      const pnl1 = getProfitAndLoss(db, businessId, "2026-04-01", "2027-03-31");
      expect(pnl1.grossProfitPaise).toBe(80000 - 48000); // 32000 = ₹320

      // Full replay must produce the exact same state and 0 changed vouchers
      const full1 = recalculateAndPersistItemStock(db, businessId, item.id);
      expect(full1.changedVoucherIds).toEqual([]);
      expect(full1.finalValuePaise).toBe(192000);

      // 4. Cancel the back-dated purchase -> avg cost drops back to ₹100, remaining 6 @ ₹100 = ₹600
      cancelVoucher(db, {
        businessId,
        voucherId: backPurch.voucher.id,
        reason: "Entered in error",
      });
      const tb2 = getTrialBalance(db, { businessId });
      expect(tb2.isBalanced).toBe(true);
      const stockLedger2 = getAccountLedger(db, { businessId, accountId: stockAcc.id });
      const stockSummary2 = listItems(db, businessId).reduce((s, i) => s + i.stockValuePaise, 0);
      expect(stockSummary2).toBe(60000);
      expect(stockLedger2.closingBalancePaise).toBe(60000);
      const pnl2 = getProfitAndLoss(db, businessId, "2026-04-01", "2027-03-31");
      expect(pnl2.grossProfitPaise).toBe(80000 - 40000); // ₹400

      // Full replay again produces 0 drift
      const full2 = recalculateAndPersistItemStock(db, businessId, item.id);
      expect(full2.changedVoucherIds).toEqual([]);
      expect(full2.finalValuePaise).toBe(60000);
    } finally {
      sqlite.close();
      for (const s of ["", "-wal", "-shm"]) {
        if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
      }
    }
  });

  it("meets paging, SQL aggregate, and speed budgets on 10,000 vouchers", () => {
    const dbPath = path.join(os.tmpdir(), `fix6-10k-${Date.now()}.db`);
    seed10k(dbPath);
    const { db, sqlite } = createDatabase(dbPath);
    try {
      const { businessId } = ensureDefaultWorkspace(db);
      const firstParty = db.select().from(parties).where(eq(parties.businessId, businessId)).get()!;
      const firstItem = db.select().from(items).where(eq(items.businessId, businessId)).get()!;

      const t0 = performance.now();
      const vPage = listVouchersPaged(db, businessId, { page: 1, pageSize: 50, sort: "date_desc" });
      const vMs = performance.now() - t0;
      expect(vPage.rows).toHaveLength(50);
      expect(vPage.totalCount).toBe(10_000);
      expect(vMs).toBeLessThan(100);

      const tSearch = performance.now();
      const vSearch = listVouchersPaged(db, businessId, { search: "INV/04", page: 1, pageSize: 50 });
      const searchMs = performance.now() - tSearch;
      expect(vSearch.totalCount).toBeGreaterThan(0);
      expect(vSearch.rows.length).toBeLessThanOrEqual(50);
      expect(searchMs).toBeLessThan(100);

      const pPage = listPartiesPaged(db, businessId, { page: 1, pageSize: 50, sort: "balance_desc" });
      expect(pPage.rows).toHaveLength(50);
      expect(pPage.totalCount).toBe(500);

      const iPage = listItemsPaged(db, businessId, { page: 1, pageSize: 50, sort: "name_asc" });
      expect(iPage.rows).toHaveLength(50);
      expect(iPage.totalCount).toBe(300);

      const dPage = getDayBookPaged(db, businessId, "2026-04-01", "2027-03-31", { page: 1, pageSize: 50 });
      expect(dPage.rows).toHaveLength(50);
      expect(dPage.totalCount).toBe(10_000);

      const cbPage = getCashBankBookPaged(db, businessId, "2026-04-01", "2027-03-31", { page: 1, pageSize: 50 });
      expect(cbPage.entries).toHaveLength(50);

      const regPage = getSalesPurchaseRegisterPaged(db, businessId, "sales", "2026-04-01", "2027-03-31", { page: 1, pageSize: 50 });
      expect(regPage.rows).toHaveLength(50);

      const agPage = getOutstandingAgingPaged(db, businessId, "receivable", "2027-01-25", { page: 1, pageSize: 50 });
      expect(agPage.rows).toHaveLength(50);
      expect(
        agPage.buckets.not_due +
          agPage.buckets["0_30"] +
          agPage.buckets["31_60"] +
          agPage.buckets["61_90"] +
          agPage.buckets["90_plus"]
      ).toBe(agPage.totalPendingPaise);

      // Paged account ledger running balance matches across pages
      const stockAcc = getAccountByCode(db, businessId, "STOCK");
      const l1 = getAccountLedger(db, { businessId, accountId: stockAcc.id, page: 1, pageSize: 50 });
      const l2 = getAccountLedger(db, { businessId, accountId: stockAcc.id, page: 2, pageSize: 50 });
      expect(l1.entries).toHaveLength(50);
      expect(l2.entries).toHaveLength(50);
      expect(l1.closingBalancePaise).toBe(l2.closingBalancePaise);
      expect(l1.closingBalanceSide).toBe(l2.closingBalanceSide);

      // Invariants 1, 2, 4
      const tDash = performance.now();
      const dash = getDashboardSummary(db, businessId);
      const dashMs = performance.now() - tDash;
      expect(dashMs).toBeLessThan(200);
      expect(dash.stockValuePaise).toBe(l1.closingBalancePaise);
      expect(dash.stockValuePaise).toBe(iPage.totalStockValuePaise);

      const tTb = performance.now();
      const tb = getTrialBalance(db, { businessId });
      const tbMs = performance.now() - tTb;
      expect(tb.isBalanced).toBe(true);
      expect(tbMs).toBeLessThan(200);

      const gst = getGstSummary(db, businessId, "2026-04-01", "2027-03-31");
      expect(gst.gstr3b.outward.taxable).toBeGreaterThan(0);

      // Save time at 10,000 vouchers (latest date) stays under 100ms. Three bills are saved and the
      // middle time is taken: one sample on a machine busy with the rest of the suite says little,
      // and the first save of a year looks its starting number up once (round 6).
      const saveTimes: number[] = [];
      for (let k = 0; k < 3; k += 1) {
        const tSave = performance.now();
        createItemVoucher(db, {
          businessId,
          voucherType: "sales",
          voucherDate: "2027-01-26",
          partyId: firstParty.id,
          lines: [{ itemId: firstItem.id, qtyMilli: 1000, rateTenK: firstItem.saleRateTenK, gstRateBps: 1800 }],
        });
        saveTimes.push(performance.now() - tSave);
      }
      const saveMs = [...saveTimes].sort((a, b) => a - b)[1]!;
      expect(saveMs).toBeLessThan(100);

      console.log(
        `[Fix 6 10k] listVouchersPaged=${vMs.toFixed(1)}ms search=${searchMs.toFixed(1)}ms TB=${tbMs.toFixed(1)}ms dash=${dashMs.toFixed(1)}ms save=${saveMs.toFixed(1)}ms`
      );
    } finally {
      sqlite.close();
      for (const s of ["", "-wal", "-shm"]) {
        if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
      }
    }
  }, 180_000);
});

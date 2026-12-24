import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { ensureDefaultWorkspace, getAccountLedger, getTrialBalance } from "@/lib/accounting/engine.ts";
import { listParties } from "@/lib/services/parties.ts";
import { listItems } from "@/lib/services/items.ts";
import { getDashboardSummary } from "@/lib/services/dashboard.ts";
import {
  createItemVoucher,
  getMonthSalesAndPurchases,
  listVouchers,
} from "@/lib/services/vouchers.ts";
import {
  getBalanceSheet,
  getCashBankBook,
  getDayBook,
  getGstSummary,
  getOutstandingAging,
  getProfitAndLoss,
  getSalesPurchaseRegister,
} from "@/lib/services/reports.ts";
import { seed10k } from "../../../scripts/seed-10k.ts";
import { parties } from "@/db/schema/accounting.ts";
import { items } from "@/db/schema/inventory.ts";

function measure<T>(label: string, fn: () => T): { ms: number; result: T } {
  const t0 = performance.now();
  const result = fn();
  const ms = Number((performance.now() - t0).toFixed(2));
  console.log(`${label.padEnd(36)} ${String(ms).padStart(8)} ms`);
  return { ms, result };
}

describe("Fix 6 baseline & speed benchmark (10,000 vouchers)", () => {
  it("measures queries and save times at 100 vs 10,000 vouchers", () => {
    const dbPath = path.join(os.tmpdir(), "accounting-fix6-bench-10k.db");
    const seeded = seed10k(dbPath);
    console.log(`Seeded ${seeded.vouchers} vouchers in ${seeded.elapsedMs} ms`);

    const { db, sqlite } = createDatabase(dbPath);
    try {
      const { businessId } = ensureDefaultWorkspace(db);
      const firstParty = db.select().from(parties).where(eq(parties.businessId, businessId)).get()!;
      const firstItem = db.select().from(items).where(eq(items.businessId, businessId)).get()!;

      console.log("=== 10,000 VOUCHER BENCHMARK ===");
      const tb = measure("getTrialBalance", () => getTrialBalance(db, { businessId, asOfDate: "2027-03-31" }));
      expect(tb.result.isBalanced).toBe(true);
      measure("getAccountLedger (Stock)", () =>
        getAccountLedger(db, {
          businessId,
          accountId: `acc_${businessId}_STOCK`,
          fromDate: "2026-04-01",
          toDate: "2027-03-31",
        })
      );
      measure("listParties", () => listParties(db, businessId));
      measure("listItems", () => listItems(db, businessId));
      measure("listVouchers (all)", () => listVouchers(db, businessId));
      measure("listVouchers (search 'INV/04')", () => listVouchers(db, businessId, { search: "INV/04" }));
      measure("getDayBook", () => getDayBook(db, businessId, "2026-04-01", "2027-03-31"));
      measure("getCashBankBook", () => getCashBankBook(db, businessId, "2026-04-01", "2027-03-31"));
      measure("getProfitAndLoss", () => getProfitAndLoss(db, businessId, "2026-04-01", "2027-03-31"));
      measure("getBalanceSheet", () => getBalanceSheet(db, businessId, "2027-03-31"));
      measure("getOutstandingAging", () => getOutstandingAging(db, businessId, "receivable", "2027-01-25"));
      measure("getSalesPurchaseRegister", () =>
        getSalesPurchaseRegister(db, businessId, "sales", "2026-04-01", "2027-03-31")
      );
      measure("getGstSummary", () => getGstSummary(db, businessId, "2026-04-01", "2027-03-31"));
      measure("getDashboardSummary", () => getDashboardSummary(db, businessId));
      measure("getMonthSalesAndPurchases", () => getMonthSalesAndPurchases(db, businessId, "2026-12"));

      measure("createItemVoucher (10k, latest)", () =>
        createItemVoucher(db, {
          businessId,
          voucherType: "sales",
          voucherDate: "2027-01-26",
          partyId: firstParty.id,
          lines: [
            {
              itemId: firstItem.id,
              qtyMilli: 1000,
              rateTenK: firstItem.saleRateTenK,
              gstRateBps: 1800,
            },
          ],
        })
      );

      measure("createItemVoucher (10k, mid)", () =>
        createItemVoucher(db, {
          businessId,
          voucherType: "sales",
          voucherDate: "2026-10-01",
          partyId: firstParty.id,
          lines: [
            {
              itemId: firstItem.id,
              qtyMilli: 1000,
              rateTenK: firstItem.saleRateTenK,
              gstRateBps: 1800,
            },
          ],
        })
      );
    } finally {
      sqlite.close();
      for (const s of ["", "-wal", "-shm"]) {
        if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
      }
    }
  }, 180_000); // seeding 10,000 vouchers takes longer since round 6: the search index and month totals are kept as rows go in
});

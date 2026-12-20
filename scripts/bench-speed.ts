/**
 * Timing benchmark against a 10,000-voucher / 500-party / 300-item SQLite database.
 * Note: uses Vite/Vitest alias? No — pure relative imports so it runs directly with Node.
 */
import os from "node:os";
import path from "node:path";
import { createDatabase } from "../src/db/index.ts";
import { ensureDefaultWorkspace, getAccountLedger, getTrialBalance } from "../src/lib/accounting/engine.ts";
import { listParties } from "../src/lib/services/parties.ts";
import { listItems } from "../src/lib/services/items.ts";
import { getDashboardSummary } from "../src/lib/services/dashboard.ts";
import {
  createItemVoucher,
  getMonthSalesAndPurchases,
  listVouchers,
} from "../src/lib/services/vouchers.ts";
import {
  getBalanceSheet,
  getCashBankBook,
  getDayBook,
  getGstSummary,
  getOutstandingAging,
  getProfitAndLoss,
  getSalesPurchaseRegister,
} from "../src/lib/services/reports.ts";
import { seed10k } from "./seed-10k.ts";
import { eq } from "drizzle-orm";
import { parties } from "../src/db/schema/accounting.ts";
import { items } from "../src/db/schema/inventory.ts";

function measure<T>(label: string, fn: () => T): { ms: number; result: T } {
  const t0 = performance.now();
  const result = fn();
  const ms = Number((performance.now() - t0).toFixed(2));
  console.log(`${label.padEnd(36)} ${String(ms).padStart(8)} ms`);
  return { ms, result };
}

const dbPath = process.env.DATABASE_PATH ?? path.join(os.tmpdir(), "accounting-bench-10k.db");
const shouldSeed = process.argv.includes("--seed") || process.env.SEED === "1";
if (shouldSeed) {
  const s = seed10k(dbPath);
  console.log(`Seeded ${s.vouchers} vouchers in ${s.elapsedMs} ms (${s.dbPath})\n`);
}

const { db, sqlite } = createDatabase(dbPath);
try {
  const { businessId } = ensureDefaultWorkspace(db);
  const firstParty = db.select().from(parties).where(eq(parties.businessId, businessId)).get()!;
  const firstItem = db.select().from(items).where(eq(items.businessId, businessId)).get()!;

  console.log("=== BENCHMARK (10,000 vouchers, 500 parties, 300 items) ===");
  const tb = measure("getTrialBalance", () => getTrialBalance(db, { businessId, asOfDate: "2027-03-31" }));
  console.log(`   -> TB balanced=${tb.result.isBalanced}, rows=${tb.result.rows.length}`);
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

  // Measure save time of a single sales voucher at 10,000 vouchers (latest date)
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

  // Measure save time of a mid-history back-dated sale (2026-10-01)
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
}

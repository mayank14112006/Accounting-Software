/**
 * Timings on a large set of books (made with scripts/seed-10k.ts and SEED_VOUCHERS etc.).
 *   DATABASE_PATH=<file> node --experimental-strip-types scripts/bench-big.ts
 * The file is changed (bills are saved into it), so point it at a throwaway copy.
 */
import { createDatabase, ensureCustomisationSchema, ensurePerformanceIndexes } from "../src/db/index.ts";
import { ensureDefaultWorkspace } from "../src/lib/accounting/engine.ts";
import { getDashboardSummary } from "../src/lib/services/dashboard.ts";
import { createItemVoucher, listVouchersPaged } from "../src/lib/services/vouchers.ts";
import { getProfitAndLoss } from "../src/lib/services/reports.ts";
import { globalSearch } from "../src/lib/services/settings.ts";
import { buildGstr1 } from "../src/lib/compliance/gst-returns.ts";

const dbPath = process.env.DATABASE_PATH;
if (!dbPath) throw new Error("Set DATABASE_PATH to a throwaway data file.");
const { db, sqlite } = createDatabase(dbPath);
ensureCustomisationSchema(sqlite);
ensurePerformanceIndexes(sqlite);
const time = <T>(label: string, fn: () => T, runs = 3): T => {
  let best = Infinity;
  let out!: T;
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    out = fn();
    best = Math.min(best, performance.now() - t0);
  }
  console.log(`${label.padEnd(44)} ${best.toFixed(1).padStart(9)} ms`);
  return out;
};
try {
  const { businessId } = ensureDefaultWorkspace(db);
  const n = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;
  console.log(`=== ${n.toLocaleString("en-IN")} vouchers ===`);
  const custs = sqlite.prepare("SELECT id FROM parties WHERE type = 'customer' ORDER BY id LIMIT 40").all() as Array<{ id: string }>;
  const its = sqlite.prepare("SELECT id, sale_rate_ten_k AS r FROM items WHERE current_qty_milli > 5000 ORDER BY id LIMIT 40").all() as Array<{ id: string; r: number }>;
  const last = (sqlite.prepare("SELECT MAX(voucher_date) AS d FROM vouchers").get() as { d: string }).d;
  const saves: number[] = [];
  for (let i = 0; i < 40; i += 1) {
    const t0 = performance.now();
    createItemVoucher(db, { businessId, voucherType: "sales", voucherDate: last, partyId: custs[i % custs.length]!.id, lines: [{ itemId: its[i % its.length]!.id, qtyMilli: 1000, rateTenK: its[i % its.length]!.r, gstRateBps: 1800 }] });
    saves.push(performance.now() - t0);
  }
  saves.sort((a, b) => a - b);
  console.log(`${"save one sales bill (median of 40)".padEnd(44)} ${saves[20]!.toFixed(1).padStart(9)} ms   (95%: ${saves[37]!.toFixed(1)} ms, slowest: ${saves[39]!.toFixed(1)} ms)`);
  time("dashboard", () => getDashboardSummary(db, businessId));
  time("profit and loss (year)", () => getProfitAndLoss(db, businessId, "2026-04-01", "2027-03-31"));
  time("GSTR-1 for one month", () => buildGstr1(db, businessId, "2026-12"), 1);
  time("search box: 'Trader 0123'", () => globalSearch(db, businessId, "Trader 0123", { voucherTypes: null, items: true, accounts: true }));
  time("search box: 'INV/04'", () => globalSearch(db, businessId, "INV/04", { voucherTypes: null, items: true, accounts: true }));
  time("search box: no match", () => globalSearch(db, businessId, "zzqqxx", { voucherTypes: null, items: true, accounts: true }));
  time("voucher list, first page", () => listVouchersPaged(db, businessId, { page: 1, pageSize: 50 }));
  time("voucher list search, no match", () => listVouchersPaged(db, businessId, { search: "zzqqxx", page: 1, pageSize: 50 }));
  time("voucher list search 'Trader 0123'", () => listVouchersPaged(db, businessId, { search: "Trader 0123", page: 1, pageSize: 50 }));
} finally {
  sqlite.close();
}

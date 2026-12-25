/**
 * Timings with tracked numbers on a large set of books.
 *   DATABASE_PATH=<throwaway copy of 500,000-voucher books> NUMBERS=200000 node --experimental-strip-types --import ./scripts/register-alias.mjs scripts/bench-tracked.ts
 */
import { createDatabase, ensureCustomisationSchema, ensurePerformanceIndexes } from "../src/db/index.ts";
import { ensureDefaultWorkspace } from "../src/lib/accounting/engine.ts";
import { itemInputSchema } from "../src/lib/accounting/validators.ts";
import { createCustomField } from "../src/lib/services/customisation.ts";
import { createItem, recordStockAdjustment } from "../src/lib/services/items.ts";
import { globalSearch } from "../src/lib/services/settings.ts";
import { listAvailable, searchTrackedValues, setFieldJob, setItemTracking, valueState } from "../src/lib/services/tracked-fields.ts";
import { createItemVoucher } from "../src/lib/services/vouchers.ts";

const NUMBERS = Number.parseInt(process.env.NUMBERS ?? "200000", 10);
const { db, sqlite } = createDatabase(process.env.DATABASE_PATH!);
const t0 = performance.now();
ensureCustomisationSchema(sqlite);
ensurePerformanceIndexes(sqlite);
console.log(`books opened in ${Math.round(performance.now() - t0)} ms`);
const { businessId } = ensureDefaultWorkspace(db);
sqlite.prepare("UPDATE businesses SET negative_stock_policy = 'allow'").run();
const vouchers = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;

let t = performance.now();
const f = createCustomField(db, businessId, { level: "voucher_line", label: "IMEI", fieldType: "text" });
setFieldJob(db, businessId, f.id, { job: "piece", applies: { mode: "groups", groups: ["Mobiles"] } });
console.log(`giving a field its job on ${vouchers.toLocaleString("en-IN")} vouchers: ${Math.round(performance.now() - t)} ms`);
const unit = sqlite.prepare("SELECT id FROM units WHERE code = 'PCS'").get() as { id: string };
const phone = createItem(db, businessId, itemInputSchema.parse({ name: "Bench Phone", itemType: "goods", baseUnitId: unit.id, gstRateBps: 1800, saleRateTenK: 100_000_000, purchaseRateTenK: 80_000_000 }));
setItemTracking(db, businessId, phone.id, { group: "Mobiles" });
const last = (sqlite.prepare("SELECT MAX(voucher_date) AS d FROM vouchers").get() as { d: string }).d;
t = performance.now();
const pad = (n: number) => `35${String(n).padStart(13, "0")}`;
for (let at = 0; at < NUMBERS; at += 2000) {
  const nums = Array.from({ length: Math.min(2000, NUMBERS - at) }, (_, i) => pad(at + i));
  recordStockAdjustment(db, businessId, phone.id, { adjustmentDate: last, adjustmentType: "increase", qtyMilli: nums.length * 1000, rateTenK: 80_000_000, reason: "Opening stock" }, { tracked: { [f.fieldKey]: nums.join("\n") } });
}
console.log(`${NUMBERS.toLocaleString("en-IN")} numbers entered as opening stock in ${Math.round((performance.now() - t) / 1000)} s`);

const cust = sqlite.prepare("SELECT id FROM parties WHERE type = 'customer' LIMIT 1").get() as { id: string };
const times: number[] = [];
for (let i = 0; i < 40; i += 1) {
  const s0 = performance.now();
  createItemVoucher(db, { businessId, voucherType: "sales", voucherDate: last, partyId: cust.id, lines: [{ itemId: phone.id, qtyMilli: 1000, rateTenK: 100_000_000, gstRateBps: 1800, customValues: { [f.fieldKey]: pad(i * 3) } }] });
  times.push(performance.now() - s0);
}
times.sort((a, b) => a - b);
console.log(`${"save a bill for one phone by IMEI (median of 40)".padEnd(52)} ${times[20]!.toFixed(1)} ms   (95%: ${times[37]!.toFixed(1)} ms)`);
const time = (label: string, fn: () => unknown) => {
  let best = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const s0 = performance.now();
    fn();
    best = Math.min(best, performance.now() - s0);
  }
  console.log(`${label.padEnd(52)} ${best.toFixed(1)} ms`);
};
time("pick list: numbers in stock, first 50", () => listAvailable(db, businessId, phone.id, f.fieldKey, { limit: 50 }));
time("pick list: typed '3500000001'", () => listAvailable(db, businessId, phone.id, f.fieldKey, { search: "3500000001", limit: 50 }));
time("state of one typed number", () => valueState(db, businessId, f.fieldKey, pad(123456), phone.id));
time("state of a number that is not there", () => valueState(db, businessId, f.fieldKey, "999999999999999", phone.id));
time("search a number by its start", () => searchTrackedValues(db, businessId, "35000000012345"));
time("search box, a whole number", () => globalSearch(db, businessId, pad(54321)));
time("search box, no match", () => globalSearch(db, businessId, "9988776655"));
sqlite.close();

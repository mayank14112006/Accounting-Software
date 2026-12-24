/** Which statements a bill save spends its time in. DATABASE_PATH must be a throwaway file. */
import Database from "better-sqlite3";
import { createDatabase, ensureCustomisationSchema, ensurePerformanceIndexes } from "../src/db/index.ts";
import { ensureDefaultWorkspace } from "../src/lib/accounting/engine.ts";
import { createItemVoucher } from "../src/lib/services/vouchers.ts";

const spent = new Map<string, { ms: number; n: number }>();
const proto = Database.prototype as unknown as { prepare: (sql: string) => Record<string, unknown> };
const realPrepare = proto.prepare;
proto.prepare = function (this: unknown, sql: string) {
  const st = realPrepare.call(this, sql) as Record<string, (...a: unknown[]) => unknown>;
  for (const m of ["run", "get", "all", "values"]) {
    const real = st[m];
    if (typeof real !== "function") continue;
    st[m] = (...args: unknown[]) => {
      const t0 = performance.now();
      try {
        return real.apply(st, args);
      } finally {
        const k = sql.replace(/\s+/g, " ").trim().slice(0, 150);
        const e = spent.get(k) ?? { ms: 0, n: 0 };
        e.ms += performance.now() - t0;
        e.n += 1;
        spent.set(k, e);
      }
    };
  }
  return st;
};

const { db, sqlite } = createDatabase(process.env.DATABASE_PATH!);
ensureCustomisationSchema(sqlite);
ensurePerformanceIndexes(sqlite);
const { businessId } = ensureDefaultWorkspace(db);
const custs = sqlite.prepare("SELECT id FROM parties WHERE type = 'customer' ORDER BY id LIMIT 40").all() as Array<{ id: string }>;
const its = sqlite.prepare("SELECT id, sale_rate_ten_k AS r FROM items WHERE current_qty_milli > 5000 ORDER BY id LIMIT 40").all() as Array<{ id: string; r: number }>;
const last = (sqlite.prepare("SELECT MAX(voucher_date) AS d FROM vouchers").get() as { d: string }).d;
spent.clear();
const N = 10;
const t0 = performance.now();
for (let i = 0; i < N; i += 1) {
  createItemVoucher(db, { businessId, voucherType: "sales", voucherDate: last, partyId: custs[i]!.id, lines: [{ itemId: its[i]!.id, qtyMilli: 1000, rateTenK: its[i]!.r, gstRateBps: 1800 }] });
}
const total = performance.now() - t0;
console.log(`total per save: ${(total / N).toFixed(1)} ms`);
const rows = [...spent.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 14);
let sql = 0;
for (const [, v] of spent) sql += v.ms;
console.log(`in SQL per save: ${(sql / N).toFixed(1)} ms`);
for (const [k, v] of rows) console.log(`${(v.ms / N).toFixed(2).padStart(8)} ms  x${(v.n / N).toFixed(1).padStart(5)}  ${k}`);
sqlite.close();

/**
 * Standalone benchmark seed script: seeds 500 parties, 300 items, and 10,000 vouchers
 * (purchases, sales, receipts, payments, journals) with valid double-entry journal lines,
 * stock movements, and bill references into DATABASE_PATH (defaults to a temp file so the
 * live ./data/app.db is NEVER touched unless explicitly requested).
 *
 * Run:
 *   DATABASE_PATH=./tmp-10k.db node --experimental-strip-types scripts/seed-10k.ts
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { createDatabase, ensureCustomisationSchema, ensurePerformanceIndexes } from "../src/db/index.ts";
import { runMigrations } from "../src/db/migrate.ts";
import {
  DEFAULT_BUSINESS_ID,
  seedChartOfAccounts,
} from "../src/db/seed/chart-of-accounts.ts";
import { businesses, financialYears } from "../src/db/schema/core.ts";
import { units, items, stockMovements } from "../src/db/schema/inventory.ts";
import {
  accountGroups,
  accounts,
  billReferences,
  journalLines,
  parties,
  voucherLines,
  vouchers,
} from "../src/db/schema/accounting.ts";
import { eq, and } from "drizzle-orm";

// Sizes can be set from outside for the 100,000 and 500,000-voucher measurements:
//   SEED_VOUCHERS=500000 SEED_PARTIES=20000 SEED_ITEMS=5000
const envInt = (name: string, fallback: number) => {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const TOTAL_PARTIES = envInt("SEED_PARTIES", 500);
const TOTAL_ITEMS = envInt("SEED_ITEMS", 300);
const TOTAL_VOUCHERS = envInt("SEED_VOUCHERS", 10_000);
const CUSTOMERS = Math.round(TOTAL_PARTIES * 0.7);
const SUPPLIERS = TOTAL_PARTIES - CUSTOMERS;

function id(prefix: string, n: number) {
  return `${prefix}_b10k_${n}`;
}

export function seed10k(dbPath: string): {
  dbPath: string;
  parties: number;
  items: number;
  vouchers: number;
  elapsedMs: number;
} {
  const dir = path.dirname(path.resolve(dbPath));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  for (const suffix of ["-wal", "-shm"]) {
    if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
  }

  const t0 = performance.now();
  const { db, sqlite } = createDatabase(dbPath);
  try {
    runMigrations(db);
    seedChartOfAccounts(db, { businessId: DEFAULT_BUSINESS_ID });
    // A registered business, so the sales that are timed carry GST like the seeded ones.
    sqlite.prepare("UPDATE businesses SET gstin = '07AAACT1234F1ZT' WHERE id = ?").run(DEFAULT_BUSINESS_ID);
    const businessId = DEFAULT_BUSINESS_ID;
    const biz = db.select().from(businesses).where(eq(businesses.id, businessId)).get()!;
    const fy = db
      .select()
      .from(financialYears)
      .where(and(eq(financialYears.businessId, businessId), eq(financialYears.isCurrent, 1)))
      .get()!;
    const fyId = fy.id;
    const stateCode = biz.stateCode;
    const getAcc = (code: string) =>
      db
        .select()
        .from(accounts)
        .where(and(eq(accounts.businessId, businessId), eq(accounts.code, code)))
        .get()!;
    const now = new Date().toISOString();

    const debtorGrp = db
      .select({ id: accountGroups.id })
      .from(accountGroups)
      .where(and(eq(accountGroups.businessId, businessId), eq(accountGroups.code, "SUNDRY_DEBTORS")))
      .get()!;
    const creditorGrp = db
      .select({ id: accountGroups.id })
      .from(accountGroups)
      .where(and(eq(accountGroups.businessId, businessId), eq(accountGroups.code, "SUNDRY_CREDITORS")))
      .get()!;
    const pcsUnit = db
      .select({ id: units.id })
      .from(units)
      .where(and(eq(units.businessId, businessId), eq(units.code, "PCS")))
      .get()!;

    const stockAcc = getAcc("STOCK");
    const salesAcc = getAcc("SALES_TAXABLE");
    const cogsAcc = getAcc("COGS");
    const cashAcc = getAcc("CASH");
    const cgstOut = getAcc("GST_OUT_CGST");
    const sgstOut = getAcc("GST_OUT_SGST");
    const cgstIn = getAcc("GST_IN_CGST");
    const sgstIn = getAcc("GST_IN_SGST");
    const rentAcc = getAcc("RENT");

    sqlite.pragma("synchronous = OFF");
    sqlite.pragma("journal_mode = WAL");

    const insertAccount = sqlite.prepare(`
      INSERT INTO accounts (id, business_id, group_id, code, name, is_system, is_party_ledger, is_bank_account, opening_balance_paise, opening_balance_side, is_active, is_demo, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 0, 1, 0, 0, ?, 1, 0, ?, ?)
    `);
    const insertParty = sqlite.prepare(`
      INSERT INTO parties (id, business_id, account_id, type, name, state_code, gst_registration_type, credit_days, credit_limit_paise, opening_balance_paise, opening_balance_side, is_active, is_demo, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'regular', 30, 0, 0, ?, 1, 0, ?, ?)
    `);
    const insertItem = sqlite.prepare(`
      INSERT INTO items (id, business_id, sku, name, hsn_sac, item_type, taxability, gst_rate_bps, cess_rate_bps, base_unit_id, sale_rate_ten_k, purchase_rate_ten_k, is_tax_inclusive_sale, is_tax_inclusive_purchase, opening_qty_milli, opening_rate_ten_k, opening_value_paise, current_qty_milli, avg_cost_ten_k, low_stock_milli, batch_tracking_enabled, serial_tracking_enabled, is_active, is_demo, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'goods', 'taxable', 1800, 0, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?, 5000, 0, 0, 1, 0, ?, ?)
    `);
    const insertVoucher = sqlite.prepare(`
      INSERT INTO vouchers (id, business_id, financial_year_id, voucher_type, voucher_number, voucher_date, due_date, party_id, place_of_supply_state_code, is_interstate, is_reverse_charge, supply_type, subtotal_paise, discount_total_paise, taxable_total_paise, cgst_total_paise, sgst_total_paise, igst_total_paise, cess_total_paise, round_off_paise, grand_total_paise, status, narration, source_type, is_demo, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'taxable', ?, 0, ?, ?, ?, 0, 0, 0, ?, 'posted', ?, 'manual', 0, 'Bench', ?, ?)
    `);
    const insertVoucherLine = sqlite.prepare(`
      INSERT INTO voucher_lines (id, voucher_id, line_no, item_id, description, hsn_sac, qty_milli, unit_id, rate_ten_k, is_tax_inclusive, gross_amount_paise, discount_paise, taxable_value_paise, taxability, gst_rate_bps, cess_rate_bps, cgst_paise, sgst_paise, igst_paise, cess_paise, line_total_paise, cogs_paise)
      VALUES (?, ?, 1, ?, ?, '8517', ?, ?, ?, 0, ?, 0, ?, 'taxable', 1800, 0, ?, ?, 0, 0, ?, ?)
    `);
    const insertJournal = sqlite.prepare(`
      INSERT INTO journal_lines (id, business_id, voucher_id, account_id, party_id, line_date, debit_paise, credit_paise, narration, is_reversal, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `);
    const insertStockMov = sqlite.prepare(`
      INSERT INTO stock_movements (id, business_id, item_id, voucher_id, voucher_line_id, movement_type, movement_date, movement_seq, qty_milli, unit_rate_ten_k, value_paise, running_qty_milli, running_value_paise, running_avg_cost_ten_k, cogs_paise, is_reversed, is_demo, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
    `);
    const insertBillRef = sqlite.prepare(`
      INSERT INTO bill_references (id, business_id, party_id, voucher_id, ref_number, ref_date, due_date, direction, original_amount_paise, settled_amount_paise, status, is_opening, is_demo, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'open', 0, 0, ?, ?)
    `);
    const updateItemQty = sqlite.prepare(`UPDATE items SET current_qty_milli = ?, avg_cost_ten_k = ? WHERE id = ?`);

    const tx = sqlite.transaction(() => {
      const partyIds: Array<{ id: string; accountId: string; type: "customer" | "supplier" }> = [];
      for (let i = 1; i <= TOTAL_PARTIES; i++) {
        const isCust = i <= CUSTOMERS;
        const type = isCust ? "customer" : "supplier";
        const pId = id("pty", i);
        const aId = id("acc", i);
        const name = `${isCust ? "Customer" : "Supplier"} Trader ${String(i).padStart(3, "0")}`;
        insertAccount.run(aId, businessId, isCust ? debtorGrp.id : creditorGrp.id, `PTY_B10K_${i}`, name, isCust ? "dr" : "cr", now, now);
        insertParty.run(pId, businessId, aId, type, name, stateCode, isCust ? "dr" : "cr", now, now);
        partyIds.push({ id: pId, accountId: aId, type });
      }

      const itemState: Array<{ id: string; name: string; costPaise: number; sellPaise: number; qtyMilli: number; valPaise: number }> = [];
      for (let i = 1; i <= TOTAL_ITEMS; i++) {
        const iId = id("itm", i);
        const name = `Product Item ${String(i).padStart(3, "0")}`;
        const costPaise = 10000 + (i % 50) * 500; // ₹100 - ₹345
        const sellPaise = Math.round(costPaise * 1.4);
        insertItem.run(iId, businessId, `SKU-${String(i).padStart(4, "0")}`, name, `8517${String(i % 90 + 10)}`, pcsUnit.id, sellPaise * 100, costPaise * 100, 0, costPaise * 100, now, now);
        itemState.push({ id: iId, name, costPaise, sellPaise, qtyMilli: 0, valPaise: 0 });
      }

      const startMs = Date.UTC(2026, 3, 1); // 2026-04-01
      const dateStr = (dayOffset: number) => new Date(startMs + dayOffset * 86_400_000).toISOString().slice(0, 10);

      let seqPurch = 0;
      let seqSales = 0;
      let seqRec = 0;
      let seqPay = 0;
      let seqJnl = 0;
      let jIdCounter = 0;
      let mIdCounter = 0;

      for (let i = 1; i <= TOTAL_VOUCHERS; i++) {
        // Spread monotonically across 300 days (2026-04-01 .. 2027-01-25)
        const dayOffset = Math.floor(((i - 1) / TOTAL_VOUCHERS) * 300);
        const vDate = dateStr(dayOffset);
        const dueDate = dateStr(dayOffset + 30);
        const ts = new Date(startMs + dayOffset * 86_400_000 + (i % 86_400) * 1000).toISOString();
        const vId = id("vch", i);

        // First 600 vouchers are purchases (2 per item) so stock is healthy; rest mix sales/purchase/receipt/payment/journal
        const mod = i <= TOTAL_ITEMS * 2 ? 0 : i % 10;
        if (mod <= 1) {
          // Purchase
          seqPurch++;
          const it = itemState[(i - 1) % TOTAL_ITEMS]!;
          const p = partyIds[CUSTOMERS + ((i - 1) % SUPPLIERS)]!;
          const qtyUnits = 20;
          const qtyMilli = qtyUnits * 1000;
          const taxable = qtyUnits * it.costPaise;
          const cgst = Math.round(taxable * 0.09);
          const sgst = cgst;
          const grand = taxable + cgst + sgst;
          const vNo = `PUR/${String(seqPurch).padStart(5, "0")}`;
          const vlId = id("vl", i);
          it.qtyMilli += qtyMilli;
          it.valPaise += taxable;

          insertVoucher.run(vId, businessId, fyId, "purchase", vNo, vDate, dueDate, p.id, stateCode, taxable, taxable, cgst, sgst, grand, `Purchase ${vNo}`, ts, ts);
          insertVoucherLine.run(vlId, vId, it.id, it.name, qtyMilli, pcsUnit.id, it.costPaise * 100, taxable, taxable, cgst, sgst, grand, 0);
          insertStockMov.run(id("stm", ++mIdCounter), businessId, it.id, vId, vlId, "purchase", vDate, qtyMilli, it.costPaise * 100, taxable, it.qtyMilli, it.valPaise, it.costPaise * 100, 0, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, stockAcc.id, null, vDate, taxable, 0, vNo, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, cgstIn.id, null, vDate, cgst, 0, vNo, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, sgstIn.id, null, vDate, sgst, 0, vNo, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, p.accountId, p.id, vDate, 0, grand, vNo, ts);
          insertBillRef.run(id("brf", i), businessId, p.id, vId, vNo, vDate, dueDate, "payable", grand, ts, ts);
        } else if (mod <= 6) {
          // Sales
          seqSales++;
          const it = itemState[(i - 1) % TOTAL_ITEMS]!;
          const p = partyIds[(i - 1) % CUSTOMERS]!;
          const qtyUnits = 2;
          const qtyMilli = qtyUnits * 1000;
          const taxable = qtyUnits * it.sellPaise;
          const cgst = Math.round(taxable * 0.09);
          const sgst = cgst;
          const grand = taxable + cgst + sgst;
          const cogs = qtyUnits * it.costPaise;
          const vNo = `INV/${String(seqSales).padStart(5, "0")}`;
          const vlId = id("vl", i);
          it.qtyMilli -= qtyMilli;
          it.valPaise -= cogs;

          insertVoucher.run(vId, businessId, fyId, "sales", vNo, vDate, dueDate, p.id, stateCode, taxable, taxable, cgst, sgst, grand, `Sale ${vNo}`, ts, ts);
          insertVoucherLine.run(vlId, vId, it.id, it.name, qtyMilli, pcsUnit.id, it.sellPaise * 100, taxable, taxable, cgst, sgst, grand, cogs);
          insertStockMov.run(id("stm", ++mIdCounter), businessId, it.id, vId, vlId, "sale", vDate, -qtyMilli, it.costPaise * 100, cogs, it.qtyMilli, it.valPaise, it.costPaise * 100, cogs, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, p.accountId, p.id, vDate, grand, 0, vNo, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, salesAcc.id, null, vDate, 0, taxable, vNo, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, cgstOut.id, null, vDate, 0, cgst, vNo, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, sgstOut.id, null, vDate, 0, sgst, vNo, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, cogsAcc.id, null, vDate, cogs, 0, `COGS ${vNo}`, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, stockAcc.id, null, vDate, 0, cogs, `Stock out ${vNo}`, ts);
          insertBillRef.run(id("brf", i), businessId, p.id, vId, vNo, vDate, dueDate, "receivable", grand, ts, ts);
        } else if (mod === 7) {
          seqRec++;
          const p = partyIds[(i - 1) % CUSTOMERS]!;
          const amt = 50000;
          const vNo = `RCP/${String(seqRec).padStart(5, "0")}`;
          insertVoucher.run(vId, businessId, fyId, "receipt", vNo, vDate, vDate, p.id, stateCode, amt, amt, 0, 0, amt, `Receipt ${vNo}`, ts, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, cashAcc.id, null, vDate, amt, 0, vNo, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, p.accountId, p.id, vDate, 0, amt, vNo, ts);
        } else if (mod === 8) {
          seqPay++;
          const p = partyIds[CUSTOMERS + ((i - 1) % SUPPLIERS)]!;
          const amt = 40000;
          const vNo = `PMT/${String(seqPay).padStart(5, "0")}`;
          insertVoucher.run(vId, businessId, fyId, "payment", vNo, vDate, vDate, p.id, stateCode, amt, amt, 0, 0, amt, `Payment ${vNo}`, ts, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, p.accountId, p.id, vDate, amt, 0, vNo, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, cashAcc.id, null, vDate, 0, amt, vNo, ts);
        } else {
          seqJnl++;
          const amt = 15000;
          const vNo = `JRN/${String(seqJnl).padStart(5, "0")}`;
          insertVoucher.run(vId, businessId, fyId, "journal", vNo, vDate, vDate, null, stateCode, amt, amt, 0, 0, amt, `Rent accrual ${vNo}`, ts, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, rentAcc.id, null, vDate, amt, 0, vNo, ts);
          insertJournal.run(id("jnl", ++jIdCounter), businessId, vId, cashAcc.id, null, vDate, 0, amt, vNo, ts);
        }
      }

      for (const it of itemState) {
        updateItemQty.run(it.qtyMilli, it.costPaise * 100, it.id);
      }
    });

    tx();
    sqlite.pragma("synchronous = NORMAL");
    ensurePerformanceIndexes(sqlite);
    // As the app does when it opens the books: the search index and month totals are brought up to date.
    ensureCustomisationSchema(sqlite);
    sqlite.pragma("ANALYZE");

    const elapsedMs = Math.round(performance.now() - t0);
    return { dbPath, parties: TOTAL_PARTIES, items: TOTAL_ITEMS, vouchers: TOTAL_VOUCHERS, elapsedMs };
  } finally {
    sqlite.close();
  }
}

const isDirect =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) ===
    path.resolve(decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1"));

if (isDirect) {
  const target =
    process.env.DATABASE_PATH ?? path.join(os.tmpdir(), "accounting-bench-10k.db");
  const res = seed10k(target);
  console.log(
    `Seeded ${res.parties} parties, ${res.items} items, ${res.vouchers} vouchers into ${res.dbPath} in ${res.elapsedMs} ms.`
  );
  // Prevent unused import lint warnings in strip-types runs
  void crypto;
  void items;
  void stockMovements;
  void billReferences;
  void journalLines;
  void parties;
  void voucherLines;
  void vouchers;
  void accounts;
}

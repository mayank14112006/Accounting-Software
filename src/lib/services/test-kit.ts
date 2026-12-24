/**
 * Shared helpers for the stage tests: a throwaway database, a few masters, the five accounting
 * invariants (checked per party), and a random mix of everyday operations that each stage's gate
 * test extends with its own feature. Used only by tests.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { expect } from "vitest";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { attachments } from "@/db/schema/core.ts";
import { accounts, billReferences, parties, vouchers } from "@/db/schema/accounting.ts";
import { bankRows, uploadBatches } from "@/db/schema/imports.ts";
import { getAccountByCode, getAccountLedger, getTrialBalance, newId } from "../accounting/engine.ts";
import { toSignedDrMinusCr } from "../accounting/money.ts";
import { createParty } from "./parties.ts";
import { createItem, listItems, listUnits } from "./items.ts";
import {
  cancelVoucherWithSettlements,
  createItemVoucher,
  createReceiptOrPayment,
  editPostedVoucher,
} from "./vouchers.ts";
import { createBankAccount, parseBankRowMeta, postConfirmedBankRows } from "./bank-import.ts";
import { getProfitAndLoss } from "./reports.ts";
import { computeGstinCheckDigit } from "../accounting/gst.ts";
import { trackedVersusStock } from "../accounting/tracked.ts";

export const BIZ = DEFAULT_BUSINESS_ID;

export function setupTempDb(prefix = "acc-stage-test-") {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(tmpDir, "test.db");
  const { sqlite, db } = createDatabase(dbPath);
  runMigrations(db);
  seedChartOfAccounts(db, { businessId: BIZ, referenceDate: new Date("2026-12-21T00:00:00Z") });
  // The test business is registered for GST (a business with no GSTIN charges none: Round 6 B11).
  const gstinBody = "07AAACT1234F1Z";
  sqlite.prepare("UPDATE businesses SET gstin = ? WHERE id = ?").run(gstinBody + computeGstinCheckDigit(gstinBody), BIZ);
  return {
    db,
    sqlite,
    dbPath,
    tmpDir,
    cleanup: () => {
      try {
        sqlite.close();
      } catch {
        // already closed by the test
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

export type TestDb = ReturnType<typeof setupTempDb>["db"];
export type TestSqlite = ReturnType<typeof setupTempDb>["sqlite"];

export function makeParty(
  db: TestDb,
  name: string,
  type: "customer" | "supplier",
  opts: { stateCode?: string; gstin?: string | null } = {}
) {
  return createParty(db, BIZ, {
    type,
    name,
    gstin: opts.gstin ?? null,
    pan: null,
    gstRegistrationType: opts.gstin ? "regular" : "unregistered",
    stateCode: opts.stateCode ?? "07",
    creditLimitPaise: 0,
    creditDays: 15,
    openingBalancePaise: 0,
    openingBalanceSide: type === "customer" ? "dr" : "cr",
    isActive: true,
  });
}

export function makeGoods(db: TestDb, name: string, gstRateBps = 1800, openingQtyMilli = 100_000) {
  const pcs = listUnits(db, BIZ).find((u) => u.code === "PCS")!;
  return createItem(db, BIZ, {
    sku: null,
    name,
    itemType: "goods",
    taxability: "taxable",
    gstRateBps,
    cessRateBps: 0,
    baseUnitId: pcs.id,
    saleRateTenK: 1_000_000,
    purchaseRateTenK: 600_000,
    isTaxInclusiveSale: false,
    isTaxInclusivePurchase: false,
    openingQtyMilli,
    openingRateTenK: 600_000,
    lowStockMilli: 0,
    isActive: true,
  });
}

/** A bank account with an open statement batch that rows can be added to and posted from. */
export function makeBankBatch(db: TestDb, bankName = "Test Bank") {
  const bank = createBankAccount(db, BIZ, { bankName, accountNumber: String(1_000_000_000 + Math.floor(Math.random() * 8e9)) });
  const now = new Date().toISOString();
  const attId = newId("att");
  const batchId = newId("ubt");
  db.insert(attachments)
    .values({
      id: attId, businessId: BIZ, originalName: "test.csv", mimeType: "text/csv", sizeBytes: 10,
      sha256Hash: newId("sha"), storagePath: "test.csv", category: "bank_statement", isDemo: 0, uploadedBy: "Owner", createdAt: now,
    })
    .run();
  db.insert(uploadBatches)
    .values({
      id: batchId, businessId: BIZ, attachmentId: attId, detectedType: "bank_statement", confirmedType: "bank_statement",
      bankAccountId: bank.id, status: "ready_to_review", totalRows: 0, matchedRows: 0, postedRows: 0, isDemo: 0,
      uploadedBy: "Owner", createdAt: now, updatedAt: now,
    })
    .run();
  let rowIndex = 0;
  const addRow = (row: {
    txnDate: string;
    narration: string;
    debitPaise?: number;
    creditPaise?: number;
    partyId?: string | null;
    accountId?: string | null;
    confirmed?: boolean;
  }) => {
    const id = newId("brw");
    const isIn = (row.creditPaise ?? 0) > 0;
    db.insert(bankRows)
      .values({
        id, businessId: BIZ, batchId, bankAccountId: bank.id, rowIndex: ++rowIndex, txnDate: row.txnDate,
        narration: row.narration, debitPaise: row.debitPaise ?? 0, creditPaise: row.creditPaise ?? 0,
        rowFingerprint: `fp_${id}`, isDuplicate: 0, matchSource: "manual", suggestedAccountId: row.accountId ?? null,
        suggestedPartyId: row.partyId ?? null, suggestedVoucherType: isIn ? "receipt" : "payment", confidenceBps: 9000,
        reviewStatus: row.confirmed === false ? "pending" : "confirmed", createdAt: now, updatedAt: now,
      })
      .run();
    return id;
  };
  return { bank, batchId, addRow };
}

export function ledgerNetCredit(sqlite: TestSqlite, accountId: string): number {
  const row = sqlite
    .prepare("SELECT COALESCE(SUM(credit_paise - debit_paise), 0) AS net FROM journal_lines WHERE account_id = ?")
    .get(accountId) as { net: number };
  return Number(row.net);
}

/** Checks the five accounting invariants; invariant 3 is checked for every party on its own. */
export function assertAllInvariants(db: TestDb, sqlite: TestSqlite): void {
  // 1. Trial balance
  const tb = getTrialBalance(db, { businessId: BIZ, asOfDate: "2099-12-31" });
  expect(tb.totalDebitPaise, "trial balance").toBe(tb.totalCreditPaise);

  // 1b. The kept month totals (which the reports add up) say exactly what the entries say.
  const fromEntries = sqlite.prepare("SELECT account_id AS a, substr(line_date, 1, 7) AS m, SUM(debit_paise) AS d, SUM(credit_paise) AS c, COUNT(*) AS n FROM journal_lines WHERE business_id = ? GROUP BY account_id, substr(line_date, 1, 7) ORDER BY 1, 2").all(BIZ);
  const kept = sqlite.prepare("SELECT account_id AS a, month AS m, debit_paise AS d, credit_paise AS c, line_count AS n FROM account_month_totals WHERE business_id = ? AND line_count > 0 ORDER BY 1, 2").all(BIZ);
  expect(kept, "month totals vs entries").toEqual(fromEntries);
  expect((sqlite.prepare("SELECT COUNT(*) AS n FROM account_month_totals WHERE line_count = 0 AND (debit_paise <> 0 OR credit_paise <> 0)").get() as { n: number }).n, "month totals left behind").toBe(0);

  // 6. For every item that is tracked, the sum of its tracked balances equals its stock quantity.
  for (const r of trackedVersusStock(sqlite, BIZ)) expect(r.trackedMilli, `tracked stock of ${r.name}`).toBe(r.stockMilli);
  expect((sqlite.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE tracked_done = 0").get() as { n: number }).n, "stock movements not settled").toBe(0);

  // 2. Stock-in-Hand ledger = stock summary
  const stockAcc = getAccountByCode(db, BIZ, "STOCK");
  const stockSummary = listItems(db, BIZ)
    .filter((i) => i.itemType === "goods")
    .reduce((s, i) => s + i.stockValuePaise, 0);
  expect(0 - ledgerNetCredit(sqlite, stockAcc.id), "stock ledger vs stock summary").toBe(stockSummary);

  // 3. Per party: ledger = open bills -/+ advances and on-account amounts
  for (const p of db.select().from(parties).where(eq(parties.businessId, BIZ)).all()) {
    const led = getAccountLedger(db, { businessId: BIZ, accountId: p.accountId });
    const ledgerDrMinusCr = toSignedDrMinusCr(led.closingBalancePaise, led.closingBalanceSide);
    const refsNet = db
      .select()
      .from(billReferences)
      .where(and(eq(billReferences.partyId, p.id), eq(billReferences.businessId, BIZ)))
      .all()
      .filter((b) => b.status === "open" || b.status === "partial")
      .reduce((s, b) => {
        const pend = b.originalAmountPaise - b.settledAmountPaise;
        return s + (b.direction === "receivable" ? pend : -pend);
      }, 0);
    const unalloc = sqlite
      .prepare(
        `SELECT ba.direction, ba.amount_paise AS amt FROM bill_allocations ba
         INNER JOIN vouchers v ON v.id = ba.voucher_id
         WHERE ba.party_id = ? AND ba.allocation_type IN ('advance', 'on_account') AND v.status = 'posted'`
      )
      .all(p.id) as Array<{ direction: "dr" | "cr"; amt: number }>;
    const unallocNet = unalloc.reduce((s, u) => s + (u.direction === "dr" ? u.amt : -u.amt), 0);
    expect(refsNet + unallocNet, `party ${p.name}`).toBe(ledgerDrMinusCr);
  }

  // 4. Gross profit = sales - sales returns - cost of goods sold
  const pnl = getProfitAndLoss(db, BIZ, "2000-01-01", "2099-12-31");
  const bal = (code: string) => {
    const acc = db.select().from(accounts).where(and(eq(accounts.businessId, BIZ), eq(accounts.code, code))).get();
    return acc ? ledgerNetCredit(sqlite, acc.id) : 0;
  };
  expect(pnl.grossProfitPaise, "gross profit").toBe(
    bal("SALES_TAXABLE") + bal("SALES_EXEMPT") + bal("SALES_RETURN") + bal("COGS")
  );

  // 5. Every posted bank row has live vouchers behind it
  for (const r of db.select().from(bankRows).where(and(eq(bankRows.businessId, BIZ), eq(bankRows.reviewStatus, "posted"))).all()) {
    expect(r.postedVoucherId, `bank row ${r.narration}`).toBeTruthy();
    const ids = new Set<string>([r.postedVoucherId!, ...(parseBankRowMeta(r.rawJson).postedVoucherIds ?? [])]);
    for (const id of ids) {
      expect(db.select().from(vouchers).where(eq(vouchers.id, id)).get()?.status, `voucher behind ${r.narration}`).toBe("posted");
    }
  }
}

export function makeRandom(seedStart: number) {
  let seed = seedStart;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)]!;
  return { rnd, pick };
}

export interface MixedOpsContext {
  db: TestDb;
  sqlite: TestSqlite;
  customers: ReturnType<typeof makeParty>[];
  suppliers: ReturnType<typeof makeParty>[];
  goods: ReturnType<typeof makeGoods>[];
  cashAccountId: string;
  bankBatch: ReturnType<typeof makeBankBatch>;
  live: Array<{ id: string; type: "sales" | "purchase"; partyId: string }>;
  rnd: () => number;
  pick: <T>(arr: readonly T[]) => T;
}

/**
 * Runs `count` random everyday operations (sales, purchases, receipts, payments, bank imports,
 * credit notes, edits and cancellations). `extraOp` is the stage's own feature; it is called for
 * roughly `extraShare` of the operations and should return true when it did something.
 */
export function runMixedOperations(opts: {
  seed: number;
  count?: number;
  extraShare?: number;
  extraOp?: (ctx: MixedOpsContext, i: number, date: string) => boolean;
  setup?: (ctx: MixedOpsContext) => void;
  prefix?: string;
}) {
  const env = setupTempDb();
  const { db, sqlite } = env;
  const { rnd, pick } = makeRandom(opts.seed);
  const ctx: MixedOpsContext = {
    db,
    sqlite,
    customers: ["A", "B", "C"].map((n) => makeParty(db, `Gate Cust ${n}`, "customer", { stateCode: n === "C" ? "27" : "07" })),
    suppliers: ["A", "B"].map((n) => makeParty(db, `Gate Sup ${n}`, "supplier")),
    goods: [makeGoods(db, "Gate Item 1", 1800, 50_000), makeGoods(db, "Gate Item 2", 500, 50_000)],
    cashAccountId: getAccountByCode(db, BIZ, "CASH").id,
    bankBatch: makeBankBatch(db, "Gate Bank"),
    live: [],
    rnd,
    pick,
  };
  // The everyday mix sells freely, as before round 6; a stage that tests the stock policy sets it in its own setup.
  sqlite.prepare("UPDATE businesses SET negative_stock_policy = 'allow' WHERE id = ?").run(BIZ);
  opts.setup?.(ctx);

  const count = opts.count ?? 500;
  const extraShare = opts.extraOp ? opts.extraShare ?? 0.25 : 0;
  const stats = { created: 0, edited: 0, cancelled: 0, bankRows: 0, extra: 0, refused: 0 };

  for (let i = 0; i < count; i++) {
    const date = `2026-${String(4 + (Math.floor(i / 28) % 9)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`;
    try {
      if (rnd() < extraShare) {
        if (opts.extraOp!(ctx, i, date)) stats.extra++;
        continue;
      }
      const op = rnd();
      if (op < 0.28) {
        const it = pick(ctx.goods);
        const c = pick(ctx.customers);
        const v = createItemVoucher(db, {
          businessId: BIZ, voucherType: "sales", voucherDate: date, partyId: c.id,
          lines: [{ itemId: it.id, qtyMilli: 1000 * (1 + Math.floor(rnd() * 3)), rateTenK: 1_200_000, gstRateBps: it.gstRateBps }],
        }).voucher;
        ctx.live.push({ id: v.id, type: "sales", partyId: c.id });
        stats.created++;
      } else if (op < 0.48) {
        const it = pick(ctx.goods);
        const s = pick(ctx.suppliers);
        const v = createItemVoucher(db, {
          businessId: BIZ, voucherType: "purchase", voucherDate: date, partyId: s.id, partyBillNo: `G-${i}`,
          lines: [{ itemId: it.id, qtyMilli: 1000 * (2 + Math.floor(rnd() * 6)), rateTenK: 600_000, gstRateBps: it.gstRateBps }],
        }).voucher;
        ctx.live.push({ id: v.id, type: "purchase", partyId: s.id });
        stats.created++;
      } else if (op < 0.58) {
        createReceiptOrPayment(db, {
          businessId: BIZ, voucherType: "receipt", voucherDate: date, cashBankAccountId: ctx.cashAccountId,
          partyId: pick(ctx.customers).id, amountPaise: (50 + Math.floor(rnd() * 300)) * 100,
        });
      } else if (op < 0.66) {
        createReceiptOrPayment(db, {
          businessId: BIZ, voucherType: "payment", voucherDate: date, cashBankAccountId: ctx.cashAccountId,
          partyId: pick(ctx.suppliers).id, amountPaise: (50 + Math.floor(rnd() * 300)) * 100,
        });
      } else if (op < 0.76) {
        const isCust = rnd() < 0.5;
        const party = isCust ? pick(ctx.customers) : pick(ctx.suppliers);
        const amt = (100 + Math.floor(rnd() * 500)) * 100;
        ctx.bankBatch.addRow({
          txnDate: date, narration: `GATE ROW ${i}`, debitPaise: isCust ? 0 : amt, creditPaise: isCust ? amt : 0,
          partyId: party.id, accountId: party.accountId,
        });
        postConfirmedBankRows(db, BIZ, ctx.bankBatch.batchId);
        stats.bankRows++;
      } else if (op < 0.82) {
        // Round 6: a return is of goods that were actually sold, against the bill they were sold on.
        const sold = sqlite
          .prepare(
            `SELECT v.id AS billId, v.party_id AS partyId, l.item_id AS itemId FROM vouchers v JOIN voucher_lines l ON l.voucher_id = v.id
             WHERE v.business_id = ? AND v.voucher_type = 'sales' AND v.status = 'posted' AND v.voucher_date <= ? AND l.item_id IS NOT NULL
             ORDER BY v.created_at DESC LIMIT 20`
          )
          .all(BIZ, date) as Array<{ billId: string; partyId: string; itemId: string }>;
        // (Two random draws, as before round 6, so the rest of the mix keeps its sequence.)
        const anyItem = pick(ctx.goods);
        const anyCustomer = pick(ctx.customers);
        const from = sold.length ? sold[i % sold.length]! : null;
        const it = from ? ctx.goods.find((g) => g.id === from.itemId) ?? anyItem : anyItem;
        createItemVoucher(db, {
          businessId: BIZ, voucherType: "credit_note", voucherDate: date, partyId: from?.partyId ?? anyCustomer.id,
          referenceVoucherId: from?.billId ?? null, narration: "Goods returned",
          lines: [{ itemId: it.id, qtyMilli: 1000, rateTenK: it.saleRateTenK, gstRateBps: it.gstRateBps }],
        });
      } else if (op < 0.92 && ctx.live.length > 0) {
        const target = ctx.live[Math.floor(rnd() * ctx.live.length)]!;
        const existing = db.select().from(vouchers).where(eq(vouchers.id, target.id)).get()!;
        const it = pick(ctx.goods);
        editPostedVoucher(db, BIZ, target.id, {
          voucherDate: existing.voucherDate,
          partyBillNo: existing.partyBillNo,
          lines: [{ itemId: it.id, qtyMilli: 1000 * (1 + Math.floor(rnd() * 4)), rateTenK: target.type === "sales" ? 1_300_000 : 650_000, gstRateBps: it.gstRateBps }],
        });
        stats.edited++;
      } else if (ctx.live.length > 0) {
        const target = ctx.live.splice(Math.floor(rnd() * ctx.live.length), 1)[0]!;
        cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: target.id, reason: "Random cancel" });
        stats.cancelled++;
      }
    } catch (err) {
      // Guards (settled bills, not enough stock and so on) are expected now and then.
      if (process.env.KIT_DEBUG) console.log("[kit refused]", err instanceof Error ? err.message.slice(0, 90) : err);
      stats.refused++;
    }
  }
  return { ...env, ctx, stats };
}

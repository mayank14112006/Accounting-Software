import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { billReferences, journalLines } from "@/db/schema/accounting.ts";
import { getAccountByCode, getTrialBalance } from "../accounting/engine.ts";
import { DuplicateError } from "../accounting/errors.ts";
import { createParty } from "./parties.ts";
import { createItem, getItemById, listUnits } from "./items.ts";
import {
  cancelVoucherWithSettlements,
  createItemVoucher,
  createReceiptOrPayment,
  getAgingBucket,
  listOpenBillsForParty,
} from "./vouchers.ts";
import { clearDemoData, loadDemoData } from "./demo-data.ts";
import { buildUpiPaymentUri, generateQrMatrix } from "../print/upi-qr.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-vouchers-test-"));
  const dbPath = path.join(tmpDir, "test.db");
  const { sqlite, db } = createDatabase(dbPath);
  runMigrations(db);
  seedChartOfAccounts(db, {
    businessId: DEFAULT_BUSINESS_ID,
    referenceDate: new Date("2026-12-19T00:00:00Z"),
  });
  // These tests sell more than is in stock on purpose to check other things; before round 6 that was saved without a question.
  (db as unknown as { $client: { prepare: (q: string) => { run: () => unknown } } }).$client.prepare("UPDATE businesses SET negative_stock_policy = 'allow', gstin = '07AAACT1234F1ZT'").run();
  return {
    db,
    cleanup: () => {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("Phase 2 voucher engine, GST, stock/COGS, bill-wise settlement, demo seed & UPI QR", () => {
  it("handles Sales Invoice (intra/inter), Purchase, back-dated COGS sync, Credit/Debit Notes, warnings & numbering", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const localCust = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Delhi Retail",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07", // same as business default 07 -> CGST+SGST
        creditLimitPaise: 100000, // ₹1,000 limit to test warning
        creditDays: 15,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const interCust = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Mumbai Corp",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "27", // different -> IGST
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const supplier = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "supplier",
        name: "Wholesale Supplier",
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
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "LED Panel",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 1800,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 5000000, // ₹500
        purchaseRateTenK: 2000000, // ₹200
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 0,
        openingRateTenK: 0,
        lowStockMilli: 2000,
        isActive: true,
      });

      // 1. Purchase on Apr 10: 10 pcs @ ₹200 -> avg cost ₹200
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "purchase",
        voucherDate: "2026-04-10",
        partyId: supplier.id,
        partyBillNo: "S-101",
        lines: [{ itemId: item.id, qtyMilli: 10000, rateTenK: 2000000, gstRateBps: 1800 }],
      });

      // 2. Intra-state Sale on Apr 15: 5 pcs @ ₹500 -> CGST+SGST, COGS = 5 * ₹200 = ₹1,000
      const sale1 = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-04-15",
        partyId: localCust.id,
        lines: [{ itemId: item.id, qtyMilli: 5000, rateTenK: 5000000, gstRateBps: 1800 }],
      });
      expect(sale1.voucher.cgstTotalPaise).toBe(22500);
      expect(sale1.voucher.sgstTotalPaise).toBe(22500);
      expect(sale1.voucher.igstTotalPaise).toBe(0);
      expect(sale1.voucher.grandTotalPaise).toBe(295000); // ₹2,950
      expect(sale1.warnings.some((w) => w.code === "CREDIT_LIMIT")).toBe(true);

      // Duplicate number must be blocked
      expect(() => {
        createItemVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "sales",
          voucherDate: "2026-04-16",
          voucherNumber: sale1.voucher.voucherNumber,
          partyId: interCust.id,
          lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 5000000, gstRateBps: 1800 }],
        });
      }).toThrow(DuplicateError);

      // 3. Back-dated Purchase on Apr 05: 10 pcs @ ₹400 -> new avg before Apr 15 becomes ₹300!
      //    So sale1 COGS journal line MUST automatically sync from ₹1,000 to ₹1,500!
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "purchase",
        voucherDate: "2026-04-05",
        partyId: supplier.id,
        partyBillNo: "S-100",
        lines: [{ itemId: item.id, qtyMilli: 10000, rateTenK: 4000000, gstRateBps: 1800 }],
      });

      const cogsAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "COGS");
      const sale1Jl = db
        .select()
        .from(journalLines)
        .where(eq(journalLines.voucherId, sale1.voucher.id))
        .all();
      const updatedCogs = sale1Jl.find((l) => l.accountId === cogsAcc.id && l.debitPaise > 0);
      expect(updatedCogs?.debitPaise).toBe(150000); // 5 × ₹300 = ₹1,500

      // 4. Inter-state Sale below cost & triggering negative stock warning
      const sale2 = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-04-20",
        partyId: interCust.id,
        lines: [{ itemId: item.id, qtyMilli: 20000, rateTenK: 1000000, gstRateBps: 1800 }],
      });
      expect(sale2.voucher.igstTotalPaise).toBe(36000);
      expect(sale2.warnings.some((w) => w.code === "NEGATIVE_STOCK")).toBe(true);
      expect(sale2.warnings.some((w) => w.code === "RATE_BELOW_COST")).toBe(true);

      // 5. Credit Note (sales return 2 pcs) & Debit Note (purchase return 1 pc)
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "credit_note", narration: "Goods returned",
        voucherDate: "2026-04-21",
        partyId: localCust.id,
        lines: [{ itemId: item.id, qtyMilli: 2000, rateTenK: 5000000, gstRateBps: 1800 }],
      });
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "debit_note", narration: "Goods returned",
        voucherDate: "2026-04-22",
        partyId: supplier.id,
        lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 2000000, gstRateBps: 1800 }],
      });

      expect(getItemById(db, DEFAULT_BUSINESS_ID, item.id).currentQtyMilli).toBe(-4000);

      const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID });
      expect(tb.isBalanced).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("supports bill-wise settlement (partial, full, advance, on-account), cancellation restoration & aging", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");
      const cust = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Apex Buyer",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 10,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });

      // Invoice ₹1,000 due 2026-04-11
      const inv = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-04-01",
        partyId: cust.id,
        lines: [{ description: "Consulting", qtyMilli: 1000, rateTenK: 10000000, gstRateBps: 0 }],
      });
      const open1 = listOpenBillsForParty(db, DEFAULT_BUSINESS_ID, cust.id, "2026-05-01");
      expect(open1.length).toBe(1);
      expect(open1[0]?.pendingAmountPaise).toBe(100000);
      expect(open1[0]?.agingBucket).toBe("0_30");

      // Partial receipt ₹400 against_ref + ₹100 advance
      const rcp1 = createReceiptOrPayment(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "receipt",
        voucherDate: "2026-04-15",
        cashBankAccountId: cash.id,
        partyId: cust.id,
        amountPaise: 50000,
        allocations: [
          { allocationType: "against_ref", billReferenceId: open1[0]!.id, amountPaise: 40000 },
          { allocationType: "advance", amountPaise: 10000 },
        ],
      });

      const refAfterPartial = db
        .select()
        .from(billReferences)
        .where(eq(billReferences.id, open1[0]!.id))
        .get()!;
      expect(refAfterPartial.status).toBe("partial");
      expect(refAfterPartial.settledAmountPaise).toBe(40000);

      // Cancel rcp1 -> MUST restore bill back to "open" with settled = 0!
      cancelVoucherWithSettlements(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherId: rcp1.id,
        reason: "Cheque bounced",
      });

      const refAfterCancel = db
        .select()
        .from(billReferences)
        .where(eq(billReferences.id, open1[0]!.id))
        .get()!;
      expect(refAfterCancel.status).toBe("open");
      expect(refAfterCancel.settledAmountPaise).toBe(0);

      // Full settlement + on-account
      createReceiptOrPayment(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "receipt",
        voucherDate: "2026-04-20",
        cashBankAccountId: cash.id,
        partyId: cust.id,
        amountPaise: 120000,
        allocations: [
          { allocationType: "against_ref", billReferenceId: open1[0]!.id, amountPaise: 100000 },
          { allocationType: "on_account", amountPaise: 20000 },
        ],
      });
      const remaining = listOpenBillsForParty(db, DEFAULT_BUSINESS_ID, cust.id);
      // R1 (N8): Invoice is settled; the ₹200 on-account credit appears as its own row so total === ledger balance
      expect(remaining.length).toBe(1);
      expect(remaining[0]!.pendingAmountPaise).toBe(-20000);
      expect(remaining[0]!.status).toBe("on_account");
      expect(inv.voucher.status).toBe("posted");

      // Aging buckets check
      expect(getAgingBucket("2026-04-01", "2026-04-01").agingBucket).toBe("not_due");
      expect(getAgingBucket("2026-04-01", "2026-04-20").agingBucket).toBe("0_30");
      expect(getAgingBucket("2026-04-01", "2026-05-15").agingBucket).toBe("31_60");
      expect(getAgingBucket("2026-04-01", "2026-06-15").agingBucket).toBe("61_90");
      expect(getAgingBucket("2026-04-01", "2026-08-01").agingBucket).toBe("90_plus");
    } finally {
      cleanup();
    }
  });

  it("loads and clears full demo data while keeping Trial Balance strictly balanced", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const loaded = loadDemoData(db, DEFAULT_BUSINESS_ID);
      expect(loaded.loaded).toBe(true);
      expect(loaded.customers).toBe(15);
      expect(loaded.suppliers).toBe(10);
      expect(loaded.items).toBe(50);

      const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID });
      expect(tb.isBalanced).toBe(true);
      expect(tb.differencePaise).toBe(0);

      // Clear demo data -> Trial Balance remains empty & balanced
      clearDemoData(db, DEFAULT_BUSINESS_ID);
      const tbAfter = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID });
      expect(tbAfter.isBalanced).toBe(true);
      expect(tbAfter.totalDebitPaise).toBe(0);
    } finally {
      cleanup();
    }
  });

  it("generates a valid offline UPI URI and QR code matrix", () => {
    const uri = buildUpiPaymentUri({
      upiId: "goyaltrading@hdfcbank",
      payeeName: "Goyal Trading",
      amountPaise: 125050,
      note: "INV/0001",
    });
    expect(uri).toContain("upi://pay?");
    expect(uri).toContain("am=1250.50");
    expect(uri).toContain("cu=INR");

    const matrix = generateQrMatrix(uri);
    expect(matrix).not.toBeNull();
    expect(matrix!.length).toBeGreaterThanOrEqual(21);
    expect(matrix!.length).toBe(matrix![0]!.length);
    // Top-left finder corner module must be dark
    expect(matrix![0]![0]).toBe(true);
    expect(matrix![3]![3]).toBe(true);
    expect(matrix![1]![1]).toBe(false);
  });
});

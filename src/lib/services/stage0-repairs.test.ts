import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { attachments } from "@/db/schema/core.ts";
import { accounts, billAllocations, billReferences, journalLines, parties, vouchers } from "@/db/schema/accounting.ts";
import { bankRows, extractedDocuments, uploadBatches } from "@/db/schema/imports.ts";
import { stockMovements } from "@/db/schema/inventory.ts";
import {
  getAccountByCode,
  getAccountLedger,
  getTrialBalance,
  newId,
} from "../accounting/engine.ts";
import { toSignedDrMinusCr } from "../accounting/money.ts";
import {
  checkOwnerPassword,
  getLoginLockStatus,
  recordFailedLoginAttempt,
  resetLoginAttempts,
  setOwnerPassword,
} from "../auth.ts";
import { createParty } from "./parties.ts";
import { createItem, getItemById, listUnits, recordStockAdjustment, updateItem } from "./items.ts";
import {
  cancelVoucherWithSettlements,
  createItemVoucher,
  createReceiptOrPayment,
  listOpenBillsForParty,
} from "./vouchers.ts";
import {
  createBankAccount,
  postConfirmedBankRows,
} from "./bank-import.ts";
import {
  confirmAndPostExtractedBill,
} from "./bill-import.ts";
import {
  getOutstandingAging,
  getProfitAndLoss,
} from "./reports.ts";
import { updateBusinessProfile } from "./settings.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-stage0-test-"));
  const dbPath = path.join(tmpDir, "test.db");
  const { sqlite, db } = createDatabase(dbPath);
  runMigrations(db);
  seedChartOfAccounts(db, {
    businessId: DEFAULT_BUSINESS_ID,
    referenceDate: new Date("2026-12-21T00:00:00Z"),
  });
  // These tests sell more than is in stock on purpose to check other things; before round 6 that was saved without a question.
  (db as unknown as { $client: { prepare: (q: string) => { run: () => unknown } } }).$client.prepare("UPDATE businesses SET negative_stock_policy = 'allow'").run();
  return {
    db,
    sqlite,
    tmpDir,
    cleanup: () => {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function makeCustomer(db: ReturnType<typeof setupTempDb>["db"], name: string) {
  return createParty(db, DEFAULT_BUSINESS_ID, {
    type: "customer",
    name,
    gstin: null,
    pan: null,
    gstRegistrationType: "unregistered",
    stateCode: "07",
    creditLimitPaise: 0,
    creditDays: 15,
    openingBalancePaise: 0,
    openingBalanceSide: "dr",
    isActive: true,
  });
}

function makeSupplier(db: ReturnType<typeof setupTempDb>["db"], name: string) {
  return createParty(db, DEFAULT_BUSINESS_ID, {
    type: "supplier",
    name,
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
}

describe("Stage 0 repairs (P1-P12, N6)", () => {
  it("P1: bank receipt with no bill link and partial receipt allocations create on_account rows so ledger matches ageing", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = makeCustomer(db, "P1 Customer");
      const bank = createBankAccount(db, DEFAULT_BUSINESS_ID, {
        bankName: "HDFC Test",
        accountNumber: "1234567890",
      });

      // Invoice of ₹4,317.00 (service line so no stock needed)
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-12-01",
        partyId: cust.id,
        applyRoundOff: false,
        lines: [{ description: "Consulting", qtyMilli: 1000, rateTenK: 43170000, gstRateBps: 0 }],
      });

      // Bank import row: ₹61,400.00 received from customer with NO bill link
      const now = new Date().toISOString();
      const attId = newId("att");
      const batchId = newId("ubt");
      const rowId = newId("brw");
      db.insert(attachments)
        .values({
          id: attId,
          businessId: DEFAULT_BUSINESS_ID,
          originalName: "stmt.csv",
          mimeType: "text/csv",
          sizeBytes: 10,
          sha256Hash: "abc123",
          storagePath: "stmt.csv",
          category: "bank_statement",
          isDemo: 0,
          uploadedBy: "Owner",
          createdAt: now,
        })
        .run();
      db.insert(uploadBatches)
        .values({
          id: batchId,
          businessId: DEFAULT_BUSINESS_ID,
          attachmentId: attId,
          detectedType: "bank_statement",
          confirmedType: "bank_statement",
          bankAccountId: bank.id,
          status: "ready_to_review",
          totalRows: 1,
          matchedRows: 1,
          postedRows: 0,
          isDemo: 0,
          uploadedBy: "Owner",
          createdAt: now,
          updatedAt: now,
        })
        .run();
      db.insert(bankRows)
        .values({
          id: rowId,
          businessId: DEFAULT_BUSINESS_ID,
          batchId,
          bankAccountId: bank.id,
          rowIndex: 1,
          txnDate: "2026-12-10",
          narration: "NEFT FROM P1 CUSTOMER",
          debitPaise: 0,
          creditPaise: 6140000,
          rowFingerprint: "fp_p1_1",
          isDuplicate: 0,
          matchSource: "fuzzy_party",
          suggestedAccountId: cust.accountId,
          suggestedPartyId: cust.id,
          suggestedVoucherType: "receipt",
          confidenceBps: 9000,
          reviewStatus: "confirmed",
          createdAt: now,
          updatedAt: now,
        })
        .run();

      const posted = postConfirmedBankRows(db, DEFAULT_BUSINESS_ID, batchId);
      expect(posted.postedCount).toBe(1);

      const ledger = getAccountLedger(db, { businessId: DEFAULT_BUSINESS_ID, accountId: cust.accountId });
      expect(ledger.closingBalancePaise).toBe(5708300); // ₹57,083.00 Cr
      expect(ledger.closingBalanceSide).toBe("cr");

      const aging = getOutstandingAging(db, DEFAULT_BUSINESS_ID, "receivable", "2026-12-21");
      const custRows = aging.rows.filter((r) => r.partyId === cust.id);
      const invRow = custRows.find((r) => r.pendingAmountPaise === 431700);
      const onAccRow = custRows.find((r) => r.pendingAmountPaise === -6140000);
      expect(invRow).toBeDefined();
      expect(onAccRow).toBeDefined();
      expect(custRows.reduce((s, r) => s + r.pendingAmountPaise, 0)).toBe(-5708300);

      // Also verify direct createReceiptOrPayment keeps remainder as on_account
      const cust2 = makeCustomer(db, "P1 Partial");
      const inv2 = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-12-01",
        partyId: cust2.id,
        applyRoundOff: false,
        lines: [{ description: "Fee", qtyMilli: 1000, rateTenK: 10000000, gstRateBps: 0 }],
      }).voucher;
      const ref2 = db
        .select()
        .from(billReferences)
        .where(eq(billReferences.voucherId, inv2.id))
        .get()!;
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");
      const rcp2 = createReceiptOrPayment(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "receipt",
        voucherDate: "2026-12-10",
        cashBankAccountId: cash.id,
        partyId: cust2.id,
        amountPaise: 250000, // ₹2,500
        allocations: [{ allocationType: "against_ref", billReferenceId: ref2.id, amountPaise: 100000 }], // ₹1,000 against bill; ₹1,500 remainder!
      });
      const rcpAllocs = db
        .select()
        .from(billAllocations)
        .where(eq(billAllocations.voucherId, rcp2.id))
        .all();
      expect(rcpAllocs.reduce((s, a) => s + a.amountPaise, 0)).toBe(250000);
      expect(rcpAllocs.some((a) => a.allocationType === "on_account" && a.amountPaise === 150000)).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("P2: refuses wrong-direction settlement (payment to customer against receivable invoice)", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = makeCustomer(db, "P2 Customer");
      const inv = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-12-01",
        partyId: cust.id,
        applyRoundOff: false,
        lines: [{ description: "Goods", qtyMilli: 1000, rateTenK: 10000000, gstRateBps: 0 }],
      }).voucher;
      const ref = db.select().from(billReferences).where(eq(billReferences.voucherId, inv.id)).get()!;
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");

      expect(() =>
        createReceiptOrPayment(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "payment",
          voucherDate: "2026-12-10",
          cashBankAccountId: cash.id,
          partyId: cust.id,
          amountPaise: 100000,
          allocations: [{ allocationType: "against_ref", billReferenceId: ref.id, amountPaise: 100000 }],
        })
      ).toThrow(/payable/i);

      // Reverse: receipt against supplier's payable bill must also be refused
      const sup = makeSupplier(db, "P2 Supplier");
      const bill = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "purchase",
        voucherDate: "2026-12-01",
        partyId: sup.id,
        partyBillNo: "SUP-P2-1",
        applyRoundOff: false,
        lines: [{ description: "Service", qtyMilli: 1000, rateTenK: 10000000, gstRateBps: 0 }],
      }).voucher;
      const supRef = db.select().from(billReferences).where(eq(billReferences.voucherId, bill.id)).get()!;
      expect(() =>
        createReceiptOrPayment(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "receipt",
          voucherDate: "2026-12-10",
          cashBankAccountId: cash.id,
          partyId: sup.id,
          amountPaise: 50000,
          allocations: [{ allocationType: "against_ref", billReferenceId: supRef.id, amountPaise: 50000 }],
        })
      ).toThrow(/receivable/i);
    } finally {
      cleanup();
    }
  });

  it("P4: restarts voucher numbering at 0001 in each financial year", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = makeCustomer(db, "P4 Customer");
      const s26 = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-12-10",
        partyId: cust.id,
        lines: [{ description: "FY26", qtyMilli: 1000, rateTenK: 1000000, gstRateBps: 0 }],
      }).voucher;
      const s27 = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2027-04-01",
        partyId: cust.id,
        lines: [{ description: "FY27", qtyMilli: 1000, rateTenK: 1000000, gstRateBps: 0 }],
      }).voucher;
      const s26_2 = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-12-20",
        partyId: cust.id,
        lines: [{ description: "FY26 second", qtyMilli: 1000, rateTenK: 1000000, gstRateBps: 0 }],
      }).voucher;

      expect(s26.voucherNumber).toBe("INV/0001");
      expect(s27.voucherNumber).toBe("INV/0001");
      expect(s26_2.voucherNumber).toBe("INV/0002");
    } finally {
      cleanup();
    }
  });

  it("P5: refuses dates before booksBeginFrom and refuses far-future date 2099-01-01 without confirmation", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = makeCustomer(db, "P5 Customer");
      updateBusinessProfile(db, DEFAULT_BUSINESS_ID, { booksBeginFrom: "2026-04-01" } as never);

      expect(() =>
        createItemVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "sales",
          voucherDate: "2026-03-31",
          partyId: cust.id,
          lines: [{ description: "Before books", qtyMilli: 1000, rateTenK: 1000000, gstRateBps: 0 }],
        })
      ).toThrow(/books begin/i);

      expect(() =>
        createItemVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "sales",
          voucherDate: "2099-01-01",
          partyId: cust.id,
          enforceDateGuard: true,
          lines: [{ description: "Far future", qtyMilli: 1000, rateTenK: 1000000, gstRateBps: 0 }],
        } as never)
      ).toThrow(/confirm/i);

      const okFuture = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2099-01-01",
        partyId: cust.id,
        enforceDateGuard: true,
        confirmUnusualDate: true,
        lines: [{ description: "Confirmed future", qtyMilli: 1000, rateTenK: 1000000, gstRateBps: 0 }],
      } as never);
      expect(okFuture.voucher.voucherDate).toBe("2099-01-01");
    } finally {
      cleanup();
    }
  });

  it("P6: stock adjustments follow negative-stock policy (warn/block)", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "P6 Widget",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 1800,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 1000000,
        purchaseRateTenK: 500000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 2000,
        openingRateTenK: 500000,
        lowStockMilli: 0,
        isActive: true,
      });

      updateBusinessProfile(db, DEFAULT_BUSINESS_ID, { gstin: null, pan: null, negativeStockPolicy: "block" });
      expect(() =>
        recordStockAdjustment(db, DEFAULT_BUSINESS_ID, item.id, {
          adjustmentDate: "2026-12-20",
          adjustmentType: "decrease",
          qtyMilli: 5000,
          rateTenK: 500000,
          reason: "Damaged stock",
        })
      ).toThrow(/negative stock|not enough stock/i);

      updateBusinessProfile(db, DEFAULT_BUSINESS_ID, { gstin: null, pan: null, negativeStockPolicy: "warn" });
      expect(() =>
        recordStockAdjustment(db, DEFAULT_BUSINESS_ID, item.id, {
          adjustmentDate: "2026-12-20",
          adjustmentType: "decrease",
          qtyMilli: 5000,
          rateTenK: 500000,
          reason: "Damaged stock",
        })
      ).toThrow(/negative stock/i);

      const res = recordStockAdjustment(
        db,
        DEFAULT_BUSINESS_ID,
        item.id,
        {
          adjustmentDate: "2026-12-20",
          adjustmentType: "decrease",
          qtyMilli: 5000,
          rateTenK: 500000,
          reason: "Damaged stock",
        },
        { confirmNegativeStock: true } as never
      );
      expect(res.hasNegativeStock).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("P7: refuses base unit change after stock movements unless conversion factor is applied", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const units = listUnits(db, DEFAULT_BUSINESS_ID);
      const box = units.find((u) => u.code === "BOX") ?? units[0]!;
      const pcs = units.find((u) => u.code === "PCS") ?? units[1]!;
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "P7 Tiles",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 1800,
        cessRateBps: 0,
        baseUnitId: box.id,
        saleRateTenK: 10000000, // ₹1,000 / box
        purchaseRateTenK: 5000000, // ₹500 / box
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 3000, // 3 boxes = ₹1,500
        openingRateTenK: 5000000,
        lowStockMilli: 0,
        isActive: true,
      });

      expect(() =>
        updateItem(db, DEFAULT_BUSINESS_ID, item.id, { baseUnitId: pcs.id })
      ).toThrow(/conversion factor/i);

      const converted = updateItem(
        db,
        DEFAULT_BUSINESS_ID,
        item.id,
        { baseUnitId: pcs.id },
        { unitConversionFactor: 10 } as never
      );
      expect(converted.baseUnitId).toBe(pcs.id);
      expect(converted.currentQtyMilli).toBe(30000); // 30 pcs
      expect(converted.avgCostTenK).toBe(500000); // ₹50 / pc
      expect(converted.stockValuePaise).toBe(150000); // ₹1,500 preserved!
      const movs = db
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.itemId, item.id))
        .all();
      expect(movs[0]!.qtyMilli).toBe(30000);
      expect(movs[0]!.valuePaise).toBe(150000);
    } finally {
      cleanup();
    }
  });

  it("P10: locks sign-in per source IP/key without locking other sources", () => {
    const { db, cleanup } = setupTempDb();
    try {
      setOwnerPassword(db, DEFAULT_BUSINESS_ID, "StrongPass#1");
      for (let i = 0; i < 5; i++) {
        recordFailedLoginAttempt(db, DEFAULT_BUSINESS_ID, "10.0.0.1" as never);
      }
      expect(getLoginLockStatus(db, DEFAULT_BUSINESS_ID, "10.0.0.1" as never).locked).toBe(true);
      expect(getLoginLockStatus(db, DEFAULT_BUSINESS_ID, "10.0.0.2" as never).locked).toBe(false);
      expect(checkOwnerPassword(db, DEFAULT_BUSINESS_ID, "StrongPass#1")).toBe(true);
      resetLoginAttempts(db, DEFAULT_BUSINESS_ID, "10.0.0.1" as never);
      expect(getLoginLockStatus(db, DEFAULT_BUSINESS_ID, "10.0.0.1" as never).locked).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("P11: rejects absurd amounts with a plain rupee maximum message (no JS safe integer wording)", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = makeCustomer(db, "P11 Customer");
      let caught = "";
      try {
        createItemVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "sales",
          voucherDate: "2026-12-20",
          partyId: cust.id,
          lines: [{ description: "Huge", qtyMilli: 1000, rateTenK: 9_999_999_999_0000, gstRateBps: 0 }],
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      expect(caught).toMatch(/99,99,99,999|too large/i);
      expect(caught).not.toMatch(/safe integer/i);
    } finally {
      cleanup();
    }
  });

  it("P12: zero-value bills never appear as open bills or in ageing", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = makeCustomer(db, "P12 Customer");
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-12-20",
        partyId: cust.id,
        applyRoundOff: false,
        lines: [{ description: "Free sample", qtyMilli: 1000, rateTenK: 0, gstRateBps: 0 }],
        confirmFreeOfCharge: true,
      });

      const openBills = listOpenBillsForParty(db, DEFAULT_BUSINESS_ID, cust.id, "2026-12-21");
      expect(openBills.length).toBe(0);
      const aging = getOutstandingAging(db, DEFAULT_BUSINESS_ID, "receivable", "2026-12-21");
      expect(aging.rows.filter((r) => r.partyId === cust.id).length).toBe(0);
    } finally {
      cleanup();
    }
  });

  it("N6: posts a 6-line bill by hand and refuses duplicate supplier bill number", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const sup = makeSupplier(db, "N6 Supplier");
      const now = new Date().toISOString();
      const createBatch = () => {
        const attId = newId("att");
        const batchId = newId("ubt");
        const docId = newId("edc");
        db.insert(attachments)
          .values({
            id: attId,
            businessId: DEFAULT_BUSINESS_ID,
            originalName: "bill.jpg",
            mimeType: "image/jpeg",
            sizeBytes: 100,
            sha256Hash: newId("hsh"),
            storagePath: "bill.jpg",
            category: "bill",
            isDemo: 0,
            uploadedBy: "Owner",
            createdAt: now,
          })
          .run();
        db.insert(uploadBatches)
          .values({
            id: batchId,
            businessId: DEFAULT_BUSINESS_ID,
            attachmentId: attId,
            detectedType: "bill",
            confirmedType: "bill",
            status: "needs_manual_entry",
            totalRows: 1,
            matchedRows: 0,
            postedRows: 0,
            isDemo: 0,
            uploadedBy: "Owner",
            createdAt: now,
            updatedAt: now,
          })
          .run();
        db.insert(extractedDocuments)
          .values({
            id: docId,
            businessId: DEFAULT_BUSINESS_ID,
            batchId,
            attachmentId: attId,
            documentKind: "purchase_bill",
            hasTotalMismatch: 0,
            reviewStatus: "pending",
            createdAt: now,
            updatedAt: now,
          })
          .run();
        return batchId;
      };

      const batch1 = createBatch();
      const sixLines = Array.from({ length: 6 }, (_, i) => ({
        description: `Line item ${i + 1}`,
        hsnSac: "8536",
        qtyMilli: (i + 1) * 1000,
        rateTenK: 1000000, // ₹100
        gstRateBps: 1800,
      }));
      const posted1 = confirmAndPostExtractedBill(db, DEFAULT_BUSINESS_ID, batch1, {
        voucherType: "purchase",
        partyId: sup.id,
        voucherDate: "2026-12-20",
        partyBillNo: "SUP/INV/009",
        lines: sixLines,
      });
      expect(posted1.voucher.status).toBe("posted");
      expect(posted1.voucher.taxableTotalPaise).toBe(210000); // (1+2+3+4+5+6)*100 = 2100

      // Duplicate supplier bill number must be refused
      const batch2 = createBatch();
      expect(() =>
        confirmAndPostExtractedBill(db, DEFAULT_BUSINESS_ID, batch2, {
          voucherType: "purchase",
          partyId: sup.id,
          voucherDate: "2026-12-21",
          partyBillNo: "SUP/INV/009",
          lines: [{ description: "Dup", qtyMilli: 1000, rateTenK: 1000000, gstRateBps: 1800 }],
        })
      ).toThrow(/already entered|already exists|duplicate/i);
    } finally {
      cleanup();
    }
  });

  it("P3: ageing export route and reports page have no hard-coded 2027-03-31 fallback", () => {
    const exportSrc = fs.readFileSync(
      path.join(process.cwd(), "src/app/api/reports/[key]/export/route.ts"),
      "utf8"
    );
    const reportPageSrc = fs.readFileSync(
      path.join(process.cwd(), "src/app/reports/[key]/page.tsx"),
      "utf8"
    );
    const hubSrc = fs.readFileSync(
      path.join(process.cwd(), "src/app/reports/page.tsx"),
      "utf8"
    );
    expect(exportSrc).not.toContain("2027-03-31");
    expect(reportPageSrc).not.toContain("2027-03-31");
    expect(hubSrc).not.toContain("2027-03-31");
    expect(exportSrc).toContain("getTodayIST()");
  });

  it("Gate invariant check: 500 random mixed operations preserve all 5 invariants per party", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");
      const bank = createBankAccount(db, DEFAULT_BUSINESS_ID, {
        bankName: "Inv Test Bank",
        accountNumber: "9988776655",
      });
      const customers = [
        makeCustomer(db, "Gate Cust A"),
        makeCustomer(db, "Gate Cust B"),
        makeCustomer(db, "Gate Cust C"),
      ];
      const suppliers = [
        makeSupplier(db, "Gate Sup A"),
        makeSupplier(db, "Gate Sup B"),
      ];
      const goods = [
        createItem(db, DEFAULT_BUSINESS_ID, {
          sku: null,
          name: "Gate Item 1",
          itemType: "goods",
          taxability: "taxable",
          gstRateBps: 1800,
          cessRateBps: 0,
          baseUnitId: pcs.id,
          saleRateTenK: 1500000,
          purchaseRateTenK: 1000000,
          isTaxInclusiveSale: false,
          isTaxInclusivePurchase: false,
          openingQtyMilli: 50000,
          openingRateTenK: 1000000,
          lowStockMilli: 0,
          isActive: true,
        }),
        createItem(db, DEFAULT_BUSINESS_ID, {
          sku: null,
          name: "Gate Item 2",
          itemType: "goods",
          taxability: "taxable",
          gstRateBps: 500,
          cessRateBps: 0,
          baseUnitId: pcs.id,
          saleRateTenK: 800000,
          purchaseRateTenK: 500000,
          isTaxInclusiveSale: false,
          isTaxInclusivePurchase: false,
          openingQtyMilli: 50000,
          openingRateTenK: 500000,
          lowStockMilli: 0,
          isActive: true,
        }),
      ];

      // Deterministic PRNG
      let seed = 421337;
      const nextRand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
      const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(nextRand() * arr.length)]!;

      const liveVouchers: string[] = [];
      const bankAttId = newId("att");
      const bankBatchId = newId("ubt");
      const now = new Date().toISOString();
      db.insert(attachments)
        .values({
          id: bankAttId,
          businessId: DEFAULT_BUSINESS_ID,
          originalName: "gate.csv",
          mimeType: "text/csv",
          sizeBytes: 10,
          sha256Hash: "gate_fp",
          storagePath: "gate.csv",
          category: "bank_statement",
          isDemo: 0,
          uploadedBy: "Owner",
          createdAt: now,
        })
        .run();
      db.insert(uploadBatches)
        .values({
          id: bankBatchId,
          businessId: DEFAULT_BUSINESS_ID,
          attachmentId: bankAttId,
          detectedType: "bank_statement",
          confirmedType: "bank_statement",
          bankAccountId: bank.id,
          status: "ready_to_review",
          totalRows: 0,
          matchedRows: 0,
          postedRows: 0,
          isDemo: 0,
          uploadedBy: "Owner",
          createdAt: now,
          updatedAt: now,
        })
        .run();

      for (let i = 0; i < 500; i++) {
        const day = String(1 + (i % 28)).padStart(2, "0");
        const month = String(4 + (Math.floor(i / 28) % 9)).padStart(2, "0");
        const date = `2026-${month}-${day}`;
        const op = nextRand();
        try {
          if (op < 0.28) {
            const c = pick(customers);
            const it = pick(goods);
            const v = createItemVoucher(db, {
              businessId: DEFAULT_BUSINESS_ID,
              voucherType: "sales",
              voucherDate: date,
              partyId: c.id,
              lines: [
                {
                  itemId: it.id,
                  qtyMilli: (1 + Math.floor(nextRand() * 3)) * 1000,
                  rateTenK: (120 + Math.floor(nextRand() * 80)) * 10000,
                  gstRateBps: it.gstRateBps,
                },
              ],
            }).voucher;
            liveVouchers.push(v.id);
          } else if (op < 0.50) {
            const s = pick(suppliers);
            const it = pick(goods);
            const v = createItemVoucher(db, {
              businessId: DEFAULT_BUSINESS_ID,
              voucherType: "purchase",
              voucherDate: date,
              partyId: s.id,
              partyBillNo: `GB-${i}`,
              lines: [
                {
                  itemId: it.id,
                  qtyMilli: (2 + Math.floor(nextRand() * 5)) * 1000,
                  rateTenK: (60 + Math.floor(nextRand() * 60)) * 10000,
                  gstRateBps: it.gstRateBps,
                },
              ],
            }).voucher;
            liveVouchers.push(v.id);
          } else if (op < 0.65) {
            const c = pick(customers);
            const r = createReceiptOrPayment(db, {
              businessId: DEFAULT_BUSINESS_ID,
              voucherType: "receipt",
              voucherDate: date,
              cashBankAccountId: nextRand() < 0.5 ? cash.id : bank.accountId,
              partyId: c.id,
              amountPaise: (50 + Math.floor(nextRand() * 200)) * 100,
            });
            liveVouchers.push(r.id);
          } else if (op < 0.78) {
            const s = pick(suppliers);
            const p = createReceiptOrPayment(db, {
              businessId: DEFAULT_BUSINESS_ID,
              voucherType: "payment",
              voucherDate: date,
              cashBankAccountId: nextRand() < 0.5 ? cash.id : bank.accountId,
              partyId: s.id,
              amountPaise: (50 + Math.floor(nextRand() * 200)) * 100,
            });
            liveVouchers.push(p.id);
          } else if (op < 0.86) {
            // Bank import row for random customer or supplier
            const isCust = nextRand() < 0.5;
            const party = isCust ? pick(customers) : pick(suppliers);
            const brId = newId("brw");
            const amt = (100 + Math.floor(nextRand() * 500)) * 100;
            db.insert(bankRows)
              .values({
                id: brId,
                businessId: DEFAULT_BUSINESS_ID,
                batchId: bankBatchId,
                bankAccountId: bank.id,
                rowIndex: i + 1,
                txnDate: date,
                narration: `GATE ROW ${i}`,
                debitPaise: isCust ? 0 : amt,
                creditPaise: isCust ? amt : 0,
                rowFingerprint: `gate_fp_${i}`,
                isDuplicate: 0,
                matchSource: "fuzzy_party",
                suggestedAccountId: party.accountId,
                suggestedPartyId: party.id,
                suggestedVoucherType: isCust ? "receipt" : "payment",
                confidenceBps: 9000,
                reviewStatus: "confirmed",
                createdAt: now,
                updatedAt: now,
              })
              .run();
            postConfirmedBankRows(db, DEFAULT_BUSINESS_ID, bankBatchId);
          } else if (op < 0.93) {
            const c = pick(customers);
            const it = pick(goods);
            createItemVoucher(db, {
              businessId: DEFAULT_BUSINESS_ID,
              voucherType: "credit_note",
              voucherDate: date,
              partyId: c.id,
              lines: [{ itemId: it.id, qtyMilli: 1000, rateTenK: it.saleRateTenK, gstRateBps: it.gstRateBps }],
            });
          } else if (liveVouchers.length > 0) {
            const vid = liveVouchers.pop()!;
            cancelVoucherWithSettlements(db, {
              businessId: DEFAULT_BUSINESS_ID,
              voucherId: vid,
              reason: "Random cancel",
            });
          }
        } catch {
          // Valid guards (e.g. cancelling allocated invoice) are expected occasionally
        }
      }

      // Invariant 1: Trial Balance Dr === Cr
      const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID, asOfDate: "2027-03-31" });
      expect(tb.totalDebitPaise).toBe(tb.totalCreditPaise);

      // Invariant 2: Stock-in-Hand ledger === Stock Summary total value
      const stockAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "STOCK");
      const stockLedger = getAccountLedger(db, { businessId: DEFAULT_BUSINESS_ID, accountId: stockAcc.id });
      const stockSummaryTotal = goods.reduce((s, g) => s + getItemById(db, DEFAULT_BUSINESS_ID, g.id).stockValuePaise, 0);
      expect(toSignedDrMinusCr(stockLedger.closingBalancePaise, stockLedger.closingBalanceSide)).toBe(stockSummaryTotal);

      // Invariant 3: Per EVERY party: ledger Dr-Cr === open receivable bills - open payable bills +/- unalloc dr/cr
      const allParties = db.select().from(parties).where(eq(parties.businessId, DEFAULT_BUSINESS_ID)).all();
      for (const p of allParties) {
        const pLed = getAccountLedger(db, { businessId: DEFAULT_BUSINESS_ID, accountId: p.accountId });
        const ledgerDrMinusCr = toSignedDrMinusCr(pLed.closingBalancePaise, pLed.closingBalanceSide);

        const openRefs = db
          .select()
          .from(billReferences)
          .where(and(eq(billReferences.partyId, p.id), eq(billReferences.businessId, DEFAULT_BUSINESS_ID)))
          .all()
          .filter((b) => b.status === "open" || b.status === "partial");
        const refsNet = openRefs.reduce((s, b) => {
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

        expect(refsNet + unallocNet).toBe(ledgerDrMinusCr);
      }

      // Invariant 4: Gross Profit = Sales - Sales Returns - COGS
      const pnl = getProfitAndLoss(db, DEFAULT_BUSINESS_ID, "2026-04-01", "2027-03-31");
      const balByCode = (code: string) => {
        const acc = db.select().from(accounts).where(and(eq(accounts.businessId, DEFAULT_BUSINESS_ID), eq(accounts.code, code))).get();
        if (!acc) return 0;
        const row = sqlite
          .prepare(`SELECT COALESCE(SUM(credit_paise - debit_paise), 0) AS net FROM journal_lines WHERE account_id = ?`)
          .get(acc.id) as { net: number };
        return Number(row.net);
      };
      const expectedGp = balByCode("SALES_TAXABLE") + balByCode("SALES_EXEMPT") + balByCode("SALES_RETURN") + balByCode("COGS");
      expect(pnl.grossProfitPaise).toBe(expectedGp);

      // Invariant 5: Every bank row marked posted has a LIVE voucher
      const postedBankRows = db
        .select()
        .from(bankRows)
        .where(and(eq(bankRows.businessId, DEFAULT_BUSINESS_ID), eq(bankRows.reviewStatus, "posted")))
        .all();
      for (const r of postedBankRows) {
        expect(r.postedVoucherId).toBeTruthy();
        const v = db.select().from(vouchers).where(eq(vouchers.id, r.postedVoucherId!)).get();
        expect(v?.status).toBe("posted");
      }

      // Suppress unused import lint warning
      void journalLines;
    } finally {
      cleanup();
    }
  }, 60_000);
});

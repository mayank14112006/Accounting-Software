import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { eq } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { vouchers } from "@/db/schema/accounting.ts";
import { bankRows } from "@/db/schema/imports.ts";
import {
  cancelVoucher,
  getAccountByCode,
  getAccountLedger,
  getTrialBalance,
  postJournalVoucher,
} from "../accounting/engine.ts";
import { createParty } from "../services/parties.ts";
import { createItem, listUnits } from "../services/items.ts";
import { createItemVoucher, createReceiptOrPayment } from "../services/vouchers.ts";
import {
  createBankAccount,
  getUploadBatchDetail,
  postConfirmedBankRows,
  undoBankBatchImport,
  updateBankRow,
  uploadAndProcessBankStatement,
} from "../services/bank-import.ts";
import {
  autoDetectBankMapping,
  parseBankDate,
  parseBankStatementGrid,
  readSpreadsheetGrid,
} from "./parser.ts";
import { matchBankRow } from "./matcher.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-fix3-test-"));
  const dbPath = path.join(tmpDir, "test.db");
  const prevUploads = process.env.UPLOADS_DIR;
  process.env.UPLOADS_DIR = path.join(tmpDir, "uploads");
  const { sqlite, db } = createDatabase(dbPath);
  runMigrations(db);
  seedChartOfAccounts(db, {
    businessId: DEFAULT_BUSINESS_ID,
    referenceDate: new Date("2026-12-20T00:00:00Z"),
  });
  return {
    db,
    cleanup: () => {
      sqlite.close();
      process.env.UPLOADS_DIR = prevUploads;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("Fix 3: Import safety (C5, S7, S8)", () => {
  it("C5: post, undo, post again creates live vouchers and correct balances", async () => {
    const { db, cleanup } = setupTempDb();
    try {
      const bank = createBankAccount(db, DEFAULT_BUSINESS_ID, {
        bankName: "HDFC C5",
        accountNumber: "111122223333",
      });
      const chargesAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "BANK_CHARGES");

      const csv = [
        "Date,Narration,Debit,Credit,Balance",
        "02/11/2026,BANK CHARGES SMS,100.00,,900.00",
        "03/11/2026,NEFT CUSTOMER,,500.00,1400.00",
      ].join("\n");

      const detail = await uploadAndProcessBankStatement(db, {
        businessId: DEFAULT_BUSINESS_ID,
        bankAccountId: bank.id,
        fileName: "c5.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(csv),
      });

      const r1 = detail.rows[0]!;
      const r2 = detail.rows[1]!;
      updateBankRow(db, DEFAULT_BUSINESS_ID, detail.batch.id, r1.id, {
        suggestedAccountId: chargesAcc.id,
        suggestedVoucherType: "payment",
        reviewStatus: "confirmed",
      });
      updateBankRow(db, DEFAULT_BUSINESS_ID, detail.batch.id, r2.id, {
        suggestedAccountId: getAccountByCode(db, DEFAULT_BUSINESS_ID, "MISC_INCOME").id,
        suggestedVoucherType: "receipt",
        reviewStatus: "confirmed",
      });

      // 1. Post
      const p1 = postConfirmedBankRows(db, DEFAULT_BUSINESS_ID, detail.batch.id);
      expect(p1.postedCount).toBe(2);

      // 2. Undo
      const undone = undoBankBatchImport(db, DEFAULT_BUSINESS_ID, detail.batch.id);
      expect(undone.cancelledCount).toBe(2);
      const tbMid = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID });
      expect(tbMid.totalDebitPaise).toBe(0);

      // 3. Re-confirm and Post again -> MUST produce LIVE vouchers and exact balances
      updateBankRow(db, DEFAULT_BUSINESS_ID, detail.batch.id, r1.id, { reviewStatus: "confirmed" });
      updateBankRow(db, DEFAULT_BUSINESS_ID, detail.batch.id, r2.id, { reviewStatus: "confirmed" });
      const p2 = postConfirmedBankRows(db, DEFAULT_BUSINESS_ID, detail.batch.id);
      expect(p2.postedCount).toBe(2);

      const postRows = db
        .select()
        .from(bankRows)
        .where(eq(bankRows.batchId, detail.batch.id))
        .all();
      for (const br of postRows) {
        expect(br.reviewStatus).toBe("posted");
        const v = db.select().from(vouchers).where(eq(vouchers.id, br.postedVoucherId!)).get()!;
        expect(v.status).toBe("posted"); // Invariant 5: live (not cancelled) voucher!
      }

      const bankLedger = getAccountLedger(db, {
        businessId: DEFAULT_BUSINESS_ID,
        accountId: bank.accountId,
      });
      expect(bankLedger.closingBalancePaise).toBe(40000); // ₹500 in - ₹100 out = ₹400 Dr
      expect(bankLedger.closingBalanceSide).toBe("dr");
    } finally {
      cleanup();
    }
  });

  it("C5: idempotency lookups in postJournalVoucher, createItemVoucher, createReceiptOrPayment ignore cancelled vouchers", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");
      const rent = getAccountByCode(db, DEFAULT_BUSINESS_ID, "RENT");
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const customer = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Idem Customer",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 0,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "Idem Item",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 1000000,
        purchaseRateTenK: 500000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 10000,
        openingRateTenK: 500000,
        lowStockMilli: 0,
        isActive: true,
      });

      // Journal
      const j1 = postJournalVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "journal",
        voucherDate: "2026-11-01",
        idempotencyKey: "idem_jrn_1",
        lines: [
          { accountId: rent.id, debitPaise: 10000, creditPaise: 0 },
          { accountId: cash.id, debitPaise: 0, creditPaise: 10000 },
        ],
      });
      cancelVoucher(db, { businessId: DEFAULT_BUSINESS_ID, voucherId: j1.id, reason: "Cancel" });
      const j2 = postJournalVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "journal",
        voucherDate: "2026-11-01",
        idempotencyKey: "idem_jrn_1",
        lines: [
          { accountId: rent.id, debitPaise: 10000, creditPaise: 0 },
          { accountId: cash.id, debitPaise: 0, creditPaise: 10000 },
        ],
      });
      expect(j2.status).toBe("posted");
      expect(j2.id).not.toBe(j1.id);

      // Item voucher
      const i1 = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-11-02",
        partyId: customer.id,
        idempotencyKey: "idem_itm_1",
        lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1000000, gstRateBps: 0 }],
      });
      cancelVoucher(db, { businessId: DEFAULT_BUSINESS_ID, voucherId: i1.voucher.id, reason: "Cancel" });
      const i2 = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-11-02",
        partyId: customer.id,
        idempotencyKey: "idem_itm_1",
        lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1000000, gstRateBps: 0 }],
      });
      expect(i2.voucher.status).toBe("posted");
      expect(i2.voucher.id).not.toBe(i1.voucher.id);

      // Receipt
      const r1 = createReceiptOrPayment(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "receipt",
        voucherDate: "2026-11-03",
        cashBankAccountId: cash.id,
        partyId: customer.id,
        amountPaise: 10000,
        idempotencyKey: "idem_rcp_1",
      });
      cancelVoucher(db, { businessId: DEFAULT_BUSINESS_ID, voucherId: r1.id, reason: "Cancel" });
      const r2 = createReceiptOrPayment(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "receipt",
        voucherDate: "2026-11-03",
        cashBankAccountId: cash.id,
        partyId: customer.id,
        amountPaise: 10000,
        idempotencyKey: "idem_rcp_1",
      });
      expect(r2.status).toBe("posted");
      expect(r2.id).not.toBe(r1.id);
    } finally {
      cleanup();
    }
  });

  it("S7: duplicate detection compares ONLY against currently posted rows, not skipped/pending/undone batches", async () => {
    const { db, cleanup } = setupTempDb();
    try {
      const bank = createBankAccount(db, DEFAULT_BUSINESS_ID, {
        bankName: "SBI S7",
        accountNumber: "999988887777",
      });
      const csv = [
        "Date,Narration,Debit,Credit,Balance",
        "01/11/2026,ALPHA TRANSFER,,500.00,500.00",
        "02/11/2026,BETA TRANSFER,100.00,,400.00",
      ].join("\n");

      const b1 = await uploadAndProcessBankStatement(db, {
        businessId: DEFAULT_BUSINESS_ID,
        bankAccountId: bank.id,
        fileName: "s7.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(csv),
      });
      // Row 1 stays pending, Row 2 is skipped — NONE are posted
      updateBankRow(db, DEFAULT_BUSINESS_ID, b1.batch.id, b1.rows[1]!.id, { reviewStatus: "skipped" });

      // Upload identical file -> NEITHER row should be flagged as duplicate
      const b2 = await uploadAndProcessBankStatement(db, {
        businessId: DEFAULT_BUSINESS_ID,
        bankAccountId: bank.id,
        fileName: "s7-retry.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(csv),
      });
      expect(b2.rows.some((r) => r.isDuplicate)).toBe(false);

      // Post Row 1 in b2, then undo b2 -> still NOT a duplicate in b3
      updateBankRow(db, DEFAULT_BUSINESS_ID, b2.batch.id, b2.rows[0]!.id, { reviewStatus: "confirmed" });
      postConfirmedBankRows(db, DEFAULT_BUSINESS_ID, b2.batch.id);
      undoBankBatchImport(db, DEFAULT_BUSINESS_ID, b2.batch.id);

      const b3 = await uploadAndProcessBankStatement(db, {
        businessId: DEFAULT_BUSINESS_ID,
        bankAccountId: bank.id,
        fileName: "s7-after-undo.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(csv),
      });
      expect(b3.rows.some((r) => r.isDuplicate)).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("S8: accepts 01/Nov/26, 01.11.2026, Excel Date cells, preserves unreadable rows, and detects newest-first order", async () => {
    expect(parseBankDate("01/Nov/26")).toBe("2026-11-01");
    expect(parseBankDate("01.11.2026")).toBe("2026-11-01");
    expect(parseBankDate("31/02/2026")).toBeNull();

    // Excel date cell (JS Date object in cell)
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet("S8");
    sheet.addRow(["Date", "Narration", "Debit", "Credit", "Balance"]);
    sheet.addRow([new Date(Date.UTC(2026, 10, 1)), "OPENING BALANCE", "", "", 1000]);
    sheet.addRow([new Date(Date.UTC(2026, 10, 2)), "PAYMENT IN", "", 500, 1500]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const xGrid = await readSpreadsheetGrid(buf, "s8.xlsx");
    const xDetected = autoDetectBankMapping(xGrid);
    const xParsed = parseBankStatementGrid(xGrid, xDetected.mapping!);
    expect(xParsed.rows.length).toBe(1);
    expect(xParsed.rows[0]!.txnDate).toBe("2026-11-02");
    expect(xParsed.balanceCheckPassed).toBe(true);

    // Unreadable rows are NEVER silently dropped
    const badGrid = [
      ["Date", "Narration", "Debit", "Credit", "Balance"],
      ["01/Nov/26", "GOOD CREDIT", "", "500.00", "1500.00"],
      ["BADDATE", "CORRUPTED DATE ROW", "100.00", "", "1400.00"],
      ["02.11.2026", "NO AMOUNT ROW", "", "", "1400.00"],
    ];
    const detBad = autoDetectBankMapping(badGrid);
    const parsedBad = parseBankStatementGrid(badGrid, detBad.mapping!);
    expect(parsedBad.rows.length).toBe(1);
    expect(parsedBad.unreadableRows.length).toBe(2);
    expect(parsedBad.unreadableRows[0]!.rawText).toContain("CORRUPTED DATE ROW");
    expect(parsedBad.unreadableRows[1]!.rawText).toContain("NO AMOUNT ROW");

    // Newest-first statement reversed BEFORE balance check
    const revGrid = [
      ["Date", "Narration", "Debit", "Credit", "Balance"],
      ["03/11/2026", "BANK CHARGES", "100.00", "", "1400.00"],
      ["02/11/2026", "CUSTOMER DEPOSIT", "", "500.00", "1500.00"],
      ["01/11/2026", "INITIAL DEPOSIT", "", "1000.00", "1000.00"],
    ];
    const detRev = autoDetectBankMapping(revGrid);
    const parsedRev = parseBankStatementGrid(revGrid, detRev.mapping!);
    expect(parsedRev.wasReversedOrder).toBe(true);
    expect(parsedRev.rows[0]!.txnDate).toBe("2026-11-01");
    expect(parsedRev.rows[2]!.txnDate).toBe("2026-11-03");
    expect(parsedRev.balanceCheckPassed).toBe(true);
    expect(parsedRev.openingBalancePaise).toBe(0);
    expect(parsedRev.closingBalancePaise).toBe(140000);
  });

  it("S8: suggests obvious ledgers without AI (bank charges, interest, cash withdrawal, cash deposit)", () => {
    const common = {
      bankAccountId: "b1",
      referenceNo: null,
      rules: [],
      parties: [],
      suspenseAccountId: "acc_suspense",
      builtinAccounts: {
        bankChargesAccountId: "acc_bank_charges",
        interestPaidAccountId: "acc_int_paid",
        interestReceivedAccountId: "acc_int_recv",
        cashAccountId: "acc_cash",
      },
    };

    const chg = matchBankRow({ ...common, narration: "SMS CHRG / BANK CHARGES Q3", debitPaise: 5900, creditPaise: 0 });
    expect(chg.suggestedAccountId).toBe("acc_bank_charges");
    expect(chg.suggestedVoucherType).toBe("payment");

    const intCr = matchBankRow({ ...common, narration: "CREDIT INTEREST FOR OCT", debitPaise: 0, creditPaise: 12000 });
    expect(intCr.suggestedAccountId).toBe("acc_int_recv");
    expect(intCr.suggestedVoucherType).toBe("receipt");

    const intDr = matchBankRow({ ...common, narration: "OD INTEREST DEBITED", debitPaise: 45000, creditPaise: 0 });
    expect(intDr.suggestedAccountId).toBe("acc_int_paid");
    expect(intDr.suggestedVoucherType).toBe("payment");

    const wd = matchBankRow({ ...common, narration: "ATM CASH WDL CONNAUGHT PLACE", debitPaise: 500000, creditPaise: 0 });
    expect(wd.suggestedAccountId).toBe("acc_cash");
    expect(wd.suggestedVoucherType).toBe("contra");

    const dep = matchBankRow({ ...common, narration: "CASH DEPOSIT AT CDM", debitPaise: 0, creditPaise: 2000000 });
    expect(dep.suggestedAccountId).toBe("acc_cash");
    expect(dep.suggestedVoucherType).toBe("contra");
  });

  it("surfaces unreadable rows in getUploadBatchDetail", async () => {
    const { db, cleanup } = setupTempDb();
    try {
      const bank = createBankAccount(db, DEFAULT_BUSINESS_ID, {
        bankName: "Axis S8",
        accountNumber: "444455556666",
      });
      const csv = [
        "Date,Narration,Debit,Credit,Balance",
        "01/Nov/26,GOOD ENTRY,,500.00,500.00",
        "NOTADATE,GARBAGE ROW,20.00,,480.00",
      ].join("\n");
      const detail = await uploadAndProcessBankStatement(db, {
        businessId: DEFAULT_BUSINESS_ID,
        bankAccountId: bank.id,
        fileName: "s8-unreadable.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(csv),
      });
      expect(detail.rows.length).toBe(1);
      expect(detail.unreadableRows.length).toBe(1);
      expect(detail.unreadableRows[0]!.rawText).toContain("GARBAGE ROW");

      const reloaded = await getUploadBatchDetail(db, DEFAULT_BUSINESS_ID, detail.batch.id);
      expect(reloaded.unreadableRows.length).toBe(1);
    } finally {
      cleanup();
    }
  });
});

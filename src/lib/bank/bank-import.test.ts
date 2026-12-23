import { answerPayeeGroup, getBatchPayeeGroups } from "../services/payees.ts";
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { getAccountByCode, getTrialBalance } from "../accounting/engine.ts";
import { createParty } from "../services/parties.ts";
import {
  autoDetectBankMapping,
  parseBankStatementGrid,
  readSpreadsheetGrid,
} from "./parser.ts";
import { matchBankRow } from "./matcher.ts";
import {
  approveHighConfidenceRows,
  createBankAccount,
  createBankRule,
  getUploadBatchDetail,
  postConfirmedBankRows,
  undoBankBatchImport,
  uploadAndProcessBankStatement,
} from "../services/bank-import.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-bank-test-"));
  const dbPath = path.join(tmpDir, "test.db");
  const prevUploads = process.env.UPLOADS_DIR;
  process.env.UPLOADS_DIR = path.join(tmpDir, "uploads");
  const { sqlite, db } = createDatabase(dbPath);
  runMigrations(db);
  seedChartOfAccounts(db, {
    businessId: DEFAULT_BUSINESS_ID,
    referenceDate: new Date("2026-12-19T00:00:00Z"),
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

describe("Phase 3 bank statement parsing (SBI/HDFC/ICICI/Axis/Kotak + Excel), rules, dedup, posting & undo", () => {
  const fixtures = [
    { file: "bank-sbi.csv", expectedRows: 4 },
    { file: "bank-hdfc.csv", expectedRows: 3 },
    { file: "bank-icici.csv", expectedRows: 3 },
    { file: "bank-axis.csv", expectedRows: 3 },
    { file: "bank-kotak.csv", expectedRows: 3 },
    { file: "sample-bank-statement.csv", expectedRows: 9 },
  ];

  for (const fx of fixtures) {
    it(`auto-detects, parses, and balances ${fx.file}`, async () => {
      const buf = fs.readFileSync(path.join(process.cwd(), "fixtures", fx.file));
      const grid = await readSpreadsheetGrid(buf, fx.file);
      const detected = autoDetectBankMapping(grid);
      expect(detected.confidence).toBe("high");
      expect(detected.mapping).not.toBeNull();

      const parsed = parseBankStatementGrid(grid, detected.mapping!);
      expect(parsed.rows.length).toBe(fx.expectedRows);
      expect(parsed.balanceCheckPassed).toBe(true);
    });
  }

  it("parses Excel (.xlsx) bank statements via exceljs", async () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet("Statement");
    sheet.addRow(["Date", "Narration", "Ref No", "Debit", "Credit", "Balance"]);
    sheet.addRow(["01/11/2026", "OPENING BALANCE", "", "", "", 100000]);
    sheet.addRow(["02/11/2026", "UPI/CR/TEST PARTY", "REF1", "", 5000, 105000]);
    sheet.addRow(["03/11/2026", "BANK CHARGES", "REF2", 100, "", 104900]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());

    const grid = await readSpreadsheetGrid(buf, "statement.xlsx");
    const detected = autoDetectBankMapping(grid);
    expect(detected.mapping).not.toBeNull();
    const parsed = parseBankStatementGrid(grid, detected.mapping!);
    expect(parsed.rows.length).toBe(2);
    expect(parsed.balanceCheckPassed).toBe(true);
  });

  it("enforces priority order: user rules > fuzzy party match > Suspense", () => {
    const resRule = matchBankRow({
      bankAccountId: "b1",
      narration: "UPI/CR/SHREE GANESH TRADERS SPECIAL",
      referenceNo: null,
      debitPaise: 0,
      creditPaise: 10000,
      rules: [
        {
          id: "r1",
          bankAccountId: null,
          priority: 10,
          matchField: "narration",
          matchType: "contains",
          pattern: "SPECIAL",
          targetAccountId: "acc_rule",
          targetPartyId: null,
          voucherType: "receipt",
          isActive: true,
        },
      ],
      parties: [
        { id: "p1", name: "Shree Ganesh Traders", accountId: "acc_party", type: "customer" },
      ],
      suspenseAccountId: "acc_suspense",
    });
    expect(resRule.matchSource).toBe("rule");
    expect(resRule.suggestedAccountId).toBe("acc_rule");

    const resParty = matchBankRow({
      bankAccountId: "b1",
      narration: "UPI/CR/SHREE GANESH TRADERS",
      referenceNo: null,
      debitPaise: 0,
      creditPaise: 10000,
      rules: [],
      parties: [
        { id: "p1", name: "Shree Ganesh Traders", accountId: "acc_party", type: "customer" },
      ],
      suspenseAccountId: "acc_suspense",
    });
    expect(resParty.matchSource).toBe("fuzzy_party");
    expect(resParty.suggestedAccountId).toBe("acc_party");

    const resSusp = matchBankRow({
      bankAccountId: "b1",
      narration: "RANDOM UNRECOGNIZED TRANSFER",
      referenceNo: null,
      debitPaise: 500,
      creditPaise: 0,
      rules: [],
      parties: [
        { id: "p1", name: "Shree Ganesh Traders", accountId: "acc_party", type: "customer" },
      ],
      suspenseAccountId: "acc_suspense",
    });
    expect(resSusp.matchSource).toBe("suspense");
    expect(resSusp.suggestedAccountId).toBe("acc_suspense");
  });

  it("uploads, detects duplicates on re-import, posts confirmed rows, keeps TB balanced & undoes cleanly", async () => {
    const { db, cleanup } = setupTempDb();
    try {
      const bank = createBankAccount(db, DEFAULT_BUSINESS_ID, {
        bankName: "HDFC Bank",
        accountNumber: "50200012345678",
        ifsc: "HDFC0001234",
      });
      createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Apex Enterprises",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "27",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const chargesAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "BANK_CHARGES");
      createBankRule(db, DEFAULT_BUSINESS_ID, {
        pattern: "BANK CHARGES",
        targetAccountId: chargesAcc.id,
        voucherType: "payment",
        priority: 10,
      });

      const buf = fs.readFileSync(path.join(process.cwd(), "fixtures", "bank-hdfc.csv"));
      const batch1 = await uploadAndProcessBankStatement(db, {
        businessId: DEFAULT_BUSINESS_ID,
        bankAccountId: bank.id,
        fileName: "bank-hdfc.csv",
        mimeType: "text/csv",
        buffer: buf,
      });
      expect(batch1.batch.balanceCheckPassed).toBe(1);
      expect(batch1.rows.length).toBe(3);

      // Round 5: only the user's own rule (Bank Charges) is approved in bulk. Apex is matched by
      // name alone, which is a suggestion the user accepts on its card.
      const approved = approveHighConfidenceRows(db, DEFAULT_BUSINESS_ID, batch1.batch.id);
      expect(approved.approvedCount).toBe(1);
      const apex = getBatchPayeeGroups(db, DEFAULT_BUSINESS_ID, batch1.batch.id).groups.find((g) => g.payeeName.includes("APEX"))!;
      expect(apex.status).toBe("suggested");
      answerPayeeGroup(db, DEFAULT_BUSINESS_ID, batch1.batch.id, apex.key, apex.suggestion!);

      const posted = postConfirmedBankRows(db, DEFAULT_BUSINESS_ID, batch1.batch.id);
      expect(posted.postedCount).toBe(2);
      expect(getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID }).isBalanced).toBe(true);

      // Re-uploading exact same file must flag ONLY the 2 currently posted rows as duplicates
      // (pending/unposted rows are NOT flagged as duplicates).
      const batch2 = await uploadAndProcessBankStatement(db, {
        businessId: DEFAULT_BUSINESS_ID,
        bankAccountId: bank.id,
        fileName: "bank-hdfc.csv",
        mimeType: "text/csv",
        buffer: buf,
      });
      expect(batch2.rows.filter((r) => r.isDuplicate).length).toBe(2);
      expect(batch2.rows.filter((r) => !r.isDuplicate).length).toBe(1);

      // Undo batch1 -> cancels vouchers, restores TB to 0 & balanced
      const undone = undoBankBatchImport(db, DEFAULT_BUSINESS_ID, batch1.batch.id);
      expect(undone.cancelledCount).toBe(2);
      const after = await getUploadBatchDetail(db, DEFAULT_BUSINESS_ID, batch1.batch.id);
      expect(after.batch.status).toBe("undone");
      const tbAfter = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID });
      expect(tbAfter.isBalanced).toBe(true);
      expect(tbAfter.totalDebitPaise).toBe(0);
    } finally {
      cleanup();
    }
  });
});

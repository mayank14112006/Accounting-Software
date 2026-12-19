import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { billReferences } from "@/db/schema/accounting.ts";
import { en } from "../i18n/en.ts";
import { hi } from "../i18n/hi.ts";
import { getUiPreferences, updateUiPreferences } from "./preferences.ts";
import { createParty } from "./parties.ts";
import { createItemVoucher, listOpenBillsForParty } from "./vouchers.ts";
import {
  createBankAccount,
  postConfirmedBankRows,
  undoBankBatchImport,
  updateBankRow,
  uploadAndProcessBankStatement,
} from "./bank-import.ts";
import { getTrialBalance } from "../accounting/engine.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-p7-test-"));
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

describe("Phase 7 (V2 Wave 1): Hindi i18n, UI preferences, and bank reconciliation against invoices", () => {
  it("keeps Hindi translation top-level and nav keys in parity with English", () => {
    expect(Object.keys(hi).sort()).toEqual(Object.keys(en).sort());
    expect(Object.keys(hi.nav).sort()).toEqual(Object.keys(en.nav).sort());
    expect(Object.keys(hi.app).sort()).toEqual(Object.keys(en.app).sort());
  });

  it("persists locale, dark mode theme, and Simple/Pro UI mode", () => {
    const { db, cleanup } = setupTempDb();
    try {
      expect(getUiPreferences(db, DEFAULT_BUSINESS_ID)).toEqual({
        locale: "en",
        theme: "light",
        uiMode: "simple",
      });
      const updated = updateUiPreferences(db, DEFAULT_BUSINESS_ID, {
        locale: "hi",
        theme: "dark",
        uiMode: "pro",
      });
      expect(updated).toEqual({ locale: "hi", theme: "dark", uiMode: "pro" });
      expect(getUiPreferences(db, DEFAULT_BUSINESS_ID)).toEqual(updated);
    } finally {
      cleanup();
    }
  });

  it("reconciles an imported bank receipt directly against an open sales invoice and restores on undo", async () => {
    const { db, cleanup } = setupTempDb();
    try {
      const bank = createBankAccount(db, DEFAULT_BUSINESS_ID, {
        bankName: "HDFC Bank",
        accountNumber: "50200012345678",
      });
      const cust = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Apex Enterprises",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });

      // Sales Invoice ₹55,000
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-11-01",
        partyId: cust.id,
        lines: [{ description: "Goods", qtyMilli: 1000, rateTenK: 550000000, gstRateBps: 0 }],
      });
      const openBills = listOpenBillsForParty(db, DEFAULT_BUSINESS_ID, cust.id);
      expect(openBills.length).toBe(1);
      const targetBill = openBills[0]!;

      // Upload bank-hdfc.csv (contains +55,000 credit from Apex Enterprises!)
      const buf = fs.readFileSync(path.join(process.cwd(), "fixtures", "bank-hdfc.csv"));
      const batch = await uploadAndProcessBankStatement(db, {
        businessId: DEFAULT_BUSINESS_ID,
        bankAccountId: bank.id,
        fileName: "bank-hdfc.csv",
        mimeType: "text/csv",
        buffer: buf,
      });
      const apexRow = batch.rows.find((r) => r.creditPaise === 5500000)!;
      expect(apexRow).toBeTruthy();

      updateBankRow(db, DEFAULT_BUSINESS_ID, batch.batch.id, apexRow.id, {
        reconcileBillId: targetBill.id,
        reviewStatus: "confirmed",
      });

      postConfirmedBankRows(db, DEFAULT_BUSINESS_ID, batch.batch.id);

      const settledBill = db
        .select()
        .from(billReferences)
        .where(eq(billReferences.id, targetBill.id))
        .get()!;
      expect(settledBill.status).toBe("settled");
      expect(settledBill.settledAmountPaise).toBe(5500000);
      expect(getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID }).isBalanced).toBe(true);

      // Undo import -> restores invoice back to open!
      undoBankBatchImport(db, DEFAULT_BUSINESS_ID, batch.batch.id);
      const restored = db
        .select()
        .from(billReferences)
        .where(eq(billReferences.id, targetBill.id))
        .get()!;
      expect(restored.status).toBe("open");
      expect(restored.settledAmountPaise).toBe(0);
    } finally {
      cleanup();
    }
  });
});

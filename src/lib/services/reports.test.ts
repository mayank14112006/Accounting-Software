import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { getTrialBalance } from "../accounting/engine.ts";
import { loadDemoData } from "./demo-data.ts";
import {
  buildExcelBuffer,
  buildTallyXmlExport,
  getBalanceSheet,
  getCashBankBook,
  getDayBook,
  getGstSummary,
  getOutstandingAging,
  getProfitAndLoss,
} from "./reports.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-reports-test-"));
  const dbPath = path.join(tmpDir, "test.db");
  const { sqlite, db } = createDatabase(dbPath);
  runMigrations(db);
  seedChartOfAccounts(db, {
    businessId: DEFAULT_BUSINESS_ID,
    referenceDate: new Date("2026-12-19T00:00:00Z"),
  });
  loadDemoData(db, DEFAULT_BUSINESS_ID);
  return {
    db,
    cleanup: () => {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("Phase 5 financial reports, GST summary, aging, Tally XML & Excel export on demo seed", () => {
  it("reconciles Trial Balance, P&L, Balance Sheet, Cash/Bank Book, GST & aging accurately", async () => {
    const { db, cleanup } = setupTempDb();
    try {
      const from = "2026-04-01";
      const to = "2027-03-31";

      const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID, asOfDate: to });
      expect(tb.isBalanced).toBe(true);
      expect(tb.differencePaise).toBe(0);

      const pnl = getProfitAndLoss(db, DEFAULT_BUSINESS_ID, from, to);
      expect(pnl.totalIncomePaise).toBeGreaterThan(0);
      expect(pnl.totalExpensePaise).toBeGreaterThan(0);

      const bs = getBalanceSheet(db, DEFAULT_BUSINESS_ID, to);
      expect(bs.isBalanced).toBe(true);
      expect(bs.differencePaise).toBe(0);
      expect(bs.currentProfitPaise).toBe(pnl.netProfitPaise);

      const dayBook = getDayBook(db, DEFAULT_BUSINESS_ID, from, to);
      expect(dayBook.length).toBeGreaterThan(20);

      const cb = getCashBankBook(db, DEFAULT_BUSINESS_ID, from, to);
      expect(cb.closingPaise).toBeGreaterThan(0);

      const recv = getOutstandingAging(db, DEFAULT_BUSINESS_ID, "receivable", "2026-12-19");
      expect(recv.totalPendingPaise).toBeGreaterThan(0);
      const bucketSum =
        recv.buckets.not_due +
        recv.buckets["0_30"] +
        recv.buckets["31_60"] +
        recv.buckets["61_90"] +
        recv.buckets["90_plus"];
      expect(bucketSum).toBe(recv.totalPendingPaise);

      const gst = getGstSummary(db, DEFAULT_BUSINESS_ID, from, to);
      expect(gst.gstr3b.outward.taxable).toBeGreaterThan(0);
      expect(gst.hsnSummary.length).toBeGreaterThan(0);

      const xml = buildTallyXmlExport(db, DEFAULT_BUSINESS_ID, from, to);
      expect(xml).toContain("<ENVELOPE>");
      expect(xml).toContain("<TALLYMESSAGE");
      expect(xml).toContain("<ALLLEDGERENTRIES.LIST>");
      expect(xml).toContain("</ENVELOPE>");

      const xlsx = await buildExcelBuffer(
        "Trial Balance",
        [
          { header: "Account", key: "name" },
          { header: "Debit", key: "dr" },
        ],
        tb.rows.map((r) => ({ name: r.accountName, dr: r.debitPaise / 100 }))
      );
      expect(xlsx.length).toBeGreaterThan(1000);
    } finally {
      cleanup();
    }
  });
});

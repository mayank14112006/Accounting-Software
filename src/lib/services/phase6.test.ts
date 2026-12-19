import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { getAccountByCode } from "../accounting/engine.ts";
import { computeGstinCheckDigit } from "../accounting/gst.ts";
import { createZipBuffer, readZipBuffer } from "../backup/zip.ts";
import { createParty } from "./parties.ts";
import {
  businessProfilePatchSchema,
  globalSearch,
  importOpeningBalancesCsv,
  listRecentAuditLogs,
  updateBusinessProfile,
} from "./settings.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-p6-test-"));
  const dbPath = path.join(tmpDir, "test.db");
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
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("Phase 6 ZIP backup, global search, settings & opening balances CSV", () => {
  it("creates and reads standard PKZIP archives cleanly with CRC verification", () => {
    const zip = createZipBuffer([
      { name: "app.db", data: Buffer.from("SQLite mock content 12345") },
      { name: "uploads/bill-1.txt", data: Buffer.from("Sample bill data") },
    ]);
    const extracted = readZipBuffer(zip);
    expect(extracted.length).toBe(2);
    expect(extracted[0]?.name).toBe("app.db");
    expect(extracted[0]?.data.toString("utf8")).toBe("SQLite mock content 12345");
    expect(extracted[1]?.name).toBe("uploads/bill-1.txt");
    expect(extracted[1]?.data.toString("utf8")).toBe("Sample bill data");
  });

  it("supports global search, opening balances CSV import, and business profile GSTIN validation", () => {
    const { db, cleanup } = setupTempDb();
    try {
      createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Kiran Electronics",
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

      const hits = globalSearch(db, DEFAULT_BUSINESS_ID, "kiran");
      expect(hits.parties.length).toBe(1);
      expect(hits.parties[0]?.name).toBe("Kiran Electronics");

      const csv = "name,amount,side\nCash,50000.00,dr\nOwner's Capital,50000.00,cr\nUnknown Ledger,100,dr\n";
      const imp = importOpeningBalancesCsv(db, DEFAULT_BUSINESS_ID, csv);
      expect(imp.updated).toBe(2);
      expect(imp.unmatched).toEqual(["Unknown Ledger"]);
      expect(getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH").openingBalancePaise).toBe(5000000);

      const base14 = "07AAPFU0939F1Z";
      const validGstin = `${base14}${computeGstinCheckDigit(base14)}`;
      const parsed = businessProfilePatchSchema.parse({
        name: "Kiran Retail Pvt Ltd",
        gstin: validGstin,
        pan: null,
      });
      const updated = updateBusinessProfile(db, DEFAULT_BUSINESS_ID, parsed);
      expect(updated.name).toBe("Kiran Retail Pvt Ltd");
      expect(updated.gstin).toBe(validGstin);

      expect(listRecentAuditLogs(db, DEFAULT_BUSINESS_ID).length).toBeGreaterThanOrEqual(3);
    } finally {
      cleanup();
    }
  });
});

import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { createDatabase } from "../db/index.ts";
import { runMigrations } from "../db/migrate.ts";
import {
  DEFAULT_BUSINESS_ID,
  DEFAULT_SYSTEM_ACCOUNTS,
  TALLY_ACCOUNT_GROUPS,
  getIndianFinancialYearDates,
  seedChartOfAccounts,
} from "../db/seed/chart-of-accounts.ts";
import { accountGroups, accounts, voucherSeries } from "../db/schema/accounting.ts";
import { units } from "../db/schema/inventory.ts";

describe("Phase 0 database schema, migrations, and Chart of Accounts seed", () => {
  it("applies migrations, enables WAL and FK constraints, and seeds idempotently", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-db-test-"));
    const dbPath = path.join(tmpDir, "test.db");

    const { sqlite, db } = createDatabase(dbPath);
    try {
      const journalMode = sqlite.pragma("journal_mode", { simple: true });
      const foreignKeys = sqlite.pragma("foreign_keys", { simple: true });
      expect(journalMode).toBe("wal");
      expect(foreignKeys).toBe(1);

      runMigrations(db);

      // Seed twice to verify strict idempotency
      seedChartOfAccounts(db, {
        businessId: DEFAULT_BUSINESS_ID,
        referenceDate: new Date("2026-12-19T00:00:00Z"),
      });
      seedChartOfAccounts(db, {
        businessId: DEFAULT_BUSINESS_ID,
        referenceDate: new Date("2026-12-19T00:00:00Z"),
      });

      const groups = db
        .select()
        .from(accountGroups)
        .where(eq(accountGroups.businessId, DEFAULT_BUSINESS_ID))
        .all();
      const ledgers = db
        .select()
        .from(accounts)
        .where(eq(accounts.businessId, DEFAULT_BUSINESS_ID))
        .all();
      const allUnits = db
        .select()
        .from(units)
        .where(eq(units.businessId, DEFAULT_BUSINESS_ID))
        .all();
      const allSeries = db
        .select()
        .from(voucherSeries)
        .where(eq(voucherSeries.businessId, DEFAULT_BUSINESS_ID))
        .all();

      expect(groups.length).toBe(TALLY_ACCOUNT_GROUPS.length);
      expect(ledgers.length).toBe(DEFAULT_SYSTEM_ACCOUNTS.length);
      expect(allUnits.length).toBeGreaterThanOrEqual(10);
      expect(allSeries.length).toBe(9);

      // Foreign key constraint should reject invalid group_id
      expect(() => {
        db.insert(accounts)
          .values({
            id: "acc_bad_fk",
            businessId: DEFAULT_BUSINESS_ID,
            groupId: "non_existent_group",
            code: "BAD_FK",
            name: "Bad FK Ledger",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          })
          .run();
      }).toThrow();
    } finally {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("computes Indian April-to-March financial year boundaries correctly", () => {
    expect(getIndianFinancialYearDates(new Date("2026-03-31T00:00:00Z"))).toEqual({
      label: "2025-26",
      startDate: "2025-04-01",
      endDate: "2026-03-31",
    });
    expect(getIndianFinancialYearDates(new Date("2026-04-01T00:00:00Z"))).toEqual({
      label: "2026-27",
      startDate: "2026-04-01",
      endDate: "2027-03-31",
    });
  });
});

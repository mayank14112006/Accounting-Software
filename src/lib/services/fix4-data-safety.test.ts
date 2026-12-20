import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { jobs } from "@/db/schema/core.ts";
import { vouchers } from "@/db/schema/accounting.ts";
import { getAccountByCode } from "../accounting/engine.ts";
import { createZipBuffer } from "../backup/zip.ts";
import { clearDemoData, loadDemoData } from "./demo-data.ts";
import { createItemVoucher } from "./vouchers.ts";
import { listParties } from "./parties.ts";
import { listItems } from "./items.ts";
import { enqueueJob, processPendingJobs } from "../jobs/worker.ts";
import {
  isValidIsoDate,
  getTodayIST,
} from "../accounting/dates.ts";
import {
  validateAndRestoreBackupZip,
} from "../backup/restore.ts";
import {
  createSessionToken,
  hashPassword,
  isOwnerPasswordSet,
  setOwnerPassword,
  verifyPassword,
  verifySessionToken,
} from "../auth.ts";
import {
  getAiSettingsSummary,
  saveAiSettings,
} from "../jobs/worker.ts";
import { getGeminiConfig } from "../ai/gemini.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-fix4-test-"));
  const dbPath = path.join(tmpDir, "app.db");
  const uploadsDir = path.join(tmpDir, "uploads");
  fs.mkdirSync(uploadsDir, { recursive: true });
  const prevUploads = process.env.UPLOADS_DIR;
  process.env.UPLOADS_DIR = uploadsDir;
  const { sqlite, db } = createDatabase(dbPath);
  runMigrations(db);
  seedChartOfAccounts(db, {
    businessId: DEFAULT_BUSINESS_ID,
    referenceDate: new Date("2026-12-20T00:00:00Z"),
  });
  return {
    tmpDir,
    dbPath,
    uploadsDir,
    sqlite,
    db,
    cleanup: () => {
      try {
        sqlite.close();
      } catch {
        // ignore if already closed by restore test
      }
      process.env.UPLOADS_DIR = prevUploads;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("Fix 4: Data safety (C8, C9, S3, S4, S5, S14, S15)", () => {
  it("C8: restore rejects invalid non-SQLite or foreign-schema ZIP without touching live DB, and creates a timestamped safety copy on valid restore", () => {
    const ctx = setupTempDb();
    try {
      const cash = getAccountByCode(ctx.db, DEFAULT_BUSINESS_ID, "CASH");
      expect(cash).toBeTruthy();

      // 1. Garbage non-SQLite app.db inside zip
      const badZip = createZipBuffer([
        { name: "app.db", data: Buffer.from("not a sqlite database at all") },
      ]);
      expect(() =>
        validateAndRestoreBackupZip({
          zipBuffer: badZip,
          dbPath: ctx.dbPath,
          uploadsDir: ctx.uploadsDir,
        })
      ).toThrow(/sqlite|valid/i);

      // 2. Real SQLite DB but missing this app's tables
      const foreignDbPath = path.join(ctx.tmpDir, "foreign.db");
      const fdb = new Database(foreignDbPath);
      fdb.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY);");
      fdb.close();
      const foreignZip = createZipBuffer([
        { name: "app.db", data: fs.readFileSync(foreignDbPath) },
      ]);
      expect(() =>
        validateAndRestoreBackupZip({
          zipBuffer: foreignZip,
          dbPath: ctx.dbPath,
          uploadsDir: ctx.uploadsDir,
        })
      ).toThrow(/tables|schema|backup/i);

      // 3. Valid backup creates timestamped safety copy before replacing
      ctx.sqlite.pragma("wal_checkpoint(TRUNCATE)");
      const validZip = createZipBuffer([
        { name: "app.db", data: fs.readFileSync(ctx.dbPath) },
        { name: "uploads/test-bill.txt", data: Buffer.from("bill-bytes") },
      ]);
      const result = validateAndRestoreBackupZip({
        zipBuffer: validZip,
        dbPath: ctx.dbPath,
        uploadsDir: ctx.uploadsDir,
        closeActiveDb: () => ctx.sqlite.close(),
      });
      expect(result.safetyBackupPath).toBeTruthy();
      expect(fs.existsSync(result.safetyBackupPath)).toBe(true);
      expect(result.restoredFiles).toBe(1);
      expect(fs.readFileSync(path.join(ctx.uploadsDir, "test-bill.txt"), "utf8")).toBe("bill-bytes");
    } finally {
      ctx.cleanup();
    }
  });

  it("C9: owner password hashing, first-run setup, and signed session cookie verification", () => {
    const ctx = setupTempDb();
    try {
      expect(isOwnerPasswordSet(ctx.db, DEFAULT_BUSINESS_ID)).toBe(false);
      const h = hashPassword("StrongPass@123");
      expect(verifyPassword("StrongPass@123", h)).toBe(true);
      expect(verifyPassword("WrongPass", h)).toBe(false);

      setOwnerPassword(ctx.db, DEFAULT_BUSINESS_ID, "OwnerSecret#9");
      expect(isOwnerPasswordSet(ctx.db, DEFAULT_BUSINESS_ID)).toBe(true);

      const token = createSessionToken(ctx.db, DEFAULT_BUSINESS_ID, "Owner");
      expect(verifySessionToken(ctx.db, DEFAULT_BUSINESS_ID, token).ok).toBe(true);
      expect(verifySessionToken(ctx.db, DEFAULT_BUSINESS_ID, `${token}tamper`).ok).toBe(false);
      expect(verifySessionToken(ctx.db, DEFAULT_BUSINESS_ID, undefined).ok).toBe(false);
    } finally {
      ctx.cleanup();
    }
  });

  it("S3 & S5: rejects impossible dates (2026-02-31) and computes today in Asia/Kolkata (IST)", () => {
    expect(isValidIsoDate("2026-02-31")).toBe(false);
    expect(isValidIsoDate("2026-04-31")).toBe(false);
    expect(isValidIsoDate("2024-02-29")).toBe(true);
    expect(isValidIsoDate("2026-02-29")).toBe(false);
    expect(isValidIsoDate("2026-12-20")).toBe(true);

    // 2026-12-19T20:00:00Z is 2026-12-20 01:30:00 IST (next day!)
    expect(getTodayIST(new Date("2026-12-19T20:00:00Z"))).toBe("2026-12-20");
    // 2026-12-20T18:00:00Z is 2026-12-20 23:30:00 IST
    expect(getTodayIST(new Date("2026-12-20T18:00:00Z"))).toBe("2026-12-20");
  });

  it("S4: Clear demo data gives clear conflict explanation when user entries reference demo records, and clears cleanly when confirmed", () => {
    const ctx = setupTempDb();
    try {
      loadDemoData(ctx.db, DEFAULT_BUSINESS_ID);
      const demoCustomer = listParties(ctx.db, DEFAULT_BUSINESS_ID, { type: "customer" })[0]!;
      const demoItem = listItems(ctx.db, DEFAULT_BUSINESS_ID)[0]!;

      // User adds their own (isDemo = 0) invoice referencing demo customer & item
      createItemVoucher(ctx.db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-11-28",
        partyId: demoCustomer.id,
        isDemo: false,
        lines: [{ itemId: demoItem.id, qtyMilli: 1000, rateTenK: demoItem.saleRateTenK, gstRateBps: 0 }],
      });

      expect(() => clearDemoData(ctx.db, DEFAULT_BUSINESS_ID)).toThrow(/your own|voucher/i);

      // Now confirm clearing including user entries
      const cleared = clearDemoData(ctx.db, DEFAULT_BUSINESS_ID, { includeUserEntries: true });
      expect(cleared.cleared).toBe(true);
      expect(ctx.db.select().from(vouchers).all().length).toBe(0);
    } finally {
      ctx.cleanup();
    }
  });

  it("S14: resumes jobs left in processing after restart", async () => {
    const ctx = setupTempDb();
    try {
      const jobId = enqueueJob(ctx.db, {
        businessId: DEFAULT_BUSINESS_ID,
        type: "test_bill",
        payload: { x: 1 },
      });
      // Simulate server crash mid-processing
      ctx.db
        .update(jobs)
        .set({ status: "processing", lockedAt: "2026-12-20T00:00:00Z" })
        .where(eq(jobs.id, jobId))
        .run();

      let ran = false;
      const res = await processPendingJobs(
        ctx.db,
        {
          test_bill: async () => {
            ran = true;
          },
        },
        5,
        { resumeStaleProcessing: true }
      );
      expect(ran).toBe(true);
      expect(res.processed).toBe(1);
    } finally {
      ctx.cleanup();
    }
  });

  it("S15: stores and masks Gemini API key in Settings and prefers it over env", () => {
    const ctx = setupTempDb();
    const prevKey = process.env.GEMINI_API_KEY;
    try {
      process.env.GEMINI_API_KEY = "env-key-123456";
      expect(getGeminiConfig(ctx.db, DEFAULT_BUSINESS_ID).apiKey).toBe("env-key-123456");

      saveAiSettings(ctx.db, DEFAULT_BUSINESS_ID, {
        apiKey: "AIzaSySettingsKey9876",
        model: "gemini-2.5-flash",
      });
      const summary = getAiSettingsSummary(ctx.db, DEFAULT_BUSINESS_ID);
      expect(summary.configured).toBe(true);
      expect(summary.source).toBe("settings");
      expect(summary.keyMasked).toContain("9876");
      expect(summary.keyMasked).not.toContain("AIzaSySettingsKey");
      expect(getGeminiConfig(ctx.db, DEFAULT_BUSINESS_ID).apiKey).toBe("AIzaSySettingsKey9876");
    } finally {
      process.env.GEMINI_API_KEY = prevKey;
      ctx.cleanup();
    }
  });
});

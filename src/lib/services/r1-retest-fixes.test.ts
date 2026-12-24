import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { eq, and } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { ensureDefaultWorkspace, getAccountByCode } from "@/lib/accounting/engine.ts";
import { accountGroups, accounts } from "@/db/schema/accounting.ts";
import {
  createSessionToken,
  setOwnerPassword,
  verifySessionToken,
} from "@/lib/auth.ts";
import { createLedgerAccount, updateLedgerAccount } from "@/lib/services/masters.ts";
import { createParty } from "@/lib/services/parties.ts";
import {
  createItemVoucher,
  createReceiptOrPayment,
  listAccountsForPicker,
  listOpenBillsForParty,
} from "@/lib/services/vouchers.ts";
import { getBalanceSheet, getOutstandingAgingPaged } from "@/lib/services/reports.ts";
import { validateAndRestoreBackupZip } from "@/lib/backup/restore.ts";
import { ValidationError } from "@/lib/accounting/errors.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "r1-test-"));
  const dbPath = path.join(tmpDir, "app.db");
  const { db, sqlite } = createDatabase(dbPath);
  runMigrations(db);
  const { businessId } = ensureDefaultWorkspace(db);
  return {
    db,
    sqlite,
    dbPath,
    uploadsDir: path.join(tmpDir, "uploads"),
    businessId,
    cleanup: () => {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function listFilesRecursive(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, exts));
    else if (exts.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out;
}

describe("R1: close gaps from retest (N1 to N13)", () => {
  it("N1: every protected /api/* route enforces requireApiAuth", () => {
    const apiDir = path.join(process.cwd(), "src", "app", "api");
    const routeFiles = listFilesRecursive(apiDir, ["route.ts"]).filter((f) => {
      const rel = path.relative(apiDir, f).replace(/\\/g, "/");
      return !rel.startsWith("auth/") && rel !== "health/route.ts";
    });
    const missing = routeFiles.filter((f) => !fs.readFileSync(f, "utf8").includes("requireApiAuth("));
    expect(missing.map((f) => path.relative(process.cwd(), f))).toEqual([]);
  });

  it("N2: password lockout after 5 wrong tries and changeOwnerPassword invalidates old sessions", async () => {
    const auth = (await import("@/lib/auth.ts")) as Record<string, unknown>;
    expect(typeof auth.recordFailedLoginAttempt).toBe("function");
    expect(typeof auth.changeOwnerPassword).toBe("function");
    const ctx = setupTempDb();
    try {
      setOwnerPassword(ctx.db, ctx.businessId, "Initial#123");
      const oldToken = createSessionToken(ctx.db, ctx.businessId);
      expect(verifySessionToken(ctx.db, ctx.businessId, oldToken).ok).toBe(true);

      const changeFn = auth.changeOwnerPassword as (
        db: typeof ctx.db,
        biz: string,
        cur: string,
        next: string
      ) => void;
      expect(() => changeFn(ctx.db, ctx.businessId, "Wrong#123", "Updated#456")).toThrow();
      changeFn(ctx.db, ctx.businessId, "Initial#123", "Updated#456");
      expect(verifySessionToken(ctx.db, ctx.businessId, oldToken).ok).toBe(false);

      const recordFail = auth.recordFailedLoginAttempt as (
        db: typeof ctx.db,
        biz: string
      ) => { locked: boolean; attempts: number };
      for (let i = 1; i <= 4; i++) {
        expect(recordFail(ctx.db, ctx.businessId).locked).toBe(false);
      }
      expect(recordFail(ctx.db, ctx.businessId).locked).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it("N3: refuses duplicate ledger names and guards duplicate party names across whole DB", () => {
    const ctx = setupTempDb();
    try {
      const expGrp = ctx.db
        .select()
        .from(accountGroups)
        .where(and(eq(accountGroups.businessId, ctx.businessId), eq(accountGroups.code, "INDIRECT_EXP")))
        .get()!;
      const first = createLedgerAccount(ctx.db, ctx.businessId, {
        name: "Shop Maintenance",
        groupId: expGrp.id,
      });
      expect(() =>
        createLedgerAccount(ctx.db, ctx.businessId, {
          name: "  shop maintenance  ",
          groupId: expGrp.id,
        })
      ).toThrow(/already exists/i);
      const second = createLedgerAccount(ctx.db, ctx.businessId, {
        name: "Tea Expense",
        groupId: expGrp.id,
      });
      expect(() =>
        updateLedgerAccount(ctx.db, ctx.businessId, second.id, { name: first.name })
      ).toThrow(/already exists/i);

      createParty(ctx.db, ctx.businessId, {
        type: "customer",
        name: "Sunrise Traders",
        gstin: null,
        pan: null,
        stateCode: "07",
        gstRegistrationType: "unregistered",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      expect(() =>
        createParty(ctx.db, ctx.businessId, {
          type: "customer",
          name: "sunrise traders",
          gstin: null,
          pan: null,
          stateCode: "07",
          gstRegistrationType: "unregistered",
          creditLimitPaise: 0,
          creditDays: 30,
          openingBalancePaise: 0,
          openingBalanceSide: "dr",
          isActive: true,
        })
      ).toThrow(/already exists/i);
    } finally {
      ctx.cleanup();
    }
  });

  it("N4: line ledger picker restricts sales/purchase accounts and ranks starts-with before contains", () => {
    const ctx = setupTempDb();
    try {
      const bankGrp = ctx.db
        .select()
        .from(accountGroups)
        .where(and(eq(accountGroups.businessId, ctx.businessId), eq(accountGroups.code, "BANK_ACCOUNTS")))
        .get()!;
      createLedgerAccount(ctx.db, ctx.businessId, {
        name: "HDFC Bank - Current A/c",
        groupId: bankGrp.id,
      });

      const ranked = listAccountsForPicker(ctx.db, ctx.businessId, { search: "rent" });
      expect(ranked[0]?.name).toBe("Rent");

      const salesLineAccs = (listAccountsForPicker as Function)(ctx.db, ctx.businessId, {
        context: "sales_line",
      }) as Array<{ nature: string; groupCode: string; name: string }>;
      expect(salesLineAccs.length).toBeGreaterThan(0);
      expect(salesLineAccs.every((a) => a.nature === "income")).toBe(true);

      const purchLineAccs = (listAccountsForPicker as Function)(ctx.db, ctx.businessId, {
        context: "purchase_line",
      }) as Array<{ nature: string; groupCode: string; name: string }>;
      expect(purchLineAccs.length).toBeGreaterThan(0);
      expect(
        purchLineAccs.every(
          (a) =>
            (a.nature === "expense" || a.groupCode === "FIXED_ASSETS") &&
            !["CASH_IN_HAND", "BANK_ACCOUNTS", "STOCK_IN_HAND", "TAX_CREDITS", "DUTIES_TAXES"].includes(
              a.groupCode
            )
        )
      ).toBe(true);
    } finally {
      ctx.cleanup();
    }
  });

  it("N8: unallocated advances and on-account credits appear as rows in ageing and open bills", () => {
    const ctx = setupTempDb();
    try {
      const cust = createParty(ctx.db, ctx.businessId, {
        type: "customer",
        name: "Beta Co",
        gstin: null,
        pan: null,
        stateCode: "07",
        gstRegistrationType: "unregistered",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const cash = getAccountByCode(ctx.db, ctx.businessId, "CASH");
      createItemVoucher(ctx.db, {
        businessId: ctx.businessId,
        voucherType: "sales",
        voucherDate: "2026-12-01",
        partyId: cust.id,
        lines: [{ description: "Goods", qtyMilli: 1000, rateTenK: 600 * 10000, gstRateBps: 0 }],
      });
      createReceiptOrPayment(ctx.db, {
        businessId: ctx.businessId,
        voucherType: "receipt",
        voucherDate: "2026-12-05",
        cashBankAccountId: cash.id,
        partyId: cust.id,
        amountPaise: 15000,
        allocations: [{ allocationType: "on_account", amountPaise: 15000 }],
      });

      const aging = getOutstandingAgingPaged(ctx.db, ctx.businessId, "receivable", "2026-12-21");
      expect(aging.totalPendingPaise).toBe(45000);
      expect(aging.rows.some((r) => r.pendingAmountPaise === -15000)).toBe(true);

      const openBills = listOpenBillsForParty(ctx.db, ctx.businessId, cust.id, "2026-12-21");
      expect(openBills.reduce((s, b) => s + b.pendingAmountPaise, 0)).toBe(45000);
    } finally {
      ctx.cleanup();
    }
  });

  it("N10: supplier with a debit balance appears under Assets as an advance, not negative liability", () => {
    const ctx = setupTempDb();
    try {
      const sup = createParty(ctx.db, ctx.businessId, {
        type: "supplier",
        name: "Prepaid Supplier",
        gstin: null,
        pan: null,
        stateCode: "07",
        gstRegistrationType: "unregistered",
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: "cr",
        isActive: true,
      });
      const cash = getAccountByCode(ctx.db, ctx.businessId, "CASH");
      createReceiptOrPayment(ctx.db, {
        businessId: ctx.businessId,
        voucherType: "payment",
        voucherDate: "2026-12-01",
        cashBankAccountId: cash.id,
        partyId: sup.id,
        amountPaise: 50000,
        allocations: [{ allocationType: "advance", amountPaise: 50000 }],
        confirmCashBelowZero: true,
      });

      const bs = getBalanceSheet(ctx.db, ctx.businessId, "2026-12-31");
      expect(bs.isBalanced).toBe(true);
      const inAssets = bs.assets.find((r) => r.accountId === sup.accountId);
      const inLiab = bs.liabilitiesAndEquity.find((r) => r.accountId === sup.accountId);
      expect(inAssets).toBeDefined();
      expect(inAssets!.debitPaise - inAssets!.creditPaise).toBe(50000);
      expect(inLiab).toBeUndefined();
    } finally {
      ctx.cleanup();
    }
  });

  it("N11, N12, N13: no window.confirm or old labels, and non-zip restore returns ValidationError", () => {
    const srcFiles = listFilesRecursive(path.join(process.cwd(), "src"), [".ts", ".tsx"]).filter(
      (f) => !f.endsWith(".test.ts")
    );
    const badHits: string[] = [];
    for (const f of srcFiles) {
      const content = fs.readFileSync(f, "utf8");
      if (/window\.confirm|Grand Total \(code\)|Taxable Value \(recomputed\)|AI GSTIN/.test(content)) {
        badHits.push(path.relative(process.cwd(), f));
      }
    }
    expect(badHits).toEqual([]);

    const ctx = setupTempDb();
    try {
      expect(() =>
        validateAndRestoreBackupZip({
          zipBuffer: Buffer.from("not a zip file at all"),
          dbPath: ctx.dbPath,
          uploadsDir: ctx.uploadsDir,
        })
      ).toThrowError(ValidationError);
    } finally {
      ctx.cleanup();
    }
  });
});

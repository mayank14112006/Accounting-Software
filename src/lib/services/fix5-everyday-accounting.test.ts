import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { auditLogs } from "@/db/schema/core.ts";
import { journalLines, vouchers } from "@/db/schema/accounting.ts";
import {
  getAccountByCode,
  getAccountLedger,
  getTrialBalance,
} from "../accounting/engine.ts";
import { createParty } from "./parties.ts";
import { createItem, listUnits } from "./items.ts";
import {
  createItemVoucher,
  editPostedVoucher,
  previewItemVoucherWarnings,
} from "./vouchers.ts";
import {
  createAccountGroup,
  createLedgerAccount,
  createUnit,
  updateAccountGroup,
  updateLedgerAccount,
  updateUnit,
} from "./masters.ts";
import { getGstRateSettings, saveGstRateSettings } from "./settings.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-fix5-test-"));
  const dbPath = path.join(tmpDir, "test.db");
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
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("Fix 5: Everyday accounting gaps (S1, S2, S9, S10, S11)", () => {
  it("S1: previewItemVoucherWarnings returns negative stock, credit limit, and below-cost warnings without posting", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const cust = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Strict Limit Co",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 50000, // ₹500
        creditDays: 10,
        openingBalancePaise: 0,
        openingBalanceSide: "dr",
        isActive: true,
      });
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "Low Qty Widget",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 1000000, // ₹100
        purchaseRateTenK: 2000000, // ₹200
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 2000, // 2 units @ ₹200
        openingRateTenK: 2000000,
        lowStockMilli: 0,
        isActive: true,
      });

      const warnings = previewItemVoucherWarnings(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-11-10",
        partyId: cust.id,
        lines: [{ itemId: item.id, qtyMilli: 6000, rateTenK: 1000000, gstRateBps: 0 }], // 6 units @ ₹100 = ₹600
      });
      const codes = warnings.map((w) => w.code);
      expect(codes).toContain("NEGATIVE_STOCK");
      expect(codes).toContain("RATE_BELOW_COST");
      expect(codes).toContain("CREDIT_LIMIT");

      // Nothing was saved!
      expect(db.select().from(vouchers).where(eq(vouchers.voucherType, "sales")).all().length).toBe(0);
    } finally {
      cleanup();
    }
  });

  it("S2: editPostedVoucher updates posted invoice in place, preserves number, keeps TB balanced, and logs full before/after audit", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const cust = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Edit Customer",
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
      const item = createItem(db, DEFAULT_BUSINESS_ID, {
        sku: null,
        name: "Editable Item",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 1500000,
        purchaseRateTenK: 1000000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 10000,
        openingRateTenK: 1000000,
        lowStockMilli: 0,
        isActive: true,
      });

      const created = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-11-01",
        partyId: cust.id,
        lines: [{ itemId: item.id, qtyMilli: 2000, rateTenK: 1500000, gstRateBps: 0 }], // ₹300
      });

      const updated = editPostedVoucher(db, DEFAULT_BUSINESS_ID, created.voucher.id, {
        voucherDate: "2026-11-03",
        partyId: cust.id,
        reason: "Customer added 2 more units",
        lines: [{ itemId: item.id, qtyMilli: 4000, rateTenK: 1500000, gstRateBps: 0 }], // ₹600
      });

      expect(updated.voucherNumber).toBe(created.voucher.voucherNumber);
      expect(updated.grandTotalPaise).toBe(60000);
      expect(updated.voucherDate).toBe("2026-11-03");

      const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID });
      expect(tb.totalDebitPaise).toBe(tb.totalCreditPaise);

      const stockAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "STOCK");
      const stockLedger = getAccountLedger(db, { businessId: DEFAULT_BUSINESS_ID, accountId: stockAcc.id });
      expect(stockLedger.closingBalancePaise).toBe(60000); // 10 - 4 = 6 units @ ₹100 = ₹600

      const alterLog = db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.entityType, "voucher"),
            eq(auditLogs.entityId, created.voucher.id),
            eq(auditLogs.action, "alter")
          )
        )
        .get();
      expect(alterLog).toBeTruthy();
      expect(JSON.parse(alterLog!.oldValueJson!).grandTotalPaise).toBe(30000);
      expect(JSON.parse(alterLog!.newValueJson!).grandTotalPaise).toBe(60000);
    } finally {
      cleanup();
    }
  });

  it("S9: creates and edits custom account groups, ledgers, and units", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const grp = createAccountGroup(db, DEFAULT_BUSINESS_ID, {
        name: "Marketing Expenses",
        nature: "expense",
      });
      const grp2 = updateAccountGroup(db, DEFAULT_BUSINESS_ID, grp.id, { name: "Sales & Marketing" });
      expect(grp2.name).toBe("Sales & Marketing");

      const ldg = createLedgerAccount(db, DEFAULT_BUSINESS_ID, {
        name: "Digital Ads",
        groupId: grp.id,
      });
      const ldg2 = updateLedgerAccount(db, DEFAULT_BUSINESS_ID, ldg.id, { name: "Online Advertising" });
      expect(ldg2.name).toBe("Online Advertising");

      const unit = createUnit(db, DEFAULT_BUSINESS_ID, {
        code: "CTN",
        name: "Carton",
        decimalPlaces: 0,
      });
      const unit2 = updateUnit(db, DEFAULT_BUSINESS_ID, unit.id, { name: "Master Carton" });
      expect(unit2.name).toBe("Master Carton");
      expect(() => createUnit(db, DEFAULT_BUSINESS_ID, { code: "CTN", name: "Dup" })).toThrow();
    } finally {
      cleanup();
    }
  });

  it("S10: purchase expense bill posts each line to its own ledger and taxability", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const vendor = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "supplier",
        name: "Landlord & Logistics",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 15,
        openingBalancePaise: 0,
        openingBalanceSide: "cr",
        isActive: true,
      });
      const rentAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "RENT");
      const freightAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "FREIGHT_INWARD");

      const res = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "purchase",
        voucherDate: "2026-11-05",
        partyId: vendor.id,
        lines: [
          {
            itemId: null,
            accountId: rentAcc.id,
            description: "Office Rent",
            qtyMilli: 1000,
            rateTenK: 100000000, // ₹10,000
            taxability: "exempt",
            gstRateBps: 0,
          },
          {
            itemId: null,
            accountId: freightAcc.id,
            description: "Inward Freight",
            qtyMilli: 1000,
            rateTenK: 20000000, // ₹2,000
            taxability: "taxable",
            gstRateBps: 1800,
          },
        ],
      });

      const jl = db
        .select()
        .from(journalLines)
        .where(and(eq(journalLines.voucherId, res.voucher.id), eq(journalLines.isReversal, 0)))
        .all();

      expect(jl.find((j) => j.accountId === rentAcc.id)?.debitPaise).toBe(1000000);
      expect(jl.find((j) => j.accountId === freightAcc.id)?.debitPaise).toBe(200000);
      expect(getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID }).isBalanced).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("S11: GST rates default to 0, 0.25, 3, 5, 18, 40 active with 12 and 28 legacy, and are editable in Settings", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const defaults = getGstRateSettings(db, DEFAULT_BUSINESS_ID);
      expect(defaults.activeRatesBps).toEqual([0, 25, 300, 500, 1800, 4000]);
      expect(defaults.legacyRatesBps).toEqual([1200, 2800]);

      saveGstRateSettings(db, DEFAULT_BUSINESS_ID, {
        activeRatesBps: [0, 500, 1800, 4000],
        legacyRatesBps: [25, 300, 1200, 2800],
      });
      const updated = getGstRateSettings(db, DEFAULT_BUSINESS_ID);
      expect(updated.activeRatesBps).toEqual([0, 500, 1800, 4000]);
      expect(updated.legacyRatesBps).toEqual([25, 300, 1200, 2800]);
    } finally {
      cleanup();
    }
  });
});

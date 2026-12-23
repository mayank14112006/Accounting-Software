import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { createDatabase, type AppDb } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import {
  billAllocations,
  billReferences,
  parties,
  vouchers,
} from "@/db/schema/accounting.ts";
import { bankRows } from "@/db/schema/imports.ts";
import {
  getAccountByCode,
  getAccountLedger,
  getTrialBalance,
} from "../accounting/engine.ts";
import { toSignedDrMinusCr } from "../accounting/money.ts";
import { createParty } from "./parties.ts";
import { createItem, listUnits } from "./items.ts";
import {
  cancelVoucherWithSettlements,
  createItemVoucher,
  createReceiptOrPayment,
  listOpenBillsForParty,
} from "./vouchers.ts";
import { getOutstandingAging } from "./reports.ts";
import { loadDemoData } from "./demo-data.ts";
import { importOpeningBalancesCsv } from "./settings.ts";
import {
  createBankAccount,
  postConfirmedBankRows,
  updateBankRow,
  uploadAndProcessBankStatement,
} from "./bank-import.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-fix2-test-"));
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

/**
 * Invariant 3 (AGENTS.md):
 * For every party, the ledger balance (Dr - Cr) equals the sum of that party's open bills
 * (receivable pending - payable pending) minus unallocated credit advances/on-account
 * plus unallocated debit advances/on-account (from live posted vouchers only).
 */
export function assertInvariant3AllParties(db: AppDb, businessId = DEFAULT_BUSINESS_ID) {
  const allParties = db.select().from(parties).where(eq(parties.businessId, businessId)).all();
  for (const p of allParties) {
    const ledger = getAccountLedger(db, { businessId, accountId: p.accountId });
    const ledgerDr = toSignedDrMinusCr(ledger.closingBalancePaise, ledger.closingBalanceSide);

    const openBills = db
      .select()
      .from(billReferences)
      .where(
        and(
          eq(billReferences.businessId, businessId),
          eq(billReferences.partyId, p.id),
          inArray(billReferences.status, ["open", "partial"])
        )
      )
      .all();
    let billsNetDr = 0;
    for (const b of openBills) {
      const pending = b.originalAmountPaise - b.settledAmountPaise;
      billsNetDr += b.direction === "receivable" ? pending : -pending;
    }

    const unallocRows = db
      .select({
        amountPaise: billAllocations.amountPaise,
        direction: billAllocations.direction,
        allocationType: billAllocations.allocationType,
        voucherStatus: vouchers.status,
      })
      .from(billAllocations)
      .innerJoin(vouchers, eq(billAllocations.voucherId, vouchers.id))
      .where(
        and(
          eq(billAllocations.businessId, businessId),
          eq(billAllocations.partyId, p.id),
          inArray(billAllocations.allocationType, ["advance", "on_account"]),
          eq(vouchers.status, "posted")
        )
      )
      .all();

    let unallocNetDr = 0;
    for (const u of unallocRows) {
      unallocNetDr += u.direction === "dr" ? u.amountPaise : -u.amountPaise;
    }

    expect(
      ledgerDr,
      `Invariant 3 failed for party ${p.name}: ledger ${ledgerDr} !== bills ${billsNetDr} + unalloc ${unallocNetDr}`
    ).toBe(billsNetDr + unallocNetDr);
  }
}

describe("Fix 2: Bills, settlements, cancellation guard, opening balances & bank batch", () => {
  it("C4: invoice ₹600 and credit note ₹150 referencing it leave ₹450 on the bill and in ageing", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const customer = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Alpha Traders",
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
        name: "Item X",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 1500000, // ₹150
        purchaseRateTenK: 1000000, // ₹100
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 10000,
        openingRateTenK: 1000000,
        lowStockMilli: 0,
        isActive: true,
      });

      const inv = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-10-01",
        partyId: customer.id,
        lines: [{ itemId: item.id, qtyMilli: 4000, rateTenK: 1500000, gstRateBps: 0 }], // ₹600
      });
      expect(inv.voucher.grandTotalPaise).toBe(60000);

      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "credit_note", narration: "Goods returned",
        voucherDate: "2026-10-05",
        partyId: customer.id,
        referenceVoucherId: inv.voucher.id,
        lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1500000, gstRateBps: 0 }], // ₹150
      });

      const openBills = listOpenBillsForParty(db, DEFAULT_BUSINESS_ID, customer.id, "2026-10-20");
      expect(openBills.length).toBe(1);
      expect(openBills[0]!.pendingAmountPaise).toBe(45000); // ₹450

      const aging = getOutstandingAging(db, DEFAULT_BUSINESS_ID, "receivable", "2026-10-20");
      expect(aging.totalPendingPaise).toBe(45000); // ₹450
      assertInvariant3AllParties(db);
    } finally {
      cleanup();
    }
  });

  it("unlinked credit note records on_account and satisfies Invariant 3", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const customer = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Beta Retail",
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
        name: "Item Y",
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

      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-10-01",
        partyId: customer.id,
        lines: [{ itemId: item.id, qtyMilli: 4000, rateTenK: 1500000, gstRateBps: 0 }],
      });
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "credit_note", narration: "Goods returned",
        voucherDate: "2026-10-05",
        partyId: customer.id,
        lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1500000, gstRateBps: 0 }],
      });

      assertInvariant3AllParties(db);
    } finally {
      cleanup();
    }
  });

  it("C4: blocks cancelling an invoice with allocated receipt/note (naming them), or moves them to on-account when requested", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");
      const customer = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Gamma Corp",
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
        name: "Item Z",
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

      const inv = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-10-01",
        partyId: customer.id,
        lines: [{ itemId: item.id, qtyMilli: 4000, rateTenK: 1500000, gstRateBps: 0 }], // ₹600
      });
      const openBill = listOpenBillsForParty(db, DEFAULT_BUSINESS_ID, customer.id, "2026-10-02")[0]!;
      const rcp = createReceiptOrPayment(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "receipt",
        voucherDate: "2026-10-02",
        cashBankAccountId: cash.id,
        partyId: customer.id,
        amountPaise: 20000,
        allocations: [{ allocationType: "against_ref", billReferenceId: openBill.id, amountPaise: 20000 }],
      });

      expect(() =>
        cancelVoucherWithSettlements(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherId: inv.voucher.id,
          reason: "Entered by mistake",
        })
      ).toThrow(rcp.voucherNumber);

      // Now explicitly detach allocations to on-account and cancel
      const cancelled = cancelVoucherWithSettlements(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherId: inv.voucher.id,
        reason: "Entered by mistake",
        detachAllocations: true,
      });
      expect(cancelled.status).toBe("cancelled");

      // Receipt allocation is now on_account with no dangling bill ref, and Invariant 3 holds
      const rcpAllocs = db
        .select()
        .from(billAllocations)
        .where(eq(billAllocations.voucherId, rcp.id))
        .all();
      expect(rcpAllocs[0]!.allocationType).toBe("on_account");
      expect(rcpAllocs[0]!.billReferenceId).toBeNull();
      assertInvariant3AllParties(db);
    } finally {
      cleanup();
    }
  });

  it("C7: party opening balance creates an opening bill in receivables/ageing and keeps Trial Balance balanced", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Delta Co",
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: "07",
        creditLimitPaise: 0,
        creditDays: 15,
        openingBalancePaise: 250000, // ₹2,500 Dr
        openingBalanceSide: "dr",
        isActive: true,
      });

      const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID, asOfDate: "2026-12-31" });
      expect(tb.totalDebitPaise).toBe(tb.totalCreditPaise);

      const aging = getOutstandingAging(db, DEFAULT_BUSINESS_ID, "receivable", "2026-12-31");
      expect(aging.totalPendingPaise).toBe(250000);
      expect(aging.rows.some((r) => r.partyId === cust.id)).toBe(true);
      assertInvariant3AllParties(db);

      // Opening-balance CSV import on another party
      const sup = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "supplier",
        name: "Omega Supply",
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
      importOpeningBalancesCsv(db, DEFAULT_BUSINESS_ID, "name,amount,side\nOmega Supply,1800.00,cr\n");

      const tb2 = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID, asOfDate: "2026-12-31" });
      expect(tb2.totalDebitPaise).toBe(tb2.totalCreditPaise);

      const payAging = getOutstandingAging(db, DEFAULT_BUSINESS_ID, "payable", "2026-12-31");
      expect(payAging.totalPendingPaise).toBe(180000);
      expect(payAging.rows.some((r) => r.partyId === sup.id)).toBe(true);
      assertInvariant3AllParties(db);
    } finally {
      cleanup();
    }
  });

  it("S6: one over-allocated bank row skips and reports cleanly while posting the rest", async () => {
    const { db, cleanup } = setupTempDb();
    try {
      const bank = createBankAccount(db, DEFAULT_BUSINESS_ID, {
        bankName: "HDFC Test",
        accountNumber: "1234567890",
      });
      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const customer = createParty(db, DEFAULT_BUSINESS_ID, {
        type: "customer",
        name: "Acme Buyer",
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
        name: "Widget S6",
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: 0,
        cessRateBps: 0,
        baseUnitId: pcs.id,
        saleRateTenK: 5000000, // ₹500
        purchaseRateTenK: 2000000,
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 10000,
        openingRateTenK: 2000000,
        lowStockMilli: 0,
        isActive: true,
      });
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-10-01",
        partyId: customer.id,
        lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 5000000, gstRateBps: 0 }], // ₹500 bill
      });
      const openBill = listOpenBillsForParty(db, DEFAULT_BUSINESS_ID, customer.id, "2026-10-02")[0]!;

      const csv = [
        "Date,Narration,Debit,Credit,Balance",
        "02/10/2026,NEFT Acme Buyer overpay,,800.00,800.00",
        "03/10/2026,Bank Charges,50.00,,750.00",
      ].join("\n");

      const detail = await uploadAndProcessBankStatement(db, {
        businessId: DEFAULT_BUSINESS_ID,
        bankAccountId: bank.id,
        fileName: "s6.csv",
        mimeType: "text/csv",
        buffer: Buffer.from(csv),
      });

      const r1 = detail.rows[0]!;
      const r2 = detail.rows[1]!;
      const bankChargesAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "BANK_CHARGES");

      // Row 1 tries to allocate ₹800 against a ₹500 bill
      updateBankRow(db, DEFAULT_BUSINESS_ID, detail.batch.id, r1.id, {
        suggestedAccountId: customer.accountId,
        suggestedPartyId: customer.id,
        suggestedVoucherType: "receipt",
        reconcileBillId: openBill.id,
        reviewStatus: "confirmed",
      });
      // Row 2 is completely valid
      updateBankRow(db, DEFAULT_BUSINESS_ID, detail.batch.id, r2.id, {
        suggestedAccountId: bankChargesAcc.id,
        suggestedPartyId: null,
        suggestedVoucherType: "payment",
        reviewStatus: "confirmed",
      });

      const res = postConfirmedBankRows(db, DEFAULT_BUSINESS_ID, detail.batch.id);
      expect(res.postedCount).toBe(1);
      expect(res.skippedCount).toBe(1);
      expect(res.skipped[0]!.rowId).toBe(r1.id);

      const dbRow1 = db.select().from(bankRows).where(eq(bankRows.id, r1.id)).get()!;
      const dbRow2 = db.select().from(bankRows).where(eq(bankRows.id, r2.id)).get()!;
      expect(dbRow1.reviewStatus).toBe("confirmed");
      expect(dbRow1.postedVoucherId).toBeNull();
      expect(dbRow2.reviewStatus).toBe("posted");
      expect(dbRow2.postedVoucherId).toBeTruthy();
      assertInvariant3AllParties(db);
    } finally {
      cleanup();
    }
  });

  it("Invariant 3 holds for every party in the demo company", () => {
    const { db, cleanup } = setupTempDb();
    try {
      loadDemoData(db, DEFAULT_BUSINESS_ID);
      assertInvariant3AllParties(db);
    } finally {
      cleanup();
    }
  });
});

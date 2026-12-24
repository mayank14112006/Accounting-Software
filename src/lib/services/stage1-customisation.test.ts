import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { attachments } from "@/db/schema/core.ts";
import { accounts, billReferences, journalLines, parties, vouchers } from "@/db/schema/accounting.ts";
import { bankRows, uploadBatches } from "@/db/schema/imports.ts";
import { getAccountByCode, getAccountLedger, getTrialBalance, newId } from "../accounting/engine.ts";
import { toSignedDrMinusCr } from "../accounting/money.ts";
import { parseLineCustom, parseVoucherMeta, formatLineCell } from "../customisation/meta.ts";
import { evaluateQtyFormulaMilli } from "../customisation/formula.ts";
import { createParty, listPartiesPaged } from "./parties.ts";
import { createItem, getItemById, listUnits } from "./items.ts";
import {
  cancelVoucherWithSettlements,
  createItemVoucher,
  createReceiptOrPayment,
  editPostedVoucher,
  getVoucherDetail,
  listVouchersPaged,
} from "./vouchers.ts";
import { createBankAccount, postConfirmedBankRows } from "./bank-import.ts";
import {
  getProfitAndLoss,
  getRegisterLayout,
  getSalesPurchaseRegisterPaged,
  registerCustomValue,
} from "./reports.ts";
import { globalSearch } from "./settings.ts";
import {
  createChargeDefinition,
  createCustomField,
  createVoucherSeries,
  getCustomisationBundle,
  getEntryColumns,
  getFeatureSwitches,
  resolveVoucherCustomisation,
  saveEntryColumns,
  saveFeatureSwitches,
  saveVoucherBehaviour,
} from "./customisation.ts";

type Db = ReturnType<typeof setupTempDb>["db"];

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-stage1-test-"));
  const { sqlite, db } = createDatabase(path.join(tmpDir, "test.db"));
  runMigrations(db);
  seedChartOfAccounts(db, {
    businessId: DEFAULT_BUSINESS_ID,
    referenceDate: new Date("2026-12-21T00:00:00Z"),
  });
  // The test business is registered for GST (a business with no GSTIN charges none: Round 6 B11).
  sqlite.prepare("UPDATE businesses SET gstin = '07AAACT1234F1Z' || ?").run("T");
  return {
    db,
    sqlite,
    cleanup: () => {
      sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function makeParty(db: Db, name: string, type: "customer" | "supplier", stateCode = "07") {
  return createParty(db, DEFAULT_BUSINESS_ID, {
    type,
    name,
    gstin: null,
    pan: null,
    gstRegistrationType: "unregistered",
    stateCode,
    creditLimitPaise: 0,
    creditDays: 15,
    openingBalancePaise: 0,
    openingBalanceSide: type === "customer" ? "dr" : "cr",
    isActive: true,
  });
}

function makeGoods(db: Db, name: string, gstRateBps = 1800, openingQtyMilli = 100_000) {
  const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
  return createItem(db, DEFAULT_BUSINESS_ID, {
    sku: null,
    name,
    itemType: "goods",
    taxability: "taxable",
    gstRateBps,
    cessRateBps: 0,
    baseUnitId: pcs.id,
    saleRateTenK: 1_000_000,
    purchaseRateTenK: 600_000,
    isTaxInclusiveSale: false,
    isTaxInclusivePurchase: false,
    openingQtyMilli,
    openingRateTenK: 600_000,
    lowStockMilli: 0,
    isActive: true,
  });
}

function ledgerNet(sqlite: ReturnType<typeof setupTempDb>["sqlite"], accountId: string) {
  const row = sqlite
    .prepare(`SELECT COALESCE(SUM(credit_paise - debit_paise), 0) AS net FROM journal_lines WHERE account_id = ?`)
    .get(accountId) as { net: number };
  return Number(row.net);
}

describe("Stage 1 customisation core", () => {
  it("a new business gets a clean 5-column bill and every new feature switched off", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const visible = getEntryColumns(db, DEFAULT_BUSINESS_ID, "sales").filter((c) => c.visible);
      expect(visible.map((c) => c.key)).toEqual(["item", "qty", "rate", "gst_pct", "line_total"]);
      const f = getFeatureSwitches(db, DEFAULT_BUSINESS_ID);
      expect(f.batches).toBe(false);
      expect(f.godowns).toBe(false);
      const bundle = getCustomisationBundle(db, DEFAULT_BUSINESS_ID);
      expect(bundle.charges).toEqual([]);
      expect(bundle.byType.sales!.headerFields).toEqual([]);
      expect(bundle.byType.sales!.behaviour.qtyFormula).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("a 10-column bill with two custom line fields and a calculated quantity is saved, found by a custom field, and still opens unchanged after switching back to 5 columns", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Tile House", "customer");
      const tile = makeGoods(db, "Vitrified Tile", 1800);

      createCustomField(db, DEFAULT_BUSINESS_ID, { level: "voucher_line", label: "Pieces", fieldType: "number" });
      createCustomField(db, DEFAULT_BUSINESS_ID, { level: "voucher_line", label: "Length", fieldType: "number" });
      createCustomField(db, DEFAULT_BUSINESS_ID, {
        level: "voucher_header",
        label: "Vehicle No.",
        fieldType: "text",
        isRequired: true,
      });
      saveVoucherBehaviour(db, DEFAULT_BUSINESS_ID, "sales", {
        title: "Tax Invoice",
        qtyFormula: "pieces * length",
      });

      const all = getEntryColumns(db, DEFAULT_BUSINESS_ID, "sales");
      const want = new Set([
        "item", "hsn_sac", "cf:pieces", "cf:length", "qty", "rate", "discount_amt", "gst_pct", "taxable_value", "line_total",
      ]);
      saveEntryColumns(
        db,
        DEFAULT_BUSINESS_ID,
        "sales",
        all.map((c) => ({ ...c, visible: want.has(c.key), label: c.key === "qty" ? "Sq. ft" : c.label }))
      );
      expect(getEntryColumns(db, DEFAULT_BUSINESS_ID, "sales").filter((c) => c.visible)).toHaveLength(10);

      const lineValues = { pieces: 12, length: 2.5 };
      // A required header field left empty is refused in plain words
      expect(() =>
        resolveVoucherCustomisation(db, DEFAULT_BUSINESS_ID, "sales", {
          customValues: {},
          lineCustomValues: [lineValues],
        })
      ).toThrow('"Vehicle No." is required.');

      const customisation = resolveVoucherCustomisation(db, DEFAULT_BUSINESS_ID, "sales", {
        customValues: { vehicle_no: "DL01AB1234" },
        lineCustomValues: [lineValues],
      });
      const v = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-12-10",
        partyId: cust.id,
        customisation,
        lines: [
          // Typed quantity 1 is replaced by pieces x length = 12 x 2.5 = 30
          { itemId: tile.id, qtyMilli: 1000, rateTenK: 450_000, gstRateBps: 1800, customValues: lineValues },
        ],
      }).voucher;

      const detail = getVoucherDetail(db, DEFAULT_BUSINESS_ID, v.id);
      expect(detail.lines[0]!.qtyMilli).toBe(30_000);
      expect(detail.lines[0]!.taxableValuePaise).toBe(135_000); // 30 x ₹45.00
      expect(detail.voucher.grandTotalPaise).toBe(159_300); // + 18% GST
      expect(parseLineCustom(detail.lines[0]!.customValuesJson).fields).toEqual(lineValues);
      const meta = parseVoucherMeta(detail.voucher.metadataJson);
      expect(meta.columns).toHaveLength(10);
      expect(meta.columns!.find((c) => c.key === "qty")!.label).toBe("Sq. ft");
      expect(meta.qtyFormula).toBe("pieces * length");
      expect(meta.title).toBe("Tax Invoice");
      expect(meta.customValues).toEqual({ vehicle_no: "DL01AB1234" });
      expect(formatLineCell("cf:pieces", detail.lines[0]!, meta.lineFields)).toBe("12");

      // Found by the custom field in the voucher list and in global search
      const found = listVouchersPaged(db, DEFAULT_BUSINESS_ID, { search: "dl01ab" });
      expect(found.rows.map((r) => r.id)).toEqual([v.id]);
      expect(globalSearch(db, DEFAULT_BUSINESS_ID, "DL01AB1234").vouchers.map((x) => x.id)).toEqual([v.id]);
      // A column heading is not a value: searching for it finds nothing
      expect(listVouchersPaged(db, DEFAULT_BUSINESS_ID, { search: "vehicle" }).rows).toHaveLength(0);

      // Switch back to the 5-column bill and change the formula
      saveEntryColumns(
        db,
        DEFAULT_BUSINESS_ID,
        "sales",
        getEntryColumns(db, DEFAULT_BUSINESS_ID, "sales").map((c) => ({
          ...c,
          visible: ["item", "qty", "rate", "gst_pct", "line_total"].includes(c.key),
        }))
      );
      saveVoucherBehaviour(db, DEFAULT_BUSINESS_ID, "sales", { qtyFormula: "pieces * length * 2", title: "Sale Bill" });

      const after = getVoucherDetail(db, DEFAULT_BUSINESS_ID, v.id);
      expect(after.voucher.metadataJson).toBe(detail.voucher.metadataJson);
      expect(after.lines[0]!.qtyMilli).toBe(30_000);

      // Editing the old bill keeps its own formula, layout and title
      const editCustomisation = resolveVoucherCustomisation(db, DEFAULT_BUSINESS_ID, "sales", {
        customValues: { vehicle_no: "DL01AB1234" },
        lineCustomValues: [{ pieces: 10, length: 2.5 }],
        existingVoucherId: v.id,
      });
      editPostedVoucher(db, DEFAULT_BUSINESS_ID, v.id, {
        voucherDate: "2026-12-10",
        customisation: editCustomisation,
        lines: [
          { itemId: tile.id, qtyMilli: 1000, rateTenK: 450_000, gstRateBps: 1800, customValues: { pieces: 10, length: 2.5 } },
        ],
      });
      const edited = getVoucherDetail(db, DEFAULT_BUSINESS_ID, v.id);
      expect(edited.lines[0]!.qtyMilli).toBe(25_000); // old formula, not x 2
      const editedMeta = parseVoucherMeta(edited.voucher.metadataJson);
      expect(editedMeta.columns).toHaveLength(10);
      expect(editedMeta.title).toBe("Tax Invoice");

      // A new bill uses the new settings
      const v2 = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-12-11",
        partyId: cust.id,
        customisation: resolveVoucherCustomisation(db, DEFAULT_BUSINESS_ID, "sales", {
          customValues: { vehicle_no: "HR26" },
          lineCustomValues: [{ pieces: 2, length: 3 }],
        }),
        lines: [{ itemId: tile.id, qtyMilli: 1000, rateTenK: 450_000, gstRateBps: 1800, customValues: { pieces: 2, length: 3 } }],
      }).voucher;
      const d2 = getVoucherDetail(db, DEFAULT_BUSINESS_ID, v2.id);
      expect(d2.lines[0]!.qtyMilli).toBe(12_000);
      expect(parseVoucherMeta(d2.voucher.metadataJson).columns).toHaveLength(5);

      // Stock moved by the calculated quantities: 100 - 25 - 12
      expect(getItemById(db, DEFAULT_BUSINESS_ID, tile.id).currentQtyMilli).toBe(63_000);
      const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID, asOfDate: "2027-03-31" });
      expect(tb.totalDebitPaise).toBe(tb.totalCreditPaise);
      void sqlite;
    } finally {
      cleanup();
    }
  });

  it("the quantity formula is worked out safely and exactly", () => {
    expect(evaluateQtyFormulaMilli("pieces * length * width", { pieces: 4, length: 2.5, width: 1.2 })).toBe(12_000);
    expect(evaluateQtyFormulaMilli("(pieces + 1) / 3", { pieces: 1 })).toBe(667);
    expect(() => evaluateQtyFormulaMilli("pieces * (", { pieces: 1 })).toThrow();
    expect(() => evaluateQtyFormulaMilli("alert(1)", {})).toThrow();
  });

  it("charges below the items post to their own ledgers and the bill still balances: freight ₹500 + 18% GST, 2% bill discount, 0.1% TCS", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Charge Customer", "customer");
      const item = makeGoods(db, "Charge Item", 1800);
      const freightAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "FREIGHT_OUTWARD");
      const discAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "DISCOUNT_ALLOWED");
      const tcsAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "TDS_PAYABLE");

      const freight = createChargeDefinition(db, DEFAULT_BUSINESS_ID, {
        name: "Freight", accountId: freightAcc.id, calcType: "fixed", defaultValue: 50_000,
        effect: "add", timing: "before_tax", applyGst: true, gstRateBps: 1800,
      });
      const discount = createChargeDefinition(db, DEFAULT_BUSINESS_ID, {
        name: "Bill Discount", accountId: discAcc.id, calcType: "percentage", defaultValue: 200,
        effect: "deduct", timing: "before_tax", applyGst: false,
      });
      const tcs = createChargeDefinition(db, DEFAULT_BUSINESS_ID, {
        name: "TCS", accountId: tcsAcc.id, calcType: "percentage", defaultValue: 10,
        effect: "add", timing: "after_tax",
      });

      // A charge can never post to stock, sales or a party ledger
      expect(() =>
        createChargeDefinition(db, DEFAULT_BUSINESS_ID, {
          name: "Bad", accountId: getAccountByCode(db, DEFAULT_BUSINESS_ID, "STOCK").id,
          calcType: "fixed", defaultValue: 100, effect: "add", timing: "after_tax",
        })
      ).toThrow(/cannot be used for a bill charge/);
      expect(() =>
        createChargeDefinition(db, DEFAULT_BUSINESS_ID, {
          name: "Bad", accountId: getAccountByCode(db, DEFAULT_BUSINESS_ID, "SALES_TAXABLE").id,
          calcType: "fixed", defaultValue: 100, effect: "add", timing: "after_tax",
        })
      ).toThrow(/cannot be used for a bill charge/);

      const toApplied = (c: typeof freight) => ({
        chargeDefId: c.id, name: c.name, accountId: c.accountId, calcType: c.calcType,
        rateOrAmount: c.defaultValue, effect: c.effect, timing: c.timing,
        applyGst: c.applyGst, gstRateBps: c.gstRateBps,
      });
      const customisation = resolveVoucherCustomisation(db, DEFAULT_BUSINESS_ID, "sales", {
        charges: [toApplied(freight), toApplied(discount), toApplied(tcs)],
      });

      // Items: 10 x ₹1,000 = ₹10,000 taxable, GST 18% = ₹1,800
      const v = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-12-12",
        partyId: cust.id,
        customisation,
        lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 10_000_000, gstRateBps: 1800 }],
      }).voucher;

      // Freight ₹500 (+ ₹90 GST), discount 2% of ₹10,000 = ₹200, before tax net = +₹300
      // Bill before TCS = 10,000 + 1,800 + 500 + 90 - 200 = ₹12,190; TCS 0.1% = ₹12.19
      // Total = ₹12,202.19, rounded to ₹12,202 (round-off -₹0.19)
      expect(v.taxableTotalPaise).toBe(1_030_000);
      expect(v.cgstTotalPaise + v.sgstTotalPaise).toBe(189_000);
      expect(v.roundOffPaise).toBe(-19);
      expect(v.grandTotalPaise).toBe(1_220_200);

      expect(ledgerNet(sqlite, freightAcc.id)).toBe(50_000);
      expect(ledgerNet(sqlite, discAcc.id)).toBe(-20_000);
      expect(ledgerNet(sqlite, tcsAcc.id)).toBe(1_219);
      expect(ledgerNet(sqlite, getAccountByCode(db, DEFAULT_BUSINESS_ID, "SALES_TAXABLE").id)).toBe(1_000_000);

      const partyLedger = getAccountLedger(db, { businessId: DEFAULT_BUSINESS_ID, accountId: cust.accountId });
      expect(toSignedDrMinusCr(partyLedger.closingBalancePaise, partyLedger.closingBalanceSide)).toBe(1_220_200);
      const openBill = db.select().from(billReferences).where(eq(billReferences.voucherId, v.id)).get()!;
      expect(openBill.originalAmountPaise).toBe(1_220_200);

      const meta = parseVoucherMeta(v.metadataJson);
      expect(meta.charges.map((c) => [c.name, c.amountPaise])).toEqual([
        ["Freight", 50_000],
        ["Bill Discount", 20_000],
        ["TCS", 1_219],
      ]);

      // An edit that says nothing about charges keeps them
      editPostedVoucher(db, DEFAULT_BUSINESS_ID, v.id, {
        voucherDate: "2026-12-12",
        lines: [{ itemId: item.id, qtyMilli: 20_000, rateTenK: 10_000_000, gstRateBps: 1800 }],
      });
      const edited = getVoucherDetail(db, DEFAULT_BUSINESS_ID, v.id).voucher;
      // 20,000 + 3,600 + 500 + 90 - 400 = 23,790; TCS 23.79; total 23,813.79 -> 23,814
      expect(edited.grandTotalPaise).toBe(2_381_400);
      expect(ledgerNet(sqlite, discAcc.id)).toBe(-40_000);

      // A discount bigger than the bill is refused in plain words
      expect(() =>
        createItemVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "sales",
          voucherDate: "2026-12-12",
          partyId: cust.id,
          customisation: {
            charges: [{ ...toApplied(discount), calcType: "fixed", rateOrAmount: 99_999_900, timing: "after_tax" }],
          },
          lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 10_000_000, gstRateBps: 1800 }],
        })
      ).toThrow(/deductions on this bill are more than the bill/);

      // Purchase with freight: the cost goes to the charge ledger, not into stock
      const sup = makeParty(db, "Charge Supplier", "supplier");
      const stockBefore = getItemById(db, DEFAULT_BUSINESS_ID, item.id).stockValuePaise;
      const p = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "purchase",
        voucherDate: "2026-12-13",
        partyId: sup.id,
        partyBillNo: "CS-1",
        customisation: { charges: [toApplied(freight)] },
        lines: [{ itemId: item.id, qtyMilli: 5_000, rateTenK: 6_000_000, gstRateBps: 1800 }],
      }).voucher;
      expect(p.grandTotalPaise).toBe(300_000 + 54_000 + 50_000 + 9_000);
      expect(getItemById(db, DEFAULT_BUSINESS_ID, item.id).stockValuePaise).toBe(stockBefore + 300_000);
      expect(ledgerNet(sqlite, freightAcc.id)).toBe(50_000 - 50_000);

      // Cancel removes every charge posting
      cancelVoucherWithSettlements(db, { businessId: DEFAULT_BUSINESS_ID, voucherId: v.id, reason: "test" });
      expect(ledgerNet(sqlite, tcsAcc.id)).toBe(0);
      expect(ledgerNet(sqlite, discAcc.id)).toBe(0);

      const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID, asOfDate: "2027-03-31" });
      expect(tb.totalDebitPaise).toBe(tb.totalCreditPaise);
      const stockAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "STOCK");
      expect(-ledgerNet(sqlite, stockAcc.id)).toBe(getItemById(db, DEFAULT_BUSINESS_ID, item.id).stockValuePaise);
    } finally {
      cleanup();
    }
  });

  it("free quantity moves stock without adding value, and Stock-in-Hand still equals the stock summary", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const sup = makeParty(db, "Scheme Supplier", "supplier");
      const cust = makeParty(db, "Scheme Customer", "customer");
      const item = makeGoods(db, "Scheme Item", 1800, 0);
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "purchase",
        voucherDate: "2026-12-01",
        partyId: sup.id,
        partyBillNo: "FQ-1",
        lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 1_200_000, gstRateBps: 1800, extras: { freeQtyMilli: 2_000 } }],
      });
      let it1 = getItemById(db, DEFAULT_BUSINESS_ID, item.id);
      expect(it1.currentQtyMilli).toBe(12_000);
      expect(it1.stockValuePaise).toBe(120_000); // 10 x ₹120, the 2 free pieces add no value
      expect(it1.avgCostTenK).toBe(1_000_000); // ₹1,200 / 12 = ₹100 each

      const s = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID,
        voucherType: "sales",
        voucherDate: "2026-12-02",
        partyId: cust.id,
        lines: [{ itemId: item.id, qtyMilli: 5_000, rateTenK: 2_000_000, gstRateBps: 1800, extras: { freeQtyMilli: 1_000 } }],
      }).voucher;
      it1 = getItemById(db, DEFAULT_BUSINESS_ID, item.id);
      expect(it1.currentQtyMilli).toBe(6_000);
      expect(it1.stockValuePaise).toBe(60_000);
      expect(s.grandTotalPaise).toBe(118_000); // only the 5 billed pieces are charged
      expect(parseLineCustom(getVoucherDetail(db, DEFAULT_BUSINESS_ID, s.id).lines[0]!.customValuesJson).extras.freeQtyMilli).toBe(1_000);

      const stockAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "STOCK");
      expect(-ledgerNet(sqlite, stockAcc.id)).toBe(it1.stockValuePaise);
      expect(-ledgerNet(sqlite, getAccountByCode(db, DEFAULT_BUSINESS_ID, "COGS").id)).toBe(60_000);
    } finally {
      cleanup();
    }
  });

  it("several numbering series per voucher type count separately and restart each year", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Series Customer", "customer");
      const item = makeGoods(db, "Series Item");
      const cash = createVoucherSeries(db, DEFAULT_BUSINESS_ID, {
        voucherType: "sales", name: "Cash", prefix: "INV/C/", padding: 3, nextNumber: 1,
      });
      expect(() =>
        createVoucherSeries(db, DEFAULT_BUSINESS_ID, { voucherType: "sales", name: "Dup", prefix: "INV/C/" })
      ).toThrow(/same prefix and suffix/);

      const sale = (date: string, seriesId?: string) =>
        createItemVoucher(db, {
          businessId: DEFAULT_BUSINESS_ID,
          voucherType: "sales",
          voucherDate: date,
          partyId: cust.id,
          seriesId,
          confirmUnusualDate: true,
          lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1_000_000, gstRateBps: 1800 }],
        }).voucher.voucherNumber;

      expect(sale("2026-12-01")).toBe("INV/0001");
      expect(sale("2026-12-01", cash.id)).toBe("INV/C/001");
      expect(sale("2026-12-02", cash.id)).toBe("INV/C/002");
      // The default series is not confused by the other series' numbers
      expect(sale("2026-12-03")).toBe("INV/0002");
      expect(sale("2027-04-05", cash.id)).toBe("INV/C/001");
      expect(sale("2027-04-05")).toBe("INV/0001");
    } finally {
      cleanup();
    }
  });

  it("a receipt can take its number from a second series, and the registers show and search the business's own bill fields", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Register Customer", "customer");
      const item = makeGoods(db, "Register Item");
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");

      const counter = createVoucherSeries(db, DEFAULT_BUSINESS_ID, {
        voucherType: "receipt", name: "Counter", prefix: "RC/", padding: 3, nextNumber: 1,
      });
      const receipt = (seriesId?: string) =>
        createReceiptOrPayment(db, {
          businessId: DEFAULT_BUSINESS_ID, voucherType: "receipt", voucherDate: "2026-12-05",
          cashBankAccountId: cash.id, partyId: cust.id, amountPaise: 10_000, seriesId,
        }).voucherNumber;
      const first = receipt();
      expect(receipt(counter.id)).toBe("RC/001");
      expect(receipt(counter.id)).toBe("RC/002");
      expect(receipt()).not.toBe(first);
      expect(receipt()).not.toMatch(/^RC\//);

      createCustomField(db, DEFAULT_BUSINESS_ID, { level: "voucher_header", label: "Salesman", fieldType: "text" });
      const customisation = resolveVoucherCustomisation(db, DEFAULT_BUSINESS_ID, "sales", {
        customValues: { salesman: "Ramesh" },
        lineCustomValues: [{}],
      });
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID, voucherType: "sales", voucherDate: "2026-12-06", partyId: cust.id,
        customisation,
        lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1_000_000, gstRateBps: 1800 }],
      });
      createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID, voucherType: "sales", voucherDate: "2026-12-06", partyId: cust.id,
        lines: [{ itemId: item.id, qtyMilli: 1000, rateTenK: 1_000_000, gstRateBps: 1800 }],
      });

      const layout = getRegisterLayout(db, DEFAULT_BUSINESS_ID, "sales");
      expect(layout.showGst).toBe(true);
      expect(layout.customColumns.map((c) => c.label)).toEqual(["Salesman"]);
      const all = getSalesPurchaseRegisterPaged(db, DEFAULT_BUSINESS_ID, "sales", "2026-12-01", "2026-12-31");
      expect(all.rows).toHaveLength(2);
      expect(all.rows.map((r) => registerCustomValue(r.metadataJson, layout.customColumns[0]!)).sort()).toEqual(["", "Ramesh"]);
      const found = getSalesPurchaseRegisterPaged(db, DEFAULT_BUSINESS_ID, "sales", "2026-12-01", "2026-12-31", { search: "ramesh" });
      expect(found.totalCount).toBe(1);

      // Switching GST off takes the GST columns out of the register
      saveFeatureSwitches(db, DEFAULT_BUSINESS_ID, { gst: false });
      expect(getRegisterLayout(db, DEFAULT_BUSINESS_ID, "sales").showGst).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("the business's own fields on parties and items are checked, saved and searchable", () => {
    const { db, cleanup } = setupTempDb();
    try {
      createCustomField(db, DEFAULT_BUSINESS_ID, {
        level: "party", label: "Route", fieldType: "select", options: ["North", "South"],
      });
      createCustomField(db, DEFAULT_BUSINESS_ID, {
        level: "item", label: "Shelf Life Days", fieldType: "number", validation: { min: 1, max: 3650 },
      });
      const base = {
        type: "customer" as const, gstin: null, pan: null, gstRegistrationType: "unregistered" as const,
        stateCode: "07", creditLimitPaise: 0, creditDays: 0, openingBalancePaise: 0,
        openingBalanceSide: "dr" as const, isActive: true,
      };
      expect(() =>
        createParty(db, DEFAULT_BUSINESS_ID, { ...base, name: "Route Bad", customValues: { route: "East" } })
      ).toThrow('"Route" must be one of: North, South.');
      const p = createParty(db, DEFAULT_BUSINESS_ID, { ...base, name: "Route Good", customValues: { route: "North" } });
      expect(p.customValues).toEqual({ route: "North" });
      expect(listPartiesPaged(db, DEFAULT_BUSINESS_ID, { search: "north" }).rows.map((r) => r.id)).toEqual([p.id]);
      expect(globalSearch(db, DEFAULT_BUSINESS_ID, "North").parties.map((r) => r.id)).toEqual([p.id]);

      const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
      const itemBase = {
        sku: null, name: "Shelf Item", itemType: "goods" as const, taxability: "taxable" as const,
        gstRateBps: 1800, cessRateBps: 0, baseUnitId: pcs.id, saleRateTenK: 0, purchaseRateTenK: 0,
        isTaxInclusiveSale: false, isTaxInclusivePurchase: false, openingQtyMilli: 0, openingRateTenK: 0,
        lowStockMilli: 0, isActive: true,
      };
      expect(() =>
        createItem(db, DEFAULT_BUSINESS_ID, { ...itemBase, customValues: { shelf_life_days: 9999 } })
      ).toThrow('"Shelf Life Days" cannot be more than 3650.');
      const it1 = createItem(db, DEFAULT_BUSINESS_ID, { ...itemBase, customValues: { shelf_life_days: 180 } });
      expect(it1.customValues).toEqual({ shelf_life_days: 180 });
    } finally {
      cleanup();
    }
  });

  it("a switched-off feature hides its columns, and a column that is always needed cannot be hidden", () => {
    const { db, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, DEFAULT_BUSINESS_ID, { gst: false });
      const visible = getEntryColumns(db, DEFAULT_BUSINESS_ID, "sales").filter((c) => c.visible).map((c) => c.key);
      expect(visible).not.toContain("gst_pct");
      saveFeatureSwitches(db, DEFAULT_BUSINESS_ID, { gst: true });
      const cols = getEntryColumns(db, DEFAULT_BUSINESS_ID, "sales");
      expect(() =>
        saveEntryColumns(db, DEFAULT_BUSINESS_ID, "sales", cols.map((c) => ({ ...c, visible: c.key !== "rate" && c.visible })))
      ).toThrow(/Item, quantity and rate/);
      expect(() =>
        saveEntryColumns(db, DEFAULT_BUSINESS_ID, "sales", cols.map((c) => ({ ...c, visible: true })))
      ).toThrow(/between 3 and 15/);
    } finally {
      cleanup();
    }
  });

  it("Gate: 500 random operations with custom fields, calculated quantity, charges, free quantity, edits, cancels and bank imports keep all 5 invariants, per party", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cash = getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH");
      const bank = createBankAccount(db, DEFAULT_BUSINESS_ID, { bankName: "S1 Bank", accountNumber: "1122334455" });
      const customers = ["A", "B", "C"].map((n) => makeParty(db, `S1 Cust ${n}`, "customer", n === "C" ? "27" : "07"));
      const suppliers = ["A", "B"].map((n) => makeParty(db, `S1 Sup ${n}`, "supplier"));
      const goods = [makeGoods(db, "S1 Item 1", 1800, 50_000), makeGoods(db, "S1 Item 2", 500, 50_000)];

      createCustomField(db, DEFAULT_BUSINESS_ID, { level: "voucher_line", label: "Pieces", fieldType: "number" });
      createCustomField(db, DEFAULT_BUSINESS_ID, { level: "voucher_line", label: "Length", fieldType: "number" });
      createCustomField(db, DEFAULT_BUSINESS_ID, { level: "voucher_line", label: "Colour", fieldType: "text" });
      createCustomField(db, DEFAULT_BUSINESS_ID, { level: "voucher_header", label: "Transport", fieldType: "text" });
      saveVoucherBehaviour(db, DEFAULT_BUSINESS_ID, "sales", { qtyFormula: "pieces * length" });
      saveVoucherBehaviour(db, DEFAULT_BUSINESS_ID, "purchase", { qtyFormula: "pieces * length" });

      const defs = [
        createChargeDefinition(db, DEFAULT_BUSINESS_ID, {
          name: "Freight", accountId: getAccountByCode(db, DEFAULT_BUSINESS_ID, "FREIGHT_OUTWARD").id,
          calcType: "fixed", defaultValue: 15_000, effect: "add", timing: "before_tax", applyGst: true, gstRateBps: 1800,
        }),
        createChargeDefinition(db, DEFAULT_BUSINESS_ID, {
          name: "Bill Discount", accountId: getAccountByCode(db, DEFAULT_BUSINESS_ID, "DISCOUNT_ALLOWED").id,
          calcType: "percentage", defaultValue: 150, effect: "deduct", timing: "before_tax", applyGst: true, gstRateBps: 500,
        }),
        createChargeDefinition(db, DEFAULT_BUSINESS_ID, {
          name: "TCS", accountId: getAccountByCode(db, DEFAULT_BUSINESS_ID, "TDS_PAYABLE").id,
          calcType: "percentage", defaultValue: 10, effect: "add", timing: "after_tax",
        }),
        createChargeDefinition(db, DEFAULT_BUSINESS_ID, {
          name: "Packing", accountId: getAccountByCode(db, DEFAULT_BUSINESS_ID, "MISC_INCOME").id,
          calcType: "fixed", defaultValue: 2_550, effect: "add", timing: "after_tax",
        }),
      ];

      let seed = 90210;
      const rnd = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0x100000000;
      };
      const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)]!;
      const randomCharges = () =>
        defs
          .filter(() => rnd() < 0.4)
          .map((c) => ({
            chargeDefId: c.id, name: c.name, accountId: c.accountId, calcType: c.calcType,
            rateOrAmount: c.defaultValue, effect: c.effect, timing: c.timing,
            applyGst: c.applyGst, gstRateBps: c.gstRateBps,
          }));
      const randomLine = (it: (typeof goods)[number], rateBase: number) => {
        const useFormula = rnd() < 0.5;
        const customValues: Record<string, unknown> = { colour: pick(["Red", "Blue", "Grey"]) };
        if (useFormula) {
          customValues.pieces = 1 + Math.floor(rnd() * 4);
          customValues.length = pick([0.5, 1, 1.25, 2]);
        }
        return {
          itemId: it.id,
          qtyMilli: (1 + Math.floor(rnd() * 3)) * 1000,
          rateTenK: (rateBase + Math.floor(rnd() * 60)) * 10_000,
          gstRateBps: it.gstRateBps,
          customValues,
          extras: rnd() < 0.2 ? { freeQtyMilli: 1000, batchNo: `B${Math.floor(rnd() * 9)}` } : undefined,
        };
      };

      const now = new Date().toISOString();
      const attId = newId("att");
      const batchId = newId("ubt");
      db.insert(attachments).values({
        id: attId, businessId: DEFAULT_BUSINESS_ID, originalName: "s1.csv", mimeType: "text/csv", sizeBytes: 10,
        sha256Hash: "s1_fp", storagePath: "s1.csv", category: "bank_statement", isDemo: 0, uploadedBy: "Owner", createdAt: now,
      }).run();
      db.insert(uploadBatches).values({
        id: batchId, businessId: DEFAULT_BUSINESS_ID, attachmentId: attId, detectedType: "bank_statement",
        confirmedType: "bank_statement", bankAccountId: bank.id, status: "ready_to_review", totalRows: 0,
        matchedRows: 0, postedRows: 0, isDemo: 0, uploadedBy: "Owner", createdAt: now, updatedAt: now,
      }).run();

      const live: Array<{ id: string; type: "sales" | "purchase"; partyId: string }> = [];
      let created = 0;
      let edited = 0;
      let cancelled = 0;

      for (let i = 0; i < 500; i++) {
        const date = `2026-${String(4 + (Math.floor(i / 28) % 9)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`;
        const op = rnd();
        try {
          if (op < 0.26) {
            const c = pick(customers);
            const lines = [randomLine(pick(goods), 120)];
            const v = createItemVoucher(db, {
              businessId: DEFAULT_BUSINESS_ID, voucherType: "sales", voucherDate: date, partyId: c.id,
              customisation: resolveVoucherCustomisation(db, DEFAULT_BUSINESS_ID, "sales", {
                customValues: { transport: `Truck ${i}` },
                lineCustomValues: lines.map((l) => l.customValues),
                charges: randomCharges(),
              }),
              lines,
            }).voucher;
            live.push({ id: v.id, type: "sales", partyId: c.id });
            created++;
          } else if (op < 0.46) {
            const s = pick(suppliers);
            const lines = [randomLine(pick(goods), 60)];
            const v = createItemVoucher(db, {
              businessId: DEFAULT_BUSINESS_ID, voucherType: "purchase", voucherDate: date, partyId: s.id,
              partyBillNo: `S1-${i}`,
              customisation: resolveVoucherCustomisation(db, DEFAULT_BUSINESS_ID, "purchase", {
                lineCustomValues: lines.map((l) => l.customValues),
                charges: randomCharges(),
              }),
              lines,
            }).voucher;
            live.push({ id: v.id, type: "purchase", partyId: s.id });
            created++;
          } else if (op < 0.58) {
            createReceiptOrPayment(db, {
              businessId: DEFAULT_BUSINESS_ID, voucherType: "receipt", voucherDate: date,
              cashBankAccountId: rnd() < 0.5 ? cash.id : bank.accountId, partyId: pick(customers).id,
              amountPaise: (50 + Math.floor(rnd() * 300)) * 100,
            });
          } else if (op < 0.68) {
            createReceiptOrPayment(db, {
              businessId: DEFAULT_BUSINESS_ID, voucherType: "payment", voucherDate: date,
              cashBankAccountId: rnd() < 0.5 ? cash.id : bank.accountId, partyId: pick(suppliers).id,
              amountPaise: (50 + Math.floor(rnd() * 300)) * 100,
            });
          } else if (op < 0.76) {
            const isCust = rnd() < 0.5;
            const party = isCust ? pick(customers) : pick(suppliers);
            const amt = (100 + Math.floor(rnd() * 500)) * 100;
            db.insert(bankRows).values({
              id: newId("brw"), businessId: DEFAULT_BUSINESS_ID, batchId, bankAccountId: bank.id, rowIndex: i + 1,
              txnDate: date, narration: `S1 ROW ${i}`, debitPaise: isCust ? 0 : amt, creditPaise: isCust ? amt : 0,
              rowFingerprint: `s1_fp_${i}`, isDuplicate: 0, matchSource: "fuzzy_party",
              suggestedAccountId: party.accountId, suggestedPartyId: party.id,
              suggestedVoucherType: isCust ? "receipt" : "payment", confidenceBps: 9000,
              reviewStatus: "confirmed", createdAt: now, updatedAt: now,
            }).run();
            postConfirmedBankRows(db, DEFAULT_BUSINESS_ID, batchId);
          } else if (op < 0.82) {
            const c = pick(customers);
            const it = pick(goods);
            createItemVoucher(db, {
              businessId: DEFAULT_BUSINESS_ID, voucherType: "credit_note", voucherDate: date, partyId: c.id,
              customisation: { charges: rnd() < 0.5 ? randomCharges() : [] },
              lines: [{ itemId: it.id, qtyMilli: 1000, rateTenK: it.saleRateTenK, gstRateBps: it.gstRateBps }],
            });
          } else if (op < 0.92 && live.length > 0) {
            // Edit a live bill: new lines, new charges, sometimes keeping the stored ones
            const target = live[Math.floor(rnd() * live.length)]!;
            const lines = [randomLine(pick(goods), target.type === "sales" ? 120 : 60)];
            const existing = db.select().from(vouchers).where(eq(vouchers.id, target.id)).get()!;
            editPostedVoucher(db, DEFAULT_BUSINESS_ID, target.id, {
              voucherDate: existing.voucherDate,
              partyBillNo: existing.partyBillNo,
              customisation:
                rnd() < 0.5
                  ? resolveVoucherCustomisation(db, DEFAULT_BUSINESS_ID, target.type, {
                      lineCustomValues: lines.map((l) => l.customValues),
                      charges: randomCharges(),
                      existingVoucherId: target.id,
                    })
                  : undefined,
              lines,
            });
            edited++;
          } else if (live.length > 0) {
            const target = live.splice(Math.floor(rnd() * live.length), 1)[0]!;
            cancelVoucherWithSettlements(db, { businessId: DEFAULT_BUSINESS_ID, voucherId: target.id, reason: "Random cancel" });
            cancelled++;
          }
        } catch {
          // Guards (allocated bills, negative totals and so on) are expected now and then
        }
      }
      expect(created).toBeGreaterThan(150);
      expect(edited).toBeGreaterThan(15);
      expect(cancelled).toBeGreaterThan(5);
      const withCharges = sqlite
        .prepare(`SELECT COUNT(*) AS n FROM vouchers WHERE status = 'posted' AND metadata_json LIKE '%"amountPaise"%'`)
        .get() as { n: number };
      expect(withCharges.n).toBeGreaterThan(40);

      // Invariant 1
      const tb = getTrialBalance(db, { businessId: DEFAULT_BUSINESS_ID, asOfDate: "2027-03-31" });
      expect(tb.totalDebitPaise).toBe(tb.totalCreditPaise);

      // Invariant 2
      const stockAcc = getAccountByCode(db, DEFAULT_BUSINESS_ID, "STOCK");
      const stockSummary = goods.reduce((s, g) => s + getItemById(db, DEFAULT_BUSINESS_ID, g.id).stockValuePaise, 0);
      expect(-ledgerNet(sqlite, stockAcc.id)).toBe(stockSummary);

      // Invariant 3, per party
      for (const p of db.select().from(parties).where(eq(parties.businessId, DEFAULT_BUSINESS_ID)).all()) {
        const led = getAccountLedger(db, { businessId: DEFAULT_BUSINESS_ID, accountId: p.accountId });
        const ledgerDrMinusCr = toSignedDrMinusCr(led.closingBalancePaise, led.closingBalanceSide);
        const refsNet = db
          .select()
          .from(billReferences)
          .where(and(eq(billReferences.partyId, p.id), eq(billReferences.businessId, DEFAULT_BUSINESS_ID)))
          .all()
          .filter((b) => b.status === "open" || b.status === "partial")
          .reduce((s, b) => {
            const pend = b.originalAmountPaise - b.settledAmountPaise;
            return s + (b.direction === "receivable" ? pend : -pend);
          }, 0);
        const unalloc = sqlite
          .prepare(
            `SELECT ba.direction, ba.amount_paise AS amt FROM bill_allocations ba
             INNER JOIN vouchers v ON v.id = ba.voucher_id
             WHERE ba.party_id = ? AND ba.allocation_type IN ('advance', 'on_account') AND v.status = 'posted'`
          )
          .all(p.id) as Array<{ direction: "dr" | "cr"; amt: number }>;
        const unallocNet = unalloc.reduce((s, u) => s + (u.direction === "dr" ? u.amt : -u.amt), 0);
        expect(refsNet + unallocNet, `party ${p.name}`).toBe(ledgerDrMinusCr);
      }

      // Invariant 4
      const pnl = getProfitAndLoss(db, DEFAULT_BUSINESS_ID, "2026-04-01", "2027-03-31");
      const bal = (code: string) => {
        const acc = db.select().from(accounts).where(and(eq(accounts.businessId, DEFAULT_BUSINESS_ID), eq(accounts.code, code))).get();
        return acc ? ledgerNet(sqlite, acc.id) : 0;
      };
      expect(pnl.grossProfitPaise).toBe(bal("SALES_TAXABLE") + bal("SALES_EXEMPT") + bal("SALES_RETURN") + bal("COGS"));

      // Invariant 5
      for (const r of db.select().from(bankRows).where(and(eq(bankRows.businessId, DEFAULT_BUSINESS_ID), eq(bankRows.reviewStatus, "posted"))).all()) {
        expect(r.postedVoucherId).toBeTruthy();
        expect(db.select().from(vouchers).where(eq(vouchers.id, r.postedVoucherId!)).get()?.status).toBe("posted");
      }

      // GST ledgers equal the bill headers to the paise, charges included
      const hdr = sqlite
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN voucher_type IN ('sales','bill_of_supply') THEN cgst_total_paise + sgst_total_paise + igst_total_paise
                                    WHEN voucher_type = 'credit_note' THEN -(cgst_total_paise + sgst_total_paise + igst_total_paise) ELSE 0 END), 0) AS outTax,
                  COALESCE(SUM(CASE WHEN voucher_type = 'purchase' THEN cgst_total_paise + sgst_total_paise + igst_total_paise
                                    WHEN voucher_type = 'debit_note' THEN -(cgst_total_paise + sgst_total_paise + igst_total_paise) ELSE 0 END), 0) AS inTax
           FROM vouchers WHERE status = 'posted'`
        )
        .get() as { outTax: number; inTax: number };
      expect(bal("GST_OUT_CGST") + bal("GST_OUT_SGST") + bal("GST_OUT_IGST")).toBe(Number(hdr.outTax));
      expect(-(bal("GST_IN_CGST") + bal("GST_IN_SGST") + bal("GST_IN_IGST"))).toBe(Number(hdr.inTax));
      void journalLines;
    } finally {
      cleanup();
    }
  }, 120_000);
});

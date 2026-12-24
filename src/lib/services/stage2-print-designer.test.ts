import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { DEFAULT_BUSINESS_ID, seedChartOfAccounts } from "@/db/seed/chart-of-accounts.ts";
import { getAccountByCode } from "../accounting/engine.ts";
import { parseVoucherMeta } from "../customisation/meta.ts";
import {
  MAX_IMAGE_CHARS,
  buildHsnSummary,
  computeYouSavedPaise,
  defaultPrintTemplateConfig,
  normalizePrintTemplateConfig,
  paddingRowCount,
  pageCss,
  paperSizeMm,
  resolvePrintColumns,
} from "../print/template.ts";
import { createParty } from "./parties.ts";
import { createItem, listUnits } from "./items.ts";
import { createItemVoucher, createReceiptOrPayment, getVoucherDetail } from "./vouchers.ts";
import {
  createPrintTemplate,
  deletePrintTemplate,
  getVoucherSettlement,
  listPrintTemplates,
  resolvePrintTemplates,
  setDefaultPrintTemplate,
  setPartyPrintDefault,
  updatePrintTemplate,
} from "./print-templates.ts";

function setupTempDb() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-stage2-test-"));
  const dbPath = path.join(tmpDir, "test.db");
  const open = () => {
    const { sqlite, db } = createDatabase(dbPath);
    runMigrations(db);
    return { sqlite, db };
  };
  const first = open();
  seedChartOfAccounts(first.db, { businessId: DEFAULT_BUSINESS_ID, referenceDate: new Date("2026-12-21T00:00:00Z") });
  // The test business is registered for GST (a business with no GSTIN charges none: Round 6 B11).
  first.sqlite.prepare("UPDATE businesses SET gstin = '07AAACT1234F1Z' || ?").run("T");
  return { ...first, open, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) };
}

type Db = ReturnType<typeof setupTempDb>["db"];

function makeCustomer(db: Db, name: string) {
  return createParty(db, DEFAULT_BUSINESS_ID, {
    type: "customer", name, gstin: null, pan: null, gstRegistrationType: "unregistered", stateCode: "07",
    creditLimitPaise: 0, creditDays: 15, openingBalancePaise: 0, openingBalanceSide: "dr", isActive: true,
  });
}

function makeGoods(db: Db, name: string) {
  const pcs = listUnits(db, DEFAULT_BUSINESS_ID).find((u) => u.code === "PCS")!;
  return createItem(db, DEFAULT_BUSINESS_ID, {
    sku: null, name, itemType: "goods", taxability: "taxable", gstRateBps: 1800, cessRateBps: 0, baseUnitId: pcs.id,
    saleRateTenK: 1_000_000, purchaseRateTenK: 600_000, isTaxInclusiveSale: false, isTaxInclusivePurchase: false,
    openingQtyMilli: 1_000_000, openingRateTenK: 600_000, lowStockMilli: 0, isActive: true,
  });
}

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

describe("Stage 2 print designer", () => {
  it("a business with no saved template prints in the standard layout, as before", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeCustomer(db, "Plain Customer");
      expect(listPrintTemplates(db, DEFAULT_BUSINESS_ID)).toEqual([]);
      expect(resolvePrintTemplates(db, DEFAULT_BUSINESS_ID, "sales", cust.id)).toEqual({
        templates: [], selectedId: null, partyDefaultId: null,
      });
      // Receipts and journals never get a designed template
      expect(() => createPrintTemplate(db, DEFAULT_BUSINESS_ID, { voucherType: "receipt", name: "X" })).toThrow(
        /sales, purchase and note bills/
      );
    } finally {
      sqlite.close();
      cleanup();
    }
  });

  it("one bill prints in three saved templates, with one usual template per kind of bill and an optional one per party", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeCustomer(db, "Template Customer");
      const other = makeCustomer(db, "Other Customer");
      const a4 = createPrintTemplate(db, DEFAULT_BUSINESS_ID, { voucherType: "sales", name: "A4 Letterhead", isDefault: true });
      const a5 = createPrintTemplate(db, DEFAULT_BUSINESS_ID, {
        voucherType: "sales", name: "A5 Landscape",
        config: { ...defaultPrintTemplateConfig("a5"), orientation: "landscape", copies: 3, showCopyLabels: true },
      });
      const thermal = createPrintTemplate(db, DEFAULT_BUSINESS_ID, {
        voucherType: "sales", name: "Counter 3 inch", config: defaultPrintTemplateConfig("thermal_3in"),
      });
      expect(() => createPrintTemplate(db, DEFAULT_BUSINESS_ID, { voucherType: "sales", name: "a4 letterhead" })).toThrow(
        /already exists/
      );
      expect(() => createPrintTemplate(db, DEFAULT_BUSINESS_ID, { voucherType: "sales", name: "  " })).toThrow(/name/);

      expect(listPrintTemplates(db, DEFAULT_BUSINESS_ID, "sales").map((t) => t.name)).toEqual([
        "A4 Letterhead", "A5 Landscape", "Counter 3 inch",
      ]);
      expect(paperSizeMm(a4.config)).toEqual({ widthMm: 210, heightMm: 297 });
      expect(paperSizeMm(a5.config)).toEqual({ widthMm: 210, heightMm: 148 });
      expect(paperSizeMm(thermal.config).widthMm).toBe(80);
      expect(pageCss(a5.config)).toBe("@page { size: A5 landscape; margin: 8mm; }");
      expect(pageCss(thermal.config)).toBe("@page { size: 80mm auto; margin: 2mm; }");
      expect(a5.config.copies).toBe(3);
      expect(a5.config.copyLabels).toEqual(["Original for Recipient", "Duplicate for Transporter", "Triplicate for Supplier"]);

      // The usual template opens first; making another one usual takes the mark off the first
      expect(resolvePrintTemplates(db, DEFAULT_BUSINESS_ID, "sales", cust.id).selectedId).toBe(a4.id);
      setDefaultPrintTemplate(db, DEFAULT_BUSINESS_ID, a5.id);
      const afterDefault = listPrintTemplates(db, DEFAULT_BUSINESS_ID, "sales");
      expect(afterDefault.filter((t) => t.isDefault).map((t) => t.id)).toEqual([a5.id]);

      // A party's own template wins for that party only
      setPartyPrintDefault(db, DEFAULT_BUSINESS_ID, cust.id, "sales", thermal.id);
      expect(resolvePrintTemplates(db, DEFAULT_BUSINESS_ID, "sales", cust.id).selectedId).toBe(thermal.id);
      expect(resolvePrintTemplates(db, DEFAULT_BUSINESS_ID, "sales", other.id).selectedId).toBe(a5.id);
      const purchaseTpl = createPrintTemplate(db, DEFAULT_BUSINESS_ID, { voucherType: "purchase", name: "P" });
      expect(() => setPartyPrintDefault(db, DEFAULT_BUSINESS_ID, cust.id, "sales", purchaseTpl.id)).toThrow(
        /different kind of bill/
      );

      // Deleting the party's template falls back to the usual one; clearing the usual one falls back to standard
      deletePrintTemplate(db, DEFAULT_BUSINESS_ID, thermal.id);
      expect(resolvePrintTemplates(db, DEFAULT_BUSINESS_ID, "sales", cust.id)).toMatchObject({
        selectedId: a5.id, partyDefaultId: null,
      });
      setDefaultPrintTemplate(db, DEFAULT_BUSINESS_ID, a5.id, false);
      expect(resolvePrintTemplates(db, DEFAULT_BUSINESS_ID, "sales", cust.id).selectedId).toBeNull();
    } finally {
      sqlite.close();
      cleanup();
    }
  });

  it("template choices are still there after the app is closed and opened again", () => {
    const ctx = setupTempDb();
    try {
      const cust = makeCustomer(ctx.db, "Restart Customer");
      const tpl = createPrintTemplate(ctx.db, DEFAULT_BUSINESS_ID, { voucherType: "sales", name: "Branded", isDefault: true });
      updatePrintTemplate(ctx.db, DEFAULT_BUSINESS_ID, tpl.id, {
        name: "Branded A5",
        config: {
          ...tpl.config, paper: "a5", accentColor: "#aa3300", fontSize: "large", logo: PNG, signatureImage: PNG,
          watermarkText: "PAID", minRows: 12, repeatHeader: false, terms: "Goods once sold are not taken back.",
          blocks: { ...tpl.config.blocks, hsnSummary: true, terms: true, receivedBalance: true, youSaved: true },
          columnsMode: "custom",
          columns: [
            { key: "item", label: "Particulars", widthPct: 40, visible: true },
            { key: "qty", label: "Nos", widthPct: 10, visible: true },
            { key: "line_total", label: "Amount", widthPct: 0, visible: true },
          ],
        },
      });
      setPartyPrintDefault(ctx.db, DEFAULT_BUSINESS_ID, cust.id, "sales", tpl.id);
      ctx.sqlite.close();

      const again = ctx.open();
      const saved = listPrintTemplates(again.db, DEFAULT_BUSINESS_ID, "sales")[0]!;
      expect(saved.name).toBe("Branded A5");
      expect(saved.isDefault).toBe(true);
      expect(saved.config).toMatchObject({
        paper: "a5", accentColor: "#aa3300", fontSize: "large", logo: PNG, signatureImage: PNG, watermarkText: "PAID",
        minRows: 12, repeatHeader: false, columnsMode: "custom", terms: "Goods once sold are not taken back.",
      });
      expect(saved.config.blocks).toMatchObject({ hsnSummary: true, terms: true, receivedBalance: true, youSaved: true });
      expect(saved.config.columns.filter((c) => c.visible).map((c) => `${c.label}:${c.widthPct}`)).toEqual([
        "Particulars:40", "Nos:10", "Amount:0",
      ]);
      expect(resolvePrintTemplates(again.db, DEFAULT_BUSINESS_ID, "sales", cust.id)).toMatchObject({
        selectedId: tpl.id, partyDefaultId: tpl.id,
      });
      again.sqlite.close();
    } finally {
      ctx.cleanup();
    }
  });

  it("anything unsafe or out of range in a template is replaced by a sensible value", () => {
    const c = normalizePrintTemplateConfig({
      paper: "a3", orientation: "landscape", minRows: 500, copies: 99, accentColor: "red", fontSize: "huge",
      logo: "data:text/html;base64,PHNjcmlwdD4=", headerImage: "https://example.com/x.png",
      signatureImage: "data:image/png;base64," + "A".repeat(MAX_IMAGE_CHARS),
      columns: [{ key: "item", label: "", widthPct: 400, visible: true }, { key: "drop table", label: "x", visible: true }],
      blocks: { hsnSummary: "yes", upiQr: false }, copyLabels: ["", "  Office  "],
    });
    expect(c.paper).toBe("a4");
    expect(c.minRows).toBe(40);
    expect(c.copies).toBe(4);
    expect(c.accentColor).toBe("#0f5c6e");
    expect(c.fontSize).toBe("medium");
    expect(c.logo).toBeNull();
    expect(c.headerImage).toBeNull();
    expect(c.signatureImage).toBeNull();
    expect(c.columns[0]).toEqual({ key: "item", label: "Item", widthPct: 80, visible: true });
    expect(c.columns.some((x) => x.key === "drop table")).toBe(false);
    expect(c.blocks.hsnSummary).toBe(false);
    expect(c.blocks.upiQr).toBe(false);
    expect(c.copyLabels).toEqual(["Office"]);
    // Thermal paper is never landscape
    expect(normalizePrintTemplateConfig({ paper: "thermal_2in", orientation: "landscape" }).orientation).toBe("portrait");
    expect(paperSizeMm(normalizePrintTemplateConfig({ paper: "thermal_4in" })).widthMm).toBe(104);
  });

  it("a 40-line bill keeps every line, the HSN summary adds up to the bill, and short bills are padded", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeCustomer(db, "Long Bill Customer");
      const items = Array.from({ length: 4 }, (_, i) => makeGoods(db, `Long Item ${i + 1}`));
      const v = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id,
        lines: Array.from({ length: 40 }, (_, i) => ({
          itemId: items[i % 4]!.id, hsnSac: i % 2 === 0 ? "7308" : "7214", qtyMilli: 1000 + i * 1000,
          rateTenK: 1_000_000 + i * 12_500, gstRateBps: i % 3 === 0 ? 500 : 1800, discountPaise: i % 5 === 0 ? 1000 : 0,
        })),
      }).voucher;
      const detail = getVoucherDetail(db, DEFAULT_BUSINESS_ID, v.id);
      expect(detail.lines).toHaveLength(40);

      const hsn = buildHsnSummary(detail.lines);
      expect(hsn.map((r) => `${r.hsnSac}@${r.gstRateBps}`)).toEqual(["7214@500", "7214@1800", "7308@500", "7308@1800"]);
      expect(hsn.reduce((s, r) => s + r.taxablePaise, 0)).toBe(detail.voucher.taxableTotalPaise);
      expect(hsn.reduce((s, r) => s + r.totalTaxPaise, 0)).toBe(
        detail.voucher.cgstTotalPaise + detail.voucher.sgstTotalPaise + detail.voucher.igstTotalPaise
      );

      // The template never drops a line: padding only ever adds blank rows
      expect(paddingRowCount(40, 15)).toBe(0);
      expect(paddingRowCount(3, 15)).toBe(12);

      // "Bill" mode prints the bill's own columns; "custom" mode prints the template's
      const meta = parseVoucherMeta(detail.voucher.metadataJson);
      const billCols = resolvePrintColumns(defaultPrintTemplateConfig(), meta, [{ key: "description", label: "Description" }]);
      expect(billCols.map((c) => c.key)).toEqual(["description"]);
      const custom = normalizePrintTemplateConfig({
        columnsMode: "custom",
        columns: [{ key: "item", label: "Goods", widthPct: 50, visible: true }, { key: "tax_amount", label: "Tax", widthPct: 0, visible: true }],
      });
      expect(resolvePrintColumns(custom, meta, []).map((c) => `${c.key}:${c.label}:${c.widthPct}`)).toEqual([
        "item:Goods:50", "tax_amount:Tax:0",
      ]);
      // Thermal paper keeps only the narrow columns of a bill
      const thermalCols = resolvePrintColumns(
        defaultPrintTemplateConfig("thermal_2in"),
        { columns: [{ key: "item", label: "Item" }, { key: "hsn_sac", label: "HSN" }, { key: "qty", label: "Qty" }, { key: "cf:size", label: "Size" }], lineFields: [] },
        []
      );
      expect(thermalCols.map((c) => c.key)).toEqual(["item", "qty"]);
    } finally {
      sqlite.close();
      cleanup();
    }
  });

  it("received and balance come from the bill's own settlement, and You saved counts discounts and the gap to MRP", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeCustomer(db, "Paying Customer");
      const item = makeGoods(db, "Saved Item");
      const v = createItemVoucher(db, {
        businessId: DEFAULT_BUSINESS_ID, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id,
        lines: [
          // ₹100 x 10 less ₹50 discount, 18% GST = ₹1,121.00
          { itemId: item.id, qtyMilli: 10_000, rateTenK: 1_000_000, gstRateBps: 1800, discountPaise: 5000 },
          // MRP ₹150 x 2 = ₹300; charged ₹100 x 2 + 18% = ₹236; saved ₹64
          { itemId: item.id, qtyMilli: 2000, rateTenK: 1_000_000, gstRateBps: 1800, extras: { mrpPaise: 15_000 } },
        ],
      }).voucher;
      expect(v.grandTotalPaise).toBe(135_700);
      expect(getVoucherSettlement(db, v.id)).toEqual({ originalPaise: 135_700, pendingPaise: 135_700 });

      const bill = getVoucherDetail(db, DEFAULT_BUSINESS_ID, v.id);
      createReceiptOrPayment(db, {
        businessId: DEFAULT_BUSINESS_ID, voucherType: "receipt", voucherDate: "2026-12-11",
        cashBankAccountId: getAccountByCode(db, DEFAULT_BUSINESS_ID, "CASH").id, partyId: cust.id, amountPaise: 35_700,
        allocations: [{
          allocationType: "against_ref", amountPaise: 35_700,
          billReferenceId: (sqlite.prepare("SELECT id FROM bill_references WHERE voucher_id = ?").get(v.id) as { id: string }).id,
        }],
      });
      expect(getVoucherSettlement(db, v.id)).toEqual({ originalPaise: 135_700, pendingPaise: 100_000 });

      expect(computeYouSavedPaise(bill.lines, [])).toBe(5000 + 6400);
      expect(
        computeYouSavedPaise(bill.lines, [{
          chargeDefId: null, name: "Bill discount", accountId: "x", calcType: "fixed", rateOrAmount: 2000, effect: "deduct",
          timing: "after_tax", applyGst: false, gstRateBps: 0, amountPaise: 2000, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, totalPaise: 2000,
        }])
      ).toBe(5000 + 6400 + 2000);
      // A journal has no bill to settle
      expect(getVoucherSettlement(db, "no-such-voucher")).toBeNull();
    } finally {
      sqlite.close();
      cleanup();
    }
  });
});

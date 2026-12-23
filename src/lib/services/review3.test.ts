import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { getAccountByCode } from "../accounting/engine.ts";
import { evaluateQtyFormulaMilli } from "../customisation/formula.ts";
import { buildGstr1 } from "../compliance/gst-returns.ts";
import { defaultPrintTemplateConfig, resolvePrintColumns } from "../print/template.ts";
import { listBatchVoucherTypesToPost, updateBankRow } from "./bank-import.ts";
import {
  createCustomField,
  createVoucherSeries,
  getEntryColumns,
  normalizeFieldKey,
  resolveVoucherCustomisation,
  saveEntryColumns,
  saveFeatureSwitches,
  saveVoucherBehaviour,
  updateCustomField,
  deleteCustomField,
} from "./customisation.ts";
import { globalSearch } from "./settings.ts";
import { createGodown, createGodownTransfer, deleteGodownTransfer } from "./stock-depth.ts";
import { listSavedViewsFor, saveView } from "./report-builder.ts";
import { getFeatureSwitches } from "./customisation.ts";
import { listPartiesPaged, updateParty } from "./parties.ts";
import { cancelVoucherWithSettlements, createItemVoucher } from "./vouchers.ts";
import { BIZ, assertAllInvariants, makeBankBatch, makeGoods, makeParty, setupTempDb } from "./test-kit.ts";

describe("Review pass 3: customisation core", () => {
  it("a bill line can post only to a ledger meant for bill lines, however it is chosen", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const stock = sqlite.prepare("SELECT a.id FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE g.code = 'STOCK_IN_HAND' LIMIT 1").get() as { id: string };
      const cash = sqlite.prepare("SELECT a.id FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE g.code = 'CASH_IN_HAND' LIMIT 1").get() as { id: string };
      // As the "usual ledger" of a voucher type.
      expect(() => saveVoucherBehaviour(db, BIZ, "sales", { defaultLedgerId: stock.id })).toThrow(/cannot be used on a sales bill line/);
      expect(() => saveVoucherBehaviour(db, BIZ, "purchase", { defaultLedgerId: cash.id })).toThrow(/cannot be used on a purchase bill line/);
      const office = getAccountByCode(db, BIZ, "OFFICE_EXP");
      expect(saveVoucherBehaviour(db, BIZ, "purchase", { defaultLedgerId: office.id }).defaultLedgerId).toBe(office.id);
      // And on the line itself, whoever sends it.
      const cust = makeParty(db, "Ledger Line Customer", "customer");
      const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;
      expect(() => createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, lines: [{ accountId: stock.id, description: "Sneaked in", qtyMilli: 1_000, rateTenK: 10_000_000, gstRateBps: 0 }] })).toThrow(/cannot be used on a sales bill line/);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n).toBe(before);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("a charge carries no GST on a new bill while GST is switched off", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const freight = getAccountByCode(db, BIZ, "OFFICE_EXP");
      const charge = { name: "Freight", accountId: freight.id, calcType: "fixed" as const, rateOrAmount: 10_000, effect: "add" as const, timing: "before_tax" as const, applyGst: true, gstRateBps: 1800 };
      expect(resolveVoucherCustomisation(db, BIZ, "sales", { customValues: {}, lineCustomValues: [{}], charges: [charge] }).charges![0]!).toMatchObject({ applyGst: true, gstRateBps: 1800 });
      saveFeatureSwitches(db, BIZ, { gst: false });
      expect(resolveVoucherCustomisation(db, BIZ, "sales", { customValues: {}, lineCustomValues: [{}], charges: [charge] }).charges![0]!).toMatchObject({ applyGst: false, gstRateBps: 0 });
    } finally {
      cleanup();
    }
  });

  it("numbering follows the highest number, not the longest, and overlapping series are refused", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Number Customer", "customer");
      const item = makeGoods(db, "Number Item");
      const post = (n?: string) => createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, voucherNumber: n, lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] }).voucher.voucherNumber;
      // A longer number typed by hand once, then a higher ordinary one.
      post("INV/00001");
      post("INV/0500");
      expect(post()).toBe("INV/0501");
      expect(post()).toBe("INV/0502");
      // A series whose numbers could be read as another series' numbers is refused.
      createVoucherSeries(db, BIZ, { voucherType: "sales", name: "Branch", prefix: "B", suffix: "", padding: 4, nextNumber: 1, resetPolicy: "fy" });
      expect(() => createVoucherSeries(db, BIZ, { voucherType: "sales", name: "Branch 2", prefix: "B2", suffix: "", padding: 4, nextNumber: 1, resetPolicy: "fy" })).toThrow(/could be mistaken for/);
      void sqlite;
    } finally {
      cleanup();
    }
  });

  it("a formula dividing by nothing gives zero, and field names always work in formulas", () => {
    expect(evaluateQtyFormulaMilli("length / pieces * width", { length: 10, pieces: 0, width: 2 })).toBe(0);
    expect(evaluateQtyFormulaMilli("length / pieces * width", { length: 10, pieces: 4, width: 2 })).toBe(5_000);
    // A name in another script, or starting with a digit, still gets a usable key.
    expect(normalizeFieldKey("लंबाई")).toMatch(/^f_/);
    expect(normalizeFieldKey("2nd qty")).toBe("f_2nd_qty");
    expect(normalizeFieldKey("Pieces")).toBe("pieces");
    const { db, cleanup } = setupTempDb();
    try {
      const f = createCustomField(db, BIZ, { level: "voucher_line", label: "2nd qty", fieldType: "number" });
      expect(f.fieldKey).toBe("f_2nd_qty");
      expect(saveVoucherBehaviour(db, BIZ, "sales", { qtyFormula: "f_2nd_qty * 2" }).qtyFormula).toBe("f_2nd_qty * 2");
      // A formula naming a field that does not exist is refused, even when no number field exists yet for that bill.
      expect(() => saveVoucherBehaviour(db, BIZ, "sales", { qtyFormula: "made_up * 2" })).toThrow(/made_up/);
      const other = setupTempDb();
      try {
        expect(() => saveVoucherBehaviour(other.db, BIZ, "sales", { qtyFormula: "made_up * 2" })).toThrow(/made_up/);
      } finally {
        other.cleanup();
      }
    } finally {
      cleanup();
    }
  });

  it("saving the bill columns while a feature is off does not lose that feature's columns", () => {
    const { db, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { gst: false });
      const masked = getEntryColumns(db, BIZ, "sales");
      expect(masked.find((c) => c.key === "gst_pct")!.visible).toBe(false);
      // The screen sends back what it was shown.
      saveEntryColumns(db, BIZ, "sales", masked);
      saveFeatureSwitches(db, BIZ, { gst: true });
      expect(getEntryColumns(db, BIZ, "sales").filter((c) => c.visible).map((c) => c.key)).toEqual(["item", "qty", "rate", "gst_pct", "line_total"]);
    } finally {
      cleanup();
    }
  });

  it("a party or item is no longer found by the value of a field that was switched off or removed", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const route = createCustomField(db, BIZ, { level: "party", label: "Route", fieldType: "text" });
      const area = createCustomField(db, BIZ, { level: "party", label: "Area", fieldType: "text" });
      const shop = makeParty(db, "Searchable Shop", "customer");
      updateParty(db, BIZ, shop.id, { customValues: { route: "kalkaji", area: "okhla" } });
      const find = (q: string) => listPartiesPaged(db, BIZ, { search: q, page: 1, pageSize: 10 }).totalCount;
      expect(find("kalkaji")).toBe(1);
      updateCustomField(db, BIZ, route.id, { isActive: false });
      expect(find("kalkaji")).toBe(0);
      expect(globalSearch(db, BIZ, "kalkaji").parties).toEqual([]);
      expect(find("okhla")).toBe(1);
      // Switched back on, it is found again: nothing was deleted.
      updateCustomField(db, BIZ, route.id, { isActive: true });
      expect(find("kalkaji")).toBe(1);
      deleteCustomField(db, BIZ, area.id);
      expect(find("okhla")).toBe(0);
    } finally {
      cleanup();
    }
  });
});

describe("Review pass 3: gaps left by the pass-2 fixes", () => {
  it("GSTR-1 documents issued are right for a series with a suffix", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      sqlite.prepare("UPDATE businesses SET gstin = '07AAACG1234A1ZG', state_code = '07'").run();
      const cust = makeParty(db, "Suffix Customer", "customer");
      const item = makeGoods(db, "Suffix Item", 1800, 1_000_000);
      const series = createVoucherSeries(db, BIZ, { voucherType: "sales", name: "Year tagged", prefix: "T/", suffix: "/25-26", padding: 4, nextNumber: 1, resetPolicy: "fy" });
      const post = () => createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, seriesId: series.id, lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] }).voucher;
      const numbers = [post(), post(), post()].map((v) => v.voucherNumber);
      expect(numbers).toEqual(["T/0001/25-26", "T/0002/25-26", "T/0003/25-26"]);
      const docs = (buildGstr1(db, BIZ, "2026-12").json.doc_issue as { doc_det: Array<{ doc_num: number; docs: Array<{ from: string; to: string; totnum: number }> }> }).doc_det;
      expect(docs.find((d) => d.doc_num === 1)!.docs).toEqual([expect.objectContaining({ from: "T/0001/25-26", to: "T/0003/25-26", totnum: 3 })]);
    } finally {
      cleanup();
    }
  });

  it("a chosen print layout keeps the GST columns of a bill that was entered with GST", () => {
    const meta = { columns: [{ key: "item", label: "Item" }, { key: "qty", label: "Qty" }, { key: "rate", label: "Rate" }, { key: "line_total", label: "Total" }], lineFields: [] };
    const custom = defaultPrintTemplateConfig();
    custom.columnsMode = "custom";
    custom.columns = custom.columns.map((c) => ({ ...c, visible: ["item", "hsn_sac", "qty", "gst_pct", "tax_amount", "line_total"].includes(c.key) }));
    const off = { gst: false };
    // A new bill with no GST on it: the GST columns, the tax amount included, are left out.
    expect(resolvePrintColumns(custom, meta, [], off, { gst: false }).map((c) => c.key)).toEqual(["item", "qty", "line_total"]);
    // An old bill that carries GST prints as it was entered, whatever the switch says now.
    expect(resolvePrintColumns(custom, meta, [], off, { gst: true }).map((c) => c.key)).toEqual(["item", "hsn_sac", "qty", "gst_pct", "tax_amount", "line_total"]);
  });

  it("a split bank line asks only for receipts or payments; a transfer cannot be taken back in a locked period", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Split Kind Customer", "customer");
      const { batchId, addRow } = makeBankBatch(db);
      const row = addRow({ txnDate: "2026-12-05", narration: "SPLIT", creditPaise: 30_000, confirmed: false });
      sqlite.prepare("UPDATE bank_rows SET suggested_voucher_type = 'journal' WHERE id = ?").run(row);
      updateBankRow(db, BIZ, batchId, row, { splits: [{ partyId: cust.id, amountPaise: 20_000 }, { accountId: getAccountByCode(db, BIZ, "INTEREST_RECEIVED").id, amountPaise: 10_000 }] });
      expect(listBatchVoucherTypesToPost(db, BIZ, batchId)).toEqual(["receipt"]);

      saveFeatureSwitches(db, BIZ, { godowns: true });
      createGodown(db, BIZ, "Shop");
      const item = makeGoods(db, "Locked Move Item", 1800, 50_000);
      const id = createGodownTransfer(db, BIZ, { transferDate: "2026-11-10", itemId: item.id, fromGodown: "Main", toGodown: "Shop", qtyMilli: 5_000 });
      sqlite.prepare("INSERT INTO period_locks (id, business_id, from_date, to_date, reason, locked_at) VALUES ('lk3', ?, '2026-11-01', '2026-11-30', 'closed', ?)").run(BIZ, new Date().toISOString());
      expect(() => deleteGodownTransfer(db, BIZ, id)).toThrow(/locked/);
    } finally {
      cleanup();
    }
  });

  it("an uploaded bill is freed when its voucher is cancelled", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const supplier = makeParty(db, "Freed Bill Supplier", "supplier");
      const item = makeGoods(db, "Freed Bill Item", 1800, 0);
      const v = createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: "2026-12-10", partyId: supplier.id, partyBillNo: "FB/1", lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] }).voucher;
      // An uploaded bill marked as posted to that voucher, as the review screen leaves it.
      const cols = (sqlite.prepare("PRAGMA table_info(extracted_documents)").all() as Array<{ name: string; notnull: number; dflt_value: string | null }>);
      expect(cols.some((c) => c.name === "posted_voucher_id")).toBe(true);
      const batch = makeBankBatch(db);
      const docId = "exd_test";
      const attachmentId = (sqlite.prepare("SELECT attachment_id AS a FROM upload_batches WHERE id = ?").get(batch.batchId) as { a: string }).a;
      const values: Record<string, unknown> = { id: docId, business_id: BIZ, batch_id: batch.batchId, attachment_id: attachmentId, review_status: "posted", posted_voucher_id: v.id };
      const now = new Date().toISOString();
      for (const c of cols) if (!(c.name in values) && c.notnull === 1 && c.dflt_value === null) values[c.name] = /_at$/.test(c.name) ? now : /paise|count|index|bps|is_/.test(c.name) ? 0 : "x";
      sqlite.prepare(`INSERT INTO extracted_documents (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values).map(() => "?").join(", ")})`).run(...Object.values(values));
      // The batch stands as fully posted, as it does after the bill is posted from the review screen.
      sqlite.prepare("UPDATE upload_batches SET status = 'posted', posted_rows = 1 WHERE id = ?").run(batch.batchId);
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: v.id, reason: "wrong supplier" });
      expect(sqlite.prepare("SELECT review_status AS s, posted_voucher_id AS v FROM extracted_documents WHERE id = ?").get(docId)).toEqual({ s: "pending", v: null });
      // The batch is open for review again and its count is back to nothing posted, never below.
      expect(sqlite.prepare("SELECT status AS s, posted_rows AS n FROM upload_batches WHERE id = ?").get(batch.batchId)).toEqual({ s: "ready_to_review", n: 0 });
    } finally {
      cleanup();
    }
  });

  it("saved report views are offered only as far as the person may run them", () => {
    const { db, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { insights: true });
      const f = getFeatureSwitches(db, BIZ);
      const dates = { fromDate: "2026-04-01", toDate: "2027-03-31" };
      saveView(db, BIZ, { name: "Sales only", definition: { dataset: "vouchers", filters: { ...dates, voucherTypes: ["sales"] } } }, f);
      saveView(db, BIZ, { name: "Sales and receipts", definition: { dataset: "vouchers", filters: { ...dates, voucherTypes: ["sales", "receipt"] } } }, f);
      saveView(db, BIZ, { name: "Journals", definition: { dataset: "vouchers", filters: { ...dates, voucherTypes: ["journal"] } } }, f);
      expect(listSavedViewsFor(db, BIZ, { accountsAccess: true }).map((v) => v.name)).toEqual(["Journals", "Sales and receipts", "Sales only"]);
      const limited = listSavedViewsFor(db, BIZ, { accountsAccess: false });
      // The journals-only view is not offered; the mixed one is offered without its receipts.
      expect(limited.map((v) => v.name)).toEqual(["Sales and receipts", "Sales only"]);
      expect(limited[0]!.definition.filters.voucherTypes).toEqual(["sales"]);
    } finally {
      cleanup();
    }
  });
  void fs;
});

describe("Review pass 3: screens", () => {
  it("a voucher found by search is described in plain words with a DD/MM/YYYY date", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Search Words Customer", "customer");
      const item = makeGoods(db, "Search Words Item", 0);
      const made = createItemVoucher(db, { businessId: BIZ, voucherType: "bill_of_supply", voucherDate: "2026-12-10", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 0 }] }).voucher;
      const hit = globalSearch(db, BIZ, made.voucherNumber).vouchers.find((v) => v.id === made.id)!;
      expect(hit.subtitle).toBe("Bill of supply \u00b7 10/12/2026");
    } finally {
      cleanup();
    }
  });
});

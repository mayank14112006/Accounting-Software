import { describe, expect, it } from "vitest";
import { getAccountByCode } from "../accounting/engine.ts";
import { tooLongToReadWithoutHelp } from "../bank/pdf-statement.ts";
import { buildGstr1 } from "../compliance/gst-returns.ts";
import { defaultPrintTemplateConfig, resolvePrintColumns, upiAmountForPrint } from "../print/template.ts";
import { ExpiredBatchError } from "./batch-guard.ts";
import { listReminders, runReminders, saveReminderSchedule } from "./collect.ts";
import { saveFeatureSwitches } from "./customisation.ts";
import { billNumberKey } from "./gstr2b.ts";
import { createGodown, createGodownTransfer, getStockBuckets } from "./stock-depth.ts";
import { assertNotTdsVoucher, getTdsReport, listTdsSections, recordTds } from "./tds.ts";
import { cancelVoucherWithSettlements, createItemVoucher, editPostedVoucher } from "./vouchers.ts";
import { BIZ, assertAllInvariants, makeGoods, makeParty, setupTempDb, type TestDb } from "./test-kit.ts";

const sale = (db: TestDb, partyId: string, itemId: string, date: string, extra: Record<string, unknown> = {}) =>
  createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: date, partyId, lines: [{ itemId, qtyMilli: 10_000, rateTenK: 1_000_000, gstRateBps: 1800 }], ...extra }).voucher;

describe("Review pass 2: faults found in Stages 2 to 7 by an independent review", () => {
  it("a long PDF statement is not passed as fully read", () => {
    expect(tooLongToReadWithoutHelp(60)).toBe(false);
    expect(tooLongToReadWithoutHelp(61)).toBe(true);
  });

  it("the TDS report follows the ledger: a cancelled entry counts for nothing and a TDS voucher cannot be edited", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { tds: true });
      const supplier = makeParty(db, "TDS Supplier", "supplier");
      const section = listTdsSections(db, BIZ).find((s) => s.code === "194C")!;
      const one = recordTds(db, BIZ, { kind: "deducted_by_us", partyId: supplier.id, entryDate: "2026-12-05", sectionId: section.id, basePaise: 1_000_000, taxPaise: 100_000, idempotencyKey: "tds-1" });
      // The same save sent twice makes one entry.
      const twice = recordTds(db, BIZ, { kind: "deducted_by_us", partyId: supplier.id, entryDate: "2026-12-05", sectionId: section.id, basePaise: 1_000_000, taxPaise: 100_000, idempotencyKey: "tds-1" });
      expect(twice.voucherId).toBe(one.voucherId);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM tds_entries").get() as { n: number }).n).toBe(1);
      // Editing the payment behind a TDS entry would leave the report wrong, so it is refused.
      expect(() => assertNotTdsVoucher(db, one.voucherId)).toThrow(/TDS entry cannot be changed/);
      const report = getTdsReport(db, BIZ, "2026-04-01", "2027-03-31");
      expect(report.payableLedger.creditPaise).toBe(100_000);
      expect(report.payableLedger.debitPaise).toBe(0);
      // Cancelled: the report shows nothing deducted and nothing deposited.
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: one.voucherId, reason: "wrong party" });
      const after = getTdsReport(db, BIZ, "2026-04-01", "2027-03-31");
      expect(after.rows).toEqual([]);
      expect(after.payableLedger.creditPaise).toBe(0);
      expect(after.payableLedger.debitPaise).toBe(0);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("GSTR-1 lists documents issued in number order per series, and a credit note follows its invoice", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      sqlite.prepare("UPDATE businesses SET gstin = '07AAACG1234A1ZG', state_code = '07'").run();
      const far = makeParty(db, "Far Unregistered Buyer", "customer", { stateCode: "27" });
      const item = makeGoods(db, "Return Item", 1800, 1_000_000);
      const num = (n: string) => ({ voucherNumber: n });
      sale(db, far.id, item.id, "2026-12-01", num("INV/9999"));
      sale(db, far.id, item.id, "2026-12-02", num("INV/10000"));
      sale(db, far.id, item.id, "2026-12-03", num("CASH/0002"));
      // A ₹2,36,000 invoice to an unregistered buyer in another state, and a small return against it.
      const big = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-04", partyId: far.id, voucherNumber: "INV/10001", lines: [{ itemId: item.id, qtyMilli: 200_000, rateTenK: 10_000_000, gstRateBps: 1800 }] }).voucher;
      createItemVoucher(db, { businessId: BIZ, voucherType: "credit_note", voucherDate: "2026-12-06", partyId: far.id, referenceVoucherId: big.id, lines: [{ itemId: item.id, qtyMilli: 5_000, rateTenK: 10_000_000, gstRateBps: 1800 }] });
      const { json } = buildGstr1(db, BIZ, "2026-12");
      const docs = (json.doc_issue as { doc_det: Array<{ doc_num: number; docs: Array<{ num: number; from: string; to: string; totnum: number }> }> }).doc_det;
      const invoices = docs.filter((d) => d.doc_num === 1);
      // One entry for invoices, with one line per series, each from its lowest to its highest number.
      expect(invoices).toHaveLength(1);
      expect(invoices[0]!.docs.map((d) => [d.from, d.to, d.totnum])).toEqual([
        ["CASH/0002", "CASH/0002", 1],
        ["INV/9999", "INV/10001", 3],
      ]);
      expect(invoices[0]!.docs.map((d) => d.num)).toEqual([1, 2]);
      // The return against the large inter-state invoice is reported as a note of its own, not netted into small sales.
      expect((json.cdnur as Array<{ typ: string }>).map((n) => n.typ)).toEqual(["B2CL"]);
    } finally {
      cleanup();
    }
  });

  it("a reminder is not queued twice for the same day when the bill is edited in between", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { gettingPaid: true });
      saveReminderSchedule(db, BIZ, { enabled: true, onDue: true });
      const cust = makeParty(db, "Edited Bill Customer", "customer");
      const item = makeGoods(db, "Edited Bill Item");
      const bill = sale(db, cust.id, item.id, "2026-12-01");
      const due = (sqlite.prepare("SELECT due_date AS d FROM bill_references WHERE voucher_id = ?").get(bill.id) as { d: string }).d;
      expect(runReminders(db, BIZ, due).queued).toBe(1);
      editPostedVoucher(db, BIZ, bill.id, { voucherDate: "2026-12-01", partyId: cust.id, reason: "typo", narration: "fixed", lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      expect(runReminders(db, BIZ, due).queued).toBe(0);
      expect(listReminders(db, BIZ, { status: "queued" }).totalCount).toBe(1);
    } finally {
      cleanup();
    }
  });

  it("an expired batch is caught whatever the capitals, and its expiry comes from the purchase", () => {
    const { db, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { batches: true });
      const sup = makeParty(db, "Batch Supplier", "supplier");
      const cust = makeParty(db, "Batch Customer", "customer");
      const med = makeGoods(db, "Batch Medicine", 1200, 0);
      createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: "2026-06-01", partyId: sup.id, partyBillNo: "P1", confirmUnusualDate: true, lines: [{ itemId: med.id, qtyMilli: 50_000, rateTenK: 200_000, gstRateBps: 1200, extras: { batchNo: "B12", expiryDate: "2026-11-30" } }] });
      const sold = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-10-01", partyId: cust.id, lines: [{ itemId: med.id, qtyMilli: 2_000, rateTenK: 300_000, gstRateBps: 1200, extras: { batchNo: "B12" } }] }).voucher;
      // A return typed with a later expiry does not make the batch good again.
      createItemVoucher(db, { businessId: BIZ, voucherType: "credit_note", voucherDate: "2026-10-05", partyId: cust.id, referenceVoucherId: sold.id, lines: [{ itemId: med.id, qtyMilli: 1_000, rateTenK: 300_000, gstRateBps: 1200, extras: { batchNo: "B12", expiryDate: "2030-01-01" } }] });
      const sell = (batchNo: string) => createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, lines: [{ itemId: med.id, qtyMilli: 1_000, rateTenK: 300_000, gstRateBps: 1200, extras: { batchNo } }] });
      expect(() => sell("B12")).toThrow(ExpiredBatchError);
      expect(() => sell("b12")).toThrow(ExpiredBatchError);
      expect(() => sell(" B12 ")).toThrow(/expired on 30\/11\/2026/);
    } finally {
      cleanup();
    }
  });

  it("a godown transfer uses the godown's own name, respects a locked period and is written to the edit log", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { godowns: true });
      createGodown(db, BIZ, "Shop");
      const item = makeGoods(db, "Moved Item", 1800, 100_000);
      createGodownTransfer(db, BIZ, { transferDate: "2026-12-05", itemId: item.id, fromGodown: "main", toGodown: "shop", qtyMilli: 30_000 });
      const buckets = getStockBuckets(db, BIZ, { itemId: item.id });
      expect(buckets.map((b) => [b.godown, b.qtyMilli]).sort()).toEqual([["Main", 70_000], ["Shop", 30_000]]);
      expect(buckets.every((b) => b.qtyMilli >= 0)).toBe(true);
      expect((sqlite.prepare("SELECT reason FROM audit_logs WHERE entity_type = 'stock_setup' ORDER BY created_at DESC LIMIT 1").get() as { reason: string }).reason).toMatch(/Moved 30 of Moved Item from Main to Shop/);
      sqlite.prepare("INSERT INTO period_locks (id, business_id, from_date, to_date, reason, locked_at) VALUES ('lk', ?, '2026-11-01', '2026-11-30', 'closed', ?)").run(BIZ, new Date().toISOString());
      expect(() => createGodownTransfer(db, BIZ, { transferDate: "2026-11-15", itemId: item.id, fromGodown: "Main", toGodown: "Shop", qtyMilli: 1_000 })).toThrow(/locked/);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("GSTR-2B bill numbers match whatever zeros are printed, without mixing different numbers up", () => {
    expect(billNumberKey("25-26/007")).toBe(billNumberKey("25-26/7"));
    expect(billNumberKey("AS/0012")).toBe(billNumberKey("as-12"));
    expect(billNumberKey("INV 001/2026")).toBe(billNumberKey("INV-1/2026"));
    expect(billNumberKey("1/23")).not.toBe(billNumberKey("12/3"));
    expect(billNumberKey("A1/23")).not.toBe(billNumberKey("A12/3"));
    expect(billNumberKey("100")).not.toBe(billNumberKey("10"));
    expect(billNumberKey("0")).toBe(billNumberKey("000"));
  });

  it("a print layout never prints an empty item table, leaves out switched-off columns, and the UPI code asks for what is still due", () => {
    const meta = { columns: [{ key: "item", label: "Item" }, { key: "qty", label: "Qty" }, { key: "rate", label: "Rate" }, { key: "gst_pct", label: "GST %" }, { key: "line_total", label: "Total" }], lineFields: [] };
    const custom = defaultPrintTemplateConfig();
    custom.columnsMode = "custom";
    custom.columns = custom.columns.map((c) => ({ ...c, visible: false }));
    // Every column unticked: the bill's own columns are printed instead.
    expect(resolvePrintColumns(custom, meta, []).map((c) => c.key)).toEqual(["item", "qty", "rate", "gst_pct", "line_total"]);
    custom.columns = custom.columns.map((c) => ({ ...c, visible: ["item", "qty", "gst_pct", "batch", "godown", "line_total"].includes(c.key) }));
    expect(resolvePrintColumns(custom, meta, []).map((c) => c.key)).toEqual(expect.arrayContaining(["gst_pct", "batch", "godown"]));
    // With GST, batches and godowns switched off, a chosen layout no longer prints their columns.
    expect(resolvePrintColumns(custom, meta, [], { gst: false, batches: false, godowns: false }).map((c) => c.key)).toEqual(["item", "qty", "line_total"]);
    // The UPI code: only on a sales bill, for what is still to be received.
    expect(upiAmountForPrint("sales", 118_000, 50_000)).toBe(50_000);
    expect(upiAmountForPrint("sales", 118_000, null)).toBe(118_000);
    expect(upiAmountForPrint("sales", 118_000, 0)).toBeNull();
    expect(upiAmountForPrint("purchase", 118_000, 118_000)).toBeNull();
    expect(upiAmountForPrint("credit_note", 118_000, null)).toBeNull();
    expect(upiAmountForPrint("bill_of_supply", 5_000, null)).toBe(5_000);
    void getAccountByCode;
  });
});

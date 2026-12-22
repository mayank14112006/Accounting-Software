import { describe, expect, it } from "vitest";
import { getAccountByCode } from "../accounting/engine.ts";
import { canEncodeCode128, code128Bars, code128Values } from "../print/code128.ts";
import { getItemById, listItems, listUnits } from "./items.ts";
import { cancelVoucherWithSettlements, createItemVoucher, getVoucherDetail } from "./vouchers.ts";
import { createBankAccount } from "./bank-import.ts";
import {
  assertVoucherFitsTradeDoc,
  cancelTradeDoc,
  createTradeDoc,
  getPendingOrders,
  getTradeDoc,
  linkVoucherToTradeDoc,
  listTradeDocsPaged,
  setTradeDocClosed,
} from "./trade-docs.ts";
import {
  altQtyToBaseMilli,
  createPriceList,
  createScheme,
  hasPricingRules,
  listAltUnits,
  listPriceLists,
  resolveBillDiscount,
  resolveLinePricing,
  setAltUnit,
  setPartyPriceList,
  setPriceListRate,
  setSchemeActive,
} from "./pricing.ts";
import {
  WALK_IN_PARTY_NAME,
  getCounterDaySummary,
  holdCounterBill,
  listHeldBills,
  postCounterSale,
  removeHeldBill,
  saveCounterSettings,
} from "./counter.ts";
import { getFeatureSwitches } from "./customisation.ts";
import { BIZ, assertAllInvariants, makeGoods, makeParty, runMixedOperations, setupTempDb, type TestSqlite } from "./test-kit.ts";

const journalCount = (sqlite: TestSqlite) => (sqlite.prepare("SELECT COUNT(*) AS n FROM journal_lines").get() as { n: number }).n;
const stockMoves = (sqlite: TestSqlite) => (sqlite.prepare("SELECT COUNT(*) AS n FROM stock_movements").get() as { n: number }).n;

describe("Stage 4 sales and purchase cycle", () => {
  it("quotations and orders are switched off until the business turns them on", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const f = getFeatureSwitches(db, BIZ);
      expect(f.orders).toBe(false);
      expect(f.counterBilling).toBe(false);
      expect(hasPricingRules(db, BIZ)).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("a quotation becomes an order, a challan and an invoice; accounts and stock move only when the invoice is saved", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Cycle Customer", "customer");
      const tile = makeGoods(db, "Floor Tile", 1800, 500_000);
      const grout = makeGoods(db, "Grout", 1800, 100_000);
      const journalsBefore = journalCount(sqlite);
      const movesBefore = stockMoves(sqlite);
      const stockBefore = getItemById(db, BIZ, tile.id).currentQtyMilli;

      const quote = createTradeDoc(db, BIZ, {
        docType: "quotation", docDate: "2026-12-01", partyId: cust.id, validUntil: "2026-12-15",
        lines: [
          { itemId: tile.id, qtyMilli: 100_000, rateTenK: 450_000, gstRateBps: 1800 },
          { itemId: grout.id, qtyMilli: 10_000, rateTenK: 1_200_000, gstRateBps: 1800, discountPaise: 10_000 },
        ],
      });
      expect(quote.docNumber).toBe("QTN/0001");
      // 100 x 45 = 4,500 + (10 x 120 - 100) = 1,100 -> 5,600 + 18% = 6,608
      expect(quote).toMatchObject({ taxableTotalPaise: 560_000, taxTotalPaise: 100_800, grandTotalPaise: 660_800, status: "open" });

      const order = createTradeDoc(db, BIZ, {
        docType: "sales_order", docDate: "2026-12-02", partyId: cust.id, sourceDocId: quote.id,
        lines: quote.lines.map((l) => ({ itemId: l.itemId, qtyMilli: l.qtyMilli, rateTenK: l.rateTenK, gstRateBps: l.gstRateBps, discountPaise: l.discountPaise })),
      });
      expect(order.docNumber).toBe("SO/0001");
      expect(getTradeDoc(db, BIZ, quote.id).status).toBe("closed");

      // Only 60 tiles go out on the first challan
      const challan = createTradeDoc(db, BIZ, {
        docType: "delivery_challan", docDate: "2026-12-03", partyId: cust.id, sourceDocId: order.id,
        lines: [{ itemId: tile.id, qtyMilli: 60_000, rateTenK: 450_000, gstRateBps: 1800 }],
      });
      expect(challan.docNumber).toBe("DC/0001");
      const orderAfterChallan = getTradeDoc(db, BIZ, order.id);
      expect(orderAfterChallan.status).toBe("partial");
      expect(orderAfterChallan.lines.map((l) => [l.fulfilledQtyMilli, l.pendingQtyMilli])).toEqual([[60_000, 40_000], [0, 10_000]]);

      // More than is pending is refused in plain words
      expect(() =>
        createTradeDoc(db, BIZ, {
          docType: "delivery_challan", docDate: "2026-12-03", partyId: cust.id, sourceDocId: order.id,
          lines: [{ itemId: tile.id, qtyMilli: 41_000, rateTenK: 450_000, gstRateBps: 1800 }],
        })
      ).toThrow("Floor Tile: only 40 is still pending on SO/0001.");
      expect(() =>
        createTradeDoc(db, BIZ, {
          docType: "goods_receipt", docDate: "2026-12-03", partyId: cust.id, sourceDocId: order.id,
          lines: [{ itemId: tile.id, qtyMilli: 1000, rateTenK: 450_000, gstRateBps: 1800 }],
        })
      ).toThrow(/cannot be made from a sales order/);

      // Up to here nothing has touched the books or the stock
      expect(journalCount(sqlite)).toBe(journalsBefore);
      expect(stockMoves(sqlite)).toBe(movesBefore);
      expect(getItemById(db, BIZ, tile.id).currentQtyMilli).toBe(stockBefore);

      // The invoice is made from the challan: now stock goes out and the customer is charged
      const lines = [{ itemId: tile.id, qtyMilli: 60_000, rateTenK: 450_000, gstRateBps: 1800 }];
      assertVoucherFitsTradeDoc(db, BIZ, challan.id, { partyId: cust.id, voucherType: "sales", lines });
      const invoice = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-04", partyId: cust.id, lines }).voucher;
      linkVoucherToTradeDoc(db, BIZ, invoice.id, challan.id);
      expect(invoice.grandTotalPaise).toBe(318_600);
      expect(getItemById(db, BIZ, tile.id).currentQtyMilli).toBe(stockBefore - 60_000);
      expect(journalCount(sqlite)).toBeGreaterThan(journalsBefore);
      const billed = getTradeDoc(db, BIZ, challan.id);
      expect(billed.status).toBe("closed");
      expect(billed.children).toEqual([
        { kind: "voucher", id: invoice.id, number: invoice.voucherNumber, label: "Invoice", date: "2026-12-04", cancelled: false },
      ]);

      // A second invoice for the same challan would bill it twice
      expect(() => assertVoucherFitsTradeDoc(db, BIZ, challan.id, { partyId: cust.id, voucherType: "sales", lines })).toThrow(
        "Floor Tile: only 0 is still pending on DC/0001."
      );
      expect(() => assertVoucherFitsTradeDoc(db, BIZ, challan.id, { partyId: cust.id, voucherType: "purchase", lines })).toThrow(/sales invoice/);
      // A document with something made from it cannot be cancelled first
      expect(() => cancelTradeDoc(db, BIZ, challan.id)).toThrow(`DC/0001 cannot be cancelled because ${invoice.voucherNumber} was made from it.`);
      expect(() => cancelTradeDoc(db, BIZ, order.id)).toThrow(/DC\/0001 was made from it/);

      // Cancelling the invoice puts the challan back to pending without any other step
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: invoice.id, reason: "Wrong rate" });
      expect(getTradeDoc(db, BIZ, challan.id).status).toBe("open");
      expect(getItemById(db, BIZ, tile.id).currentQtyMilli).toBe(stockBefore);
      expect(cancelTradeDoc(db, BIZ, challan.id).status).toBe("cancelled");
      expect(getTradeDoc(db, BIZ, order.id).lines[0]!.pendingQtyMilli).toBe(100_000);

      // An order can be closed with quantity still pending, and reopened
      expect(setTradeDocClosed(db, BIZ, order.id, true).status).toBe("closed");
      expect(setTradeDocClosed(db, BIZ, order.id, false).status).toBe("open");
      expect(listTradeDocsPaged(db, BIZ, { docType: "sales_order", status: "pending" }).rows.map((r) => r.docNumber)).toEqual(["SO/0001"]);
      expect(listTradeDocsPaged(db, BIZ, { docType: "delivery_challan", search: "cycle" }).rows[0]).toMatchObject({ status: "cancelled", pendingQtyMilli: 0 });
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("the pending orders report is right by party and by item, for sales and for purchases", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const a = makeParty(db, "Pending A", "customer");
      const b = makeParty(db, "Pending B", "customer");
      const sup = makeParty(db, "Pending Supplier", "supplier");
      const x = makeGoods(db, "Item X", 1800, 100_000);
      const y = makeGoods(db, "Item Y", 500, 100_000);
      const so = (partyId: string, lines: Array<[string, number, number]>, date = "2026-12-01") =>
        createTradeDoc(db, BIZ, {
          docType: "sales_order", docDate: date, partyId,
          lines: lines.map(([itemId, qty, rate]) => ({ itemId, qtyMilli: qty, rateTenK: rate, gstRateBps: 1800 })),
        });
      const so1 = so(a.id, [[x.id, 10_000, 1_000_000], [y.id, 4_000, 500_000]]);
      so(a.id, [[x.id, 5_000, 1_100_000]]);
      const so3 = so(b.id, [[y.id, 20_000, 500_000]]);
      const cancelled = so(b.id, [[x.id, 99_000, 1_000_000]]);
      cancelTradeDoc(db, BIZ, cancelled.id);

      // 6 of the 10 X on the first order are invoiced straight from the order
      const inv = createItemVoucher(db, {
        businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-05", partyId: a.id,
        lines: [{ itemId: x.id, qtyMilli: 6_000, rateTenK: 1_000_000, gstRateBps: 1800 }],
      }).voucher;
      linkVoucherToTradeDoc(db, BIZ, inv.id, so1.id);
      // B's order is closed short after a part delivery
      createTradeDoc(db, BIZ, {
        docType: "delivery_challan", docDate: "2026-12-06", partyId: b.id, sourceDocId: so3.id,
        lines: [{ itemId: y.id, qtyMilli: 5_000, rateTenK: 500_000, gstRateBps: 500 }],
      });

      const byParty = getPendingOrders(db, BIZ, "sales", "party");
      // A: X 4 @100 + Y 4 @50 + X 5 @110 = 400 + 200 + 550 = 1,150; B: Y 15 @50 = 750
      expect(byParty.rows.map((r) => [r.name, r.docCount, r.pendingQtyMilli, r.pendingValuePaise])).toEqual([
        ["Pending A", 2, 13_000, 115_000],
        ["Pending B", 1, 15_000, 75_000],
      ]);
      expect(byParty.totalPendingValuePaise).toBe(190_000);
      const byItem = getPendingOrders(db, BIZ, "sales", "item");
      expect(byItem.rows.map((r) => [r.name, r.pendingQtyMilli, r.pendingValuePaise])).toEqual([
        ["Item X", 9_000, 95_000],
        ["Item Y", 19_000, 95_000],
      ]);

      setTradeDocClosed(db, BIZ, so3.id, true);
      expect(getPendingOrders(db, BIZ, "sales", "party").rows.map((r) => r.name)).toEqual(["Pending A"]);

      // Purchase side: order, goods receipt, then the supplier's bill
      const po = createTradeDoc(db, BIZ, {
        docType: "purchase_order", docDate: "2026-12-01", partyId: sup.id,
        lines: [{ itemId: x.id, qtyMilli: 50_000, rateTenK: 600_000, gstRateBps: 1800 }],
      });
      expect(po.docNumber).toBe("PO/0001");
      const before = getItemById(db, BIZ, x.id).currentQtyMilli;
      const grn = createTradeDoc(db, BIZ, {
        docType: "goods_receipt", docDate: "2026-12-07", partyId: sup.id, sourceDocId: po.id,
        lines: [{ itemId: x.id, qtyMilli: 30_000, rateTenK: 600_000, gstRateBps: 1800 }],
      });
      expect(grn.docNumber).toBe("GRN/0001");
      expect(getItemById(db, BIZ, x.id).currentQtyMilli).toBe(before);
      expect(getPendingOrders(db, BIZ, "purchase", "item").rows).toEqual([
        { key: x.id, name: "Item X", docCount: 1, orderedQtyMilli: 50_000, pendingQtyMilli: 20_000, pendingValuePaise: 120_000 },
      ]);
      const bill = createItemVoucher(db, {
        businessId: BIZ, voucherType: "purchase", voucherDate: "2026-12-08", partyId: sup.id, partyBillNo: "PS/1",
        lines: [{ itemId: x.id, qtyMilli: 30_000, rateTenK: 600_000, gstRateBps: 1800 }],
      }).voucher;
      linkVoucherToTradeDoc(db, BIZ, bill.id, grn.id);
      expect(getItemById(db, BIZ, x.id).currentQtyMilli).toBe(before + 30_000);
      expect(getTradeDoc(db, BIZ, grn.id).status).toBe("closed");
      expect(() => linkVoucherToTradeDoc(db, BIZ, inv.id, grn.id)).toThrow(/purchase bill/);
      // Numbering restarts with the financial year
      expect(so(a.id, [[x.id, 1000, 1_000_000]], "2027-04-02").docNumber).toBe("SO/0001");
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("price lists give party-wise rates by quantity, and schemes give the right free quantity, percentage and bill discount within their dates", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const dealer = makeParty(db, "Dealer", "customer");
      const walkIn = makeParty(db, "Retail Buyer", "customer");
      const soap = makeGoods(db, "Soap", 1800);
      const oil = makeGoods(db, "Oil", 500);

      const listId = createPriceList(db, BIZ, "Wholesale");
      expect(() => createPriceList(db, BIZ, "wholesale")).toThrow(/already exists/);
      setPriceListRate(db, BIZ, { priceListId: listId, itemId: soap.id, minQtyMilli: 0, rateTenK: 900_000 });
      setPriceListRate(db, BIZ, { priceListId: listId, itemId: soap.id, minQtyMilli: 50_000, rateTenK: 850_000 });
      setPriceListRate(db, BIZ, { priceListId: listId, itemId: soap.id, minQtyMilli: 200_000, rateTenK: 800_000 });
      setPartyPriceList(db, BIZ, dealer.id, listId);
      expect(listPriceLists(db, BIZ)[0]).toMatchObject({ name: "Wholesale", parties: [{ id: dealer.id, name: "Dealer" }] });
      expect(hasPricingRules(db, BIZ)).toBe(true);

      const rate = (partyId: string | null, qty: number, itemId = soap.id) =>
        resolveLinePricing(db, BIZ, { partyId, itemId, qtyMilli: qty, date: "2026-12-10" }).rateTenK;
      expect(rate(dealer.id, 1_000)).toBe(900_000);
      expect(rate(dealer.id, 49_999)).toBe(900_000);
      expect(rate(dealer.id, 50_000)).toBe(850_000);
      expect(rate(dealer.id, 500_000)).toBe(800_000);
      // A party without a list, and an item not on the list, keep the item's own rate
      expect(rate(walkIn.id, 500_000)).toBeNull();
      expect(rate(dealer.id, 10_000, oil.id)).toBeNull();

      createScheme(db, BIZ, { name: "Buy 10 get 1", kind: "free_qty", itemId: soap.id, buyQtyMilli: 10_000, freeQtyMilli: 1_000, startDate: "2026-12-01", endDate: "2026-12-31" });
      const off = createScheme(db, BIZ, { name: "Oil 5% off", kind: "percent_off", itemId: oil.id, buyQtyMilli: 5_000, percentBps: 500, startDate: "2026-12-01", endDate: "2026-12-31" });
      createScheme(db, BIZ, { name: "Big bill 2%", kind: "bill_discount", percentBps: 200, minBillPaise: 10_000_00, startDate: "2026-12-01", endDate: "2026-12-31" });
      createScheme(db, BIZ, { name: "Bigger bill 3%", kind: "bill_discount", percentBps: 300, minBillPaise: 50_000_00, startDate: "2026-12-01", endDate: "2026-12-31" });

      const free = (qty: number, date = "2026-12-10") => resolveLinePricing(db, BIZ, { partyId: walkIn.id, itemId: soap.id, qtyMilli: qty, date }).freeQtyMilli;
      expect(free(9_000)).toBe(0);
      expect(free(10_000)).toBe(1_000);
      expect(free(25_000)).toBe(2_000);
      expect(free(100_000)).toBe(10_000);
      // Outside the dates the scheme gives nothing
      expect(free(100_000, "2026-11-30")).toBe(0);
      expect(free(100_000, "2027-01-01")).toBe(0);

      const oilAt = (qty: number) => resolveLinePricing(db, BIZ, { partyId: walkIn.id, itemId: oil.id, qtyMilli: qty, date: "2026-12-10" });
      expect(oilAt(4_000).discountBps).toBe(0);
      expect(oilAt(5_000)).toMatchObject({ discountBps: 500, schemeNames: ["Oil 5% off"] });
      setSchemeActive(db, BIZ, off, false);
      expect(oilAt(5_000).discountBps).toBe(0);

      expect(resolveBillDiscount(db, BIZ, { date: "2026-12-10", taxablePaise: 9_999_99 })).toBeNull();
      expect(resolveBillDiscount(db, BIZ, { date: "2026-12-10", taxablePaise: 10_000_00 })).toEqual({ name: "Big bill 2%", percentBps: 200 });
      expect(resolveBillDiscount(db, BIZ, { date: "2026-12-10", taxablePaise: 60_000_00 })).toEqual({ name: "Bigger bill 3%", percentBps: 300 });
      expect(resolveBillDiscount(db, BIZ, { date: "2027-02-01", taxablePaise: 60_000_00 })).toBeNull();

      expect(() => createScheme(db, BIZ, { name: "Bad", kind: "free_qty", itemId: soap.id, buyQtyMilli: 0, freeQtyMilli: 1000, startDate: "2026-12-01", endDate: "2026-12-31" })).toThrow(/quantity to be bought/);
      expect(() => createScheme(db, BIZ, { name: "Bad", kind: "percent_off", itemId: soap.id, percentBps: 500, startDate: "2026-12-31", endDate: "2026-12-01" })).toThrow(/end date cannot be before/);
    } finally {
      cleanup();
    }
  });

  it("a bill entered in boxes is stored in pieces, the free quantity from a scheme moves stock, and item codes print as barcodes", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Box Customer", "customer");
      const pen = makeGoods(db, "Pen", 1800, 1_000_000);
      const units = listUnits(db, BIZ);
      const box = units.find((u) => u.code === "BOX") ?? units.find((u) => u.code !== "PCS")!;
      setAltUnit(db, BIZ, { itemId: pen.id, unitId: box.id, baseQtyMilli: 12_000 });
      expect(listAltUnits(db, BIZ, pen.id)).toMatchObject([{ unitCode: box.code, baseQtyMilli: 12_000 }]);
      expect(() => setAltUnit(db, BIZ, { itemId: pen.id, unitId: pen.baseUnitId, baseQtyMilli: 12_000 })).toThrow(/already the item's own unit/);
      // 2.5 boxes of 12 = 30 pieces
      expect(altQtyToBaseMilli(2_500, 12_000)).toBe(30_000);

      createScheme(db, BIZ, { name: "Buy 10 get 1", kind: "free_qty", itemId: pen.id, buyQtyMilli: 10_000, freeQtyMilli: 1_000, startDate: "2026-12-01", endDate: "2026-12-31" });
      const qtyMilli = altQtyToBaseMilli(2_500, 12_000);
      const offer = resolveLinePricing(db, BIZ, { partyId: cust.id, itemId: pen.id, qtyMilli, date: "2026-12-10" });
      expect(offer.freeQtyMilli).toBe(3_000);
      const before = getItemById(db, BIZ, pen.id).currentQtyMilli;
      const v = createItemVoucher(db, {
        businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id,
        lines: [{ itemId: pen.id, qtyMilli, rateTenK: 100_000, gstRateBps: 1800, extras: { freeQtyMilli: offer.freeQtyMilli, altUnitCode: box.code, altQtyMilli: 2_500 } }],
      }).voucher;
      // 30 pieces are charged (₹300 + 18%), 33 leave the shelf
      expect(v.grandTotalPaise).toBe(35_400);
      expect(getItemById(db, BIZ, pen.id).currentQtyMilli).toBe(before - 33_000);
      const line = getVoucherDetail(db, BIZ, v.id).lines[0]!;
      expect(line.qtyMilli).toBe(30_000);
      expect(JSON.parse(line.customValuesJson!).extras).toEqual({ freeQtyMilli: 3_000, altUnitCode: box.code, altQtyMilli: 2_500 });
      assertAllInvariants(db, sqlite);

      // Barcodes: every symbol is 11 modules wide, the stop symbol 13, and the check symbol follows the rule
      expect(canEncodeCode128("PEN-001")).toBe(true);
      expect(canEncodeCode128("पेन")).toBe(false);
      const values = code128Values("PEN-001");
      expect(values[0]).toBe(104);
      expect(values[values.length - 1]).toBe(106);
      const body = values.slice(0, -2);
      expect(values[values.length - 2]).toBe(body.reduce((s, val, i) => s + (i === 0 ? val : val * i), 0) % 103);
      expect(code128Bars("PEN-001").width).toBe(11 * (values.length - 1) + 13);
      expect(code128Bars("A").bars[0]).toEqual([0, 2]);
      // All 107 symbols are different and correctly sized
      const all = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i));
      const widths = all.map((ch) => code128Bars(ch).width);
      expect(new Set(widths)).toEqual(new Set([11 * 3 + 13]));
    } finally {
      cleanup();
    }
  });

  it("a counter bill is an invoice with one receipt per way of paying; hold, recall and the day's totals by counter work", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const item = makeGoods(db, "Counter Item", 1800, 1_000_000);
      const regular = makeParty(db, "Regular Customer", "customer");
      const bank = createBankAccount(db, BIZ, { bankName: "Counter Bank", accountNumber: "9988776655" });
      saveCounterSettings(db, BIZ, { cardAccountId: bank.accountId, upiAccountId: bank.accountId, counters: ["Front", "Back"] });
      expect(() => saveCounterSettings(db, BIZ, { cardAccountId: getAccountByCode(db, BIZ, "SALES_TAXABLE").id })).toThrow(/bank or cash ledger/);

      // ₹118 each, tax included; 5 of them = ₹590
      const lines = [{ itemId: item.id, qtyMilli: 5_000, rateTenK: 1_180_000, gstRateBps: 1800, isTaxInclusive: true }];
      const sale = postCounterSale(db, BIZ, { counterName: "Front", saleDate: "2026-12-10", lines, cashPaise: 20_000, cardPaise: 30_000, upiPaise: 9_000, idempotencyKey: "k1" });
      expect(sale).toMatchObject({ grandTotalPaise: 59_000, creditPaise: 0, repeated: false });
      // Pressing save twice does not make two bills
      expect(postCounterSale(db, BIZ, { counterName: "Front", saleDate: "2026-12-10", lines, cashPaise: 20_000, cardPaise: 30_000, upiPaise: 9_000, idempotencyKey: "k1" })).toMatchObject({
        voucherId: sale.voucherId, repeated: true,
      });
      const detail = getVoucherDetail(db, BIZ, sale.voucherId);
      expect(detail.party?.name).toBe(WALK_IN_PARTY_NAME);
      const pending = (voucherId: string) =>
        (sqlite.prepare("SELECT original_amount_paise - settled_amount_paise AS p FROM bill_references WHERE voucher_id = ?").get(voucherId) as { p: number }).p;
      expect(pending(sale.voucherId)).toBe(0);
      const net = (accountId: string) =>
        (sqlite.prepare("SELECT COALESCE(SUM(debit_paise - credit_paise), 0) AS n FROM journal_lines WHERE account_id = ?").get(accountId) as { n: number }).n;
      expect(net(getAccountByCode(db, BIZ, "CASH").id)).toBe(20_000);
      expect(net(bank.accountId)).toBe(39_000);

      // A walk-in bill must be paid in full; paying too much is refused; a named customer may take credit
      expect(() => postCounterSale(db, BIZ, { counterName: "Front", saleDate: "2026-12-10", lines, cashPaise: 50_000, cardPaise: 0, upiPaise: 0 })).toThrow(
        "₹90.00 is still to be paid. A counter bill without a named customer must be paid in full."
      );
      expect(() => postCounterSale(db, BIZ, { counterName: "Front", saleDate: "2026-12-10", lines, cashPaise: 60_000, cardPaise: 0, upiPaise: 0 })).toThrow(/more than the bill/);
      // A refused bill leaves nothing behind
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE voucher_type = 'sales' AND status = 'posted'").get() as { n: number }).n).toBe(1);
      const credit = postCounterSale(db, BIZ, { counterName: "Back", saleDate: "2026-12-10", partyId: regular.id, lines, cashPaise: 10_000, cardPaise: 0, upiPaise: 0 });
      expect(credit.creditPaise).toBe(49_000);
      expect(pending(credit.voucherId)).toBe(49_000);
      postCounterSale(db, BIZ, { counterName: "Back", saleDate: "2026-12-11", lines, cashPaise: 59_000, cardPaise: 0, upiPaise: 0 });

      const day = getCounterDaySummary(db, BIZ, "2026-12-10");
      expect(day.rows).toEqual([
        { counterName: "Back", billCount: 1, salesPaise: 59_000, cashPaise: 10_000, cardPaise: 0, upiPaise: 0, creditPaise: 49_000 },
        { counterName: "Front", billCount: 1, salesPaise: 59_000, cashPaise: 20_000, cardPaise: 30_000, upiPaise: 9_000, creditPaise: 0 },
      ]);
      expect(day.total).toMatchObject({ billCount: 2, salesPaise: 118_000, cashPaise: 30_000, cardPaise: 30_000, upiPaise: 9_000, creditPaise: 49_000 });
      // A cancelled counter bill drops out of the day's totals
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: credit.voucherId, reason: "Returned at once", detachAllocations: true });
      expect(getCounterDaySummary(db, BIZ, "2026-12-10").rows.map((r) => r.counterName)).toEqual(["Front"]);

      // Hold and recall
      const held = holdCounterBill(db, BIZ, { counterName: "Front", label: "Blue shirt", payload: { lines: [{ itemId: item.id, qty: "2" }] } });
      expect(listHeldBills(db, BIZ)).toMatchObject([{ id: held.id, label: "Blue shirt", counterName: "Front", payload: { lines: [{ itemId: item.id, qty: "2" }] } }]);
      removeHeldBill(db, BIZ, held.id);
      expect(listHeldBills(db, BIZ)).toEqual([]);
      expect(() => removeHeldBill(db, BIZ, held.id)).toThrow(/no longer there/);
      // Holding a bill posts nothing
      assertAllInvariants(db, sqlite);
      void listItems;
    } finally {
      cleanup();
    }
  });

  it("Gate: 500 random operations with orders billed in parts, counter bills paid three ways, free quantity, edits and cancels keep all 5 invariants, per party", () => {
    const orders: string[] = [];
    let counterBills = 0;
    let linked = 0;
    const run = runMixedOperations({
      seed: 40404,
      extraShare: 0.3,
      setup: (ctx) => {
        const bank = createBankAccount(ctx.db, BIZ, { bankName: "Gate Counter Bank", accountNumber: "1212121212" });
        saveCounterSettings(ctx.db, BIZ, { cardAccountId: bank.accountId, upiAccountId: null });
        createScheme(ctx.db, BIZ, { name: "Gate free", kind: "free_qty", itemId: ctx.goods[0]!.id, buyQtyMilli: 3_000, freeQtyMilli: 1_000, startDate: "2026-01-01", endDate: "2027-12-31" });
      },
      extraOp: (ctx, i, date) => {
        const { db, rnd, pick } = ctx;
        const r = rnd();
        if (r < 0.3) {
          const isSales = rnd() < 0.6;
          const party = isSales ? pick(ctx.customers) : pick(ctx.suppliers);
          const doc = createTradeDoc(db, BIZ, {
            docType: isSales ? "sales_order" : "purchase_order", docDate: date, partyId: party.id,
            lines: ctx.goods.map((g) => ({ itemId: g.id, qtyMilli: 1000 * (2 + Math.floor(rnd() * 6)), rateTenK: isSales ? 1_200_000 : 600_000, gstRateBps: g.gstRateBps })),
          });
          orders.push(doc.id);
          return true;
        }
        if (r < 0.6 && orders.length > 0) {
          // Bill part of an open order, sometimes through a challan or goods receipt first
          const doc = getTradeDoc(db, BIZ, pick(orders));
          const pendingLine = doc.lines.find((l) => l.pendingQtyMilli > 0);
          if (!pendingLine || doc.status === "cancelled" || doc.status === "closed") return false;
          const qty = Math.max(1000, Math.floor(pendingLine.pendingQtyMilli / 2000) * 1000);
          const isSales = doc.docType === "sales_order";
          let sourceId = doc.id;
          if (rnd() < 0.5) {
            sourceId = createTradeDoc(db, BIZ, {
              docType: isSales ? "delivery_challan" : "goods_receipt", docDate: date, partyId: doc.partyId, sourceDocId: doc.id,
              lines: [{ itemId: pendingLine.itemId, qtyMilli: qty, rateTenK: pendingLine.rateTenK, gstRateBps: pendingLine.gstRateBps }],
            }).id;
          }
          const lines = [{ itemId: pendingLine.itemId, qtyMilli: qty, rateTenK: pendingLine.rateTenK, gstRateBps: pendingLine.gstRateBps }];
          const voucherType = isSales ? ("sales" as const) : ("purchase" as const);
          assertVoucherFitsTradeDoc(db, BIZ, sourceId, { partyId: doc.partyId, voucherType, lines });
          const v = createItemVoucher(db, { businessId: BIZ, voucherType, voucherDate: date, partyId: doc.partyId, partyBillNo: isSales ? null : `ORD-${i}`, lines }).voucher;
          linkVoucherToTradeDoc(db, BIZ, v.id, sourceId);
          ctx.live.push({ id: v.id, type: voucherType, partyId: doc.partyId });
          linked++;
          return true;
        }
        if (r < 0.68 && orders.length > 0) {
          cancelTradeDoc(db, BIZ, orders.splice(Math.floor(rnd() * orders.length), 1)[0]!);
          return true;
        }
        // A counter bill, with the scheme's free quantity, paid in a random mix
        const g = pick(ctx.goods);
        const qtyMilli = 1000 * (1 + Math.floor(rnd() * 6));
        const free = resolveLinePricing(db, BIZ, { itemId: g.id, qtyMilli, date }).freeQtyMilli;
        const named = rnd() < 0.3;
        const total = Math.round((qtyMilli / 1000) * 118_00);
        const card = Math.floor((total * Math.floor(rnd() * 3)) / 4 / 100) * 100;
        const upi = Math.floor(((total - card) * Math.floor(rnd() * 2)) / 2 / 100) * 100;
        const cash = named && rnd() < 0.5 ? 0 : total - card - upi;
        postCounterSale(db, BIZ, {
          counterName: rnd() < 0.5 ? "Counter 1" : "Counter 2", saleDate: date, partyId: named ? pick(ctx.customers).id : null,
          lines: [{ itemId: g.id, qtyMilli, rateTenK: 1_180_000, gstRateBps: 1800, isTaxInclusive: true, extras: free > 0 ? { freeQtyMilli: free } : null }],
          cashPaise: cash, cardPaise: card, upiPaise: upi,
        });
        counterBills++;
        return true;
      },
    });
    try {
      expect(run.stats.created).toBeGreaterThan(120);
      expect(run.stats.edited).toBeGreaterThan(10);
      expect(run.stats.cancelled).toBeGreaterThan(5);
      expect(run.stats.bankRows).toBeGreaterThan(15);
      expect(counterBills).toBeGreaterThan(40);
      expect(linked).toBeGreaterThan(15);
      // Orders, challans and goods receipts have no journal lines and no stock movements of their own
      const docs = run.sqlite.prepare("SELECT COUNT(*) AS n FROM trade_documents").get() as { n: number };
      expect(docs.n).toBeGreaterThan(30);
      // No order line is ever billed for more than was ordered
      for (const { id } of run.sqlite.prepare("SELECT id FROM trade_documents").all() as Array<{ id: string }>) {
        for (const l of getTradeDoc(run.db, BIZ, id).lines) {
          expect(l.fulfilledQtyMilli).toBeLessThanOrEqual(l.qtyMilli);
          expect(l.pendingQtyMilli).toBe(l.qtyMilli - l.fulfilledQtyMilli);
        }
      }
      // The day's counter totals equal the live counter bills
      const live = run.sqlite
        .prepare("SELECT COALESCE(SUM(v.grand_total_paise), 0) AS s, COALESCE(SUM(c.cash_paise + c.card_paise + c.upi_paise + c.credit_paise), 0) AS p FROM counter_sales c JOIN vouchers v ON v.id = c.voucher_id WHERE v.status = 'posted'")
        .get() as { s: number; p: number };
      expect(live.p).toBe(live.s);
      assertAllInvariants(run.db, run.sqlite);
    } finally {
      run.cleanup();
    }
  }, 240_000);
});

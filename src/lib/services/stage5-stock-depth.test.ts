import { describe, expect, it } from "vitest";
import { getAccountByCode } from "../accounting/engine.ts";
import { getItemById, listItems, updateItem } from "./items.ts";
import { cancelVoucherWithSettlements, createItemVoucher, editPostedVoucher } from "./vouchers.ts";
import { createTradeDoc } from "./trade-docs.ts";
import {
  ExpiredBatchError,
  createGodown,
  createGodownTransfer,
  deleteGodownTransfer,
  getNearExpiry,
  getReorderSuggestions,
  getSlowMoving,
  getStockBuckets,
  getStockGrouped,
  listBatchesForSale,
  listGodowns,
  listSerials,
  listStockCounts,
  postStockCount,
  splitSerials,
} from "./stock-depth.ts";
import {
  BIZ,
  assertAllInvariants,
  ledgerNetCredit,
  makeGoods,
  makeParty,
  runMixedOperations,
  setupTempDb,
  type TestDb,
  type TestSqlite,
} from "./test-kit.ts";

/** Stock by batch and by godown must each add up to the Stock-in-Hand ledger, and to each item's quantity. */
function assertBucketsMatchLedger(db: TestDb, sqlite: TestSqlite) {
  const ledger = -ledgerNetCredit(sqlite, getAccountByCode(db, BIZ, "STOCK").id);
  expect(getStockGrouped(db, BIZ, "batch").totalValuePaise, "by batch").toBe(ledger);
  expect(getStockGrouped(db, BIZ, "godown").totalValuePaise, "by godown").toBe(ledger);
  const buckets = getStockBuckets(db, BIZ);
  for (const item of listItems(db, BIZ).filter((i) => i.itemType === "goods")) {
    const mine = buckets.filter((b) => b.itemId === item.id);
    expect(mine.reduce((s, b) => s + b.qtyMilli, 0), `${item.name} quantity`).toBe(item.currentQtyMilli);
    expect(mine.reduce((s, b) => s + b.valuePaise, 0), `${item.name} value`).toBe(item.stockValuePaise);
  }
}

describe("Stage 5 stock depth", () => {
  it("stock by batch adds up to the stock ledger, the batch that expires first is picked, and an expired batch needs an override", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const sup = makeParty(db, "Pharma Supplier", "supplier");
      const cust = makeParty(db, "Pharma Customer", "customer");
      const tab = makeGoods(db, "Paracetamol 500", 1200, 20_000);
      const buy = (batchNo: string, expiryDate: string, qty: number, date: string, mfgDate?: string) =>
        createItemVoucher(db, {
          businessId: BIZ, voucherType: "purchase", voucherDate: date, partyId: sup.id, partyBillNo: `B-${batchNo}`,
          lines: [{ itemId: tab.id, qtyMilli: qty, rateTenK: 200_000, gstRateBps: 1200, extras: { batchNo, expiryDate, mfgDate } }],
        }).voucher;
      buy("B-LATE", "2027-12-31", 100_000, "2026-10-01", "2026-09-01");
      buy("B-SOON", "2027-01-31", 50_000, "2026-10-02", "2026-02-01");
      buy("B-OLD", "2026-11-30", 30_000, "2026-10-03");

      // Opening stock (20) has no batch; everything adds up to the item and the ledger
      const byBatch = getStockGrouped(db, BIZ, "batch");
      expect(byBatch.rows.map((r) => [r.label, r.qtyMilli, r.expiryDate, r.mfgDate])).toEqual([
        ["No batch", 20_000, null, null],
        ["B-LATE", 100_000, "2027-12-31", "2026-09-01"],
        ["B-OLD", 30_000, "2026-11-30", null],
        ["B-SOON", 50_000, "2027-01-31", "2026-02-01"],
      ]);
      assertBucketsMatchLedger(db, sqlite);

      // First expiry, first out: on 10 December the old batch has expired, so B-SOON comes first
      expect(listBatchesForSale(db, BIZ, tab.id, "2026-12-10").map((b) => [b.batchNo, b.isExpired])).toEqual([
        ["B-SOON", false], ["B-LATE", false], ["B-OLD", true],
      ]);
      expect(listBatchesForSale(db, BIZ, tab.id, "2026-11-01")[0]!.batchNo).toBe("B-OLD");

      const sell = (batchNo: string, qty: number, date: string, allowExpiredBatch?: boolean) =>
        createItemVoucher(db, {
          businessId: BIZ, voucherType: "sales", voucherDate: date, partyId: cust.id, allowExpiredBatch,
          lines: [{ itemId: tab.id, qtyMilli: qty, rateTenK: 300_000, gstRateBps: 1200, extras: { batchNo } }],
        }).voucher;
      sell("B-SOON", 10_000, "2026-12-10");
      expect(() => sell("B-OLD", 5_000, "2026-12-10")).toThrow(ExpiredBatchError);
      expect(() => sell("B-OLD", 5_000, "2026-12-10")).toThrow("Batch B-OLD of Paracetamol 500 expired on 30/11/2026. Confirm to sell it anyway.");
      // On its last day the batch may still be sold; with the override it may be sold after
      const lastDay = sell("B-OLD", 5_000, "2026-11-30");
      const overridden = sell("B-OLD", 5_000, "2026-12-10", true);
      // A purchase return of an expired batch is not a sale and is allowed
      createItemVoucher(db, {
        businessId: BIZ, voucherType: "debit_note", narration: "Goods returned", voucherDate: "2026-12-11", partyId: sup.id,
        lines: [{ itemId: tab.id, qtyMilli: 10_000, rateTenK: 200_000, gstRateBps: 1200, extras: { batchNo: "B-OLD" } }],
      });
      // Editing a sale on to an expired batch is refused the same way
      expect(() =>
        editPostedVoucher(db, BIZ, lastDay.id, {
          voucherDate: "2026-12-12",
          lines: [{ itemId: tab.id, qtyMilli: 5_000, rateTenK: 300_000, gstRateBps: 1200, extras: { batchNo: "B-OLD" } }],
        })
      ).toThrow(/expired on 30\/11\/2026/);

      expect(getStockGrouped(db, BIZ, "batch").rows.map((r) => [r.label, r.qtyMilli])).toEqual([
        ["No batch", 20_000], ["B-LATE", 100_000], ["B-OLD", 10_000], ["B-SOON", 40_000],
      ]);
      assertBucketsMatchLedger(db, sqlite);

      // Near expiry: expired stock first, then what expires within the window
      const near = getNearExpiry(db, BIZ, "2026-12-15", 60);
      expect(near.map((r) => [r.label, r.daysLeft, r.qtyMilli])).toEqual([["B-OLD", -15, 10_000], ["B-SOON", 47, 40_000]]);
      expect(getNearExpiry(db, BIZ, "2026-12-15", 30).map((r) => r.label)).toEqual(["B-OLD"]);

      // A wrong expiry date typed on a sale line never changes the batch's own expiry date
      createItemVoucher(db, {
        businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-12", partyId: cust.id, allowExpiredBatch: true,
        lines: [{ itemId: tab.id, qtyMilli: 1_000, rateTenK: 300_000, gstRateBps: 1200, extras: { batchNo: "B-OLD", expiryDate: "2029-01-01" } }],
      });
      expect(getStockGrouped(db, BIZ, "batch").rows.find((r) => r.label === "B-OLD")).toMatchObject({ expiryDate: "2026-11-30", qtyMilli: 9_000 });
      expect(getNearExpiry(db, BIZ, "2026-12-15", 30).map((r) => [r.label, r.qtyMilli])).toEqual([["B-OLD", 9_000]]);
      // ...and the wrong date does not get the expired batch past the guard either
      expect(() =>
        createItemVoucher(db, {
          businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-12", partyId: cust.id,
          lines: [{ itemId: tab.id, qtyMilli: 1_000, rateTenK: 300_000, gstRateBps: 1200, extras: { batchNo: "B-OLD", expiryDate: "2029-01-01" } }],
        })
      ).toThrow(/expired on 30\/11\/2026/);

      // Cancelling a sale puts the batch quantity back
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: overridden.id, reason: "Returned" });
      expect(getStockGrouped(db, BIZ, "batch").rows.find((r) => r.label === "B-OLD")!.qtyMilli).toBe(14_000);
      assertBucketsMatchLedger(db, sqlite);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("stock by godown adds up to the stock ledger, and transfers move stock without changing its value", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const sup = makeParty(db, "Godown Supplier", "supplier");
      const cust = makeParty(db, "Godown Customer", "customer");
      const item = makeGoods(db, "Steel Rod", 1800, 10_000);
      createGodown(db, BIZ, "Warehouse");
      createGodown(db, BIZ, "Shop");
      expect(() => createGodown(db, BIZ, "warehouse")).toThrow(/already exists/);
      expect(() => createGodown(db, BIZ, "main")).toThrow(/already exists/);
      expect(listGodowns(db, BIZ).map((g) => g.name)).toEqual(["Main", "Shop", "Warehouse"]);

      createItemVoucher(db, {
        businessId: BIZ, voucherType: "purchase", voucherDate: "2026-11-01", partyId: sup.id, partyBillNo: "G1",
        lines: [{ itemId: item.id, qtyMilli: 100_000, rateTenK: 500_000, gstRateBps: 1800, extras: { godown: "Warehouse", batchNo: "HEAT-7" } }],
      });
      const ledgerBefore = -ledgerNetCredit(sqlite, getAccountByCode(db, BIZ, "STOCK").id);
      const qtyBefore = getItemById(db, BIZ, item.id).currentQtyMilli;

      expect(() =>
        createGodownTransfer(db, BIZ, { transferDate: "2026-11-02", itemId: item.id, batchNo: "HEAT-7", fromGodown: "Shop", toGodown: "Warehouse", qtyMilli: 1_000 })
      ).toThrow("Shop has only 0 of Steel Rod (batch HEAT-7) to move.");
      expect(() =>
        createGodownTransfer(db, BIZ, { transferDate: "2026-11-02", itemId: item.id, batchNo: "HEAT-7", fromGodown: "Warehouse", toGodown: "Nowhere", qtyMilli: 1_000 })
      ).toThrow('There is no godown named "Nowhere". Add it first.');
      expect(() =>
        createGodownTransfer(db, BIZ, { transferDate: "2026-11-02", itemId: item.id, fromGodown: "Main", toGodown: "Main", qtyMilli: 1_000 })
      ).toThrow(/two different godowns/);

      const t1 = createGodownTransfer(db, BIZ, { transferDate: "2026-11-02", itemId: item.id, batchNo: "HEAT-7", fromGodown: "Warehouse", toGodown: "Shop", qtyMilli: 30_000 });
      createGodownTransfer(db, BIZ, { transferDate: "2026-11-02", itemId: item.id, fromGodown: "Main", toGodown: "Shop", qtyMilli: 4_000 });
      const godown = () => getStockGrouped(db, BIZ, "godown").rows.map((r) => [r.label, r.qtyMilli]);
      expect(godown()).toEqual([["Main", 6_000], ["Shop", 34_000], ["Warehouse", 70_000]]);
      // A transfer changes neither the quantity nor the value nor the ledger
      expect(getItemById(db, BIZ, item.id).currentQtyMilli).toBe(qtyBefore);
      expect(-ledgerNetCredit(sqlite, getAccountByCode(db, BIZ, "STOCK").id)).toBe(ledgerBefore);
      assertBucketsMatchLedger(db, sqlite);

      // A sale out of the shop
      createItemVoucher(db, {
        businessId: BIZ, voucherType: "sales", voucherDate: "2026-11-03", partyId: cust.id,
        lines: [{ itemId: item.id, qtyMilli: 20_000, rateTenK: 800_000, gstRateBps: 1800, extras: { godown: "Shop", batchNo: "HEAT-7" } }],
      });
      expect(godown()).toEqual([["Main", 6_000], ["Shop", 14_000], ["Warehouse", 70_000]]);
      // The first transfer cannot be taken back now: the shop no longer holds 30 of that batch
      expect(() => deleteGodownTransfer(db, BIZ, t1)).toThrow(/Shop no longer holds that quantity/);
      assertBucketsMatchLedger(db, sqlite);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("the reorder list counts orders in both directions and suggests what to buy from whom", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const sup = makeParty(db, "Reorder Supplier", "supplier");
      const cust = makeParty(db, "Reorder Customer", "customer");
      const low = makeGoods(db, "Low Item", 1800, 8_000);
      const fine = makeGoods(db, "Fine Item", 1800, 50_000);
      const onOrder = makeGoods(db, "On Order Item", 1800, 5_000);
      const setLevel = (id: string, level: number) => {
        const it = getItemById(db, BIZ, id);
        updateItem(db, BIZ, id, {
          sku: it.sku, name: it.name, itemType: it.itemType, taxability: it.taxability, gstRateBps: it.gstRateBps, cessRateBps: it.cessRateBps,
          baseUnitId: it.baseUnitId, saleRateTenK: it.saleRateTenK, purchaseRateTenK: it.purchaseRateTenK, isTaxInclusiveSale: it.isTaxInclusiveSale,
          isTaxInclusivePurchase: it.isTaxInclusivePurchase, openingQtyMilli: it.openingQtyMilli, openingRateTenK: it.openingRateTenK, lowStockMilli: level, isActive: true,
        });
      };
      setLevel(low.id, 10_000);
      setLevel(fine.id, 10_000);
      setLevel(onOrder.id, 10_000);
      createItemVoucher(db, {
        businessId: BIZ, voucherType: "purchase", voucherDate: "2026-11-01", partyId: sup.id, partyBillNo: "R1",
        lines: [{ itemId: low.id, qtyMilli: 1_000, rateTenK: 550_000, gstRateBps: 1800 }],
      });
      // 20 of the third item are already on purchase order, so it is not suggested
      createTradeDoc(db, BIZ, { docType: "purchase_order", docDate: "2026-11-02", partyId: sup.id, lines: [{ itemId: onOrder.id, qtyMilli: 20_000, rateTenK: 600_000, gstRateBps: 1800 }] });
      // 4 of the low item are promised to a customer
      createTradeDoc(db, BIZ, { docType: "sales_order", docDate: "2026-11-02", partyId: cust.id, lines: [{ itemId: low.id, qtyMilli: 4_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });

      const rows = getReorderSuggestions(db, BIZ);
      expect(rows).toHaveLength(1);
      // In stock 9, promised 4 => 5 available; level 10 => buy 15 to reach 20
      expect(rows[0]).toMatchObject({
        itemName: "Low Item", onHandMilli: 9_000, onPurchaseOrderMilli: 0, onSalesOrderMilli: 4_000, availableMilli: 5_000,
        reorderLevelMilli: 10_000, suggestedQtyMilli: 15_000, lastSupplierId: sup.id, lastSupplierName: "Reorder Supplier",
        lastPurchaseRateTenK: 550_000, gstRateBps: 1800,
      });
    } finally {
      cleanup();
    }
  });

  it("a physical count adjusts the books to the shelf, and slow-moving stock and serial numbers are reported", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const sup = makeParty(db, "Count Supplier", "supplier");
      const cust = makeParty(db, "Count Customer", "customer");
      const a = makeGoods(db, "Count A", 1800, 100_000);
      const b = makeGoods(db, "Count B", 1800, 40_000);
      const c = makeGoods(db, "Count C", 1800, 10_000);

      const res = postStockCount(db, BIZ, {
        countDate: "2026-12-01", note: "Year-end shelf count",
        counts: [{ itemId: a.id, countedQtyMilli: 97_500 }, { itemId: b.id, countedQtyMilli: 42_000 }, { itemId: c.id, countedQtyMilli: 10_000 }],
      });
      expect(res.unchanged).toBe(1);
      expect(res.adjusted.map((r) => [r.itemName, r.systemQtyMilli, r.countedQtyMilli, r.differenceMilli])).toEqual([
        ["Count A", 100_000, 97_500, -2_500], ["Count B", 40_000, 42_000, 2_000],
      ]);
      expect(getItemById(db, BIZ, a.id).currentQtyMilli).toBe(97_500);
      expect(getItemById(db, BIZ, b.id).currentQtyMilli).toBe(42_000);
      expect(listStockCounts(db, BIZ)[0]).toMatchObject({ countDate: "2026-12-01", note: "Year-end shelf count", adjustedCount: 2 });
      expect(() => postStockCount(db, BIZ, { countDate: "2026-12-01", counts: [{ itemId: a.id, countedQtyMilli: 1 }, { itemId: a.id, countedQtyMilli: 2 }] })).toThrow(/appears twice/);
      expect(() => postStockCount(db, BIZ, { countDate: "2026-12-01", counts: [{ itemId: a.id, countedQtyMilli: -1 }] })).toThrow(/cannot be negative/);
      assertBucketsMatchLedger(db, sqlite);
      assertAllInvariants(db, sqlite);

      // Slow moving: A sold in October, B sold yesterday, C never sold
      createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-10-01", partyId: cust.id, lines: [{ itemId: a.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-14", partyId: cust.id, lines: [{ itemId: b.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      const slow = getSlowMoving(db, BIZ, "2026-12-15", 60);
      expect(slow.map((r) => [r.itemName, r.lastSaleDate, r.daysSinceSale])).toEqual([["Count A", "2026-10-01", 75], ["Count C", null, null]]);
      expect(slow.find((r) => r.itemName === "Count C")!.valuePaise).toBe(getItemById(db, BIZ, c.id).stockValuePaise);

      // Serial numbers: bought as a list, one sold with a warranty date, one sold and returned
      expect(splitSerials("SN1, SN2;SN3\nSN1")).toEqual(["SN1", "SN2", "SN3"]);
      const buy = createItemVoucher(db, {
        businessId: BIZ, voucherType: "purchase", voucherDate: "2026-11-01", partyId: sup.id, partyBillNo: "S1",
        lines: [{ itemId: c.id, qtyMilli: 3_000, rateTenK: 600_000, gstRateBps: 1800, extras: { serialNo: "SN1, SN2, SN3" } }],
      }).voucher;
      const sale = createItemVoucher(db, {
        businessId: BIZ, voucherType: "sales", voucherDate: "2026-11-10", partyId: cust.id,
        lines: [{ itemId: c.id, qtyMilli: 2_000, rateTenK: 1_000_000, gstRateBps: 1800, extras: { serialNo: "SN1,SN2", warrantyUntil: "2027-11-09" } }],
      }).voucher;
      createItemVoucher(db, {
        businessId: BIZ, voucherType: "credit_note", narration: "Goods returned", voucherDate: "2026-11-12", partyId: cust.id,
        lines: [{ itemId: c.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800, extras: { serialNo: "SN2" } }],
      });
      const serials = listSerials(db, BIZ);
      expect(serials.rows.map((r) => [r.serialNo, r.status, r.outVoucherId, r.warrantyUntil, r.partyName])).toEqual([
        ["SN1", "sold", sale.id, "2027-11-09", "Count Customer"],
        ["SN2", "in_stock", null, "2027-11-09", null],
        ["SN3", "in_stock", null, null, null],
      ]);
      expect(serials.rows[0]!.inVoucherId).toBe(buy.id);
      expect(listSerials(db, BIZ, { search: "sn3" }).rows.map((r) => r.serialNo)).toEqual(["SN3"]);
      expect(listSerials(db, BIZ, { search: "count customer" }).totalCount).toBe(1);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("Gate: 500 random operations with batches, godowns, transfers, stock counts, edits and cancels keep all 5 invariants, and stock by batch and by godown equals the stock ledger", () => {
    let transfers = 0;
    let counts = 0;
    let batchBills = 0;
    let refusedExpired = 0;
    const run = runMixedOperations({
      seed: 50505,
      extraShare: 0.4,
      setup: (ctx) => {
        createGodown(ctx.db, BIZ, "Warehouse");
        createGodown(ctx.db, BIZ, "Shop");
      },
      extraOp: (ctx, i, date) => {
        const { db, rnd, pick } = ctx;
        const g = pick(ctx.goods);
        const batches = ["B1", "B2", "B3"];
        const expiryOf: Record<string, string> = { B1: "2026-07-31", B2: "2026-12-31", B3: "2027-06-30" };
        const godowns = ["", "Warehouse", "Shop"];
        const r = rnd();
        if (r < 0.3) {
          const batchNo = pick(batches);
          const v = createItemVoucher(db, {
            businessId: BIZ, voucherType: "purchase", voucherDate: date, partyId: pick(ctx.suppliers).id, partyBillNo: `S5-${i}`,
            lines: [{ itemId: g.id, qtyMilli: 1000 * (3 + Math.floor(rnd() * 8)), rateTenK: 600_000, gstRateBps: g.gstRateBps, extras: { batchNo, expiryDate: expiryOf[batchNo], godown: pick(godowns) } }],
          }).voucher;
          ctx.live.push({ id: v.id, type: "purchase", partyId: v.partyId! });
          batchBills++;
          return true;
        }
        if (r < 0.6) {
          // Sell from a batch that has stock; an expired one is refused unless overridden
          const choices = listBatchesForSale(db, BIZ, g.id, date);
          const choice = choices.length > 0 ? pick(choices) : null;
          const extras = choice ? { batchNo: choice.batchNo, godown: choice.godown === "Main" ? "" : choice.godown } : { godown: "" };
          const make = (allowExpiredBatch: boolean) =>
            createItemVoucher(db, {
              businessId: BIZ, voucherType: "sales", voucherDate: date, partyId: pick(ctx.customers).id, allowExpiredBatch,
              lines: [{ itemId: g.id, qtyMilli: 1000, rateTenK: 1_200_000, gstRateBps: g.gstRateBps, extras }],
            }).voucher;
          let v;
          try {
            v = make(false);
          } catch (e) {
            if (!(e instanceof ExpiredBatchError)) throw e;
            refusedExpired++;
            if (rnd() < 0.5) return true;
            v = make(true);
          }
          ctx.live.push({ id: v.id, type: "sales", partyId: v.partyId! });
          batchBills++;
          return true;
        }
        if (r < 0.85) {
          const bucket = pick(getStockBuckets(db, BIZ, { itemId: g.id }).filter((b) => b.qtyMilli >= 1000));
          if (!bucket) return false;
          const to = pick(["Main", "Warehouse", "Shop"].filter((x) => x !== bucket.godown));
          createGodownTransfer(db, BIZ, { transferDate: date, itemId: g.id, batchNo: bucket.batchNo, fromGodown: bucket.godown, toGodown: to, qtyMilli: 1000 });
          transfers++;
          return true;
        }
        const current = getItemById(db, BIZ, g.id).currentQtyMilli;
        postStockCount(db, BIZ, { countDate: date, counts: [{ itemId: g.id, countedQtyMilli: Math.max(0, current + (rnd() < 0.5 ? -1000 : 2000)) }] });
        counts++;
        return true;
      },
    });
    try {
      expect(run.stats.created).toBeGreaterThan(80);
      expect(run.stats.edited).toBeGreaterThan(8);
      expect(run.stats.cancelled).toBeGreaterThan(4);
      expect(run.stats.bankRows).toBeGreaterThan(10);
      expect(batchBills).toBeGreaterThan(60);
      expect(transfers).toBeGreaterThan(20);
      expect(counts).toBeGreaterThan(10);
      expect(refusedExpired).toBeGreaterThan(3);
      assertAllInvariants(run.db, run.sqlite);
      assertBucketsMatchLedger(run.db, run.sqlite);
      // More than one batch and more than one godown really hold stock
      expect(new Set(getStockBuckets(run.db, BIZ).map((b) => b.batchNo)).size).toBeGreaterThan(2);
      expect(new Set(getStockBuckets(run.db, BIZ).map((b) => b.godown)).size).toBeGreaterThan(1);
    } finally {
      run.cleanup();
    }
  }, 240_000);
});

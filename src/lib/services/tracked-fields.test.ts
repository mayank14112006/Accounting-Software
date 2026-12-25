import { describe, expect, it } from "vitest";
import { migrateTracked, rebuildTracked, trackedVersusStock } from "../accounting/tracked.ts";
import { ExpiredBatchError } from "./batch-guard.ts";
import { createCustomField, saveFeatureSwitches } from "./customisation.ts";
import { createItem, listUnits, recordStockAdjustment } from "./items.ts";
import { itemInputSchema } from "../accounting/validators.ts";
import { createGodown, createGodownTransfer, getStockBuckets } from "./stock-depth.ts";
import { issueNumbers, listAvailable, listFieldJobs, listRegister, setFieldJob, setItemTracking, trackedStock, valueHistory, valueState, type FieldJobInput } from "./tracked-fields.ts";
import { cancelVoucherWithSettlements, createItemVoucher, editPostedVoucher } from "./vouchers.ts";
import { BIZ, assertAllInvariants, makeGoods, makeParty, runMixedOperations, setupTempDb } from "./test-kit.ts";

type Kit = ReturnType<typeof setupTempDb>;

const field = (kit: Kit, label: string, job: FieldJobInput, type: "text" | "number" = "text") => {
  const f = createCustomField(kit.db, BIZ, { level: "voucher_line", label, fieldType: type });
  setFieldJob(kit.db, BIZ, f.id, job);
  return f.fieldKey;
};
const bal = (kit: Kit, itemId: string) =>
  Object.fromEntries(
    (kit.sqlite.prepare("SELECT key, measure, qty_milli AS q FROM tracked_balances WHERE item_id = ? AND qty_milli <> 0 ORDER BY key, measure").all(itemId) as Array<{ key: string; measure: string; q: number }>).map((r) => [
      r.measure ? `${r.key} ${r.measure}` : r.key,
      r.q,
    ])
  );
const setPolicy = (kit: Kit, p: "block" | "warn" | "allow") => kit.sqlite.prepare("UPDATE businesses SET negative_stock_policy = ? WHERE id = ?").run(p, BIZ);

function shop(kit: Kit) {
  const sup = makeParty(kit.db, "Tracked Supplier", "supplier");
  const cust = makeParty(kit.db, "Asha Stores", "customer");
  let billNo = 0;
  const bill = (type: "purchase" | "sales" | "credit_note" | "debit_note", itemId: string, qty: number, values: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    createItemVoucher(kit.db, {
      businessId: BIZ,
      voucherType: type,
      voucherDate: "2026-12-10",
      partyId: type === "purchase" || type === "debit_note" ? sup.id : cust.id,
      partyBillNo: type === "purchase" ? `SB-${++billNo}` : undefined,
      narration: type === "credit_note" || type === "debit_note" ? "Goods returned" : undefined,
      lines: [{ itemId, qtyMilli: qty, rateTenK: type === "sales" || type === "credit_note" ? 1_200_000 : 600_000, gstRateBps: 1800, customValues: values }],
      ...extra,
    }).voucher;
  return { sup, cust, bill };
}

describe("Tracked fields: one number = one piece", () => {
  it("a number comes in once and goes out once; returns put it back; the wrong cases are refused in plain words", () => {
    const kit = setupTempDb();
    try {
      const imei = field(kit, "IMEI", { job: "piece" });
      const phone = makeGoods(kit.db, "Phone X", 1800, 0);
      const { bill } = shop(kit);
      // The quantity is the count of numbers.
      expect(() => bill("purchase", phone.id, 3_000, { [imei]: "111, 222" })).toThrow(/Phone X has 2 IMEIs but a quantity of 3.*must be 2/);
      expect(() => bill("purchase", phone.id, 2_000, {})).toThrow(/enter the IMEI of each of the 2 Phone X/);
      const bought = bill("purchase", phone.id, 3_000, { [imei]: "111\n222\n333" });
      expect(bal(kit, phone.id)).toEqual({ [`{"${imei}":"111"}`]: 1000, [`{"${imei}":"222"}`]: 1000, [`{"${imei}":"333"}`]: 1000 });
      expect(valueState(kit.db, BIZ, imei, "111", phone.id).words).toBe("In stock");

      // Must not be in stock to be bought; must be in stock to be sold.
      expect(() => bill("purchase", phone.id, 1_000, { [imei]: "111" })).toThrow(/IMEI 111 of Phone X is already in stock. The same IMEI cannot be bought twice/);
      expect(() => bill("sales", phone.id, 1_000, { [imei]: "999" })).toThrow(/IMEI 999 of Phone X was never bought, so it cannot be sold/);
      const sold = bill("sales", phone.id, 1_000, { [imei]: "111" });
      expect(valueState(kit.db, BIZ, imei, "111", phone.id).words).toBe(`Sold on ${sold.voucherNumber} to Asha Stores`);
      expect(() => bill("sales", phone.id, 1_000, { [imei]: "111" })).toThrow(new RegExp(`IMEI 111 of Phone X has already gone out \\(sold on ${sold.voucherNumber.replace("/", "\\/")} to Asha Stores\\)`));
      expect(() => bill("sales", phone.id, 2_000, { [imei]: "222, 222" })).toThrow(/has 1 IMEI but a quantity of 2/);
      expect(() => bill("purchase", phone.id, 1_000, { [imei]: "111" })).toThrow(/was bought and sold before/);

      // A purchase whose piece has been sold cannot be cancelled until the sale is.
      expect(() => cancelVoucherWithSettlements(kit.db, { businessId: BIZ, voucherId: bought.id, confirmNegativeStock: true })).toThrow(/IMEI 111 of Phone X has already gone out/);

      // A sales return puts the piece back; it must be with a customer to come back.
      expect(() => bill("credit_note", phone.id, 1_000, { [imei]: "222" }, { referenceVoucherId: sold.id })).toThrow(/IMEI 222 of Phone X is in stock, not with a customer/);
      bill("credit_note", phone.id, 1_000, { [imei]: "111" }, { referenceVoucherId: sold.id });
      expect(valueState(kit.db, BIZ, imei, "111", phone.id).state).toBe("in");
      // Sold again, then the sale is changed to another piece: the first is back in stock.
      const again = bill("sales", phone.id, 1_000, { [imei]: "111" });
      editPostedVoucher(kit.db, BIZ, again.id, { voucherDate: "2026-12-10", lines: [{ itemId: phone.id, qtyMilli: 1_000, rateTenK: 1_200_000, gstRateBps: 1800, customValues: { [imei]: "333" } }] });
      expect(valueState(kit.db, BIZ, imei, "111", phone.id).state).toBe("in");
      expect(valueState(kit.db, BIZ, imei, "333", phone.id).state).toBe("out");
      // Cancelling the sale frees its piece.
      cancelVoucherWithSettlements(kit.db, { businessId: BIZ, voucherId: again.id });
      expect(valueState(kit.db, BIZ, imei, "333", phone.id).state).toBe("in");
      // The pick list shows only numbers in stock, and the life of a number is on record.
      expect(listAvailable(kit.db, BIZ, phone.id, imei).map((r) => r.value)).toEqual(["111", "222", "333"]);
      expect(valueHistory(kit.db, BIZ, imei, "111", phone.id).map((h) => [h.movementType, h.qtyMilli])).toEqual([["purchase", 1000], ["sale", -1000], ["sales_return", 1000]]);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("numbers can be unique across all items, and a field can be limited to a group of items", () => {
    const kit = setupTempDb();
    try {
      const tag = field(kit, "Tag no", { job: "piece", uniqueAcrossItems: true, applies: { mode: "groups", groups: ["Jewellery"] } });
      const ring = makeGoods(kit.db, "Gold Ring", 300, 0);
      const chain = makeGoods(kit.db, "Gold Chain", 300, 0);
      const cover = makeGoods(kit.db, "Gift Box", 1800, 50_000);
      setItemTracking(kit.db, BIZ, ring.id, { group: "Jewellery" });
      setItemTracking(kit.db, BIZ, chain.id, { group: "jewellery" });
      const { bill } = shop(kit);
      bill("purchase", ring.id, 1_000, { [tag]: "T-1" });
      expect(() => bill("purchase", chain.id, 1_000, { [tag]: "t-1" })).toThrow(/Tag no t-1 is already in stock as Gold Ring/);
      // An item outside the group is sold by plain quantity on the same kind of bill.
      bill("sales", cover.id, 5_000, {});
      expect(bal(kit, cover.id)).toEqual({});
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: lot", () => {
  it("a lot holds its own quantity and expiry; a sale names it or the app picks first expiry first; more than it holds is refused", () => {
    const kit = setupTempDb();
    try {
      setPolicy(kit, "block");
      const heat = field(kit, "Heat no", { job: "lot", hasExpiry: true });
      const rod = makeGoods(kit.db, "Steel Rod", 1800, 0);
      const { bill } = shop(kit);
      bill("purchase", rod.id, 40_000, { [heat]: "H-2", [`${heat}_expiry`]: "2027-06-30" });
      bill("purchase", rod.id, 30_000, { [heat]: "h-1", [`${heat}_expiry`]: "2027-03-31" });
      bill("purchase", rod.id, 10_000, { [heat]: "H-0", [`${heat}_expiry`]: "2026-11-30" }, { allowExpiredBatch: true });
      expect(valueState(kit.db, BIZ, heat, "H-1", rod.id).words).toBe("Expires 03/2027, 30 left");
      expect(listAvailable(kit.db, BIZ, rod.id, heat).map((r) => [r.value, r.qtyMilli])).toEqual([["H-0", 10_000], ["h-1", 30_000], ["H-2", 40_000]]);

      expect(() => bill("sales", rod.id, 50_000, { [heat]: "H-2" })).toThrow(/Not enough of Steel Rod in Heat no H-2: 40 there, 50 on this bill.*blocked in Settings/);
      expect(() => bill("sales", rod.id, 1_000, { [heat]: "NOPE" })).toThrow(/Heat no NOPE of Steel Rod was never bought/);
      expect(() => bill("sales", rod.id, 1_000, { [heat]: "H-0" })).toThrow(ExpiredBatchError);
      expect(() => bill("purchase", rod.id, 1_000, { [heat]: "H-9", [`${heat}_expiry`]: "31/12/2028" })).toThrow(/expiry date "31\/12\/2028" is not a date/);

      // The app picks: first expiry first, skipping what has expired, across as many lots as it takes.
      setItemTracking(kit.db, BIZ, rod.id, { lotRule: "fefo" });
      const sale = bill("sales", rod.id, 35_000, {});
      expect(bal(kit, rod.id)).toEqual({ [`{"${heat}":"H-0"}`]: 10_000, [`{"${heat}":"H-2"}`]: 35_000 });
      // What was picked is kept with the line, so a rebuild names the same lots.
      rebuildTracked(kit.sqlite, BIZ);
      expect(bal(kit, rod.id)).toEqual({ [`{"${heat}":"H-0"}`]: 10_000, [`{"${heat}":"H-2"}`]: 35_000 });
      cancelVoucherWithSettlements(kit.db, { businessId: BIZ, voucherId: sale.id });
      expect(bal(kit, rod.id)).toEqual({ [`{"${heat}":"H-0"}`]: 10_000, [`{"${heat}":"H-1"}`]: 30_000, [`{"${heat}":"H-2"}`]: 40_000 });
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: kind, place and second measure", () => {
  it("stock is kept for each kind and place, a missing kind or a wrong place is refused, and a second measure travels with the stock", () => {
    const kit = setupTempDb();
    try {
      setPolicy(kit, "block");
      const size = field(kit, "Size", { job: "kind", options: ["S", "M", "L"] });
      const rack = field(kit, "Rack", { job: "place", options: ["Front", "Back"] });
      const weight = field(kit, "Weight", { job: "measure" }, "number");
      const shirt = makeGoods(kit.db, "Shirt", 500, 0);
      const { bill } = shop(kit);
      expect(() => bill("purchase", shirt.id, 10_000, { [weight]: 2 })).toThrow(/choose the Size of Shirt/);
      expect(() => bill("purchase", shirt.id, 10_000, { [size]: "XXL" })).toThrow(/"XXL" is not one of the Size choices of Shirt \(S, M, L\)/);
      expect(() => bill("purchase", shirt.id, 10_000, { [size]: "M", [rack]: "Roof" })).toThrow(/there is no Rack named "Roof"/);
      bill("purchase", shirt.id, 10_000, { [size]: "m", [weight]: 2.5 });
      bill("purchase", shirt.id, 4_000, { [size]: "L", [rack]: "Back", [weight]: 1.2 });
      const m = `{"${rack}":"Front","${size}":"M"}`;
      const l = `{"${rack}":"Back","${size}":"L"}`;
      expect(bal(kit, shirt.id)).toEqual({ [m]: 10_000, [`${m} ${weight}`]: 2_500, [l]: 4_000, [`${l} ${weight}`]: 1_200 });

      expect(() => bill("sales", shirt.id, 1_000, { [size]: "S" })).toThrow(/Not enough of Shirt in Size S in the Front Rack: 0 there, 1 on this bill/);
      expect(() => bill("sales", shirt.id, 5_000, { [size]: "L", [rack]: "Back" })).toThrow(/Not enough of Shirt in Size L in the Back Rack: 4 there, 5 on this bill/);
      // Typed weight goes out as typed; with none typed, the share that goes with the pieces.
      bill("sales", shirt.id, 4_000, { [size]: "M", [weight]: 1.1 });
      bill("sales", shirt.id, 3_000, { [size]: "M" });
      expect(bal(kit, shirt.id)[m]).toBe(3_000);
      expect(bal(kit, shirt.id)[`${m} ${weight}`]).toBe(700);
      const report = trackedStock(kit.db, BIZ, { itemId: shirt.id });
      expect(report.rows.map((r) => [r.values[size], r.values[rack], r.qtyMilli, r.measures[weight]])).toEqual([["L", "Back", 4_000, 1_200], ["M", "Front", 3_000, 700]]);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("a second measure can be worked out by a formula, and stock sorted later sits under 'not sorted' until then", () => {
    const kit = setupTempDb();
    try {
      const tile = makeGoods(kit.db, "Floor Tile", 1800, 20_000);
      const { bill } = shop(kit);
      bill("purchase", tile.id, 10_000, {});
      // The field is added after the stock is already there.
      const boxes = field(kit, "Boxes", { job: "measure", formula: "qty / 4" }, "number");
      expect(bal(kit, tile.id)).toEqual({ "{}": 30_000, [`{} ${boxes}`]: 7_500 });
      bill("purchase", tile.id, 8_000, {});
      expect(bal(kit, tile.id)[`{} ${boxes}`]).toBe(9_500);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: use once, and issue then use", () => {
  it("a document number is billed once, for service items too; a register number must be issued and free; cancelling frees it", () => {
    const kit = setupTempDb();
    try {
      const gr = field(kit, "GR no", { job: "once" });
      const job = field(kit, "Job card", { job: "issued" });
      const pcs = listUnits(kit.db, BIZ).find((u) => u.code === "PCS")!;
      const freight = createItem(kit.db, BIZ, itemInputSchema.parse({ name: "Freight", itemType: "service", baseUnitId: pcs.id, gstRateBps: 500, saleRateTenK: 10_000_000 }));
      const { bill, cust } = shop(kit);
      const first = bill("sales", freight.id, 1_000, { [gr]: "GR-501" });
      expect(valueState(kit.db, BIZ, gr, "gr-501").words).toBe(`Already billed on ${first.voucherNumber}`);
      let thrown: unknown;
      try { bill("sales", freight.id, 1_000, { [gr]: "gr-501" }); } catch (e) { thrown = e; }
      expect((thrown as Error).message).toMatch(new RegExp(`GR no gr-501 is already billed on ${first.voucherNumber.replace("/", "\\/")}. A GR no can be billed only once`));
      expect((thrown as { usedOnVoucherId?: string }).usedOnVoucherId).toBe(first.id);
      cancelVoucherWithSettlements(kit.db, { businessId: BIZ, voucherId: first.id });
      expect(valueState(kit.db, BIZ, gr, "GR-501").words).toBe("Free");
      const second = bill("sales", freight.id, 1_000, { [gr]: "GR-501" });
      // Changing the bill to another number frees the first.
      editPostedVoucher(kit.db, BIZ, second.id, { voucherDate: "2026-12-10", lines: [{ itemId: freight.id, qtyMilli: 1_000, rateTenK: 1_200_000, gstRateBps: 500, customValues: { [gr]: "GR-502" } }] });
      expect(valueState(kit.db, BIZ, gr, "GR-501").state).toBe("free");
      expect(valueState(kit.db, BIZ, gr, "GR-502").state).toBe("used");

      // Issue, then use.
      expect(() => bill("sales", freight.id, 1_000, { [job]: "JC-1" })).toThrow(/Job card JC-1 is not in the Job card register/);
      issueNumbers(kit.db, BIZ, job, "JC-1, JC-2, JC-3", { date: "2026-12-01", partyId: cust.id, note: "Bike service" });
      expect(() => issueNumbers(kit.db, BIZ, job, ["JC-2"], { date: "2026-12-02" })).toThrow(/Job card JC-2 is already in the register/);
      const used = bill("sales", freight.id, 1_000, { [job]: "jc-1" });
      expect(() => bill("sales", freight.id, 1_000, { [job]: "JC-1" })).toThrow(/Job card JC-1 is already billed on/);
      const waiting = listRegister(kit.db, BIZ, job, { status: "free", asOf: "2026-12-11" });
      expect(waiting.rows.map((r) => [r.value, r.ageDays, r.partyName]).sort()).toEqual([["JC-2", 10, "Asha Stores"], ["JC-3", 10, "Asha Stores"]]);
      cancelVoucherWithSettlements(kit.db, { businessId: BIZ, voucherId: used.id });
      expect(valueState(kit.db, BIZ, job, "JC-1").words).toBe("Free");
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: saved at the same instant", () => {
  it("of twenty bills for the same piece, and twenty for the same document number, exactly one of each is saved", async () => {
    const kit = setupTempDb();
    try {
      const imei = field(kit, "IMEI", { job: "piece" });
      const gr = field(kit, "GR no", { job: "once" });
      const phone = makeGoods(kit.db, "Phone Y", 1800, 0);
      const { bill } = shop(kit);
      bill("purchase", phone.id, 1_000, { [imei]: "LAST-1" });
      const race = async (values: Record<string, unknown>) =>
        (await Promise.allSettled(Array.from({ length: 20 }, () => Promise.resolve().then(() => bill("sales", phone.id, 1_000, values))))).filter((r) => r.status === "fulfilled").length;
      expect(await race({ [imei]: "LAST-1" })).toBe(1);
      bill("purchase", phone.id, 20_000, { [imei]: Array.from({ length: 20 }, (_, i) => `N-${i}`).join(",") });
      let n = 0;
      const ok = (await Promise.allSettled(Array.from({ length: 20 }, () => Promise.resolve().then(() => bill("sales", phone.id, 1_000, { [imei]: `N-${n++}`, [gr]: "GR-SAME" }))))).filter((r) => r.status === "fulfilled").length;
      expect(ok).toBe(1);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: batch, serial number and godown are ordinary tracked fields", () => {
  it("the three built-in columns are fields with the jobs lot, one piece and place, and keep their job", () => {
    const kit = setupTempDb();
    try {
      saveFeatureSwitches(kit.db, BIZ, { batches: true, godowns: true });
      kit.sqlite.prepare("SELECT 1").get();
      makeGoods(kit.db, "Any", 1800, 1_000);
      const jobs = listFieldJobs(kit.db, BIZ).filter((f) => f.builtin).map((f) => [f.fieldKey, f.job]);
      expect(jobs).toEqual([["batch_no", "lot"], ["serial_no", "piece"], ["godown", "place"]]);
      const serial = listFieldJobs(kit.db, BIZ).find((f) => f.fieldKey === "serial_no")!;
      expect(() => setFieldJob(kit.db, BIZ, serial.fieldId, { job: "kind", options: ["a"] })).toThrow(/built-in field and keeps its job/);
    } finally {
      kit.cleanup();
    }
  });

  it("books made before tracked fields are brought over: every balance equals what the old bills say, and the old bills are untouched", () => {
    const kit = setupTempDb();
    try {
      // Books as the version before this one leaves them: bills with batches, serial numbers and
      // godowns, a transfer, and none of the tracked tables filled.
      saveFeatureSwitches(kit.db, BIZ, { batches: true, godowns: true });
      setPolicy(kit, "allow");
      createGodown(kit.db, BIZ, "Shop");
      const sup = makeParty(kit.db, "Old Supplier", "supplier");
      const cust = makeParty(kit.db, "Old Customer", "customer");
      const syrup = makeGoods(kit.db, "Cough Syrup", 1200, 20_000);
      const phone = makeGoods(kit.db, "Old Phone", 1800, 0);
      const v = (type: "purchase" | "sales", itemId: string, qty: number, extras: Record<string, unknown>, date = "2026-11-10") =>
        createItemVoucher(kit.db, { businessId: BIZ, voucherType: type, voucherDate: date, partyId: type === "purchase" ? sup.id : cust.id, partyBillNo: type === "purchase" ? `O-${qty}-${String(extras.batchNo ?? extras.serialNo)}` : undefined, lines: [{ itemId, qtyMilli: qty, rateTenK: 500_000, gstRateBps: 1200, extras }] }).voucher;
      v("purchase", syrup.id, 100_000, { batchNo: "B1", expiryDate: "2027-12-31" });
      v("purchase", syrup.id, 50_000, { batchNo: "B2", expiryDate: "2027-06-30", godown: "Shop" });
      v("sales", syrup.id, 30_000, { batchNo: "b1" }, "2026-11-12");
      v("sales", syrup.id, 5_000, {}, "2026-11-13");
      v("purchase", phone.id, 2_000, { serialNo: "SN1, SN2" });
      v("sales", phone.id, 1_000, { serialNo: "SN1" }, "2026-11-14");
      createGodownTransfer(kit.db, BIZ, { transferDate: "2026-11-15", itemId: syrup.id, batchNo: "B1", fromGodown: "Main", toGodown: "Shop", qtyMilli: 20_000 });
      const before = { lines: kit.sqlite.prepare("SELECT id, json_remove(custom_values_json, '$.tracked') AS j FROM voucher_lines ORDER BY id").all(), buckets: [...getStockBuckets(kit.db, BIZ).reduce((m, b) => m.set(`${b.itemId}|${b.batchNo.toUpperCase()}|${b.godown}`, (m.get(`${b.itemId}|${b.batchNo.toUpperCase()}|${b.godown}`) ?? 0) + b.qtyMilli), new Map<string, number>())].map(([k, q]) => [...k.split("|"), q] as [string, string, string, number]).sort() };
      const afterNow = bal(kit, syrup.id);

      kit.sqlite.exec(`
        DELETE FROM tracked_movements; DELETE FROM tracked_balances; DELETE FROM tracked_key_values; DELETE FROM tracked_lots;
        DELETE FROM custom_field_definitions WHERE id LIKE 'cfd_builtin_%';
        DELETE FROM settings WHERE key IN ('tracked_fields_migrated', 'tracked_batches_seen');
        UPDATE stock_movements SET tracked_done = 0;
        UPDATE voucher_lines SET custom_values_json = json_remove(custom_values_json, '$.tracked') WHERE custom_values_json IS NOT NULL;`);
      migrateTracked(kit.sqlite);

      // Every balance is what the old bills say, by batch and godown.
      expect(bal(kit, syrup.id)).toEqual(afterNow);
      expect(bal(kit, syrup.id)).toEqual({ '{"batch_no":"B1","godown":"Main"}': 50_000, '{"batch_no":"B1","godown":"Shop"}': 20_000, '{"batch_no":"B2","godown":"Shop"}': 50_000, '{"godown":"Main"}': 15_000 });
      expect(bal(kit, phone.id)).toEqual({ '{"godown":"Main","serial_no":"SN2"}': 1_000 });
      const fromBalances = (kit.sqlite.prepare("SELECT item_id AS i, COALESCE(json_extract(key, '$.batch_no'), '') AS b, json_extract(key, '$.godown') AS g, SUM(qty_milli) AS q FROM tracked_balances WHERE measure = '' GROUP BY 1, 2, 3 HAVING q <> 0").all() as Array<{ i: string; b: string; g: string; q: number }>).map((r) => [r.i, r.b, r.g, r.q]).sort();
      expect(fromBalances).toEqual(before.buckets.filter((b) => b[3] !== 0));
      // The old bills are exactly as they were entered.
      expect(kit.sqlite.prepare("SELECT id, json_remove(custom_values_json, '$.tracked') AS j FROM voucher_lines ORDER BY id").all()).toEqual(before.lines);
      // Running it again changes nothing, and the rules are in force afterwards.
      migrateTracked(kit.sqlite);
      expect(bal(kit, syrup.id)).toEqual(afterNow);
      expect(() => v("sales", phone.id, 1_000, { serialNo: "SN1" }, "2026-11-20")).toThrow(/serial number SN1 of Old Phone has already gone out/);
      for (const r of trackedVersusStock(kit.sqlite, BIZ)) expect(r.trackedMilli, r.name).toBe(r.stockMilli);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: the random test", () => {
  it("500 mixed operations on items with every job keep every invariant, including tracked balances = stock", () => {
    for (const policy of ["block", "allow"] as const) {
      let fields: Record<string, string> = {};
      let tracked: { phone: string; shirt: string; rod: string } = { phone: "", shirt: "", rod: "" };
      const inStock: string[] = [];
      let serial = 0;
      const stats = { saved: 0, refused: 0 };
      const run = runMixedOperations({
        seed: policy === "block" ? 60606 : 70707,
        count: 500,
        extraShare: 0.5,
        setup: (ctx) => {
          ctx.sqlite.prepare("UPDATE businesses SET negative_stock_policy = ? WHERE id = ?").run(policy, BIZ);
          const kit = { db: ctx.db, sqlite: ctx.sqlite } as unknown as Kit;
          fields = {
            imei: field(kit, "IMEI", { job: "piece", applies: { mode: "groups", groups: ["Phones"] } }),
            colour: field(kit, "Colour", { job: "kind", options: ["Black", "Blue"], applies: { mode: "groups", groups: ["Phones", "Clothes"] } }),
            size: field(kit, "Size", { job: "kind", options: ["S", "M"], applies: { mode: "groups", groups: ["Clothes"] } }),
            heat: field(kit, "Heat no", { job: "lot", applies: { mode: "groups", groups: ["Steel"] } }),
            rack: field(kit, "Rack", { job: "place", options: ["Front", "Back"], applies: { mode: "groups", groups: ["Steel", "Clothes"] } }),
            weight: field(kit, "Weight", { job: "measure", formula: "qty * 2", applies: { mode: "groups", groups: ["Steel"] } }, "number"),
            gr: field(kit, "GR no", { job: "once" }),
          };
          tracked = { phone: makeGoods(ctx.db, "Gate Phone", 1800, 0).id, shirt: makeGoods(ctx.db, "Gate Shirt", 500, 0).id, rod: makeGoods(ctx.db, "Gate Rod", 1800, 0).id };
          setItemTracking(ctx.db, BIZ, tracked.phone, { group: "Phones" });
          setItemTracking(ctx.db, BIZ, tracked.shirt, { group: "Clothes" });
          setItemTracking(ctx.db, BIZ, tracked.rod, { group: "Steel", lotRule: "oldest" });
        },
        extraOp: (ctx, i, date) => {
          const { rnd, pick } = ctx;
          const r = rnd();
          const which = pick(["phone", "shirt", "rod"] as const);
          const itemId = tracked[which];
          const values = (out: boolean): { v: Record<string, unknown>; qty: number } => {
            if (which === "phone") {
              const n = 1 + Math.floor(rnd() * 2);
              const nums = out ? [...new Set(Array.from({ length: n }, () => (rnd() < 0.85 && inStock.length > 0 ? pick(inStock) : `GHOST-${i}`)))] : Array.from({ length: n }, () => `IM-${++serial}`);
              return { v: { [fields.imei!]: nums.join(","), [fields.colour!]: pick(["Black", "Blue"]) }, qty: nums.length * 1000 };
            }
            if (which === "shirt") return { v: { [fields.colour!]: pick(["Black", "Blue"]), [fields.size!]: rnd() < 0.9 ? pick(["S", "M"]) : "", [fields.rack!]: pick(["", "Back"]) }, qty: 1000 * (1 + Math.floor(rnd() * 4)) };
            return { v: { [fields.heat!]: out && rnd() < 0.5 ? "" : `H-${1 + Math.floor(rnd() * 4)}`, [fields.rack!]: pick(["Front", "Back"]) }, qty: 1000 * (1 + Math.floor(rnd() * 5)) };
          };
          try {
            if (r < 0.45) {
              const x = values(false);
              const v = createItemVoucher(ctx.db, { businessId: BIZ, voucherType: "purchase", voucherDate: date, partyId: pick(ctx.suppliers).id, partyBillNo: `T-${i}`, lines: [{ itemId, qtyMilli: x.qty, rateTenK: 600_000, gstRateBps: 1800, customValues: x.v }] }).voucher;
              if (which === "phone") inStock.push(...String(x.v[fields.imei!]).split(","));
              ctx.live.push({ id: v.id, type: "purchase", partyId: v.partyId! });
            } else if (r < 0.9) {
              const x = values(true);
              const v = createItemVoucher(ctx.db, { businessId: BIZ, voucherType: "sales", voucherDate: date, partyId: pick(ctx.customers).id, lines: [{ itemId, qtyMilli: x.qty, rateTenK: 1_200_000, gstRateBps: 1800, customValues: { ...x.v, ...(rnd() < 0.3 ? { [fields.gr!]: `GR-${Math.floor(rnd() * 40)}` } : {}) } }] }).voucher;
              if (which === "phone") for (const n of String(x.v[fields.imei!]).split(",")) inStock.splice(inStock.indexOf(n), 1);
              ctx.live.push({ id: v.id, type: "sales", partyId: v.partyId! });
            } else {
              recordStockAdjustment(ctx.db, BIZ, tracked.rod, { adjustmentDate: date, adjustmentType: rnd() < 0.6 ? "increase" : "decrease", qtyMilli: 1000, rateTenK: 600_000, reason: "count" }, { tracked: { [fields.heat!]: `H-${1 + Math.floor(rnd() * 4)}`, [fields.rack!]: "Front" }, confirmNegativeStock: true });
            }
            stats.saved++;
          } catch (e) {
            if (!(e instanceof Error) || !("statusCode" in e) || (e as { statusCode: number }).statusCode >= 500) throw e;
            stats.refused++;
          }
          return true;
        },
      });
      try {
        expect(stats.saved, `${policy}: saved`).toBeGreaterThan(80);
        expect(stats.refused, `${policy}: refused`).toBeGreaterThan(15);
        expect(run.stats.cancelled + run.stats.edited).toBeGreaterThan(10);
        assertAllInvariants(run.db, run.sqlite);
        // Every piece is in stock once or not at all, and under Block nothing named is below zero.
        const pieces = run.sqlite.prepare("SELECT COUNT(*) AS n FROM tracked_balances WHERE measure = '' AND json_extract(key, '$.' || ?) IS NOT NULL AND qty_milli NOT IN (0, 1000)").get(fields.imei) as { n: number };
        expect(pieces.n, `${policy}: pieces`).toBe(0);
        if (policy === "block") {
          const below = run.sqlite.prepare("SELECT COUNT(*) AS n FROM tracked_balances WHERE measure = '' AND qty_milli < 0 AND item_id IN (?, ?, ?)").get(tracked.phone, tracked.shirt, tracked.rod) as { n: number };
          expect(below.n, "block: nothing below zero").toBe(0);
        }
        // A rebuild from the bills gives the same balances.
        const snap = () => run.sqlite.prepare("SELECT item_id, key, measure, qty_milli FROM tracked_balances WHERE qty_milli <> 0 ORDER BY 1, 2, 3").all();
        const was = snap();
        rebuildTracked(run.sqlite, BIZ);
        expect(snap()).toEqual(was);
      } finally {
        run.cleanup();
      }
    }
  }, 240_000);
});

describe("Tracked fields: setting a field up", () => {
  it("a job needs what it needs, cannot be changed once posted bills use the field, and opening stock is entered with its values", () => {
    const kit = setupTempDb();
    try {
      const made = createCustomField(kit.db, BIZ, { level: "voucher_line", label: "Colour", fieldType: "select", options: [] });
      expect(() => setFieldJob(kit.db, BIZ, made.id, { job: "kind" })).toThrow(/List the values of this kind/);
      expect(() => setFieldJob(kit.db, BIZ, made.id, { job: "kind", options: ["Red", "red"] })).toThrow(/same value is in the list twice/);
      expect(() => setFieldJob(kit.db, BIZ, made.id, { job: "kind", options: ["Red", "Blue"], applies: { mode: "groups", groups: [] } })).toThrow(/Choose at least one item group/);
      setFieldJob(kit.db, BIZ, made.id, { job: "kind", options: ["Red", "Blue"] });
      const imei = field(kit, "IMEI", { job: "piece" });
      const phone = makeGoods(kit.db, "Setup Phone", 1800, 0);
      // Opening stock, one row for each number, as the stock screens send it.
      recordStockAdjustment(kit.db, BIZ, phone.id, { adjustmentDate: "2026-12-01", adjustmentType: "increase", qtyMilli: 2_000, rateTenK: 5_000_000, reason: "Opening stock" }, { tracked: { [imei]: "A1\nA2", [made.fieldKey]: "Red" } });
      expect(bal(kit, phone.id)).toEqual({ [`{"${made.fieldKey}":"Red","${imei}":"A1"}`]: 1000, [`{"${made.fieldKey}":"Red","${imei}":"A2"}`]: 1000 });
      expect(() => recordStockAdjustment(kit.db, BIZ, phone.id, { adjustmentDate: "2026-12-02", adjustmentType: "decrease", qtyMilli: 1_000, rateTenK: 5_000_000, reason: "Lost" }, { tracked: { [imei]: "ZZ", [made.fieldKey]: "Red" } })).toThrow(/IMEI ZZ of Setup Phone was never bought/);
      expect(() => recordStockAdjustment(kit.db, BIZ, phone.id, { adjustmentDate: "2026-12-02", adjustmentType: "increase", qtyMilli: 1_000, rateTenK: 5_000_000, reason: "Found" }, {})).toThrow(/enter the IMEI of this Setup Phone/);
      // Now used: what the fields do can no longer be changed.
      const jobs = listFieldJobs(kit.db, BIZ);
      expect(jobs.find((j) => j.fieldKey === imei)!.inUse).toBe(true);
      expect(() => setFieldJob(kit.db, BIZ, jobs.find((j) => j.fieldKey === imei)!.fieldId, { job: "lot" })).toThrow(/already been used on posted bills.*Make a new field instead/);
      // The same job may still be saved again (to change which items use it).
      setFieldJob(kit.db, BIZ, jobs.find((j) => j.fieldKey === imei)!.fieldId, { job: "piece", applies: { mode: "items", itemIds: [phone.id] } });
      expect(listFieldJobs(kit.db, BIZ).find((j) => j.fieldKey === imei)!.appliesItems).toEqual([{ id: phone.id, name: "Setup Phone" }]);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: seeing it", () => {
  it("search finds a number, a lot and a document number; the reports give stock by field, numbers with age, lots near expiry and what is not yet billed; many numbers print under the item", async () => {
    const { globalSearch } = await import("./settings.ts");
    const { buildTrackedReport } = await import("./tracked-fields.ts");
    const { formatLineCell } = await import("../customisation/meta.ts");
    const kit = setupTempDb();
    try {
      const imei = field(kit, "IMEI", { job: "piece", applies: { mode: "groups", groups: ["Phones"] } });
      const lot = field(kit, "Lot", { job: "lot", hasExpiry: true, applies: { mode: "groups", groups: ["Medicine"] } });
      const job = field(kit, "Job card", { job: "issued" });
      const phone = makeGoods(kit.db, "Report Phone", 1800, 0);
      const syrup = makeGoods(kit.db, "Report Syrup", 1200, 0);
      setItemTracking(kit.db, BIZ, phone.id, { group: "Phones" });
      setItemTracking(kit.db, BIZ, syrup.id, { group: "Medicine" });
      const { bill, cust } = shop(kit);
      const bought = bill("purchase", phone.id, 3_000, { [imei]: "356700001\n356700002\n356700003" });
      bill("purchase", syrup.id, 20_000, { [lot]: "LT-9", [`${lot}_expiry`]: "2027-01-15" });
      bill("sales", phone.id, 1_000, { [imei]: "356700001" });
      issueNumbers(kit.db, BIZ, job, "JC-77", { date: "2026-12-01", partyId: cust.id });

      const found = (q: string) => (globalSearch(kit.db, BIZ, q).tracked ?? []).map((t) => [t.name, t.subtitle]);
      expect(found("3567000")).toEqual([["356700001", "IMEI · Report Phone · not in stock"], ["356700002", "IMEI · Report Phone · in stock"], ["356700003", "IMEI · Report Phone · in stock"]]);
      expect(found("lt-9")).toEqual([["LT-9", "Lot · Report Syrup · 20 left"]]);
      expect(found("jc-7")).toEqual([["JC-77", "Job card · not yet billed"]]);
      expect(globalSearch(kit.db, BIZ, "3567000").tracked![1]!.href).toBe(`/items/${phone.id}?field=${imei}&value=356700002`);
      // Someone who may not see items is not shown stock numbers.
      expect(globalSearch(kit.db, BIZ, "3567000", { items: false }).tracked).toEqual([]);

      const rep = (view: Parameters<typeof buildTrackedReport>[2], p: Record<string, unknown> = {}) => buildTrackedReport(kit.db, BIZ, view, { asOf: "2026-12-20", ...p });
      expect(rep("numbers", { fieldKey: imei }).rows.map((r) => [r.value, r.item, r.age])).toEqual([["356700002", "Report Phone", 10], ["356700003", "Report Phone", 10]]);
      expect(rep("expiry", { days: 60 }).rows.map((r) => [r.lot, r.item, r.expiry, r.days, r.qty])).toEqual([["LT-9", "Report Syrup", "15/01/2027", 26, 20]]);
      expect(rep("expiry", { days: 10 }).rows).toEqual([]);
      expect(rep("register", { fieldKey: job }).rows.map((r) => [r.value, r.status, r.age, r.party])).toEqual([["JC-77", "Not yet billed", 19, "Asha Stores"]]);
      expect(rep("life", { fieldKey: imei, search: "356700001" }).rows.map((r) => [r.what, r.qty, r.party])).toEqual([["Bought", 1, "Tracked Supplier"], ["Sold", -1, "Asha Stores"]]);
      const stock = rep("stock");
      expect(stock.columns.map((c) => c.header)).toEqual(["Item", "IMEI", "Lot", "Quantity", "Value (₹)", "In stock since"]);
      expect(stock.rows.map((r) => [r.item, r[`v_${imei}`], r[`v_${lot}`], r.qty])).toEqual([["Report Phone", "356700002", "", 1], ["Report Phone", "356700003", "", 1], ["Report Syrup", "", "LT-9", 20]]);

      // Print: several numbers on a line are listed under the item, and the column says how many.
      const line = kit.sqlite.prepare("SELECT description, custom_values_json AS customValuesJson FROM voucher_lines WHERE voucher_id = ?").get(bought.id) as { description: string | null; customValuesJson: string };
      const display = { description: "Report Phone", hsnSac: null, qtyMilli: 3000, rateTenK: 0, discountPaise: 0, taxableValuePaise: 0, gstRateBps: 0, lineTotalPaise: 0, customValuesJson: line.customValuesJson };
      const snap = [{ key: imei, label: "IMEI", fieldType: "text", showInPrint: true }];
      expect(formatLineCell("item", display, snap)).toBe("Report Phone\nIMEI: 356700001, 356700002, 356700003");
      expect(formatLineCell(`cf:${imei}`, display, snap)).toBe("3 (listed under the item)");
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: ready-made packs", () => {
  it("each pack only switches on fields with jobs; after one press a mobile shop sells by IMEI and a transporter bills against the GR register", async () => {
    const { TRADE_PACKS, applyTradePack } = await import("./trade-packs.ts");
    const wanted: Record<string, Array<[string, string]>> = {
      mobiles: [["imei", "piece"], ["colour", "kind"]],
      pharma: [["rack", "place"]],
      garments: [["size", "kind"], ["colour", "kind"]],
      steel: [["heat_no", "lot"], ["weight", "measure"]],
      cloth: [["roll_no", "lot"], ["metres", "measure"]],
      jewellery: [["tag_no", "piece"], ["purity", "kind"], ["gross_weight", "measure"], ["net_weight", "measure"]],
      vehicles: [["chassis_no", "piece"], ["colour", "kind"]],
      autoparts: [["rack", "place"]],
      grain: [["lot_no", "lot"], ["bags", "measure"], ["weight", "measure"]],
      transport: [["gr_no", "issued"]],
      jobwork: [["job_card_no", "issued"]],
    };
    for (const [key, fields] of Object.entries(wanted)) {
      const kit = setupTempDb();
      try {
        expect(TRADE_PACKS.some((p) => p.key === key), key).toBe(true);
        applyTradePack(kit.db, BIZ, key, "2026-12-20");
        const jobs = listFieldJobs(kit.db, BIZ);
        for (const [fieldKey, job] of fields) expect(jobs.find((j) => j.fieldKey === fieldKey)?.job, `${key}: ${fieldKey}`).toBe(job);
        // Applying it again adds nothing and changes nothing.
        expect(applyTradePack(kit.db, BIZ, key, "2026-12-21").added).toBe(0);
        assertAllInvariants(kit.db, kit.sqlite);
      } finally {
        kit.cleanup();
      }
    }

    const kit = setupTempDb();
    try {
      applyTradePack(kit.db, BIZ, "mobiles", "2026-12-20");
      applyTradePack(kit.db, BIZ, "transport", "2026-12-20");
      const phone = makeGoods(kit.db, "Pack Phone", 1800, 0);
      const cover = makeGoods(kit.db, "Pack Cover", 1800, 10_000);
      setItemTracking(kit.db, BIZ, phone.id, { group: "Mobiles" });
      const { bill } = shop(kit);
      bill("purchase", phone.id, 2_000, { imei: "350000000000017\n350000000000025", colour: "Black" });
      expect(() => bill("sales", phone.id, 1_000, { imei: "350000000000017" })).toThrow(/choose the Colour of Pack Phone/);
      expect(() => bill("sales", phone.id, 1_000, { imei: "350000000000017", colour: "Blue" })).toThrow(/is in stock in Colour Black, not where this line says/);
      bill("sales", phone.id, 1_000, { imei: "350000000000017", colour: "Black" });
      // A cover is not in the Mobiles group: plain quantity, on the same kind of bill.
      bill("sales", cover.id, 2_000, {});
      // Transport: a GR must be in the register, and is billed once.
      expect(() => bill("sales", cover.id, 1_000, { gr_no: "GR-1" })).toThrow(/GR no\. GR-1 is not in the GR no\. register/);
      issueNumbers(kit.db, BIZ, "gr_no", "GR-1", { date: "2026-12-09" });
      bill("sales", cover.id, 1_000, { gr_no: "GR-1" });
      expect(() => bill("sales", cover.id, 1_000, { gr_no: "GR-1" })).toThrow(/GR no\. GR-1 is already billed on/);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  }, 240_000);
});

describe("Tracked fields: no ordinary bad input is a server error", () => {
  it("odd values in tracked boxes, registers and field set-up are refused in plain words or saved, never crashed on", () => {
    const kit = setupTempDb();
    try {
      const imei = field(kit, "IMEI", { job: "piece", applies: { mode: "groups", groups: ["P"] } });
      const lot = field(kit, "Lot", { job: "lot", hasExpiry: true, applies: { mode: "groups", groups: ["L"] } });
      const size = field(kit, "Size", { job: "kind", options: ["S", "M"], applies: { mode: "groups", groups: ["L"] } });
      const weight = field(kit, "Weight", { job: "measure", formula: "qty * (2", applies: { mode: "groups", groups: ["L"] } }, "number");
      const gr = field(kit, "GR", { job: "issued" });
      const phone = makeGoods(kit.db, "Odd Phone", 1800, 0);
      const cloth = makeGoods(kit.db, "Odd Cloth", 500, 0);
      setItemTracking(kit.db, BIZ, phone.id, { group: "P" });
      setItemTracking(kit.db, BIZ, cloth.id, { group: "L" });
      const { bill } = shop(kit);
      const odd: unknown[] = ["", " ", "\n\n,,;", "a".repeat(5000), "💎💎", "' OR 1=1 --", '{"x":1}', "\u0000", 0, -1, 1.5, 1e21, true, null, ["a", "b"], { a: 1 }, "A,A,A", Array.from({ length: 3000 }, (_, i) => `N${i}`).join(",")];
      let tries = 0;
      const attempt = (fn: () => unknown) => {
        tries += 1;
        try {
          fn();
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode;
          const message = (e as Error).message ?? "";
          expect(typeof status === "number" && status < 500, `server error: ${(e as Error).name}: ${message.slice(0, 160)}`).toBe(true);
          expect(message, message).not.toMatch(/SQLITE|constraint|undefined|NaN|\[object|tracked_|_milli|qtyMilli/);
        }
      };
      for (const v of odd) {
        for (const type of ["purchase", "sales", "credit_note", "debit_note"] as const) {
          attempt(() => bill(type, phone.id, 1_000, { [imei]: v }));
          attempt(() => bill(type, cloth.id, 2_000, { [lot]: v, [size]: "M", [weight]: v, [`${lot}_expiry`]: v }));
          attempt(() => bill(type, cloth.id, 2_000, { [lot]: "L1", [size]: v }));
          attempt(() => bill(type, phone.id, 1_000, { [gr]: v }));
        }
        attempt(() => recordStockAdjustment(kit.db, BIZ, phone.id, { adjustmentDate: "2026-12-10", adjustmentType: "increase", qtyMilli: 1_000, rateTenK: 100_000, reason: "x" }, { tracked: { [imei]: v, nonsense: v } as Record<string, unknown> }));
        attempt(() => recordStockAdjustment(kit.db, BIZ, cloth.id, { adjustmentDate: "2026-12-10", adjustmentType: "decrease", qtyMilli: 1_000, rateTenK: 100_000, reason: "x" }, { tracked: { [lot]: v, [size]: v } as Record<string, unknown>, confirmNegativeStock: true }));
        attempt(() => issueNumbers(kit.db, BIZ, gr, v as string, { date: "2026-12-10" }));
        attempt(() => issueNumbers(kit.db, BIZ, "no_such_field", "X", { date: "2026-12-10" }));
        attempt(() => setItemTracking(kit.db, BIZ, phone.id, { lotRule: v as "ask" }));
        attempt(() => setFieldJob(kit.db, BIZ, "no_such_field", { job: "lot" }));
        attempt(() => setFieldJob(kit.db, BIZ, listFieldJobs(kit.db, BIZ).find((j) => j.fieldKey === size)!.fieldId, { job: v as "kind", options: [v as string] }));
        attempt(() => valueState(kit.db, BIZ, imei, v as string, phone.id));
        attempt(() => listAvailable(kit.db, BIZ, phone.id, imei, { search: v as string }));
      }
      expect(tries).toBeGreaterThan(400);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  }, 240_000);
});

describe("Tracked fields: a service has no stock to sort", () => {
  it("a service item is offered document numbers only, never a lot, a place, a kind or a number of its own", async () => {
    const kit = setupTempDb();
    try {
      const { trackedFieldsOfItem } = await import("./tracked-fields.ts");
      const { createItem } = await import("./items.ts");
      const { itemInputSchema } = await import("../accounting/validators.ts");
      field(kit, "Rack", { job: "place", options: ["A", "B"] });
      field(kit, "Lot", { job: "lot" });
      field(kit, "GR", { job: "once" });
      const unit = kit.sqlite.prepare("SELECT id FROM units WHERE code = 'PCS'").get() as { id: string };
      const service = createItem(kit.db, BIZ, itemInputSchema.parse({ name: "Freight", itemType: "service", baseUnitId: unit.id, gstRateBps: 500 }));
      const goods = makeGoods(kit.db, "Box", 1800, 0);
      expect(trackedFieldsOfItem(kit.db, BIZ, service.id).map((f) => f.job)).toEqual(["once"]);
      expect(trackedFieldsOfItem(kit.db, BIZ, goods.id).map((f) => f.job).sort()).toEqual(["lot", "once", "place"]);
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: what a saved bill shows", () => {
  it("one IMEI, a colour and a document number are shown under the item on the bill and its print, because they are no longer columns", async () => {
    const kit = setupTempDb();
    try {
      const { formatLineCell } = await import("../customisation/meta.ts");
      const { resolveVoucherCustomisation } = await import("./customisation.ts");
      const imei = field(kit, "IMEI", { job: "piece" });
      const colour = field(kit, "Colour", { job: "kind", options: ["Black", "Blue"] });
      const note = field(kit, "Remarks", { job: "info" });
      const values = { [imei]: "350000000000017", [colour]: "Black", [note]: "Box opened" };
      // What the save remembers about the bill's fields, as every save route asks for it.
      const remembered = resolveVoucherCustomisation(kit.db, BIZ, "sales", { lineCustomValues: [values] });
      const fields = remembered.lineFields ?? [];
      expect(fields.find((f) => f.key === imei)?.under).toBe(true);
      expect(fields.find((f) => f.key === colour)?.under).toBe(true);
      expect(fields.find((f) => f.key === note)?.under).toBeUndefined();
      const line = { description: "Shown Phone", customValuesJson: JSON.stringify({ fields: values, extras: {} }), qtyMilli: 1000, rateTenK: 1_200_000 };
      const cell = formatLineCell("item", line as never, fields);
      expect(cell).toContain("Shown Phone");
      expect(cell).toContain("IMEI: 350000000000017");
      expect(cell).toContain("Colour: Black");
      // An information field keeps its own column and is not repeated under the item.
      expect(cell).not.toContain("Box opened");
      // A bill saved before this (nothing remembered about "under") prints as it did.
      expect(formatLineCell("item", line as never, fields.map(({ under: _u, ...f }) => f))).toBe("Shown Phone");
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: a sale that names no lot", () => {
  it("is told to choose the lot when the item's stock is kept by lot, and a place is named without repeating its label", () => {
    const kit = setupTempDb();
    try {
      const lot = field(kit, "Lot", { job: "lot" });
      const rack = field(kit, "Rack", { job: "place", options: ["Rack A", "Rack B"] });
      const item = makeGoods(kit.db, "Syrup", 1200, 0);
      const { bill } = shop(kit);
      bill("purchase", item.id, 10_000, { [lot]: "L1", [rack]: "Rack A" });
      expect(() => bill("sales", item.id, 3_000, { [rack]: "Rack A" })).toThrow(/Not enough of Syrup in Rack A: 0 there, 3 on this bill\. Stock of Syrup is kept by Lot: choose the Lot on the line\./);
      expect(() => bill("sales", item.id, 30_000, { [lot]: "L1", [rack]: "Rack A" })).toThrow(/Not enough of Syrup in Lot L1 in Rack A: 10 there, 30 on this bill\. Confirm/);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });
});

describe("Tracked fields: Excel", () => {
  it("a report whose title holds a slash or a colon (\"IMEI / Serial no. in stock\") still downloads", async () => {
    const { buildExcelBuffer } = await import("./reports.ts");
    const buf = await buildExcelBuffer("IMEI / Serial no.: in stock [all] * ? \\ and a very long name beyond the limit", [{ header: "A", key: "a", width: 10 }], [{ a: 1 }]);
    expect(buf.byteLength).toBeGreaterThan(1000);
  });
});

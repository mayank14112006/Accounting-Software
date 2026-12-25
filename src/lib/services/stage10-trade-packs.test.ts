import { describe, expect, it } from "vitest";
import { parseVoucherMeta } from "../customisation/meta.ts";
import { createCustomField, getEntryColumns, getFeatureSwitches, getVoucherBehaviour, listCustomFields, saveEntryColumns, saveFeatureSwitches, saveVoucherBehaviour } from "./customisation.ts";
import { createItem, listUnits } from "./items.ts";
import { listPrintTemplates } from "./print-templates.ts";
import { globalSearch } from "./settings.ts";
import { listBatchesForSale } from "./stock-depth.ts";
import { TRADE_PACKS, applyTradePack, listTradePacks } from "./trade-packs.ts";
import { createVoucherSchema, postVoucherBody } from "./voucher-api.ts";
import { getVoucherDetail } from "./vouchers.ts";
import { BIZ, assertAllInvariants, makeGoods, makeParty, runMixedOperations, setupTempDb, type TestDb } from "./test-kit.ts";

const TODAY = "2026-12-22";
const visible = (db: TestDb, type: "sales" | "purchase") => getEntryColumns(db, BIZ, type).filter((c) => c.visible).map((c) => c.key);
const fieldKeys = (db: TestDb, level: "party" | "item" | "voucher_header" | "voucher_line") => listCustomFields(db, BIZ, { level }).map((f) => f.fieldKey).sort();
const post = (db: TestDb, body: Record<string, unknown>) => (postVoucherBody(db, BIZ, createVoucherSchema.parse(body)).json.voucher as { id: string; voucherNumber: string; grandTotalPaise: number });

describe("Stage 10 trade packs", () => {
  it("nothing is applied until the user asks, and each pack says what it will set up", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      // A new business is untouched: the clean 5-column bill, no own fields, the default switches.
      expect(visible(db, "sales")).toEqual(["item", "qty", "rate", "gst_pct", "line_total"]);
      expect(listCustomFields(db, BIZ, { includeInactive: true })).toEqual([]);
      const before = getFeatureSwitches(db, BIZ);
      const packs = listTradePacks(db, BIZ);
      // The first four packs, then the tracked-field packs added later.
      expect(packs.map((p) => p.key)).toEqual(["pharma", "fmcg", "dimensions", "services", "mobiles", "garments", "steel", "cloth", "jewellery", "vehicles", "autoparts", "grain", "transport", "jobwork"]);
      for (const p of packs) {
        expect(p.appliedOn).toBeNull();
        // The smallest packs (cloth, auto parts) set up a feature, two fields and a print layout.
        expect(p.steps.filter((s) => s.state === "new").length).toBeGreaterThan(2);
        expect(p.nextSteps.length).toBeGreaterThan(1);
        // No developer wording reaches the screen.
        for (const s of p.steps) expect(s.label).not.toMatch(/cf:|_|voucher_|sqlite|json/i);
      }
      // Looking at the packs changed nothing.
      expect(getFeatureSwitches(db, BIZ)).toEqual(before);
      expect(listCustomFields(db, BIZ, { includeInactive: true })).toEqual([]);
      expect(visible(db, "sales")).toEqual(["item", "qty", "rate", "gst_pct", "line_total"]);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM journal_lines").get() as { n: number }).n).toBe(0);
      expect(() => applyTradePack(db, BIZ, "made_up", TODAY)).toThrow(/does not exist/);
    } finally {
      cleanup();
    }
  });

  it("medical store pack: batches with expiry, drug schedule, strip and tablet units", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const result = applyTradePack(db, BIZ, "pharma", TODAY);
      expect(result.added).toBeGreaterThan(10);
      const f = getFeatureSwitches(db, BIZ);
      expect(f.batches).toBe(true);
      expect(f.counterBilling).toBe(true);
      expect(fieldKeys(db, "item")).toEqual(["drug_schedule", "manufacturer", "pack_size", "salt"]);
      expect(listCustomFields(db, BIZ, { level: "item" }).find((x) => x.fieldKey === "drug_schedule")!.options).toEqual(["None", "Schedule G", "Schedule H", "Schedule H1", "Schedule X"]);
      expect(fieldKeys(db, "party")).toEqual(["drug_licence_no"]);
      expect(fieldKeys(db, "voucher_header")).toEqual(["doctor_name", "patient_name"]);
      expect(listUnits(db, BIZ).map((u) => u.code)).toEqual(expect.arrayContaining(["STRIP", "TAB", "CAP", "BTL", "VIAL"]));
      expect(visible(db, "sales")).toEqual(["item", "batch", "expiry", "mrp", "qty", "rate", "discount_pct", "gst_pct", "line_total"]);
      expect(visible(db, "purchase")).toEqual(["item", "batch", "mfg", "expiry", "mrp", "qty", "free_qty", "rate", "discount_pct", "gst_pct", "line_total"]);
      expect(listPrintTemplates(db, BIZ, "sales").map((t) => t.name)).toContain("Medical bill");
      // The print layout is added but not made the default.
      expect(listPrintTemplates(db, BIZ, "sales").find((t) => t.name === "Medical bill")!.isDefault).toBe(false);

      // Used: a medicine by the strip with its schedule, bought in two batches, sold from the one that expires first.
      const strip = listUnits(db, BIZ).find((u) => u.code === "STRIP")!;
      const med = createItem(db, BIZ, {
        sku: null, name: "Paracetamol 500", itemType: "goods", taxability: "taxable", gstRateBps: 1200, cessRateBps: 0, baseUnitId: strip.id,
        saleRateTenK: 300_000, purchaseRateTenK: 200_000, isTaxInclusiveSale: false, isTaxInclusivePurchase: false, openingQtyMilli: 0, openingRateTenK: 0, lowStockMilli: 0, isActive: true,
        customValues: { drug_schedule: "Schedule H", salt: "Paracetamol", manufacturer: "Acme Pharma", pack_size: "10 tablets" },
      });
      const sup = makeParty(db, "Medi Supplier", "supplier");
      const cust = makeParty(db, "Walk-in Patient", "customer");
      post(db, { voucherType: "purchase", voucherDate: "2026-12-01", partyId: sup.id, partyBillNo: "MS-1", lines: [{ itemId: med.id, qtyMilli: 50_000, rateTenK: 200_000, gstRateBps: 1200, extras: { batchNo: "LATE", expiryDate: "2028-06-30", mfgDate: "2026-06-01" } }] });
      post(db, { voucherType: "purchase", voucherDate: "2026-12-02", partyId: sup.id, partyBillNo: "MS-2", lines: [{ itemId: med.id, qtyMilli: 30_000, rateTenK: 200_000, gstRateBps: 1200, extras: { batchNo: "SOON", expiryDate: "2027-03-31" } }] });
      expect(listBatchesForSale(db, BIZ, med.id, "2026-12-10").map((b) => b.batchNo)).toEqual(["SOON", "LATE"]);
      const bill = post(db, {
        voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, customValues: { doctor_name: "Dr Rao", patient_name: "S Kumar" },
        lines: [{ itemId: med.id, qtyMilli: 2_000, rateTenK: 300_000, gstRateBps: 1200, extras: { batchNo: "SOON" } }],
      });
      // 2 strips x ₹30 + 12% = ₹67.20, rounded to ₹67.
      expect(bill.grandTotalPaise).toBe(6_700);
      const meta = parseVoucherMeta(getVoucherDetail(db, BIZ, bill.id).voucher.metadataJson);
      expect(meta.customValues).toEqual({ doctor_name: "Dr Rao", patient_name: "S Kumar" });
      expect(meta.columns!.map((c) => c.key)).toEqual(["item", "batch", "expiry", "mrp", "qty", "rate", "discount_pct", "gst_pct", "line_total"]);
      // The bill is found by the doctor's name.
      expect(globalSearch(db, BIZ, "dr rao").vouchers.map((v) => v.id)).toEqual([bill.id]);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("FMCG pack: salesman, route and area, free quantity, godowns for vans", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      applyTradePack(db, BIZ, "fmcg", TODAY);
      const f = getFeatureSwitches(db, BIZ);
      expect(f.orders && f.godowns && f.discounts).toBe(true);
      expect(fieldKeys(db, "party")).toEqual(["area", "beat_day", "route", "salesman"]);
      expect(fieldKeys(db, "voucher_header")).toEqual(["route", "salesman", "van_no"]);
      expect(visible(db, "sales")).toEqual(["item", "godown", "mrp", "qty", "free_qty", "rate", "discount_pct", "gst_pct", "line_total"]);
      expect(listUnits(db, BIZ).map((u) => u.code)).toEqual(expect.arrayContaining(["CASE", "CTN", "DOZ"]));
      expect(listPrintTemplates(db, BIZ, "sales").map((t) => t.name)).toContain("Distributor bill");

      const shop = makeParty(db, "Corner Shop", "customer");
      const soap = makeGoods(db, "Soap Bar");
      const bill = post(db, {
        voucherType: "sales", voucherDate: "2026-12-10", partyId: shop.id, customValues: { salesman: "Ravi", route: "North Ring", van_no: "DL1LX4321" },
        lines: [{ itemId: soap.id, qtyMilli: 12_000, rateTenK: 250_000, gstRateBps: 1800 }],
      });
      // 12 x ₹25 + 18% = ₹354.
      expect(bill.grandTotalPaise).toBe(35_400);
      expect(globalSearch(db, BIZ, "north ring").vouchers.map((v) => v.id)).toEqual([bill.id]);
      expect(globalSearch(db, BIZ, "DL1LX4321").vouchers.map((v) => v.id)).toEqual([bill.id]);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("garments, tiles, timber and steel pack: size and colour, quantity worked out from pieces, length and width", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      applyTradePack(db, BIZ, "dimensions", TODAY);
      expect(fieldKeys(db, "voucher_line")).toEqual(["colour", "length", "pieces", "size", "width"]);
      expect(getVoucherBehaviour(db, BIZ, "sales").qtyFormula).toBe("pieces * length * width");
      expect(getVoucherBehaviour(db, BIZ, "purchase").qtyFormula).toBe("pieces * length * width");
      expect(visible(db, "sales")).toEqual(["item", "cf:size", "cf:colour", "cf:pieces", "cf:length", "cf:width", "qty", "rate", "gst_pct", "line_total"]);
      expect(listUnits(db, BIZ).map((u) => u.code)).toEqual(expect.arrayContaining(["SQFT", "SQM", "CFT", "RFT"]));

      const cust = makeParty(db, "Tile Buyer", "customer");
      const tile = makeGoods(db, "Floor Tile 2x2");
      const shirt = makeGoods(db, "Cotton Shirt");
      // Tiles: 12 pieces x 2.5 x 2 = 60 at ₹45 = ₹2,700 + 18% = ₹3,186. The typed quantity of 1 is replaced.
      const tiles = post(db, { voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, lines: [{ itemId: tile.id, qtyMilli: 1_000, rateTenK: 450_000, gstRateBps: 1800, customValues: { pieces: 12, length: 2.5, width: 2 } }] });
      const tileLine = getVoucherDetail(db, BIZ, tiles.id).lines[0]!;
      expect(tileLine.qtyMilli).toBe(60_000);
      expect(tiles.grandTotalPaise).toBe(318_600);
      // Garments: size and colour with 6 pieces; length and width stay at 1, so the quantity is 6.
      const shirts = post(db, { voucherType: "sales", voucherDate: "2026-12-11", partyId: cust.id, lines: [{ itemId: shirt.id, qtyMilli: 1_000, rateTenK: 5_000_000, gstRateBps: 500, customValues: { size: "L", colour: "Blue", pieces: 6, length: 1, width: 1 } }] });
      expect(getVoucherDetail(db, BIZ, shirts.id).lines[0]!.qtyMilli).toBe(6_000);
      // 6 x ₹500 + 5% = ₹3,150.
      expect(shirts.grandTotalPaise).toBe(315_000);
      // The formula travels with the bill, so the bill never changes if the set-up does.
      expect(parseVoucherMeta(getVoucherDetail(db, BIZ, tiles.id).voucher.metadataJson).qtyFormula).toBe("pieces * length * width");
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("services pack: no stock, hours and people on each line, recurring invoices switched on", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      applyTradePack(db, BIZ, "services", TODAY);
      const f = getFeatureSwitches(db, BIZ);
      expect(f.stock).toBe(false);
      expect(f.batches).toBe(false);
      expect(f.gettingPaid).toBe(true);
      expect(fieldKeys(db, "voucher_line")).toEqual(["hours", "people", "work_date"]);
      expect(fieldKeys(db, "voucher_header")).toEqual(["po_number", "project"]);
      expect(getVoucherBehaviour(db, BIZ, "sales").qtyFormula).toBe("hours * people");
      // Purchases are left as they were.
      expect(getVoucherBehaviour(db, BIZ, "purchase").qtyFormula).toBeNull();
      expect(visible(db, "purchase")).toEqual(["item", "qty", "rate", "gst_pct", "line_total"]);
      expect(visible(db, "sales")).toEqual(["item", "description", "cf:work_date", "cf:hours", "cf:people", "qty", "rate", "gst_pct", "line_total"]);

      // The hour unit every business starts with is reused, not doubled.
      expect(listUnits(db, BIZ).filter((u) => /^HRS?$/.test(u.code)).map((u) => u.code)).toEqual(["HR"]);
      expect(listUnits(db, BIZ).map((u) => u.code)).toEqual(expect.arrayContaining(["DAY", "JOB"]));
      const hrs = listUnits(db, BIZ).find((u) => u.code === "HR")!;
      const consulting = createItem(db, BIZ, {
        sku: null, name: "Consulting", itemType: "service", taxability: "taxable", gstRateBps: 1800, cessRateBps: 0, baseUnitId: hrs.id,
        saleRateTenK: 15_000_000, purchaseRateTenK: 0, isTaxInclusiveSale: false, isTaxInclusivePurchase: false, openingQtyMilli: 0, openingRateTenK: 0, lowStockMilli: 0, isActive: true,
      });
      const client = makeParty(db, "Client Co", "customer");
      // 3.5 hours x 2 people = 7 hours at ₹1,500 = ₹10,500 + 18% = ₹12,390.
      const inv = post(db, {
        voucherType: "sales", voucherDate: "2026-12-10", partyId: client.id, customValues: { project: "Website", po_number: "PO-77" },
        lines: [{ itemId: consulting.id, description: "Design review", qtyMilli: 1_000, rateTenK: 15_000_000, gstRateBps: 1800, customValues: { work_date: "2026-12-09", hours: 3.5, people: 2 } }],
      });
      expect(getVoucherDetail(db, BIZ, inv.id).lines[0]!.qtyMilli).toBe(7_000);
      expect(inv.grandTotalPaise).toBe(1_239_000);
      // A service moves no stock.
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM stock_movements").get() as { n: number }).n).toBe(0);
      expect(globalSearch(db, BIZ, "PO-77").vouchers.map((v) => v.id)).toEqual([inv.id]);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("applying again changes nothing, and a pack never removes or overwrites the user's own set-up", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      // The user's own set-up first: a bill entered on the plain layout, a field with the pack's name, and a formula.
      const cust = makeParty(db, "Old Customer", "customer");
      const item = makeGoods(db, "Old Item");
      const old = post(db, { voucherType: "sales", voucherDate: "2026-12-01", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 3_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      const oldBefore = getVoucherDetail(db, BIZ, old.id);
      createCustomField(db, BIZ, { level: "voucher_line", fieldKey: "pieces", label: "Pcs (my own)", fieldType: "number", voucherTypes: ["sales"] });
      createCustomField(db, BIZ, { level: "voucher_line", fieldKey: "weight", label: "Weight", fieldType: "number", voucherTypes: ["sales"] });
      saveVoucherBehaviour(db, BIZ, "sales", { qtyFormula: "pieces * weight" });
      const cols = getEntryColumns(db, BIZ, "sales");
      saveEntryColumns(db, BIZ, "sales", cols.map((c) => ({ ...c, visible: c.visible || c.key === "cf:weight" || c.key === "hsn_sac" })));

      const preview = listTradePacks(db, BIZ).find((p) => p.key === "dimensions")!;
      expect(preview.steps.find((s) => /Pieces/.test(s.label))!.state).toBe("there");
      expect(preview.steps.find((s) => /Calculated quantity on sales/.test(s.label))).toMatchObject({ state: "kept" });
      // The user's own "pieces" is used on sales bills only, so the pack leaves the purchase quantity alone and says so.
      const purchaseStep = preview.steps.find((s) => /Calculated quantity on purchase/.test(s.label))!;
      expect(purchaseStep.state).toBe("kept");
      expect(purchaseStep.label).toMatch(/not set: one of your own fields with the same name is not used on these bills/);

      const first = applyTradePack(db, BIZ, "dimensions", TODAY);
      expect(first.added).toBeGreaterThan(0);
      // The user's field keeps its own label, and the user's formula is kept.
      expect(listCustomFields(db, BIZ, { level: "voucher_line" }).find((x) => x.fieldKey === "pieces")!.label).toBe("Pcs (my own)");
      expect(getVoucherBehaviour(db, BIZ, "sales").qtyFormula).toBe("pieces * weight");
      expect(getVoucherBehaviour(db, BIZ, "purchase").qtyFormula).toBeNull();
      // The user's extra columns are still shown, after the pack's.
      const shown = visible(db, "sales");
      expect(shown.slice(0, 10)).toEqual(["item", "cf:size", "cf:colour", "cf:pieces", "cf:length", "cf:width", "qty", "rate", "gst_pct", "line_total"]);
      expect(shown).toEqual(expect.arrayContaining(["cf:weight", "hsn_sac"]));
      expect(shown.length).toBeLessThanOrEqual(15);
      // The bill entered before opens exactly as it was entered.
      const oldAfter = getVoucherDetail(db, BIZ, old.id);
      expect(oldAfter.voucher.metadataJson).toBe(oldBefore.voucher.metadataJson);
      expect(oldAfter.lines).toEqual(oldBefore.lines);
      expect(parseVoucherMeta(oldAfter.voucher.metadataJson).columns!.map((c) => c.key)).toEqual(["item", "qty", "rate", "gst_pct", "line_total"]);

      // Applying again: nothing new, nothing doubled.
      const counts = () => ({
        fields: listCustomFields(db, BIZ, { includeInactive: true }).length,
        units: listUnits(db, BIZ).length,
        templates: listPrintTemplates(db, BIZ, "sales").length,
        columns: visible(db, "sales").join(","),
      });
      const snapshot = counts();
      const second = applyTradePack(db, BIZ, "dimensions", "2026-12-23");
      expect(second.added).toBe(0);
      expect(counts()).toEqual(snapshot);
      expect(listTradePacks(db, BIZ).find((p) => p.key === "dimensions")!.appliedOn).toBe("2026-12-23");
      expect(listTradePacks(db, BIZ).find((p) => p.key === "dimensions")!.steps.every((s) => s.state !== "new")).toBe(true);

      // Two packs can be combined; the second adds only what is missing.
      const pharma = applyTradePack(db, BIZ, "pharma", TODAY);
      expect(pharma.added).toBeGreaterThan(5);
      expect(visible(db, "sales").length).toBeLessThanOrEqual(15);
      expect(visible(db, "sales").slice(0, 3)).toEqual(["item", "batch", "expiry"]);
      expect(visible(db, "sales")).toEqual(expect.arrayContaining(["item", "qty", "rate"]));
      // The edit log says what was done.
      const log = sqlite.prepare("SELECT reason FROM audit_logs WHERE entity_type = 'trade_pack' ORDER BY created_at").all() as Array<{ reason: string }>;
      expect(log).toHaveLength(3);
      expect(log[0]!.reason).toMatch(/^Trade pack applied: Garments, tiles, timber and steel \(\d+ things set up\)$/);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("every pack only uses columns, field types and switches that exist", () => {
    const { db, cleanup } = setupTempDb();
    try {
      for (const pack of TRADE_PACKS) {
        for (const cols of Object.values(pack.columns)) {
          expect(cols).toEqual(expect.arrayContaining(["item", "qty", "rate"]));
          expect(cols!.length).toBeGreaterThanOrEqual(3);
          expect(cols!.length).toBeLessThanOrEqual(15);
          expect(new Set(cols).size).toBe(cols!.length);
        }
        applyTradePack(db, BIZ, pack.key, TODAY);
      }
      // After all four, every column a pack asked for exists as a real column.
      for (const type of ["sales", "purchase"] as const) {
        const known = new Set(getEntryColumns(db, BIZ, type).map((c) => c.key));
        for (const pack of TRADE_PACKS) for (const k of pack.columns[type] ?? []) if (!k.startsWith("cf:") || k !== "") expect(known.has(k) || ["batch", "mfg", "expiry", "godown"].includes(k), `${pack.key}: ${k}`).toBe(true);
      }
    } finally {
      cleanup();
    }
  });
});

describe("Stage 10 gate", () => {
  it("the five invariants hold through 500+ mixed operations with packs applied part-way and pack bills entered", () => {
    const applied: string[] = [];
    let packBills = 0;
    const run = runMixedOperations({
      seed: 101010,
      count: 650,
      extraShare: 0.25,
      extraOp: (ctx, i, date) => {
        const { db, rnd, pick } = ctx;
        // The packs are applied one after another while the business is already trading.
        const due = i > 60 && applied.length === 0 ? "dimensions" : i > 200 && applied.length === 1 ? "fmcg" : i > 340 && applied.length === 2 ? "pharma" : null;
        if (due) {
          applyTradePack(db, BIZ, due, date);
          applied.push(due);
          return true;
        }
        if (applied.length === 0) return false;
        const lineValues = { size: pick(["S", "M", "L"]), colour: pick(["Red", "Blue"]), pieces: 1 + Math.floor(rnd() * 4), length: pick([1, 1.5, 2]), width: pick([1, 2]) };
        const body: Record<string, unknown> = {
          voucherType: "sales",
          voucherDate: date,
          partyId: pick(ctx.customers).id,
          customValues: applied.includes("fmcg") ? { salesman: pick(["Ravi", "Meena"]), route: pick(["North", "South"]) } : {},
          lines: [{ itemId: pick(ctx.goods).id, qtyMilli: 1_000, rateTenK: 900_000, gstRateBps: 1800, customValues: lineValues }],
        };
        try {
          const v = post(db, body);
          // The quantity on the bill is pieces x length x width, whatever was typed.
          const line = getVoucherDetail(db, BIZ, v.id).lines[0]!;
          expect(line.qtyMilli).toBe(Math.round(lineValues.pieces * lineValues.length * lineValues.width * 1000));
        } catch (err) {
          if (err instanceof Error && /expect|toBe/.test(err.message)) throw err;
          return false;
        }
        packBills += 1;
        return true;
      },
    });
    try {
      const { db, sqlite } = run;
      expect(run.stats.created + run.stats.edited + run.stats.cancelled + run.stats.bankRows + run.stats.extra).toBeGreaterThanOrEqual(500);
      expect(run.stats.edited).toBeGreaterThan(8);
      expect(run.stats.cancelled).toBeGreaterThan(4);
      expect(run.stats.bankRows).toBeGreaterThan(12);
      expect(applied).toEqual(["dimensions", "fmcg", "pharma"]);
      expect(packBills).toBeGreaterThan(40);
      assertAllInvariants(db, sqlite);
      const f = getFeatureSwitches(db, BIZ);
      expect(f.batches && f.godowns && f.orders).toBe(true);
    } finally {
      run.cleanup();
    }
  }, 240_000);
});

describe("Stage 10 review pass 1: faults found by an independent review", () => {
  it("a pack finishes on a business with GST switched off, and applying it again adds nothing", () => {
    const { db, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { gst: false });
      const first = applyTradePack(db, BIZ, "pharma", TODAY);
      expect(first.added).toBeGreaterThan(5);
      // The GST column is not shown while GST is off, and the pack does not keep asking for it.
      expect(visible(db, "sales")).toEqual(["item", "batch", "expiry", "mrp", "qty", "rate", "discount_pct", "line_total"]);
      const second = applyTradePack(db, BIZ, "pharma", TODAY);
      expect(second.added).toBe(0);
      expect(listTradePacks(db, BIZ).find((p) => p.key === "pharma")!.steps.every((s) => s.state !== "new")).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("the services pack leaves batches and godowns alone and says plainly that it switches Stock off", () => {
    const { db, cleanup } = setupTempDb();
    try {
      applyTradePack(db, BIZ, "pharma", TODAY);
      saveFeatureSwitches(db, BIZ, { godowns: true });
      const preview = listTradePacks(db, BIZ).find((p) => p.key === "services")!;
      expect(preview.steps.some((s) => /Batches|Godowns/.test(s.label))).toBe(false);
      expect(preview.steps.find((s) => /Stock/.test(s.label))!.label).toBe("Switch off: Stock (quantities and stock screens are hidden; nothing is deleted)");
      applyTradePack(db, BIZ, "services", TODAY);
      const f = getFeatureSwitches(db, BIZ);
      expect(f.stock).toBe(false);
      // What the medical-store pack set up is still there.
      expect(f.batches).toBe(true);
      expect(f.godowns).toBe(true);
      expect(visible(db, "purchase")).toEqual(expect.arrayContaining(["batch", "expiry"]));
    } finally {
      cleanup();
    }
  });
});

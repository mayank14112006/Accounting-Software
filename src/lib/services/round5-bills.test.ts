import { describe, expect, it } from "vitest";
import { extractedBillSchema, type ExtractedBill } from "../ai/schemas.ts";
import { plainAiError } from "../ai/gemini.ts";
import { getAccountByCode } from "../accounting/engine.ts";
import { decideBillKind, findPartyForBill, guessLineKind, proposedPartyFromBill } from "./bill-understanding.ts";
import { confirmAndPostExtractedBill, getBillBatchDetail } from "./bill-import.ts";
import { createParty, listPartiesPaged, updateParty } from "./parties.ts";
import { partyInputSchema } from "../accounting/validators.ts";
import { computeGstinCheckDigit } from "../accounting/gst.ts";

/** A GSTIN with its real check digit, from its first 14 characters. */
const G = (first14: string) => first14 + computeGstinCheckDigit(first14);
const US = { name: "My Business", gstin: G("07AAACM1234A1Z"), stateCode: "07" };
import { listOpenBillsForParty } from "./vouchers.ts";
import { BIZ, assertAllInvariants, makeBankBatch, makeGoods, makeParty, setupTempDb } from "./test-kit.ts";


function bill(over: Record<string, unknown> = {}): ExtractedBill {
  return extractedBillSchema.parse({
    seller: { name: "Shree Shyam Traders", gstin: G("07AABCS1111A1Z"), address: "12 Khari Baoli", city: "Delhi", pincode: "110006", phone: "9811000001" },
    buyer: { name: US.name, gstin: US.gstin },
    billNumber: "SST/101",
    billDate: "2026-12-10",
    lines: [{ name: "Basmati Rice 25kg", hsnSac: "1006", qty: 2, unit: "BAG", rate: 1000, gstRatePercent: 5 }],
    extractedTotal: 2100,
    ...over,
  });
}

/** Puts a read bill into the review queue, as an upload does. */
function queueBill(sqlite: import("better-sqlite3").Database, db: Parameters<typeof makeBankBatch>[0], data: ExtractedBill, id = "exd_r5"): string {
  sqlite.prepare("UPDATE businesses SET name = ?, gstin = ?, state_code = ? WHERE id = ?").run(US.name, US.gstin, US.stateCode, BIZ);
  const batch = makeBankBatch(db);
  const attachmentId = (sqlite.prepare("SELECT attachment_id AS a FROM upload_batches WHERE id = ?").get(batch.batchId) as { a: string }).a;
  const cols = sqlite.prepare("PRAGMA table_info(extracted_documents)").all() as Array<{ name: string; notnull: number; dflt_value: string | null }>;
  const values: Record<string, unknown> = { id, business_id: BIZ, batch_id: batch.batchId, attachment_id: attachmentId, review_status: "pending", ai_raw_json: JSON.stringify(data) };
  const now = new Date().toISOString();
  for (const c of cols) if (!(c.name in values) && c.notnull === 1 && c.dflt_value === null) values[c.name] = /_at$/.test(c.name) ? now : /paise|count|index|bps|is_/.test(c.name) ? 0 : "x";
  sqlite.prepare(`INSERT INTO extracted_documents (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values).map(() => "?").join(", ")})`).run(...Object.values(values));
  return batch.batchId;
}

describe("Round 5: understanding an uploaded bill", () => {
  it("the code decides whose bill it is: ours to pay, ours to collect, or someone else's", () => {
    expect(decideBillKind(bill(), US)).toMatchObject({ kind: "purchase", counterparty: { name: "Shree Shyam Traders" } });
    // Our own sales bill uploaded by mistake as a purchase.
    const ours = bill({ seller: { name: "MY BUSINESS", gstin: US.gstin }, buyer: { name: "Verma Kirana Store", gstin: G("07AAAPV2222B1Z") } });
    expect(decideBillKind(ours, US)).toMatchObject({ kind: "sales", counterparty: { name: "Verma Kirana Store" } });
    // Made out to another business.
    const other = bill({ buyer: { name: "Kapoor Stores", gstin: G("07AAAPK3333C1Z") } });
    expect(decideBillKind(other, US)).toMatchObject({ kind: "not_ours", madeOutTo: "Kapoor Stores" });
    // A cash memo with no buyer written on it is a purchase.
    expect(decideBillKind(bill({ buyer: null }), US).kind).toBe("purchase");
    // Our name without a GSTIN on the bill still counts as us.
    expect(decideBillKind(bill({ buyer: { name: "M/s My Business" } }), US).kind).toBe("purchase");
    // A bill read before both sides were asked for still works.
    const old = extractedBillSchema.parse({ documentKind: "purchase_bill", partyName: "Old Supplier", partyGstin: null, lines: [{ name: "X", qty: 1, rate: 10 }] });
    expect(decideBillKind(old, US)).toMatchObject({ kind: "purchase", counterparty: { name: "Old Supplier" } });
  });

  it("a supplier is found by GSTIN, then by a remembered name, then by the exact cleaned name; a close name is only a question", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const ram = updateParty(db, BIZ, makeParty(db, "Shree Ram Traders", "supplier").id, { gstin: G("07AABCR9999A1Z") });
      const sharma = makeParty(db, "Sharma General Store", "supplier");
      const gupta = makeParty(db, "Gupta Wholesale Mart", "supplier");

      // The measured faults: neither of these may be filled in.
      const shyam = findPartyForBill(db, BIZ, { name: "Shree Shyam Traders", gstin: G("07AABCS1111A1Z") }, "supplier");
      expect(shyam.partyId).toBeNull();
      expect(shyam.ask).toMatchObject({ partyId: ram.id, why: "close_name" });
      const medical = findPartyForBill(db, BIZ, { name: "Sharma Medical Store" }, "supplier");
      expect(medical.partyId).toBeNull();
      expect(medical.ask).toMatchObject({ partyId: sharma.id, why: "close_name" });

      // GSTIN wins whatever the name says.
      expect(findPartyForBill(db, BIZ, { name: "S R Traders (Delhi)", gstin: G("07AABCR9999A1Z") }, "supplier")).toMatchObject({ partyId: ram.id, how: "gstin" });
      // The same name written differently.
      expect(findPartyForBill(db, BIZ, { name: "M/s. GUPTA WHOLESALE MART PVT LTD" }, "supplier")).toMatchObject({ partyId: gupta.id, how: "name" });
      // The same name with a different GSTIN is a different party (a branch in another state).
      const branch = findPartyForBill(db, BIZ, { name: "Shree Ram Traders", gstin: G("27AABCR9999A1Z") }, "supplier");
      expect(branch.partyId).toBeNull();
      expect(branch.ask).toMatchObject({ partyId: ram.id, why: "other_gstin" });
      // Nothing like it: a new supplier.
      expect(findPartyForBill(db, BIZ, { name: "Zenith Polymers" }, "supplier")).toMatchObject({ partyId: null, ask: null });
    } finally {
      cleanup();
    }
  });

  it("a new supplier is prepared from everything on the bill, with the state taken from the GSTIN", () => {
    const p = proposedPartyFromBill({ name: "M/s Deccan Agro Pvt Ltd", gstin: G("27AABCD4321E1Z"), address: "Plot 4, MIDC", city: "Pune", stateCode: "07", pincode: "411001", phone: "020-2567890", email: "not an email", pan: null }, "supplier");
    expect(p).toMatchObject({ name: "M/s Deccan Agro Pvt Ltd", type: "supplier", gstin: G("27AABCD4321E1Z"), stateCode: "27", billingAddress: "Plot 4, MIDC", city: "Pune", pincode: "411001", phone: "020-2567890", email: null });
    // No GSTIN: the state printed on the bill is used, and a bad pincode is dropped rather than refused.
    expect(proposedPartyFromBill({ name: "Local Kirana", stateCode: "9", pincode: "4110" }, "supplier")).toMatchObject({ gstin: null, stateCode: "09", pincode: null });
    // A name printed in capitals is offered with ordinary capital letters.
    expect(proposedPartyFromBill({ name: "SHREE BALAJI AGENCIES" }, "supplier").name).toBe("Shree Balaji Agencies");
    expect(proposedPartyFromBill({ name: "RATHI STEEL LLP" }, "supplier").name).toBe("Rathi Steel LLP");
    expect(plainAiError(new Error('Gemini API returned HTTP 503: { "status": "UNAVAILABLE" }'))).toBe("The AI helper is busy right now. Try again in a minute, or enter this by hand.");
    expect(plainAiError(new Error("Gemini API returned HTTP 403: API key not valid"))).toMatch(/key was not accepted/);
  });

  it("a line is goods to sell, something used up, or equipment kept", () => {
    expect(guessLineKind("Basmati Rice 25kg", null)).toEqual({ kind: "goods", categoryKey: null });
    expect(guessLineKind("Electricity charges for November", null)).toEqual({ kind: "expense", categoryKey: "electricity" });
    expect(guessLineKind("Courier charges", null)).toEqual({ kind: "expense", categoryKey: "freight" });
    expect(guessLineKind("Dell Laptop Inspiron 15", null)).toEqual({ kind: "equipment", categoryKey: "equipment" });
    // Seen with the real AI: "Toor Dal Premium" is dal, not an insurance premium. A goods HSN code settles it.
    expect(guessLineKind("Toor Dal Premium 30kg", "Shree Balaji Agencies", "0713")).toEqual({ kind: "goods", categoryKey: null });
    expect(guessLineKind("Premium Basmati", null)).toEqual({ kind: "goods", categoryKey: null });
    expect(guessLineKind("Repair of weighing machine", null, "9987")).toEqual({ kind: "equipment", categoryKey: "equipment" });
    expect(guessLineKind("Annual maintenance charges", null, "9987")).toEqual({ kind: "expense", categoryKey: "repairs" });
    // The supplier says it all: everything on a power company's bill is electricity.
    expect(guessLineKind("Fixed charges", "Tata Power Delhi Distribution")).toEqual({ kind: "expense", categoryKey: "electricity" });
  });
});

describe("Round 5: posting an uploaded bill makes the supplier and the items", () => {
  it("a new supplier, new items and a cash payment are all saved in one step; the bill ends fully paid", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const data = bill({ lines: [
        { name: "Basmati Rice 25kg", hsnSac: "1006", qty: 2, unit: "BAG", rate: 1000, gstRatePercent: 5 },
        { name: "Toor Dal 1kg", hsnSac: "0713", qty: 10, unit: "KG", rate: 120, gstRatePercent: 5 },
      ], extractedTotal: 3360 });
      const batchId = queueBill(sqlite, db, data);
      const detail = getBillBatchDetail(db, BIZ, batchId);
      // Nothing is created by reading the bill: the supplier and items are only proposed.
      expect(detail.doc.understood).toMatchObject({ kind: "purchase", party: { partyId: null } });
      expect(detail.doc.understood!.newParty).toMatchObject({ name: "Shree Shyam Traders", gstin: G("07AABCS1111A1Z"), stateCode: "07", city: "Delhi" });
      expect(detail.doc.understood!.lines.map((l) => l.newItem?.name)).toEqual(["Basmati Rice 25kg", "Toor Dal 1kg"]);
      expect(listPartiesPaged(db, BIZ, { search: "Shyam" }).totalCount).toBe(0);

      const cash = getAccountByCode(db, BIZ, "CASH");
      const result = confirmAndPostExtractedBill(db, BIZ, batchId, {
        voucherType: "purchase",
        newParty: detail.doc.understood!.newParty!,
        voucherDate: "2026-12-10",
        partyBillNo: "SST/101",
        payment: { mode: "cash" },
        lines: detail.doc.understood!.lines.map((l, i) => ({ newItem: l.newItem!, qtyMilli: data.lines[i]!.qty * 1000, rateTenK: data.lines[i]!.rate * 10000, gstRateBps: 500, sourceLineIndex: i })),
      });
      const made = listPartiesPaged(db, BIZ, { search: "Shyam" });
      expect(made.totalCount).toBe(1);
      const supplier = made.rows[0]!;
      expect(result.voucher.partyId).toBe(supplier.id);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM items WHERE name IN ('Basmati Rice 25kg', 'Toor Dal 1kg')").get() as { n: number }).n).toBe(2);
      // Paid in cash on the spot: nothing is left to pay and cash went down by the bill amount.
      expect(listOpenBillsForParty(db, BIZ, supplier.id).filter((b) => b.pendingAmountPaise > 0)).toEqual([]);
      const cashOut = sqlite.prepare("SELECT COALESCE(SUM(credit_paise - debit_paise), 0) AS n FROM journal_lines WHERE account_id = ?").get(cash.id) as { n: number };
      expect(cashOut.n).toBe(result.voucher.grandTotalPaise);
      assertAllInvariants(db, sqlite);

      // The next bill from the same supplier finds the supplier and both items by itself.
      const next = getBillBatchDetail(db, BIZ, queueBill(sqlite, db, bill({ billNumber: "SST/102", lines: data.lines }), "exd_r5b"));
      expect(next.doc.understood).toMatchObject({ party: { partyId: supplier.id, how: "gstin" }, newParty: null });
      expect(next.doc.understood!.lines.every((l) => l.itemId && !l.newItem)).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("if the bill cannot be saved, the supplier and items it would have made are not left behind", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const batchId = queueBill(sqlite, db, bill());
      const detail = getBillBatchDetail(db, BIZ, batchId);
      const partiesBefore = (sqlite.prepare("SELECT COUNT(*) AS n FROM parties").get() as { n: number }).n;
      const itemsBefore = (sqlite.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n;
      expect(() =>
        confirmAndPostExtractedBill(db, BIZ, batchId, {
          voucherType: "purchase",
          newParty: detail.doc.understood!.newParty!,
          voucherDate: "2099-01-01", // refused by the date guard
          partyBillNo: "SST/101",
          lines: [{ newItem: detail.doc.understood!.lines[0]!.newItem!, qtyMilli: 2000, rateTenK: 10_000_000, gstRateBps: 500, sourceLineIndex: 0 }],
        })
      ).toThrow();
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM parties").get() as { n: number }).n).toBe(partiesBefore);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n).toBe(itemsBefore);
    } finally {
      cleanup();
    }
  });

  it("an electricity bill goes to an expense with no item, and a laptop to equipment, without the user choosing an account", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const data = bill({
        seller: { name: "Tata Power Delhi Distribution Ltd", gstin: G("07AABCT5555A1Z") },
        billNumber: "TP/88",
        lines: [{ name: "Energy charges November", qty: 1, rate: 4200, gstRatePercent: 0 }, { name: "Dell Laptop Inspiron", qty: 1, rate: 50000, gstRatePercent: 18 }],
        extractedTotal: 63200,
      });
      const batchId = queueBill(sqlite, db, data);
      const u = getBillBatchDetail(db, BIZ, batchId).doc.understood!;
      expect(u.lines.map((l) => [l.kind, l.categoryKey, l.newItem])).toEqual([["expense", "electricity", null], ["equipment", "equipment", null]]);
      const result = confirmAndPostExtractedBill(db, BIZ, batchId, {
        voucherType: "purchase",
        newParty: u.newParty!,
        voucherDate: "2026-12-10",
        partyBillNo: "TP/88",
        lines: [
          { kind: "expense", categoryKey: "electricity", description: "Energy charges November", qtyMilli: 1000, rateTenK: 42_000_000, gstRateBps: 0, sourceLineIndex: 0 },
          { kind: "equipment", categoryKey: "equipment", description: "Dell Laptop Inspiron", qtyMilli: 1000, rateTenK: 500_000_000, gstRateBps: 1800, sourceLineIndex: 1 },
        ],
      });
      const posted = sqlite.prepare("SELECT a.code AS code, l.item_id AS item FROM voucher_lines l JOIN accounts a ON a.id = l.account_id WHERE l.voucher_id = ? ORDER BY l.line_no").all(result.voucher.id);
      expect(posted).toEqual([{ code: "ELECTRICITY", item: null }, { code: "OFFICE_EQUIP", item: null }]);
      assertAllInvariants(db, sqlite);
      // Remembered for this supplier's next bill.
      const again = getBillBatchDetail(db, BIZ, queueBill(sqlite, db, bill({ ...data, billNumber: "TP/89" } as never), "exd_r5c")).doc.understood!;
      expect(again.lines.map((l) => l.kind)).toEqual(["expense", "equipment"]);
    } finally {
      cleanup();
    }
  });

  it("one GSTIN is one party", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const first = updateParty(db, BIZ, makeParty(db, "Deccan Agro", "supplier").id, { gstin: G("27AABCD4321E1Z") });
      expect(() => createParty(db, BIZ, partyInputSchema.parse({ name: "Deccan Agro Pune", type: "supplier", gstin: G("27AABCD4321E1Z") }))).toThrow(/already has this GSTIN/);
      const other = makeParty(db, "Another Supplier", "supplier");
      expect(() => updateParty(db, BIZ, other.id, { gstin: G("27AABCD4321E1Z") })).toThrow(/already has this GSTIN/);
      // Saving the first party again with its own GSTIN is fine.
      expect(updateParty(db, BIZ, first.id, { gstin: G("27AABCD4321E1Z"), city: "Pune" }).id).toBe(first.id);
    } finally {
      cleanup();
    }
  });

  it("a part payment from the bank leaves the rest of the bill to pay", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const supplier = makeParty(db, "Part Paid Supplier", "supplier");
      const item = makeGoods(db, "Part Paid Item", 500, 0);
      const batchId = queueBill(sqlite, db, bill({ seller: { name: "Part Paid Supplier" }, amountPaid: 1000, paymentMode: "credit" }));
      const bank = sqlite.prepare("SELECT a.id FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE g.code = 'BANK_ACCOUNTS' LIMIT 1").get() as { id: string } | undefined;
      const result = confirmAndPostExtractedBill(db, BIZ, batchId, {
        voucherType: "purchase",
        partyId: supplier.id,
        voucherDate: "2026-12-10",
        partyBillNo: "SST/101",
        payment: bank ? { mode: "bank", bankAccountId: bank.id, amountPaise: 100_000 } : { mode: "cash", amountPaise: 100_000 },
        lines: [{ itemId: item.id, qtyMilli: 2000, rateTenK: 10_000_000, gstRateBps: 500, sourceLineIndex: 0 }],
      });
      const open = listOpenBillsForParty(db, BIZ, supplier.id).filter((b) => b.pendingAmountPaise > 0);
      expect(open).toHaveLength(1);
      expect(open[0]!.pendingAmountPaise).toBe(result.voucher.grandTotalPaise - 100_000);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Round 5: situations an uploaded bill must handle", () => {
  const post = (kit: { db: Parameters<typeof makeBankBatch>[0]; sqlite: import("better-sqlite3").Database }, data: ExtractedBill, id: string, extra: Record<string, unknown> = {}) => {
    const batchId = queueBill(kit.sqlite, kit.db, data, id);
    const u = getBillBatchDetail(kit.db, BIZ, batchId).doc.understood!;
    return {
      u,
      batchId,
      run: (more: Record<string, unknown> = {}) =>
        confirmAndPostExtractedBill(kit.db, BIZ, batchId, {
          voucherType: u.kind === "sales" ? "sales" : "purchase",
          ...(u.party.partyId ? { partyId: u.party.partyId } : { newParty: u.newParty! }),
          voucherDate: data.billDate ?? "2026-12-10",
          partyBillNo: data.billNumber ?? null,
          lines: u.lines.map((l, i) => ({
            ...(l.itemId ? { itemId: l.itemId } : l.newItem ? { newItem: l.newItem } : { kind: l.kind, categoryKey: l.categoryKey, description: data.lines[i]!.name }),
            qtyMilli: Math.round(data.lines[i]!.qty * 1000),
            rateTenK: Math.round(data.lines[i]!.rate * 10000),
            discountPaise: Math.round((data.lines[i]!.discount ?? 0) * 100),
            gstRateBps: Math.round(data.lines[i]!.gstRatePercent * 100),
            sourceLineIndex: i,
          })),
          ...extra,
          ...more,
        } as never),
    };
  };

  it("20. a supplier with no GSTIN, and a composition supplier whose bill carries no tax", () => {
    const kit = setupTempDb();
    try {
      const p = post(kit, bill({ seller: { name: "Local Kirana Wholesale", city: "Delhi" }, billNumber: "LK/5", lines: [{ name: "Jaggery 1kg", qty: 10, unit: "KG", rate: 60, gstRatePercent: 0 }], extractedTotal: 600 }), "exd_s20");
      expect(p.u.newParty).toMatchObject({ name: "Local Kirana Wholesale", gstin: null, stateCode: "07" });
      const res = p.run();
      expect(res.voucher).toMatchObject({ grandTotalPaise: 60_000, cgstTotalPaise: 0, sgstTotalPaise: 0, igstTotalPaise: 0 });
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("21. a bill made out to someone else is entered only if the user says so; our own sales bill becomes a sale to its customer", () => {
    const kit = setupTempDb();
    try {
      const other = post(kit, bill({ buyer: { name: "Kapoor Stores", gstin: G("07AAAPK3333C1Z") }, billNumber: "X/1" }), "exd_s21a");
      expect(other.u).toMatchObject({ kind: "not_ours", madeOutTo: "Kapoor Stores" });
      expect(() => other.run()).toThrow(/made out to Kapoor Stores, not to you/);
      expect(other.run({ confirmNotOurs: true }).voucher.voucherType).toBe("purchase");

      const ours = post(kit, bill({ seller: { name: US.name, gstin: US.gstin }, buyer: { name: "Verma Kirana Store", gstin: G("07AAAPV2222B1Z") }, billNumber: "INV/9" }), "exd_s21b");
      expect(ours.u).toMatchObject({ kind: "sales", role: "customer", newParty: { name: "Verma Kirana Store", type: "customer" } });
      const sale = ours.run();
      expect(sale.voucher.voucherType).toBe("sales");
      expect(listPartiesPaged(kit.db, BIZ, { search: "Verma" }).rows[0]).toMatchObject({ type: "customer" });
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("22. the supplier's own name for an item we already have is remembered; free quantity, a line discount and a freight line are handled", () => {
    const kit = setupTempDb();
    try {
      const ours = makeGoods(kit.db, "Basmati Rice Premium 25kg", 500, 0);
      const data = bill({
        lines: [
          { name: "BSMT RICE PRM 25", hsnSac: "1006", qty: 10, unit: "BAG", rate: 1000, discount: 500, gstRatePercent: 5 },
          { name: "BSMT RICE PRM 25 (FREE)", hsnSac: "1006", qty: 1, unit: "BAG", rate: 0, gstRatePercent: 5 },
          { name: "Freight charges", qty: 1, rate: 300, gstRatePercent: 0 },
        ],
        extractedTotal: 10275,
      });
      const first = post(kit, data, "exd_s22a");
      // The supplier writes the item its own way, so it is not matched by itself; the freight line is an expense.
      expect(first.u.lines.map((l) => [l.kind, Boolean(l.itemId), l.categoryKey])).toEqual([["goods", false, null], ["goods", false, null], ["expense", false, "freight"]]);
      // The user says both rice lines are the item already in the books.
      const stockBefore = (kit.sqlite.prepare("SELECT COALESCE(SUM(qty_milli), 0) AS q FROM stock_movements WHERE item_id = ?").get(ours.id) as { q: number }).q;
      const res = confirmAndPostExtractedBill(kit.db, BIZ, first.batchId, {
        voucherType: "purchase",
        newParty: first.u.newParty!,
        voucherDate: "2026-12-10",
        partyBillNo: "SST/101",
        lines: [
          { itemId: ours.id, qtyMilli: 10_000, rateTenK: 10_000_000, discountPaise: 50_000, gstRateBps: 500, sourceLineIndex: 0 },
          { itemId: ours.id, qtyMilli: 1_000, rateTenK: 0, gstRateBps: 500, sourceLineIndex: 1 },
          { kind: "expense", categoryKey: "freight", description: "Freight charges", qtyMilli: 1_000, rateTenK: 3_000_000, gstRateBps: 0, sourceLineIndex: 2 },
        ],
      });
      // 10 bags less the discount, plus GST, plus freight; the free bag adds stock but no value.
      expect(res.voucher.grandTotalPaise).toBe(Math.round((1_000_000 - 50_000) * 1.05) + 30_000);
      const stockAfter = (kit.sqlite.prepare("SELECT COALESCE(SUM(qty_milli), 0) AS q FROM stock_movements WHERE item_id = ?").get(ours.id) as { q: number }).q;
      expect(stockAfter - stockBefore).toBe(11_000);
      assertAllInvariants(kit.db, kit.sqlite);
      // The next bill from this supplier matches its own item name by itself, and nothing new is proposed.
      const next = getBillBatchDetail(kit.db, BIZ, queueBill(kit.sqlite, kit.db, bill({ ...data, billNumber: "SST/102" }), "exd_s22b")).doc.understood!;
      expect(next.lines.map((l) => [l.itemId, l.newItem, l.kind])).toEqual([[ours.id, null, "goods"], [ours.id, null, "goods"], [null, null, "expense"]]);
    } finally {
      kit.cleanup();
    }
  });

  it("24. a credit bill is left to pay in full", () => {
    const kit = setupTempDb();
    try {
      const res = post(kit, bill({ paymentMode: "credit" }), "exd_s24").run({ payment: { mode: "credit" } });
      const open = listOpenBillsForParty(kit.db, BIZ, res.voucher.partyId!).filter((b) => b.pendingAmountPaise > 0);
      expect(open).toHaveLength(1);
      expect(open[0]!.pendingAmountPaise).toBe(res.voucher.grandTotalPaise);
    } finally {
      kit.cleanup();
    }
  });

  it("26. the same bill uploaded twice is refused; the same bill number in another financial year is a different bill", () => {
    const kit = setupTempDb();
    try {
      post(kit, bill({ billNumber: "SST/7", billDate: "2026-12-10" }), "exd_s26a").run();
      expect(() => post(kit, bill({ billNumber: "sst/7", billDate: "2026-12-20" }), "exd_s26b").run()).toThrow(/already entered for this party this year/);
      // Suppliers restart their numbers every April: SST/7 of 2027-28 is a new bill.
      const nextYear = post(kit, bill({ billNumber: "SST/7", billDate: "2027-04-05" }), "exd_s26c").run({ confirmUnusualDate: true });
      expect(nextYear.voucher.partyBillNo).toBe("SST/7");
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("27. a blurred or handwritten bill: the doubtful parts are named and nothing is posted until the user has checked them", () => {
    const kit = setupTempDb();
    try {
      const data = bill({
        billNumber: "HW/3",
        confidence: { partyName: 0.9, partyGstin: 0.4, billNumber: 0.5, billDate: 0.9, extractedTotal: 0.3 },
        lines: [{ name: "Basmati Rice 25kg", qty: 2, rate: 1000, gstRatePercent: 5, confidence: 0.9 }, { name: "Toor Dal", qty: 3, rate: 120, gstRatePercent: 5, confidence: 0.35 }],
      });
      const p = post(kit, data, "exd_s27");
      expect(p.u.doubtful).toEqual(["the GSTIN", "the bill number", "the total", "line 2"]);
      const before = (kit.sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;
      expect(() => p.run()).toThrow(/hard to read: the GSTIN, the bill number, the total, line 2/);
      expect((kit.sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n).toBe(before);
      expect(p.run({ checkedDoubtful: true }).voucher.partyBillNo).toBe("HW/3");
      // A file that holds several bills says so.
      const many = getBillBatchDetail(kit.db, BIZ, queueBill(kit.sqlite, kit.db, bill({ billNumber: "M/1", billsInFile: 3 }), "exd_s27b")).doc.understood!;
      expect(many.billsInFile).toBe(3);
    } finally {
      kit.cleanup();
    }
  });

  it("28. a supplier in another state is charged IGST, and a reverse-charge bill is carried through", () => {
    const kit = setupTempDb();
    try {
      const data = bill({ seller: { name: "Deccan Agro", gstin: G("27AABCD4321E1Z"), city: "Pune" }, billNumber: "DA/11", isReverseCharge: true });
      const p = post(kit, data, "exd_s28");
      expect(p.u).toMatchObject({ isReverseCharge: true, newParty: { stateCode: "27" } });
      const res = p.run({ isReverseCharge: true });
      expect(res.voucher.igstTotalPaise).toBeGreaterThan(0);
      expect(res.voucher.cgstTotalPaise + res.voucher.sgstTotalPaise).toBe(0);
      expect(res.voucher.isReverseCharge).toBe(1);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });
});


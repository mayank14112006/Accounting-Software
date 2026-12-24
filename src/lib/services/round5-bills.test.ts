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
import { postConfirmedBankRows } from "./bank-import.ts";
import { answerPayeeGroup, getBatchPayeeGroups } from "./payees.ts";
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
        confirmCashBelowZero: true,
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
        extractedTotal: 2478,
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
      // Under reverse charge the supplier's bill carries no tax: we pay it to the government ourselves.
      const data = bill({ seller: { name: "Deccan Agro", gstin: G("27AABCD4321E1Z"), city: "Pune" }, billNumber: "DA/11", isReverseCharge: true, extractedTotal: 2000 });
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

describe("Round 6 D: faults found reading real bills with the AI", () => {
  it("D1: a bill is not posted at a total that differs from the one printed on it, unless the user has seen both", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      // A cash memo for Rs 9,900 with no tax; the item in the books carries 5% GST.
      const rice = makeGoods(db, "Basmati Rice 25 kg bag", 500, 0);
      const data = bill({ seller: { name: "Local Rice Depot" }, billNumber: "CM/77", paymentMode: "cash", lines: [{ name: "Basmati Rice 25kg", qty: 9, unit: "BAG", rate: 1100, gstRatePercent: 0 }], extractedTotal: 9900 });
      const batchId = queueBill(sqlite, db, data, "exd_d1");
      const u = getBillBatchDetail(db, BIZ, batchId).doc.understood!;
      expect(u.printedTotalPaise).toBe(990_000);
      const post = (gstRateBps: number, more: Record<string, unknown> = {}) =>
        confirmAndPostExtractedBill(db, BIZ, batchId, { voucherType: "purchase", newParty: u.newParty!, voucherDate: "2026-12-10", partyBillNo: "CM/77", payment: { mode: "cash", amountPaise: 990_000 }, confirmCashBelowZero: true, lines: [{ itemId: rice.id, qtyMilli: 9_000, rateTenK: 11_000_000, gstRateBps, sourceLineIndex: 0 }], ...more } as never);
      const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;
      let code = "";
      try {
        post(500);
      } catch (e) {
        code = (e as { code?: string }).code ?? "";
        expect((e as Error).message).toMatch(/The bill says Rs 9,900\.00 but this would be entered as Rs 10,395\.00, a difference of Rs 495\.00/);
      }
      expect(code).toBe("TOTAL_DIFFERS");
      // Nothing was saved, not even the new supplier.
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n).toBe(before);
      expect(listPartiesPaged(db, BIZ, { search: "Rice Depot" }).totalCount).toBe(0);
      // With the tax as read from the bill it posts at Rs 9,900 and is fully paid.
      const ok = post(0);
      expect(ok.voucher.grandTotalPaise).toBe(990_000);
      expect(listOpenBillsForParty(db, BIZ, ok.voucher.partyId!).filter((b) => b.pendingAmountPaise !== 0)).toEqual([]);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("D2: an electricity bill is an expense on every line, not new stock", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const lines = [{ name: "Energy charges", qty: 1, rate: 3200, gstRatePercent: 0 }, { name: "Fixed charges", qty: 1, rate: 450, gstRatePercent: 0 }, { name: "Electricity duty", qty: 1, rate: 290, gstRatePercent: 0 }];
      // The supplier's name does not say "power"; one line is recognised and no line has an HSN code.
      const u = getBillBatchDetail(db, BIZ, queueBill(sqlite, db, bill({ seller: { name: "MPPKVVCL Indore" }, billNumber: "EB/1", lines, extractedTotal: 3940 }), "exd_d2")).doc.understood!;
      expect(u.lines.map((l) => [l.kind, l.categoryKey, l.newItem])).toEqual([["expense", "electricity", null], ["expense", "electricity", null], ["expense", "electricity", null]]);
      // A bill of goods with HSN codes and a freight line stays goods.
      const g = getBillBatchDetail(db, BIZ, queueBill(sqlite, db, bill({ billNumber: "G/1", lines: [{ name: "Basmati Rice 25kg", hsnSac: "1006", qty: 2, rate: 1000, gstRatePercent: 5 }, { name: "Freight charges", qty: 1, rate: 100, gstRatePercent: 0 }] }), "exd_d2b")).doc.understood!;
      expect(g.lines.map((l) => l.kind)).toEqual(["goods", "expense"]);
    } finally {
      cleanup();
    }
  });

  it("D4: 'Credit 30 days' on the bill sets the due date; otherwise the supplier's own credit days do", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const data = bill({ billNumber: "CR/1", billDate: "2026-12-20", creditDays: 30 });
      const batchId = queueBill(sqlite, db, data, "exd_d4");
      const u = getBillBatchDetail(db, BIZ, batchId).doc.understood!;
      expect(u.dueDate).toBe("2027-01-19");
      const res = confirmAndPostExtractedBill(db, BIZ, batchId, { voucherType: "purchase", newParty: u.newParty!, voucherDate: "2026-12-20", partyBillNo: "CR/1", dueDate: u.dueDate, lines: [{ newItem: u.lines[0]!.newItem!, qtyMilli: 2000, rateTenK: 10_000_000, gstRateBps: 500, sourceLineIndex: 0 }] } as never);
      expect(res.voucher.dueDate).toBe("2027-01-19");
      // No terms on the next bill: the supplier's 15 credit days are used, even if the screen sends no date.
      updateParty(db, BIZ, res.voucher.partyId!, { creditDays: 15 });
      const b2 = queueBill(sqlite, db, bill({ billNumber: "CR/2", billDate: "2026-12-21" }), "exd_d4b");
      const u2 = getBillBatchDetail(db, BIZ, b2).doc.understood!;
      expect(u2.dueDate).toBe("2027-01-05");
      const r2 = confirmAndPostExtractedBill(db, BIZ, b2, { voucherType: "purchase", partyId: res.voucher.partyId!, voucherDate: "2026-12-21", partyBillNo: "CR/2", lines: [{ itemId: u2.lines[0]!.itemId!, qtyMilli: 2000, rateTenK: 10_000_000, gstRateBps: 500, sourceLineIndex: 0 }] } as never);
      expect(r2.voucher.dueDate).toBe("2027-01-05");
    } finally {
      cleanup();
    }
  });

  it("D5 and D6: a party made from a bank line gets its details from its first bill, and a payment already made is set against that bill", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      sqlite.prepare("UPDATE businesses SET name = ?, gstin = ?, state_code = '23' WHERE id = ?").run(US.name, null, BIZ);
      // The party is created from a bank statement card: it takes the business's own state, not Delhi.
      const batch = makeBankBatch(db);
      const rowId = batch.addRow({ txnDate: "2026-12-09", narration: "NEFT DR-HDFC0000999-MAHAKAL PACKAGING", debitPaise: 755_200, confirmed: false });
      sqlite.prepare("UPDATE bank_rows SET match_source = 'suspense' WHERE id = ?").run(rowId);
      const card = getBatchPayeeGroups(db, BIZ, batch.batchId).groups[0]!;
      const made = answerPayeeGroup(db, BIZ, batch.batchId, card.key, { kind: "new_party", role: "supplier", name: "Mahakal Packaging" });
      postConfirmedBankRows(db, BIZ, batch.batchId);
      const party = () => sqlite.prepare("SELECT state_code AS stateCode, gstin, city, billing_address AS address FROM parties WHERE id = ?").get(made.createdPartyId) as Record<string, string | null>;
      expect(party().stateCode).toBe("23");

      // Its bill arrives later, for exactly the amount already paid.
      const gstin = G("23AAECM7788K1Z");
      const data = bill({ seller: { name: "MAHAKAL PACKAGING", gstin, address: "14 Sanwer Road", city: "Indore", pincode: "452015", phone: "0731-2550000" }, buyer: { name: US.name }, billNumber: "MP/88", billDate: "2026-12-12", lines: [{ name: "Corrugated boxes", hsnSac: "4819", qty: 400, unit: "PCS", rate: 16, gstRatePercent: 18 }], extractedTotal: 7552 });
      const batchId = queueBill(sqlite, db, data, "exd_d5");
      sqlite.prepare("UPDATE businesses SET gstin = NULL, state_code = '23' WHERE id = ?").run(BIZ);
      const u = getBillBatchDetail(db, BIZ, batchId).doc.understood!;
      expect(u.party).toMatchObject({ partyId: made.createdPartyId, how: "name" });
      expect(u.partyDetailsToAdd).toMatchObject({ gstin, city: "Indore", billingAddress: "14 Sanwer Road", pincode: "452015" });
      expect(u.onAccount).toMatchObject([{ amountPaise: 755_200, date: "2026-12-09" }]);
      const res = confirmAndPostExtractedBill(db, BIZ, batchId, { voucherType: "purchase", partyId: made.createdPartyId!, voucherDate: "2026-12-12", partyBillNo: "MP/88", addPartyDetails: true, applyOnAccount: true, lines: [{ newItem: u.lines[0]!.newItem!, qtyMilli: 400_000, rateTenK: 160_000, gstRateBps: 1800, sourceLineIndex: 0 }] } as never);
      expect(res.voucher.grandTotalPaise).toBe(755_200);
      expect(party()).toMatchObject({ gstin, city: "Indore", address: "14 Sanwer Road", stateCode: "23" });
      // The supplier shows nothing unpaid and no advance: the earlier payment settled this bill.
      expect(listOpenBillsForParty(db, BIZ, made.createdPartyId!).filter((b) => b.pendingAmountPaise !== 0)).toEqual([]);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 D7: a new item from a bill gets a selling price", () => {
  it("a price typed for the item, or a margin over the buying price, is saved with the new item; with neither it stays to be filled in", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const data = bill({ lines: [
        { name: "Basmati Rice 25kg", hsnSac: "1006", qty: 2, unit: "BAG", rate: 1000, gstRatePercent: 5 },
        { name: "Toor Dal 1kg", hsnSac: "0713", qty: 10, unit: "KG", rate: 120, gstRatePercent: 5 },
        { name: "Moong Dal 1kg", hsnSac: "0713", qty: 10, unit: "KG", rate: 100, gstRatePercent: 5 },
      ], extractedTotal: 4410 });
      const batchId = queueBill(sqlite, db, data);
      const u = getBillBatchDetail(db, BIZ, batchId).doc.understood!;
      confirmAndPostExtractedBill(db, BIZ, batchId, {
        voucherType: "purchase", newParty: u.newParty!, voucherDate: "2026-12-10", partyBillNo: "SST/101", payment: { mode: "credit" },
        // 20% over the buying price for new items, except where a price is typed.
        newItemMarginBps: 2000,
        lines: u.lines.map((l, i) => ({ newItem: i === 0 ? { ...l.newItem!, saleRateTenK: 13_500_000 } : l.newItem!, qtyMilli: data.lines[i]!.qty * 1000, rateTenK: data.lines[i]!.rate * 10000, gstRateBps: 500, sourceLineIndex: i })),
      });
      const price = (name: string) => (sqlite.prepare("SELECT sale_rate_ten_k AS s, purchase_rate_ten_k AS p FROM items WHERE name = ?").get(name) as { s: number; p: number });
      expect(price("Basmati Rice 25kg")).toEqual({ s: 13_500_000, p: 10_000_000 });
      expect(price("Toor Dal 1kg")).toEqual({ s: 1_440_000, p: 1_200_000 });
      expect(price("Moong Dal 1kg")).toEqual({ s: 1_200_000, p: 1_000_000 });
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 D7: several bills in one file", () => {
  it("a file holding two bills becomes two reviews, each read on its own; nothing asks the user to upload again", async () => {
    const { enqueueBillUploads, processBillExtraction, getBillBatchDetail: detailOf } = await import("./bill-import.ts");
    const os = await import("node:os");
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { db, sqlite, cleanup } = setupTempDb();
    const prevKey = process.env.GEMINI_API_KEY;
    const prevDir = process.env.UPLOADS_DIR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-two-bills-"));
    process.env.GEMINI_API_KEY = "test-key";
    process.env.UPLOADS_DIR = dir;
    try {
      sqlite.prepare("UPDATE businesses SET name = ?, gstin = ?, state_code = ? WHERE id = ?").run(US.name, US.gstin, US.stateCode, BIZ);
      const prompts: string[] = [];
      const fake: typeof fetch = async (_url, init) => {
        const prompt = (JSON.parse(String(init?.body)) as { contents: Array<{ parts: Array<{ text?: string }> }> }).contents[0]!.parts.map((p) => p.text ?? "").join("");
        prompts.push(prompt);
        const second = /ONLY bill number 2\b/.test(prompt);
        const data = bill({ billNumber: second ? "SST/102" : "SST/101", billsInFile: 2, extractedTotal: second ? 4200 : 2100, lines: [{ name: "Basmati Rice 25kg", hsnSac: "1006", qty: second ? 4 : 2, unit: "BAG", rate: 1000, gstRatePercent: 5 }] });
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } }), { status: 200 });
      };
      const [first] = enqueueBillUploads(db, { businessId: BIZ, files: [{ fileName: "two-bills.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]) }] });
      const docOf = (batchId: string) => (sqlite.prepare("SELECT id FROM extracted_documents WHERE batch_id = ?").get(batchId) as { id: string }).id;
      await processBillExtraction(db, { businessId: BIZ, batchId: first!.batchId, docId: docOf(first!.batchId), fetchImpl: fake });

      const batches = sqlite.prepare("SELECT id, status, attachment_id AS att FROM upload_batches WHERE business_id = ? AND confirmed_type = 'bill' ORDER BY created_at, id").all(BIZ) as Array<{ id: string; status: string; att: string }>;
      expect(batches).toHaveLength(2);
      expect(new Set(batches.map((b) => b.att)).size).toBe(1);
      const other = batches.find((b) => b.id !== first!.batchId)!;
      expect(other.status).toBe("uploaded");
      // The second review has its own job waiting, and reading it asks for the second bill only.
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'pending' AND payload_json LIKE ?").get(`%${other.id}%`) as { n: number }).n).toBe(1);
      await processBillExtraction(db, { businessId: BIZ, batchId: other.id, docId: docOf(other.id), fetchImpl: fake });
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).not.toMatch(/ONLY bill number/);
      expect(prompts[1]).toMatch(/ONLY bill number 2\b/);

      const a = detailOf(db, BIZ, first!.batchId).doc.understood!;
      const b = detailOf(db, BIZ, other.id).doc.understood!;
      expect([a.billIndex, a.billsInFile, b.billIndex, b.billsInFile]).toEqual([1, 2, 2, 2]);
      expect((sqlite.prepare("SELECT ai_raw_json AS j FROM extracted_documents WHERE batch_id = ?").get(other.id) as { j: string }).j).toContain("SST/102");
      // Reading the first one again (Retry) does not make a third review.
      await processBillExtraction(db, { businessId: BIZ, batchId: first!.batchId, docId: docOf(first!.batchId), fetchImpl: fake });
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM upload_batches WHERE business_id = ? AND confirmed_type = 'bill'").get(BIZ) as { n: number }).n).toBe(2);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevKey;
      if (prevDir === undefined) delete process.env.UPLOADS_DIR; else process.env.UPLOADS_DIR = prevDir;
      cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Tracked fields: an uploaded bill", () => {
  it("the batch, expiry and numbers read from the supplier's bill are kept with each line and enter the tracked stock when the bill is posted", async () => {
    const { saveFeatureSwitches, createCustomField } = await import("./customisation.ts");
    const { setFieldJob, valueState } = await import("./tracked-fields.ts");
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { batches: true });
      const imeiField = createCustomField(db, BIZ, { level: "voucher_line", label: "IMEI", fieldType: "text" });
      const phone = makeGoods(db, "Reader Phone", 1800, 0);
      setFieldJob(db, BIZ, imeiField.id, { job: "piece", applies: { mode: "items", itemIds: [phone.id] } });
      const syrup = makeGoods(db, "Reader Syrup", 1200, 0);
      const data = bill({ lines: [
        { name: "Reader Syrup", hsnSac: "3004", qty: 10, unit: "PCS", rate: 50, gstRatePercent: 12, batchNo: "RB-7", expiryDate: "2028-03-31" },
        { name: "Reader Phone", hsnSac: "8517", qty: 2, unit: "PCS", rate: 9000, gstRatePercent: 18, serialNumbers: ["356789000000011", "356789000000029"], details: { Colour: "Black" } },
      ], extractedTotal: 21800 });
      // What was read is kept exactly as read.
      expect(data.lines[0]).toMatchObject({ batchNo: "RB-7", expiryDate: "2028-03-31" });
      expect(data.lines[1]!.serialNumbers).toEqual(["356789000000011", "356789000000029"]);
      const batchId = queueBill(sqlite, db, data);
      const u = getBillBatchDetail(db, BIZ, batchId).doc.understood!;
      confirmAndPostExtractedBill(db, BIZ, batchId, {
        voucherType: "purchase", newParty: u.newParty!, voucherDate: "2026-12-10", partyBillNo: "SST/101", payment: { mode: "credit" },
        lines: [
          { itemId: syrup.id, qtyMilli: 10_000, rateTenK: 500_000, gstRateBps: 1200, sourceLineIndex: 0, extras: { batchNo: "RB-7", expiryDate: "2028-03-31" } },
          { itemId: phone.id, qtyMilli: 2_000, rateTenK: 90_000_000, gstRateBps: 1800, sourceLineIndex: 1, customValues: { [imeiField.fieldKey]: "356789000000011\n356789000000029" } },
        ],
      });
      expect(valueState(db, BIZ, "batch_no", "rb-7", syrup.id).words).toBe("Expires 03/2028, 10 left");
      expect(valueState(db, BIZ, imeiField.fieldKey, "356789000000029", phone.id).words).toBe("In stock");
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

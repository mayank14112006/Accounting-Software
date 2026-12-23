import fs from "node:fs";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { snapshotDataFile } from "../backup/snapshot.ts";
import { computeLineGst } from "../accounting/gst.ts";
import { clearWrongPasswords, recordWrongPassword, signInWaitSeconds, waitSecondsAfter } from "../auth.ts";
import { setOwnerPassword } from "../auth.ts";
import { createItemVoucher } from "./vouchers.ts";
import { recordStockAdjustment, updateItem } from "./items.ts";
import { createParty, updateParty } from "./parties.ts";
import { partyInputSchema } from "../accounting/validators.ts";
import { BIZ, assertAllInvariants, makeGoods, makeParty, setupTempDb } from "./test-kit.ts";

describe("Round 6 B6: CGST and SGST are always equal", () => {
  it("3 pieces at ₹33.33 tax-inclusive at 18%: the two halves match and the taxable value takes the paisa", () => {
    const r = computeLineGst({ qtyMilli: 3_000, rateTenK: 333_300, gstRateBps: 1800, isInterstate: false, isTaxInclusive: true });
    expect(r.cgstPaise).toBe(r.sgstPaise);
    expect(r.cgstPaise).toBe(762);
    expect(r.taxableValuePaise + r.cgstPaise + r.sgstPaise).toBe(r.lineTotalPaise);
    expect(r.lineTotalPaise).toBe(9_999);
    // Every amount from ₹0.01 to ₹50.00, inclusive and exclusive, at the usual rates and an odd one.
    for (const bps of [500, 1200, 1800, 2800, 25, 1250]) {
      for (let paise = 1; paise <= 5_000; paise += 7) {
        for (const inclusive of [true, false]) {
          const x = computeLineGst({ qtyMilli: 1_000, rateTenK: paise * 100, gstRateBps: bps, isInterstate: false, isTaxInclusive: inclusive });
          expect(x.cgstPaise, `${paise} at ${bps}`).toBe(x.sgstPaise);
          expect(x.taxableValuePaise + x.cgstPaise + x.sgstPaise + x.cessPaise).toBe(x.lineTotalPaise);
          if (inclusive) expect(x.lineTotalPaise).toBe(paise);
        }
      }
    }
  });
});

describe("Round 6 B1: wrong passwords slow one sign-in name, not the whole shop", () => {
  it("five free tries, then a wait that doubles up to a minute; other names and the right password are not shut out", () => {
    const { db, cleanup } = setupTempDb();
    try {
      setOwnerPassword(db, BIZ, "correct-horse-battery", "Owner");
      expect([4, 5, 6, 7, 10, 11, 40].map(waitSecondsAfter)).toEqual([0, 1, 2, 4, 32, 60, 60]);
      const t0 = 1_800_000_000_000;
      for (let i = 1; i <= 4; i++) expect(recordWrongPassword(db, BIZ, "bina", t0).waitSeconds).toBe(0);
      expect(signInWaitSeconds(db, BIZ, "bina", t0)).toBe(0);
      expect(recordWrongPassword(db, BIZ, "bina", t0)).toEqual({ failures: 5, waitSeconds: 1 });
      expect(recordWrongPassword(db, BIZ, "BINA ", t0 + 1_000)).toEqual({ failures: 6, waitSeconds: 2 });
      expect(signInWaitSeconds(db, BIZ, "bina", t0 + 1_500)).toBe(2);
      // The owner, and everyone else, can still sign in.
      expect(signInWaitSeconds(db, BIZ, "owner", t0 + 1_500)).toBe(0);
      expect(signInWaitSeconds(db, BIZ, "", t0 + 1_500)).toBe(0);
      expect(signInWaitSeconds(db, BIZ, "asha", t0 + 1_500)).toBe(0);
      // The wait ends by itself and is never longer than a minute.
      expect(signInWaitSeconds(db, BIZ, "bina", t0 + 3_100)).toBe(0);
      let at = t0 + 4_000;
      let last = { failures: 0, waitSeconds: 0 };
      for (let i = 0; i < 20; i++) {
        last = recordWrongPassword(db, BIZ, "bina", at);
        at += last.waitSeconds * 1000 + 1;
      }
      expect(last.waitSeconds).toBe(60);
      expect(signInWaitSeconds(db, BIZ, "bina", at)).toBe(0);
      // A right password clears the count.
      clearWrongPasswords(db, BIZ, "bina");
      expect(recordWrongPassword(db, BIZ, "bina", at).failures).toBe(1);
      // A made-up name is counted the same way, so the answers do not tell names apart.
      for (let i = 1; i <= 5; i++) recordWrongPassword(db, BIZ, "nobody-here", at);
      expect(signInWaitSeconds(db, BIZ, "nobody-here", at)).toBe(1);
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 B3, B5, B10, B11, B12: a bill that makes no sense is refused in plain words", () => {
  it("fractions of whole pieces, made-up and switched-off items, oversize discounts, zero totals, 501 lines, bad numbers, dates and states", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Sane Customer", "customer");
      const item = makeGoods(db, "Whole Piece Item", 1800, 1_000_000);
      const base = { businessId: BIZ, voucherType: "sales" as const, voucherDate: "2026-12-10", partyId: cust.id };
      const line = { itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 };
      const save = (over: Record<string, unknown>, lineOver: Record<string, unknown> = {}) => createItemVoucher(db, { ...base, lines: [{ ...line, ...lineOver }], ...over } as never);
      const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;

      expect(() => save({}, { qtyMilli: 2_500 })).toThrow(/Whole Piece Item is counted in whole [A-Z]+, so 2\.5 cannot be entered/);
      expect(() => save({}, { qtyMilli: 1 })).toThrow(/counted in whole/);
      expect(() => save({}, { itemId: "itm_made_up" })).toThrow(/Line 1: choose an item from the list/);
      expect(() => save({}, { discountPaise: 99_999_900 })).toThrow(/the discount \(Rs 999999\.00\) is more than the line itself \(Rs 100\.00\)/);
      let code = "";
      try {
        save({}, { rateTenK: 0 });
      } catch (e) {
        code = (e as { code?: string }).code ?? "";
        expect((e as Error).message).toMatch(/comes to Rs 0\.00. Confirm that it is free of charge/);
      }
      expect(code).toBe("FREE_OF_CHARGE_CONFIRM");
      expect(save({ confirmFreeOfCharge: true }, { rateTenK: 0 }).voucher.grandTotalPaise).toBe(0);
      expect(() => createItemVoucher(db, { ...base, lines: Array.from({ length: 501 }, () => line) })).toThrow(/at most 500 lines; this one has 501/);
      expect(() => save({ voucherNumber: "<script>alert(1)</script>" })).toThrow(/bill number can have up to 30 letters, digits/);
      expect(() => save({ voucherNumber: "A".repeat(400) })).toThrow(/up to 30 letters/);
      expect(() => save({ dueDate: "2026-12-01" })).toThrow(/due date cannot be before the bill date/);
      expect(() => save({ placeOfSupplyStateCode: "ZZ" })).toThrow(/place of supply from the list of states/);
      expect(() => save({ placeOfSupplyStateCode: "99" })).toThrow(/place of supply from the list of states/);
      expect(() => save({ partyId: "pty_made_up" })).toThrow(/Choose the party from the list/);
      // A switched-off item or party cannot be billed.
      sqlite.prepare("UPDATE items SET is_active = 0 WHERE id = ?").run(item.id);
      expect(() => save({})).toThrow(/Whole Piece Item is switched off/);
      sqlite.prepare("UPDATE items SET is_active = 1 WHERE id = ?").run(item.id);
      sqlite.prepare("UPDATE parties SET is_active = 0 WHERE id = ?").run(cust.id);
      expect(() => save({})).toThrow(/Sane Customer is switched off/);
      sqlite.prepare("UPDATE parties SET is_active = 1 WHERE id = ?").run(cust.id);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n).toBe(before + 1);
      // A sale under reverse charge charges no tax to the customer.
      const rcm = save({ isReverseCharge: true });
      expect(rcm.voucher).toMatchObject({ grandTotalPaise: 10_000, cgstTotalPaise: 0, sgstTotalPaise: 0, igstTotalPaise: 0 });
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 B9 and B10: items and parties", () => {
  it("B9: goods in stock cannot become a service; no two items share a name; opening stock and stock added at no cost are not changed silently", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Item Rule Customer", "customer");
      const item = makeGoods(db, "Rule Item", 0, 10_000);
      expect(() => updateItem(db, BIZ, item.id, { itemType: "service" })).toThrow(/Rule Item has stock \(10\). Bring its stock to zero/);
      expect(() => makeGoods(db, " rule  ITEM ", 0, 0)).toThrow(/An item named "Rule Item" already exists/);
      const other = makeGoods(db, "Other Rule Item", 0, 0);
      expect(() => updateItem(db, BIZ, other.id, { name: "Rule Item" })).toThrow(/already exists/);
      // Before anything else has moved, opening stock can be corrected; after a sale it cannot be changed quietly.
      createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 2_000, rateTenK: 1_000_000, gstRateBps: 0 }] });
      expect(() => updateItem(db, BIZ, item.id, { openingQtyMilli: 500_000 })).toThrow(/opening stock cannot be changed here. Use a stock adjustment/);
      // Stock added with no cost given asks first, saying what it would add to the stock value.
      updateItem(db, BIZ, other.id, { purchaseRateTenK: 12_000_000 });
      let code = "";
      try {
        recordStockAdjustment(db, BIZ, other.id, { adjustmentDate: "2026-12-10", adjustmentType: "increase", qtyMilli: 1_000_000, rateTenK: 0, reason: "found" } as never);
      } catch (e) {
        code = (e as { code?: string }).code ?? "";
        expect((e as Error).message).toMatch(/usual cost of Rs [0-9.]+ each, which adds Rs [0-9.]+ to the value of your stock/);
      }
      expect(code).toBe("ADJUSTMENT_RATE_CONFIRM");
      // An adjustment dated years ahead asks first, as a bill does.
      expect(() => recordStockAdjustment(db, BIZ, other.id, { adjustmentDate: "2031-01-01", adjustmentType: "increase", qtyMilli: 1_000, rateTenK: 1_000_000, reason: "x" } as never)).toThrow(/Confirm/);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("B10: a party's phone, state and registration must make sense; a party with unpaid bills keeps its side and is not switched off; M/s Asha Stores is Asha Stores", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const mk = (over: Record<string, unknown>) => createParty(db, BIZ, partyInputSchema.parse({ name: "Rule Party", type: "customer", ...over }));
      expect(() => mk({ phone: "call me maybe" })).toThrow(/Enter the phone number in digits/);
      expect(() => mk({ phone: "123" })).toThrow(/Enter the phone number in digits/);
      expect(() => mk({ stateCode: "00" })).toThrow(/Choose the state from the list/);
      expect(() => mk({ gstRegistrationType: "regular" })).toThrow(/needs its GSTIN/);
      const asha = mk({ name: "Asha Stores", phone: "98110 00001" });
      expect(() => mk({ name: "M/s Asha Stores" })).toThrow(/A party named "Asha Stores" already exists/);
      const item = makeGoods(db, "Party Rule Item", 0, 10_000);
      createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: asha.id, lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 0 }] });
      expect(() => updateParty(db, BIZ, asha.id, { type: "supplier" })).toThrow(/Asha Stores has 1 unpaid sales bill. Choose "Both" instead/);
      expect(() => updateParty(db, BIZ, asha.id, { isActive: false })).toThrow(/still has a balance of Rs 100\.00/);
      expect(updateParty(db, BIZ, asha.id, { type: "both" }).type).toBe("both");
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Round 6 B8: the backup copy", () => {
  it("is a whole, usable copy of the books without the AI key; the books themselves keep the key", async () => {
    const { db, sqlite, dbPath, cleanup } = setupTempDb();
    try {
      makeParty(db, "Backup Customer", "customer");
      sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES ('set_ai', ?, 'ai_config', ?, ?)").run(BIZ, JSON.stringify({ apiKey: "SECRET-KEY-123456", model: "some-model" }), new Date().toISOString());
      const copy = await snapshotDataFile(dbPath);
      expect(copy.includes(Buffer.from("SECRET-KEY-123456"))).toBe(false);
      expect(copy.subarray(0, 15).toString()).toBe("SQLite format 3");
      // The copy opens and holds the books and the rest of the AI settings.
      const tmp = `${dbPath}.copy`;
      fs.writeFileSync(tmp, copy);
      const opened = new Database(tmp, { readonly: true });
      expect((opened.prepare("SELECT COUNT(*) AS n FROM parties WHERE name = 'Backup Customer'").get() as { n: number }).n).toBe(1);
      expect(JSON.parse((opened.prepare("SELECT value_json AS v FROM settings WHERE key = 'ai_config'").get() as { v: string }).v)).toEqual({ model: "some-model" });
      opened.close();
      // The live books are untouched.
      expect(JSON.parse((sqlite.prepare("SELECT value_json AS v FROM settings WHERE key = 'ai_config'").get() as { v: string }).v).apiKey).toBe("SECRET-KEY-123456");
    } finally {
      cleanup();
    }
  });
});


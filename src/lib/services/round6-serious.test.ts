import { describe, expect, it } from "vitest";
import { computeLineGst } from "../accounting/gst.ts";
import { clearWrongPasswords, recordWrongPassword, signInWaitSeconds, waitSecondsAfter } from "../auth.ts";
import { setOwnerPassword } from "../auth.ts";
import { createItemVoucher } from "./vouchers.ts";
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


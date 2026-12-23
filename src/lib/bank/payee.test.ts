import { describe, expect, it } from "vitest";
import { extractPayee, payeeNameKey } from "./payee.ts";
import { PAYEE_NARRATIONS } from "./payee-narrations.ts";

describe("Round 5: reading the payee out of a bank line", () => {
  for (const c of PAYEE_NARRATIONS) {
    it(`reads "${c.text}"`, () => {
      const p = extractPayee(c.text);
      expect(p.channel).toBe(c.channel);
      expect(p.payeeName).toBe(c.name);
      if (c.upiId) expect(p.upiId).toBe(c.upiId);
      if (c.ifsc) expect(p.ifsc).toBe(c.ifsc);
      if (c.reference) expect(p.reference).toBe(c.reference);
    });
  }

  it("the name never carries the reference number, so the same payee has the same key every time", () => {
    const a = extractPayee("NEFT SBINN52026040207265132 FUTURA POLYMERS LTD");
    const b = extractPayee("NEFT-SBIN0001234-FUTURA POLYMERS LTD-N092260000999999");
    const c = extractPayee("UPI/CR/402100001111/Futura Polymers Limited/HDFC/futura@hdfcbank");
    expect(payeeNameKey(a)).toBe("n:futura polymers");
    expect(payeeNameKey(b)).toBe(payeeNameKey(a));
    expect(payeeNameKey(c)).toBe(payeeNameKey(a));
    expect(a.payeeName).not.toMatch(/\d{6,}/);
  });
});

import { describe, expect, it } from "vitest";
import { numberProblem, parseQtyToMilli, parseRateToTenK, parseRupeesToPaise, toAsciiDigits } from "./money.ts";

describe("Round 6 B3: numbers as people type them", () => {
  it("digits of Indian languages are read as numbers", () => {
    expect(toAsciiDigits("१२३४५६७८९०")).toBe("1234567890");
    expect(parseQtyToMilli("२.५")).toBe(2_500);
    expect(parseRateToTenK("४५०")).toBe(4_500_000);
    expect(parseRupeesToPaise("১,২৩৪.৫০")).toBe(123_450); // Bengali
    expect(parseQtyToMilli("૧૨")).toBe(12_000); // Gujarati
    expect(parseQtyToMilli("௧௦")).toBe(10_000); // Tamil
    expect(parseQtyToMilli("12")).toBe(12_000);
  });

  it("a box whose value cannot be read says why, in plain words", () => {
    expect(numberProblem("")).toBeNull();
    expect(numberProblem("12.5")).toBeNull();
    expect(numberProblem("१२")).toBeNull();
    expect(numberProblem("1,250.00")).toBeNull();
    expect(numberProblem("abc")).toMatch(/Type a number/);
    expect(numberProblem("12 pcs")).toMatch(/Type a number/);
    expect(numberProblem("-5")).toMatch(/cannot be less than zero/);
    expect(numberProblem("1.2.3")).toMatch(/Type a number/);
  });
});

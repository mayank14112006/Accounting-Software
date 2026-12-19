import { describe, expect, it } from "vitest";
import {
  amountInWordsINR,
  formatBps,
  formatDateDDMMYYYY,
  formatINR,
  formatQty,
  formatRate,
  parsePercentToBps,
  parseQtyToMilli,
  parseRateToTenK,
  parseRupeesToPaise,
  qtyTimesRateToPaise,
  roundHalfUpDiv,
  roundToNearestRupee,
} from "./money.ts";

describe("money, rounding, and Indian formatting helpers", () => {
  it("rounds half-up symmetrically without floating-point drift", () => {
    expect(roundHalfUpDiv(1, 2)).toBe(1);
    expect(roundHalfUpDiv(3, 2)).toBe(2);
    expect(roundHalfUpDiv(-1, 2)).toBe(-1);
    expect(roundHalfUpDiv(-3, 2)).toBe(-2);
    expect(roundHalfUpDiv(4, 10)).toBe(0);
    expect(roundHalfUpDiv(5, 10)).toBe(1);
    // BigInt exact multiplication
    expect(roundHalfUpDiv(1005n * 900n, 10000n)).toBe(90); // 90.45 -> 90
    expect(roundHalfUpDiv(1006n * 900n, 10000n)).toBe(91); // 90.54 -> 91
  });

  it("rounds invoice totals to nearest whole rupee", () => {
    expect(roundToNearestRupee(123449)).toEqual({ roundedPaise: 123400, roundOffPaise: -49 });
    expect(roundToNearestRupee(123450)).toEqual({ roundedPaise: 123500, roundOffPaise: 50 });
    expect(roundToNearestRupee(123400)).toEqual({ roundedPaise: 123400, roundOffPaise: 0 });
  });

  it("computes qty * rate cleanly in integer paise", () => {
    // 1.500 * ₹100.2500 = ₹150.375 -> 15038 paise (half-up)
    expect(qtyTimesRateToPaise(1500, 1002500)).toBe(15038);
    // 0.1 * 0.2 classic float trap: 0.100 * ₹0.2000 = ₹0.02 = 2 paise
    expect(qtyTimesRateToPaise(100, 2000)).toBe(2);
    // 3 * ₹33.3333 = ₹99.9999 -> 10000 paise
    expect(qtyTimesRateToPaise(3000, 333333)).toBe(10000);
  });

  it("parses decimal strings strictly without floats", () => {
    expect(parseRupeesToPaise("1,23,456.78")).toBe(12345678);
    expect(parseRupeesToPaise("19.99")).toBe(1999);
    expect(parseRupeesToPaise("10.005")).toBe(1001);
    expect(parseQtyToMilli("2.5")).toBe(2500);
    expect(parseRateToTenK("123.4567")).toBe(1234567);
    expect(parsePercentToBps("18")).toBe(1800);
    expect(parsePercentToBps("2.5")).toBe(250);
    expect(parsePercentToBps("0.25")).toBe(25);
  });

  it("formats INR with Indian digit grouping and Dr/Cr suffix", () => {
    expect(formatINR(12345600)).toBe("₹1,23,456.00");
    expect(formatINR(12345678900, { side: "dr" })).toBe("₹12,34,56,789.00 Dr");
    expect(formatINR(50000, { side: "cr" })).toBe("₹500.00 Cr");
    expect(formatINR(0)).toBe("₹0.00");
    expect(formatINR(-15050)).toBe("-₹150.50");
  });

  it("formats quantities, rates, percentages, and DD/MM/YYYY dates", () => {
    expect(formatQty(2500)).toBe("2.5");
    expect(formatQty(10000)).toBe("10");
    expect(formatRate(1234567)).toBe("₹123.4567");
    expect(formatRate(500000)).toBe("₹50.00");
    expect(formatBps(1800)).toBe("18%");
    expect(formatBps(250)).toBe("2.5%");
    expect(formatDateDDMMYYYY("2026-12-19")).toBe("19/12/2026");
  });

  it("converts amounts into Indian words (thousand, lakh, crore)", () => {
    expect(amountInWordsINR(0)).toBe("Rupees Zero Only");
    expect(amountInWordsINR(12345600)).toBe(
      "Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six Only"
    );
    expect(amountInWordsINR(12345650)).toBe(
      "Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six and Fifty Paise Only"
    );
    expect(amountInWordsINR(2500000000)).toBe("Rupees Two Crore Fifty Lakh Only");
  });
});

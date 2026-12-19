import { describe, expect, it } from "vitest";
import {
  computeGstinCheckDigit,
  computeInvoiceTotals,
  computeLineGst,
  isInterstateSupply,
  validateGstin,
  validatePan,
} from "./gst.ts";

describe("GST calculation and GSTIN validation", () => {
  it("validates GSTIN format AND official mod-36 checksum", () => {
    const base14 = "07AAPFU0939F1Z";
    const check = computeGstinCheckDigit(base14);
    const validGstin = `${base14}${check}`;

    expect(validateGstin(validGstin)).toEqual({
      valid: true,
      normalized: validGstin,
      stateCode: "07",
      pan: "AAPFU0939F",
    });

    // Wrong checksum character
    const wrongCheck = check === "0" ? "1" : "0";
    expect(validateGstin(`${base14}${wrongCheck}`).valid).toBe(false);
    // Bad format
    expect(validateGstin("07INVALID").valid).toBe(false);
    expect(validatePan("AAPFU0939F")).toBe(true);
    expect(validatePan("BADPAN")).toBe(false);
  });

  it("determines intra-state vs inter-state place of supply", () => {
    expect(isInterstateSupply("07", "07")).toBe(false);
    expect(isInterstateSupply("07", "27")).toBe(true);
  });

  it("computes intra-state CGST + SGST and inter-state IGST accurately", () => {
    const intra = computeLineGst({
      qtyMilli: 2000, // 2
      rateTenK: 5000000, // ₹500
      gstRateBps: 1800, // 18%
      isInterstate: false,
    });
    expect(intra.taxableValuePaise).toBe(100000);
    expect(intra.cgstPaise).toBe(9000);
    expect(intra.sgstPaise).toBe(9000);
    expect(intra.igstPaise).toBe(0);
    expect(intra.lineTotalPaise).toBe(118000);

    const inter = computeLineGst({
      qtyMilli: 2000,
      rateTenK: 5000000,
      gstRateBps: 1800,
      isInterstate: true,
    });
    expect(inter.cgstPaise).toBe(0);
    expect(inter.sgstPaise).toBe(0);
    expect(inter.igstPaise).toBe(18000);
    expect(inter.lineTotalPaise).toBe(118000);
  });

  it("handles tax-inclusive pricing with exact paise identity", () => {
    const line = computeLineGst({
      qtyMilli: 1000,
      rateTenK: 1180000, // ₹118.0000 inclusive of 18%
      gstRateBps: 1800,
      isTaxInclusive: true,
      isInterstate: false,
    });
    expect(line.taxableValuePaise).toBe(10000);
    expect(line.cgstPaise).toBe(900);
    expect(line.sgstPaise).toBe(900);
    expect(line.lineTotalPaise).toBe(11800);

    // Odd inclusive amount (₹100 incl. 18% GST)
    const odd = computeLineGst({
      qtyMilli: 1000,
      rateTenK: 1000000,
      gstRateBps: 1800,
      isTaxInclusive: true,
      isInterstate: false,
    });
    expect(odd.taxableValuePaise + odd.cgstPaise + odd.sgstPaise + odd.cessPaise).toBe(10000);
    expect(odd.lineTotalPaise).toBe(10000);
  });

  it("supports Cess, exempt/nil-rated/non-GST, and composition Bill of Supply", () => {
    const withCess = computeLineGst({
      qtyMilli: 1000,
      rateTenK: 10000000, // ₹1000
      gstRateBps: 2800, // 28%
      cessRateBps: 1200, // 12%
      isInterstate: true,
    });
    expect(withCess.igstPaise).toBe(28000);
    expect(withCess.cessPaise).toBe(12000);
    expect(withCess.lineTotalPaise).toBe(140000);

    const exempt = computeLineGst({
      qtyMilli: 1000,
      rateTenK: 5000000,
      gstRateBps: 1800,
      taxability: "exempt",
      isInterstate: false,
    });
    expect(exempt.totalTaxPaise).toBe(0);
    expect(exempt.lineTotalPaise).toBe(50000);

    const bos = computeLineGst({
      qtyMilli: 1000,
      rateTenK: 5000000,
      gstRateBps: 1800,
      isInterstate: false,
      isTaxExemptDocument: true,
    });
    expect(bos.totalTaxPaise).toBe(0);
  });

  it("sums per-line taxes and computes invoice-level round-off", () => {
    const l1 = computeLineGst({
      qtyMilli: 1000,
      rateTenK: 1003300, // ₹100.33
      gstRateBps: 500, // 5% -> 2.5% each = 2.51 each = 5.02 -> 105.35
      isInterstate: false,
    });
    const l2 = computeLineGst({
      qtyMilli: 1000,
      rateTenK: 2001000, // ₹200.10
      gstRateBps: 1200, // 12% -> 6% each = 12.01 each = 24.02 -> 224.12
      isInterstate: false,
    });
    const totals = computeInvoiceTotals([l1, l2], true);
    expect(totals.totalBeforeRoundOffPaise).toBe(l1.lineTotalPaise + l2.lineTotalPaise);
    expect(totals.grandTotalPaise % 100).toBe(0);
    expect(totals.totalBeforeRoundOffPaise + totals.roundOffPaise).toBe(totals.grandTotalPaise);
  });
});

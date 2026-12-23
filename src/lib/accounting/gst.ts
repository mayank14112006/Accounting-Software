import {
  BPS_SCALE,
  assertSafeInt,
  qtyTimesRateToPaise,
  roundHalfUpDiv,
  roundToNearestRupee,
} from "./money.ts";

export type Taxability = "taxable" | "exempt" | "nil_rated" | "non_gst";

const GSTIN_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;

/**
 * Compute official Indian GSTIN mod-36 check character for the first 14 characters.
 */
export function computeGstinCheckDigit(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const ch = first14[i] ?? "";
    const codePoint = GSTIN_CHARS.indexOf(ch);
    if (codePoint === -1) {
      throw new Error(`Invalid character in GSTIN: ${ch}`);
    }
    const factor = i % 2 === 0 ? 1 : 2;
    const product = codePoint * factor;
    const quotient = Math.floor(product / 36);
    const remainder = product % 36;
    sum += quotient + remainder;
  }
  const checkIndex = (36 - (sum % 36)) % 36;
  return GSTIN_CHARS[checkIndex] ?? "0";
}

export interface GstinValidationResult {
  valid: boolean;
  normalized: string;
  stateCode?: string;
  pan?: string;
  error?: string;
}

/**
 * Validate an Indian GSTIN by both format AND mod-36 checksum.
 */
export function validateGstin(input: string): GstinValidationResult {
  const normalized = input.trim().toUpperCase();
  if (!normalized) {
    return { valid: false, normalized, error: "GSTIN is empty" };
  }
  if (normalized.length !== 15) {
    return { valid: false, normalized, error: "GSTIN must be 15 characters" };
  }
  if (!GSTIN_REGEX.test(normalized)) {
    return { valid: false, normalized, error: "Invalid GSTIN format" };
  }
  const expected = computeGstinCheckDigit(normalized.slice(0, 14));
  const actual = normalized[14];
  if (expected !== actual) {
    return {
      valid: false,
      normalized,
      error: `Invalid GSTIN checksum (expected ${expected}, got ${actual})`,
    };
  }
  return {
    valid: true,
    normalized,
    stateCode: normalized.slice(0, 2),
    pan: normalized.slice(2, 12),
  };
}

export function validatePan(input: string): boolean {
  return PAN_REGEX.test(input.trim().toUpperCase());
}

/**
 * Determine if supply is inter-state (IGST) vs intra-state (CGST + SGST).
 */
export function isInterstateSupply(
  businessStateCode: string,
  placeOfSupplyStateCode: string
): boolean {
  return businessStateCode.trim().padStart(2, "0") !== placeOfSupplyStateCode.trim().padStart(2, "0");
}

export interface LineGstInput {
  qtyMilli: number;
  rateTenK: number;
  discountPaise?: number;
  gstRateBps: number;
  cessRateBps?: number;
  taxability?: Taxability;
  isTaxInclusive?: boolean;
  isInterstate: boolean;
  /** Composition / Bill of Supply disables tax collection */
  isTaxExemptDocument?: boolean;
}

export interface LineGstResult {
  grossAmountPaise: number;
  discountPaise: number;
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
  totalTaxPaise: number;
  lineTotalPaise: number;
}

/**
 * Compute per-line GST using strictly integer math & single half-up rounding helper.
 *
 * Exclusive rule:
 * - netBeforeTax = qty * rate - discount
 * - taxable = netBeforeTax
 * - intra-state: cgst = round(taxable * (gstRateBps/2) / 10000), sgst = round(taxable * (gstRateBps/2) / 10000)
 *   (or if gstRateBps is odd, split exact total tax so cgst = round(total/2), sgst = total - cgst)
 * - inter-state: igst = round(taxable * gstRateBps / 10000)
 * - cess = round(taxable * cessRateBps / 10000)
 *
 * Inclusive rule:
 * - netInclusive = qty * rate - discount
 * - taxable = round(netInclusive * 10000 / (10000 + gstRateBps + cessRateBps))
 * - totalTax = netInclusive - taxable
 * - cess derived proportionally; remaining gst split into igst or cgst+sgst so
 *   taxable + cgst + sgst + igst + cess === netInclusive (exact paise identity!).
 */
export function computeLineGst(input: LineGstInput): LineGstResult {
  const grossAmountPaise = qtyTimesRateToPaise(input.qtyMilli, input.rateTenK);
  const discountPaise = assertSafeInt(input.discountPaise ?? 0, "discountPaise");
  if (discountPaise < 0) {
    throw new Error("Line discount cannot be negative");
  }
  const netAmountPaise = grossAmountPaise - discountPaise;
  if (netAmountPaise < 0) {
    throw new Error("Line discount cannot exceed gross amount");
  }

  const taxability = input.taxability ?? "taxable";
  const effectiveGstBps =
    input.isTaxExemptDocument || taxability !== "taxable"
      ? 0
      : assertSafeInt(input.gstRateBps, "gstRateBps");
  const effectiveCessBps =
    input.isTaxExemptDocument || taxability !== "taxable"
      ? 0
      : assertSafeInt(input.cessRateBps ?? 0, "cessRateBps");

  if (effectiveGstBps === 0 && effectiveCessBps === 0) {
    return {
      grossAmountPaise,
      discountPaise,
      taxableValuePaise: netAmountPaise,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
      cessPaise: 0,
      totalTaxPaise: 0,
      lineTotalPaise: netAmountPaise,
    };
  }

  if (input.isTaxInclusive) {
    const denom = BigInt(BPS_SCALE + effectiveGstBps + effectiveCessBps);
    let taxableValuePaise = roundHalfUpDiv(BigInt(netAmountPaise) * BigInt(BPS_SCALE), denom);
    let totalTaxPaise = netAmountPaise - taxableValuePaise;

    let cessPaise = 0;
    let gstPaise = totalTaxPaise;
    if (effectiveCessBps > 0) {
      cessPaise = roundHalfUpDiv(
        BigInt(taxableValuePaise) * BigInt(effectiveCessBps),
        BigInt(BPS_SCALE)
      );
      if (cessPaise > totalTaxPaise) cessPaise = totalTaxPaise;
      gstPaise = totalTaxPaise - cessPaise;
    }

    let cgstPaise = 0;
    let sgstPaise = 0;
    let igstPaise = 0;
    if (input.isInterstate) {
      igstPaise = gstPaise;
    } else {
      // B6: CGST and SGST are always the same amount. Half the tax is worked out once and used for
      // both; when the tax is an odd number of paise, the taxable value takes the paisa.
      const half = Math.floor(gstPaise / 2);
      cgstPaise = half;
      sgstPaise = half;
      if (half * 2 !== gstPaise) {
        taxableValuePaise += gstPaise - half * 2;
        totalTaxPaise = netAmountPaise - taxableValuePaise;
      }
    }

    return {
      grossAmountPaise,
      discountPaise,
      taxableValuePaise,
      cgstPaise,
      sgstPaise,
      igstPaise,
      cessPaise,
      totalTaxPaise,
      lineTotalPaise: netAmountPaise,
    };
  }

  // Tax-exclusive calculation
  const taxableValuePaise = netAmountPaise;
  const cessPaise =
    effectiveCessBps > 0
      ? roundHalfUpDiv(BigInt(taxableValuePaise) * BigInt(effectiveCessBps), BigInt(BPS_SCALE))
      : 0;

  let cgstPaise = 0;
  let sgstPaise = 0;
  let igstPaise = 0;
  if (input.isInterstate) {
    igstPaise = roundHalfUpDiv(
      BigInt(taxableValuePaise) * BigInt(effectiveGstBps),
      BigInt(BPS_SCALE)
    );
  } else {
    if (effectiveGstBps % 2 === 0) {
      const halfRate = BigInt(effectiveGstBps / 2);
      cgstPaise = roundHalfUpDiv(BigInt(taxableValuePaise) * halfRate, BigInt(BPS_SCALE));
      sgstPaise = cgstPaise;
    } else {
      const totalGst = roundHalfUpDiv(
        BigInt(taxableValuePaise) * BigInt(effectiveGstBps),
        BigInt(BPS_SCALE)
      );
      // B6: the same half for both, so CGST and SGST never differ by a paisa.
      cgstPaise = Math.floor(totalGst / 2);
      sgstPaise = cgstPaise;
    }
  }

  const totalTaxPaise = cgstPaise + sgstPaise + igstPaise + cessPaise;
  return {
    grossAmountPaise,
    discountPaise,
    taxableValuePaise,
    cgstPaise,
    sgstPaise,
    igstPaise,
    cessPaise,
    totalTaxPaise,
    lineTotalPaise: taxableValuePaise + totalTaxPaise,
  };
}

export interface InvoiceTotals {
  subtotalPaise: number;
  discountTotalPaise: number;
  taxableTotalPaise: number;
  cgstTotalPaise: number;
  sgstTotalPaise: number;
  igstTotalPaise: number;
  cessTotalPaise: number;
  totalBeforeRoundOffPaise: number;
  roundOffPaise: number;
  grandTotalPaise: number;
}

/**
 * Sum per-line GST results and compute invoice-level round-off to nearest ₹1.
 */
export function computeInvoiceTotals(
  lines: readonly LineGstResult[],
  applyRoundOff = true
): InvoiceTotals {
  let subtotalPaise = 0;
  let discountTotalPaise = 0;
  let taxableTotalPaise = 0;
  let cgstTotalPaise = 0;
  let sgstTotalPaise = 0;
  let igstTotalPaise = 0;
  let cessTotalPaise = 0;
  let totalBeforeRoundOffPaise = 0;

  for (const line of lines) {
    subtotalPaise += line.grossAmountPaise;
    discountTotalPaise += line.discountPaise;
    taxableTotalPaise += line.taxableValuePaise;
    cgstTotalPaise += line.cgstPaise;
    sgstTotalPaise += line.sgstPaise;
    igstTotalPaise += line.igstPaise;
    cessTotalPaise += line.cessPaise;
    totalBeforeRoundOffPaise += line.lineTotalPaise;
  }

  if (!applyRoundOff) {
    return {
      subtotalPaise,
      discountTotalPaise,
      taxableTotalPaise,
      cgstTotalPaise,
      sgstTotalPaise,
      igstTotalPaise,
      cessTotalPaise,
      totalBeforeRoundOffPaise,
      roundOffPaise: 0,
      grandTotalPaise: totalBeforeRoundOffPaise,
    };
  }

  const { roundedPaise, roundOffPaise } = roundToNearestRupee(totalBeforeRoundOffPaise);
  return {
    subtotalPaise,
    discountTotalPaise,
    taxableTotalPaise,
    cgstTotalPaise,
    sgstTotalPaise,
    igstTotalPaise,
    cessTotalPaise,
    totalBeforeRoundOffPaise,
    roundOffPaise,
    grandTotalPaise: roundedPaise,
  };
}

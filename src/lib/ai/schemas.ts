import { z } from "zod";
import { computeInvoiceTotals, computeLineGst, isInterstateSupply } from "../accounting/gst.ts";
import {
  parsePercentToBps,
  parseQtyToMilli,
  parseRateToTenK,
  parseRupeesToPaise,
} from "../accounting/money.ts";

export const extractedBillLineSchema = z.object({
  name: z.string().min(1),
  hsnSac: z.string().optional().nullable(),
  qty: z.number().positive(),
  unit: z.string().optional().nullable(),
  rate: z.number().min(0),
  discount: z.number().min(0).default(0),
  gstRatePercent: z.number().min(0).max(100).default(0),
  cessRatePercent: z.number().min(0).max(100).default(0),
  confidence: z.number().min(0).max(1).default(0.7),
  // Tracked fields the bill prints for the line: batch and dates, serial or IMEI numbers, and
  // anything else such as size or colour. Only what is printed; never guessed.
  batchNo: z.string().max(60).optional().nullable(),
  expiryDate: z.string().max(10).optional().nullable(),
  mfgDate: z.string().max(10).optional().nullable(),
  serialNumbers: z.array(z.string().max(60)).max(500).optional().nullable(),
  details: z.record(z.string().max(120)).optional().nullable(),
});

const optText = z.string().optional().nullable();

/** One side of a bill as printed: who issued it, or who it is made out to. */
export const billSideSchema = z.object({
  name: optText,
  gstin: optText,
  address: optText,
  city: optText,
  stateCode: optText,
  pincode: optText,
  phone: optText,
  email: optText,
  pan: optText,
  bankName: optText,
  bankAccountLast4: optText,
  ifsc: optText,
});
export type BillSide = z.infer<typeof billSideSchema>;

export const extractedBillSchema = z.object({
  documentKind: z.enum(["purchase_bill", "sales_bill"]).default("purchase_bill"),
  /** Who issued the bill and who it is made out to. The code, not the AI, decides from these whose bill it is. */
  seller: billSideSchema.optional().nullable(),
  buyer: billSideSchema.optional().nullable(),
  /** Whether the bill itself says it was paid ("cash", "paid") or is on credit. */
  paymentMode: z.enum(["cash", "credit", "unknown"]).optional().nullable(),
  amountPaid: z.number().min(0).optional().nullable(),
  /** How many separate bills the uploaded file holds. More than one is not read as a single bill. */
  billsInFile: z.number().int().min(1).optional().nullable(),
  /** Payment terms printed on the bill: a due date, or a number of credit days ("Credit 30 days"). */
  dueDate: z.string().optional().nullable(),
  creditDays: z.number().int().min(0).max(3650).optional().nullable(),
  partyName: z.string().optional().nullable(),
  partyGstin: z.string().optional().nullable(),
  billNumber: z.string().optional().nullable(),
  billDate: z.string().optional().nullable(), // YYYY-MM-DD preferred
  placeOfSupplyStateCode: z.string().optional().nullable(),
  isReverseCharge: z.boolean().default(false),
  lines: z.array(extractedBillLineSchema).min(1),
  extractedTotal: z.number().min(0).optional().nullable(),
  confidence: z
    .object({
      partyName: z.number().min(0).max(1).default(0.7),
      partyGstin: z.number().min(0).max(1).default(0.7),
      billNumber: z.number().min(0).max(1).default(0.7),
      billDate: z.number().min(0).max(1).default(0.7),
      extractedTotal: z.number().min(0).max(1).default(0.7),
    })
    .default({
      partyName: 0.7,
      partyGstin: 0.7,
      billNumber: 0.7,
      billDate: 0.7,
      extractedTotal: 0.7,
    }),
});

export type ExtractedBill = z.infer<typeof extractedBillSchema>;

export const bankAiSuggestionSchema = z.object({
  suggestions: z.array(
    z.object({
      rowId: z.string().min(1),
      accountCodeOrName: z.string().min(1),
      voucherType: z.enum(["receipt", "payment", "contra", "journal"]),
      confidence: z.number().min(0).max(1).default(0.5),
    })
  ),
});

export type BankAiSuggestion = z.infer<typeof bankAiSuggestionSchema>;

export const extractedBankPdfSchema = z.object({
  openingBalance: z.number().optional().nullable(),
  closingBalance: z.number().optional().nullable(),
  rows: z.array(
    z.object({
      date: z.string().min(1), // YYYY-MM-DD or DD/MM/YYYY
      narration: z.string().min(1),
      referenceNo: z.string().optional().nullable(),
      debit: z.number().min(0).default(0),
      credit: z.number().min(0).default(0),
      balance: z.number().optional().nullable(),
    })
  ),
});

export type ExtractedBankPdf = z.infer<typeof extractedBankPdfSchema>;

/**
 * Masks long account-like digit sequences (9–18 digits) before sending text to Gemini.
 */
export function maskSensitiveNumbers(text: string): string {
  return text.replace(/\b(\d{5,14})(\d{4})\b/g, (_match, prefix: string, last4: string) => {
    return `${"X".repeat(prefix.length)}${last4}`;
  });
}

/**
 * Rough cost estimator in micro-USD (1 USD = 1,000,000 micro-USD) for Flash-class models.
 * Default assumption: ~$0.15 / 1M input tokens, ~$0.60 / 1M output tokens.
 */
export function estimateGeminiCostMicroUsd(inputTokens: number, outputTokens: number): number {
  const inCost = (Math.max(0, inputTokens) * 150) / 1000000;
  const outCost = (Math.max(0, outputTokens) * 600) / 1000000;
  return Math.round((inCost + outCost) * 1000);
}

/**
 * Non-negotiable AI rule: CODE recomputes every line total, tax, and invoice grand total.
 * If AI's extracted total differs from code's computed total (by > ₹1 round-off margin or any paisa
 * after round-off), `hasTotalMismatch = true` is flagged for human review.
 */
export function verifyAndRecomputeBill(
  extracted: ExtractedBill,
  businessStateCode: string
): {
  aiTotalPaise: number | null;
  computedTotalPaise: number;
  hasTotalMismatch: boolean;
  computedLines: Array<{
    taxableValuePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    cessPaise: number;
    lineTotalPaise: number;
  }>;
} {
  const pos = extracted.placeOfSupplyStateCode?.trim() || businessStateCode;
  const isInterstate = isInterstateSupply(businessStateCode, pos);

  const computedLines = extracted.lines.map((line) => {
    const qtyMilli = parseQtyToMilli(String(line.qty));
    const rateTenK = parseRateToTenK(String(line.rate));
    const discountPaise = parseRupeesToPaise(String(line.discount ?? 0));
    const gstRateBps = parsePercentToBps(String(line.gstRatePercent ?? 0));
    const cessRateBps = parsePercentToBps(String(line.cessRatePercent ?? 0));

    return computeLineGst({
      qtyMilli,
      rateTenK,
      discountPaise,
      gstRateBps,
      cessRateBps,
      isInterstate,
    });
  });

  const totals = computeInvoiceTotals(computedLines, true);
  const aiTotalPaise =
    extracted.extractedTotal !== null && extracted.extractedTotal !== undefined
      ? parseRupeesToPaise(String(extracted.extractedTotal))
      : null;

  // Compare against rounded total OR pre-round-off total (allow ₹1 natural invoice rounding)
  const hasTotalMismatch =
    aiTotalPaise !== null &&
    Math.abs(aiTotalPaise - totals.grandTotalPaise) > 100 &&
    Math.abs(aiTotalPaise - totals.totalBeforeRoundOffPaise) > 100;

  return {
    aiTotalPaise,
    computedTotalPaise: totals.grandTotalPaise,
    hasTotalMismatch,
    computedLines: computedLines.map((l) => ({
      taxableValuePaise: l.taxableValuePaise,
      cgstPaise: l.cgstPaise,
      sgstPaise: l.sgstPaise,
      igstPaise: l.igstPaise,
      cessPaise: l.cessPaise,
      lineTotalPaise: l.lineTotalPaise,
    })),
  };
}

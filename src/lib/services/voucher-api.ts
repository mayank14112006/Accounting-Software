import { postManualJournal } from "./journals.ts";
import { z } from "zod";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { postJournalVoucher } from "../accounting/engine.ts";
import { isValidIsoDate } from "../accounting/dates.ts";
import { ValidationError } from "../accounting/errors.ts";
import { computeLineGst } from "../accounting/gst.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import { createItemVoucher, createReceiptOrPayment, previewItemVoucherWarnings } from "./vouchers.ts";
import { resolveVoucherCustomisation } from "./customisation.ts";
import { assertVoucherFitsTradeDoc, linkVoucherToTradeDoc } from "./trade-docs.ts";
import { setVoucherCostCentre } from "./cost-centres.ts";

/**
 * What the "save voucher" address accepts, and the one function that posts it. The same function
 * is used when a voucher is saved directly and when one is approved later, so both go through
 * exactly the same checks.
 */

const itemLineSchema = z.object({
  itemId: z.string().optional().nullable(),
  accountId: z.string().optional().nullable(),
  description: z.string().max(300).optional().nullable(),
  hsnSac: z.string().max(16).optional().nullable(),
  qtyMilli: z.number().int().positive(),
  unitId: z.string().optional().nullable(),
  rateTenK: z.number().int().min(0),
  discountPaise: z.number().int().min(0).optional(),
  taxability: z.enum(["taxable", "exempt", "nil_rated", "non_gst"]).optional(),
  gstRateBps: z.number().int().min(0).max(10000),
  cessRateBps: z.number().int().min(0).max(10000).optional(),
  isTaxInclusive: z.boolean().optional(),
  customValues: z.record(z.unknown()).optional().nullable(),
  extras: z
    .object({
      freeQtyMilli: z.number().int().min(0).max(10_000_000_000).optional(),
      mrpPaise: z.number().int().min(0).max(9_999_999_999_00).optional(),
      discountBps: z.number().int().min(0).max(10000).optional(),
      batchNo: z.string().max(60).optional(),
      expiryDate: z.string().max(10).optional(),
      serialNo: z.string().max(120).optional(),
      godown: z.string().max(60).optional(),
      altUnitCode: z.string().max(12).optional(),
      mfgDate: z.string().max(10).optional(),
      warrantyUntil: z.string().max(10).optional(),
      altQtyMilli: z.number().int().min(0).max(10_000_000_000).optional(),
    })
    .optional()
    .nullable(),
});

const billAllocSchema = z.object({
  allocationType: z.enum(["against_ref", "new_ref", "advance", "on_account"]),
  billReferenceId: z.string().optional().nullable(),
  amountPaise: z.number().int().positive(),
  refNumber: z.string().optional().nullable(),
  dueDate: z.string().optional().nullable(),
});

const journalLineSchema = z.object({
  accountId: z.string().min(1),
  partyId: z.string().optional().nullable(),
  debitPaise: z.number().int().min(0),
  creditPaise: z.number().int().min(0),
  narration: z.string().optional().nullable(),
  /** For a line on a party's ledger: what the amount is against. On account when left out. */
  billChoice: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("on_account") }),
      z.object({ kind: z.literal("advance") }),
      z.object({ kind: z.literal("new_ref"), refNumber: z.string().max(30).optional().nullable(), dueDate: z.string().optional().nullable() }),
      z.object({ kind: z.literal("against_ref"), billReferenceId: z.string().min(1) }),
    ])
    .optional()
    .nullable(),
});

export const createVoucherSchema = z.object({
  voucherType: z.enum(VOUCHER_TYPES),
  voucherDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(isValidIsoDate, "Voucher date is not a valid calendar date."),
  voucherNumber: z.string().optional(),
  dueDate: z
    .string()
    .optional()
    .nullable()
    .refine((v) => !v || isValidIsoDate(v), "Due date is not a valid calendar date."),
  partyId: z.string().optional().nullable(),
  placeOfSupplyStateCode: z.string().optional(),
  isReverseCharge: z.boolean().optional(),
  supplyType: z.enum(["taxable", "exempt", "nil_rated", "non_gst"]).optional(),
  partyBillNo: z.string().optional().nullable(),
  partyBillDate: z
    .string()
    .optional()
    .nullable()
    .refine((v) => !v || isValidIsoDate(v), "Party bill date is not a valid calendar date."),
  referenceVoucherId: z.string().optional().nullable(),
  narration: z.string().max(500).optional().nullable(),
  idempotencyKey: z.string().optional().nullable(),
  applyRoundOff: z.boolean().optional(),
  previewWarnings: z.boolean().optional(),
  /** Stage 9: a cost centre to mark the voucher with. Information only. */
  costCentreId: z.string().max(60).optional().nullable(),
  confirmUnusualDate: z.boolean().optional(),
  /** "Yes, go negative", for a business whose negative-stock policy is Warn. */
  confirmNegativeStock: z.boolean().optional(),
  confirmCashBelowZero: z.boolean().optional(),
  /** B7: an approver's yes to a bill over the customer's credit limit. */
  confirmCreditLimit: z.boolean().optional(),
  /** B7: a bill stopped by a limit, sent to an approver instead of being posted. */
  sendForApproval: z.boolean().optional(),
  confirmFreeOfCharge: z.boolean().optional(),
  allowExpiredBatch: z.boolean().optional(),
  seriesId: z.string().optional().nullable(),
  /** Stage 4: the quotation, order, challan or goods receipt this bill is made from. */
  sourceDocId: z.string().optional().nullable(),
  customValues: z.record(z.unknown()).optional().nullable(),
  charges: z
    .array(
      z.object({
        chargeDefId: z.string().optional().nullable(),
        name: z.string().trim().min(1).max(60),
        accountId: z.string().min(1),
        calcType: z.enum(["percentage", "fixed"]),
        rateOrAmount: z.number().int().min(0).max(9_999_999_999),
        effect: z.enum(["add", "deduct"]),
        timing: z.enum(["before_tax", "after_tax"]),
        applyGst: z.boolean(),
        gstRateBps: z.number().int().min(0).max(10000),
      })
    )
    .max(20)
    .optional(),
  // Item vouchers
  lines: z.array(itemLineSchema).optional(),
  // Receipt / Payment
  cashBankAccountId: z.string().optional(),
  counterAccountId: z.string().optional().nullable(),
  amountPaise: z.number().int().positive().optional(),
  allocations: z.array(billAllocSchema).optional(),
  // Journal / Contra
  journalLines: z.array(journalLineSchema).optional(),
});

export type CreateVoucherBody = z.infer<typeof createVoucherSchema>;

/** The stored form of a key sent with a save from a screen. */
export function userIdempotencyKey(key: string): string {
  return key.startsWith("ui:") ? key : `ui:${key}`;
}

/** Leaves out what goods cost (the cost of goods sold on each line) for someone who may not see costs. */
export function withoutLineCosts<T extends { cogsPaise?: number | null }>(lines: readonly T[]): T[] {
  return lines.map((l) => ({ ...l, cogsPaise: 0 }));
}

/** Posts a voucher from a checked request body. Returns what the address answers with. */
export interface PostVoucherOptions {
  /** Someone who may approve has let the bill go over the customer's credit limit (B7). */
  allowOverCreditLimit?: boolean;
}

export function postVoucherBody(db: AppDb, businessId: string, input: CreateVoucherBody, options: PostVoucherOptions = {}): { status: number; json: Record<string, unknown> } {
  // A key sent by a person is kept apart from the keys the app makes for its own postings (uploads,
  // bank lines, recurring invoices), so it can never name one of those vouchers.
  const body: CreateVoucherBody = input.idempotencyKey ? { ...input, idempotencyKey: userIdempotencyKey(input.idempotencyKey) } : input;
  if (body.idempotencyKey && !body.previewWarnings) {
    const earlier = sqliteOf(db).prepare("SELECT voucher_type AS t FROM vouchers WHERE idempotency_key = ? AND business_id = ?").get(body.idempotencyKey, businessId) as { t: string } | undefined;
    if (earlier) {
      // The same save sent twice: answer with the voucher already made and change nothing about it.
      if (earlier.t !== body.voucherType) throw new ValidationError("This entry was already saved. Open it from the list instead of saving it again.");
      return postVoucherBodyInner(db, businessId, { ...body, sourceDocId: null }, options);
    }
  }
  if (!body.costCentreId || body.previewWarnings) return postVoucherBodyInner(db, businessId, body, options);
  let result: { status: number; json: Record<string, unknown> } | null = null;
  withVoucherCostCentre(db, businessId, body.costCentreId, (t) => {
    result = postVoucherBodyInner(t, businessId, body, options);
    return ((result.json.voucher as { id?: string } | undefined)?.id) ?? null;
  });
  return result!;
}

/**
 * Saves a voucher and marks it with a cost centre as one step: if the cost centre cannot be used
 * (it was withdrawn a moment ago, say), the voucher is not saved or changed either.
 * `save` does the saving and returns the voucher's id. `costCentreId` undefined leaves the mark as it is.
 */
export function withVoucherCostCentre(db: AppDb, businessId: string, costCentreId: string | null | undefined, save: (db: AppDb) => string | null): string | null {
  return db.transaction((tx) => {
    const t = tx as unknown as AppDb;
    const voucherId = save(t);
    if (voucherId && costCentreId !== undefined) setVoucherCostCentre(t, businessId, voucherId, costCentreId);
    return voucherId;
  });
}

function postVoucherBodyInner(db: AppDb, businessId: string, body: CreateVoucherBody, options: PostVoucherOptions = {}): { status: number; json: Record<string, unknown> } {
  const isItemVoucher =
    body.voucherType === "sales" ||
    body.voucherType === "bill_of_supply" ||
    body.voucherType === "purchase" ||
    body.voucherType === "credit_note" ||
    body.voucherType === "debit_note";
  // "Preview only" must never post anything. Receipts, payments and journals have no warnings to preview.
  if (body.previewWarnings && !isItemVoucher) return { status: 200, json: { warnings: [] } };
  if (
    body.voucherType === "sales" ||
    body.voucherType === "bill_of_supply" ||
    body.voucherType === "purchase" ||
    body.voucherType === "credit_note" ||
    body.voucherType === "debit_note"
  ) {
    if (!body.partyId) {
      throw new ValidationError("Party is required.");
    }
    if (body.previewWarnings) {
      const warnings = previewItemVoucherWarnings(db, {
        businessId,
        voucherType: body.voucherType,
        voucherDate: body.voucherDate,
        partyId: body.partyId,
        placeOfSupplyStateCode: body.placeOfSupplyStateCode,
        isReverseCharge: body.isReverseCharge,
        supplyType: body.supplyType,
        applyRoundOff: body.applyRoundOff,
        lines: body.lines ?? [],
      });
      return { status: 200, json: { warnings } };
    }
    if (body.sourceDocId) {
      assertVoucherFitsTradeDoc(db, businessId, body.sourceDocId, {
        partyId: body.partyId,
        voucherType: body.voucherType,
        lines: body.lines ?? [],
      });
    }
    const customisation = resolveVoucherCustomisation(db, businessId, body.voucherType, {
      customValues: body.customValues,
      lineCustomValues: (body.lines ?? []).map((l) => l.customValues),
      charges: body.charges,
      builtinHeader: { partyBillNo: body.partyBillNo, narration: body.narration },
    });
    const result = createItemVoucher(db, {
      businessId,
      seriesId: body.seriesId,
      allowExpiredBatch: body.allowExpiredBatch,
      customisation,
      voucherType: body.voucherType,
      voucherDate: body.voucherDate,
      voucherNumber: body.voucherNumber,
      dueDate: body.dueDate,
      partyId: body.partyId,
      placeOfSupplyStateCode: body.placeOfSupplyStateCode,
      isReverseCharge: body.isReverseCharge,
      supplyType: body.supplyType,
      partyBillNo: body.partyBillNo,
      partyBillDate: body.partyBillDate,
      referenceVoucherId: body.referenceVoucherId,
      narration: body.narration,
      applyRoundOff: body.applyRoundOff,
      idempotencyKey: body.idempotencyKey,
      enforceDateGuard: true,
      confirmUnusualDate: body.confirmUnusualDate,
      confirmNegativeStock: body.confirmNegativeStock,
      confirmFreeOfCharge: body.confirmFreeOfCharge,
      allowOverCreditLimit: options.allowOverCreditLimit,
      lines: body.lines ?? [],
    });
    if (body.sourceDocId) linkVoucherToTradeDoc(db, businessId, result.voucher.id, body.sourceDocId);
    return { status: 201, json: result };
  }

  if (body.voucherType === "receipt" || body.voucherType === "payment") {
    if (!body.cashBankAccountId || !body.amountPaise) {
      throw new ValidationError("Cash/Bank account and amount are required.");
    }
    const voucher = createReceiptOrPayment(db, {
      businessId,
      voucherType: body.voucherType,
      voucherDate: body.voucherDate,
      voucherNumber: body.voucherNumber,
      seriesId: body.seriesId,
      cashBankAccountId: body.cashBankAccountId,
      counterAccountId: body.counterAccountId,
      partyId: body.partyId,
      amountPaise: body.amountPaise,
      narration: body.narration,
      allocations: body.allocations,
      idempotencyKey: body.idempotencyKey,
      enforceDateGuard: true,
      confirmUnusualDate: body.confirmUnusualDate,
      confirmCashBelowZero: body.confirmCashBelowZero,
    });
    return { status: 201, json: { voucher, warnings: [] } };
  }

  // Journal / Contra: checked on the server (stock and cost of goods are closed to them, a party
  // line carries its party and what it is against, a contra needs two different cash or bank accounts).
  const voucher = postManualJournal(db, {
    businessId,
    voucherDate: body.voucherDate,
    voucherNumber: body.voucherNumber,
    seriesId: body.seriesId,
    narration: body.narration,
    idempotencyKey: body.idempotencyKey,
    enforceDateGuard: true,
    confirmUnusualDate: body.confirmUnusualDate,
    confirmCashBelowZero: body.confirmCashBelowZero,
    voucherType: body.voucherType as "journal" | "contra",
    lines: body.journalLines ?? [],
  });
  return { status: 201, json: { voucher, warnings: [] } };
}

/** Roughly what a voucher is worth, for showing in the approval list. */
export function estimateVoucherAmountPaise(body: CreateVoucherBody): number {
  if (body.amountPaise) return body.amountPaise;
  if (body.journalLines?.length) return body.journalLines.reduce((s, l) => s + (l.debitPaise ?? 0), 0);
  let total = 0;
  for (const l of body.lines ?? []) {
    try {
      total += computeLineGst({
        qtyMilli: l.qtyMilli,
        rateTenK: l.rateTenK,
        discountPaise: l.discountPaise ?? 0,
        gstRateBps: l.gstRateBps,
        taxability: l.taxability,
        isTaxInclusive: l.isTaxInclusive,
        isInterstate: false,
      }).lineTotalPaise;
    } catch {
      // a line that cannot be worked out is reported when the voucher is checked
    }
  }
  return total;
}

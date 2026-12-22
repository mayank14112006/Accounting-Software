import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import {
  ensureDefaultWorkspace,
  postJournalVoucher,
  type VoucherType,
} from "@/lib/accounting/engine.ts";
import { isValidIsoDate } from "@/lib/accounting/dates.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import {
  createItemVoucher,
  createReceiptOrPayment,
  listVouchersPaged,
  previewItemVoucherWarnings,
} from "@/lib/services/vouchers.ts";
import { resolveVoucherCustomisation } from "@/lib/services/customisation.ts";
import { assertVoucherFitsTradeDoc, linkVoucherToTradeDoc } from "@/lib/services/trade-docs.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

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
});

const createVoucherSchema = z.object({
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
  confirmUnusualDate: z.boolean().optional(),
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

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const typesParam = req.nextUrl.searchParams.get("types");
    const statusParam = req.nextUrl.searchParams.get("status");
    const types = typesParam
      ? (typesParam.split(",").filter((t) => (VOUCHER_TYPES as readonly string[]).includes(t)) as VoucherType[])
      : undefined;

    const status =
      statusParam === "draft" || statusParam === "posted" || statusParam === "cancelled"
        ? statusParam
        : undefined;

    const pageParam = Number(req.nextUrl.searchParams.get("page") ?? "1");
    const pageSizeParam = Number(req.nextUrl.searchParams.get("pageSize") ?? "50");
    const sortParam = req.nextUrl.searchParams.get("sort");
    const sort =
      sortParam === "date_desc" ||
      sortParam === "date_asc" ||
      sortParam === "amount_desc" ||
      sortParam === "amount_asc" ||
      sortParam === "number_asc" ||
      sortParam === "number_desc"
        ? sortParam
        : undefined;

    const paged = listVouchersPaged(db, businessId, {
      types,
      status,
      fromDate: req.nextUrl.searchParams.get("fromDate") ?? undefined,
      toDate: req.nextUrl.searchParams.get("toDate") ?? undefined,
      search: req.nextUrl.searchParams.get("search") ?? undefined,
      page: Number.isFinite(pageParam) && pageParam > 0 ? Math.floor(pageParam) : 1,
      pageSize:
        Number.isFinite(pageSizeParam) && pageSizeParam > 0
          ? Math.min(200, Math.floor(pageSizeParam))
          : 50,
      sort,
    });
    return NextResponse.json({
      vouchers: paged.rows,
      totalCount: paged.totalCount,
      page: paged.page,
      pageSize: paged.pageSize,
      totalPages: paged.totalPages,
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const raw = await req.json();
    const body = createVoucherSchema.parse(raw);

    if (
      body.voucherType === "sales" ||
      body.voucherType === "bill_of_supply" ||
      body.voucherType === "purchase" ||
      body.voucherType === "credit_note" ||
      body.voucherType === "debit_note"
    ) {
      if (!body.partyId) {
        return NextResponse.json({ error: "Party is required." }, { status: 400 });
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
        return NextResponse.json({ warnings });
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
        lines: body.lines ?? [],
      });
      if (body.sourceDocId) linkVoucherToTradeDoc(db, businessId, result.voucher.id, body.sourceDocId);
      return NextResponse.json(result, { status: 201 });
    }

    if (body.voucherType === "receipt" || body.voucherType === "payment") {
      if (!body.cashBankAccountId || !body.amountPaise) {
        return NextResponse.json(
          { error: "Cash/Bank account and amount are required." },
          { status: 400 }
        );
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
      });
      return NextResponse.json({ voucher, warnings: [] }, { status: 201 });
    }

    // Journal / Contra
    const voucher = postJournalVoucher(db, {
      businessId,
      voucherType: body.voucherType,
      voucherDate: body.voucherDate,
      voucherNumber: body.voucherNumber,
      seriesId: body.seriesId,
      narration: body.narration,
      idempotencyKey: body.idempotencyKey,
      enforceDateGuard: true,
      confirmUnusualDate: body.confirmUnusualDate,
      lines: body.journalLines ?? [],
    });
    return NextResponse.json({ voucher, warnings: [] }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { isValidIsoDate } from "@/lib/accounting/dates.ts";
import { editPostedVoucher, getVoucherDetail } from "@/lib/services/vouchers.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const editVoucherSchema = z.object({
  voucherDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(isValidIsoDate, "Voucher date is not a valid calendar date."),
  dueDate: z.string().optional().nullable(),
  partyId: z.string().optional().nullable(),
  placeOfSupplyStateCode: z.string().optional(),
  isReverseCharge: z.boolean().optional(),
  partyBillNo: z.string().optional().nullable(),
  partyBillDate: z.string().optional().nullable(),
  referenceVoucherId: z.string().optional().nullable(),
  narration: z.string().max(500).optional().nullable(),
  applyRoundOff: z.boolean().optional(),
  reason: z.string().max(300).optional().nullable(),
  confirmUnusualDate: z.boolean().optional(),
  lines: z
    .array(
      z.object({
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
      })
    )
    .optional(),
  cashBankAccountId: z.string().optional(),
  counterAccountId: z.string().optional().nullable(),
  amountPaise: z.number().int().positive().optional(),
  allocations: z
    .array(
      z.object({
        allocationType: z.enum(["against_ref", "new_ref", "advance", "on_account"]),
        billReferenceId: z.string().optional().nullable(),
        amountPaise: z.number().int().positive(),
        refNumber: z.string().optional().nullable(),
        dueDate: z.string().optional().nullable(),
      })
    )
    .optional(),
  journalLines: z
    .array(
      z.object({
        accountId: z.string().min(1),
        partyId: z.string().optional().nullable(),
        debitPaise: z.number().int().min(0),
        creditPaise: z.number().int().min(0),
        narration: z.string().optional().nullable(),
      })
    )
    .optional(),
});

export async function GET(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json(getVoucherDetail(db, businessId, id));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function PUT(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = editVoucherSchema.parse(await req.json());
    const voucher = editPostedVoucher(db, businessId, id, {
      ...body,
      enforceDateGuard: true,
      confirmUnusualDate: body.confirmUnusualDate,
    });
    return NextResponse.json({ voucher });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

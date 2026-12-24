import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST, isValidIsoDate } from "@/lib/accounting/dates.ts";
import { assertRoleLimits } from "@/lib/services/role-limits.ts";
import { editPostedVoucher, getVoucherDetail } from "@/lib/services/vouchers.ts";
import { resolveVoucherCustomisation } from "@/lib/services/customisation.ts";
import type { VoucherType } from "@/lib/accounting/engine.ts";
import { apiErrorResponse, assertMayChangeVoucher, requestActor, requireApiAuth } from "@/lib/api-utils.ts";
import { ForbiddenError } from "@/lib/accounting/errors.ts";
import { can, maySeeCosts, permissionForVoucherType } from "@/lib/permissions.ts";
import { voucherNeedsApproval } from "@/lib/services/approvals.ts";
import { assertNotTdsVoucher } from "@/lib/services/tds.ts";
import { withVoucherCostCentre, withoutLineCosts } from "@/lib/services/voucher-api.ts";

const ITEM_TYPES = new Set(["sales", "bill_of_supply", "purchase", "credit_note", "debit_note"]);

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
  confirmNegativeStock: z.boolean().optional(),
  /** Stage 9: left out, the cost centre stays as it is; null clears it. */
  costCentreId: z.string().max(60).optional().nullable(),
  allowExpiredBatch: z.boolean().optional(),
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
    const detail = getVoucherDetail(db, businessId, id);
    const actor = requestActor();
    if (!can(actor, permissionForVoucherType(detail.voucher.voucherType))) throw new ForbiddenError();
    // The accounting entries show what the goods cost, so they go only to those who may see costs.
    return NextResponse.json(maySeeCosts(actor) ? detail : { ...detail, journalLines: [], lines: withoutLineCosts(detail.lines) });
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
    const { charges, customValues, costCentreId, ...rest } = body;
    const current = getVoucherDetail(db, businessId, id).voucher;
    assertMayChangeVoucher(current, voucherNeedsApproval(db, businessId, current.voucherType));
    assertNotTdsVoucher(db, id);
    assertRoleLimits(db, businessId, requestActor(), { voucherType: current.voucherType, voucherDate: rest.voucherDate ?? current.voucherDate, lines: rest.lines }, getTodayIST());
    const customisation = ITEM_TYPES.has(current.voucherType)
      ? resolveVoucherCustomisation(db, businessId, current.voucherType as VoucherType, {
          customValues,
          lineCustomValues: (rest.lines ?? []).map((l) => l.customValues),
          charges,
          builtinHeader: { partyBillNo: rest.partyBillNo, narration: rest.narration },
          existingVoucherId: id,
        })
      : undefined;
    // The edit and the cost centre are saved together or not at all.
    let voucher: ReturnType<typeof editPostedVoucher> | null = null;
    withVoucherCostCentre(db, businessId, costCentreId, (t) => {
      voucher = editPostedVoucher(t, businessId, id, {
        ...rest,
        customisation,
        enforceDateGuard: true,
        confirmUnusualDate: body.confirmUnusualDate,
        confirmNegativeStock: body.confirmNegativeStock,
      });
      return id;
    });
    return NextResponse.json({ voucher });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

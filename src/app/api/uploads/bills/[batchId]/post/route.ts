import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { confirmAndPostExtractedBill } from "@/lib/services/bill-import.ts";
import { apiErrorResponse, assertCan, assertMayPostWithoutApproval, requireApiAuth } from "@/lib/api-utils.ts";
import { permissionForVoucherType } from "@/lib/permissions.ts";

const postSchema = z.object({
  voucherType: z.enum(["purchase", "sales"]),
  partyId: z.string().optional().nullable(),
  newParty: z
    .object({
      name: z.string().trim().min(1, "Enter the name of the supplier or customer.").max(160),
      type: z.enum(["supplier", "customer"]),
      gstin: z.string().optional().nullable(),
      stateCode: z.string().regex(/^\d{2}$/),
      billingAddress: z.string().max(500).optional().nullable(),
      city: z.string().max(80).optional().nullable(),
      pincode: z.string().optional().nullable(),
      phone: z.string().max(24).optional().nullable(),
      email: z.string().optional().nullable(),
      pan: z.string().optional().nullable(),
      notes: z.string().max(500).optional().nullable(),
    })
    .optional()
    .nullable(),
  confirmNotOurs: z.boolean().optional(),
  checkedDoubtful: z.boolean().optional(),
  confirmTotalDiffers: z.boolean().optional(),
  confirmCashBelowZero: z.boolean().optional(),
  newItemMarginBps: z.number().int().min(0).max(100_000).optional().nullable(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  addPartyDetails: z.boolean().optional(),
  applyOnAccount: z.boolean().optional(),
  payment: z
    .object({
      mode: z.enum(["credit", "cash", "bank"]),
      bankAccountId: z.string().optional().nullable(),
      amountPaise: z.number().int().min(0).optional().nullable(),
    })
    .optional()
    .nullable(),
  voucherDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  partyBillNo: z.string().optional().nullable(),
  placeOfSupplyStateCode: z.string().optional(),
  isReverseCharge: z.boolean().optional(),
  confirmUnusualDate: z.boolean().optional(),
  lines: z
    .array(
      z.object({
        itemId: z.string().optional().nullable(),
        newItem: z
          .object({
            name: z.string().trim().min(1).max(160),
            hsnSac: z.string().optional().nullable(),
            unitId: z.string().optional().nullable(),
            unitCode: z.string().max(12),
            gstRateBps: z.number().int().min(0).max(10000),
            saleRateTenK: z.number().int().min(0).max(9_999_999_999_0000).optional().nullable(),
          })
          .optional()
          .nullable(),
        kind: z.enum(["goods", "expense", "equipment"]).optional().nullable(),
        categoryKey: z.string().max(40).optional().nullable(),
        accountId: z.string().optional().nullable(),
        description: z.string().optional().nullable(),
        hsnSac: z.string().optional().nullable(),
        qtyMilli: z.number().int().positive(),
        rateTenK: z.number().int().min(0),
        discountPaise: z.number().int().min(0).optional(),
        taxability: z.enum(["taxable", "exempt", "nil_rated", "non_gst"]).optional(),
        gstRateBps: z.number().int().min(0).max(10000),
        cessRateBps: z.number().int().min(0).max(10000).optional(),
        sourceLineIndex: z.number().int().min(0).max(1000).optional().nullable(),
        customValues: z.record(z.unknown()).optional().nullable(),
        extras: z.object({ batchNo: z.string().max(60).optional(), expiryDate: z.string().max(10).optional(), mfgDate: z.string().max(10).optional(), serialNo: z.string().max(20_000).optional() }).optional().nullable(),
      })
    )
    .min(1),
  customValues: z.record(z.unknown()).optional().nullable(),
});

export async function POST(req: NextRequest,
  context: { params: Promise<{ batchId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = postSchema.parse(await req.json());
    assertCan(permissionForVoucherType(body.voucherType));
    // A bill paid on the spot also saves a payment or receipt, which needs its own access and approval.
    const paid = body.payment && body.payment.mode !== "credit" ? [body.voucherType === "sales" ? "receipt" : "payment"] : [];
    for (const kind of paid) assertCan(permissionForVoucherType(kind));
    assertMayPostWithoutApproval(db, businessId, [body.voucherType, ...paid]);
    const result = confirmAndPostExtractedBill(db, businessId, batchId, body);
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

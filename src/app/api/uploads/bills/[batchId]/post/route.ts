import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { confirmAndPostExtractedBill } from "@/lib/services/bill-import.ts";
import { apiErrorResponse, assertCan, assertMayPostWithoutApproval, requireApiAuth } from "@/lib/api-utils.ts";
import { permissionForVoucherType } from "@/lib/permissions.ts";

const postSchema = z.object({
  voucherType: z.enum(["purchase", "sales"]),
  partyId: z.string().min(1, "Select or create a party first."),
  voucherDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  partyBillNo: z.string().optional().nullable(),
  placeOfSupplyStateCode: z.string().optional(),
  isReverseCharge: z.boolean().optional(),
  confirmUnusualDate: z.boolean().optional(),
  lines: z
    .array(
      z.object({
        itemId: z.string().optional().nullable(),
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
    assertMayPostWithoutApproval(db, businessId, [body.voucherType]);
    const result = confirmAndPostExtractedBill(db, businessId, batchId, body);
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

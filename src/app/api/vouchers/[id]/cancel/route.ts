import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { cancelVoucherWithSettlements, getVoucherDetail } from "@/lib/services/vouchers.ts";
import { voucherNeedsApproval } from "@/lib/services/approvals.ts";
import { apiErrorResponse, assertCan, assertMayChangeVoucher, requireApiAuth } from "@/lib/api-utils.ts";

const cancelSchema = z.object({
  reason: z.string().trim().min(2, "Please enter a cancellation reason").max(300),
  detachAllocations: z.boolean().optional(),
  confirmNegativeStock: z.boolean().optional(),
});

export async function POST(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = cancelSchema.parse(await req.json());
    // Moving the receipts settled against this bill to "on account" changes those receipts too.
    if (body.detachAllocations) assertCan("money");
    const current = getVoucherDetail(db, businessId, id).voucher;
    assertMayChangeVoucher(current, voucherNeedsApproval(db, businessId, current.voucherType));
    const voucher = cancelVoucherWithSettlements(db, {
      businessId,
      voucherId: id,
      reason: body.reason,
      detachAllocations: body.detachAllocations,
      confirmNegativeStock: body.confirmNegativeStock,
    });
    return NextResponse.json({ voucher });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { cancelVoucherWithSettlements } from "@/lib/services/vouchers.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

const cancelSchema = z.object({
  reason: z.string().trim().min(2, "Please enter a cancellation reason").max(300),
  detachAllocations: z.boolean().optional(),
});

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = cancelSchema.parse(await req.json());
    const voucher = cancelVoucherWithSettlements(db, {
      businessId,
      voucherId: id,
      reason: body.reason,
      detachAllocations: body.detachAllocations,
    });
    return NextResponse.json({ voucher });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

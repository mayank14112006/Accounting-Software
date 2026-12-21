import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { updateBankRow } from "@/lib/services/bank-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const patchRowSchema = z.object({
  suggestedAccountId: z.string().optional(),
  suggestedPartyId: z.string().optional().nullable(),
  suggestedVoucherType: z.enum(["receipt", "payment", "contra", "journal"]).optional(),
  reviewStatus: z.enum(["pending", "confirmed", "skipped"]).optional(),
  saveRulePattern: z.string().max(160).optional().nullable(),
  reconcileBillId: z.string().optional().nullable(),
});

export async function PATCH(req: NextRequest,
  context: { params: Promise<{ batchId: string; rowId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId, rowId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = patchRowSchema.parse(await req.json());
    const row = updateBankRow(db, businessId, batchId, rowId, body);
    return NextResponse.json({ row });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

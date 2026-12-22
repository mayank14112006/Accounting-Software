import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { updateLedgerAccount } from "@/lib/services/masters.ts";
import { apiErrorResponse, assertMayEnterOpeningBalance, requireApiAuth } from "@/lib/api-utils.ts";

const patchSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  groupId: z.string().min(1).optional(),
  openingBalancePaise: z.number().int().min(0).optional(),
  openingBalanceSide: z.enum(["dr", "cr"]).optional(),
  isActive: z.boolean().optional(),
});

export async function PATCH(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = patchSchema.parse(await req.json());
    if (body.openingBalancePaise !== undefined || body.openingBalanceSide !== undefined) assertMayEnterOpeningBalance(db, businessId);
    return NextResponse.json({ account: updateLedgerAccount(db, businessId, id, body) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

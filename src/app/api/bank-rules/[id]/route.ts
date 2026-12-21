import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { deleteBankRule, updateBankRule } from "@/lib/services/bank-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const patchRuleSchema = z.object({
  priority: z.number().int().min(1).max(9999).optional(),
  pattern: z.string().trim().min(1).max(160).optional(),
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
    const body = patchRuleSchema.parse(await req.json());
    return NextResponse.json({ rule: updateBankRule(db, businessId, id, body) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function DELETE(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json(deleteBankRule(db, businessId, id));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { updateAccountGroup } from "@/lib/services/masters.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const patchGroupSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  nature: z.enum(["asset", "liability", "equity", "income", "expense"]).optional(),
  affectsGrossProfit: z.boolean().optional(),
});

export async function PATCH(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = patchGroupSchema.parse(await req.json());
    return NextResponse.json({ group: updateAccountGroup(db, businessId, id, body) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

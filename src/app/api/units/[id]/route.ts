import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { updateUnit } from "@/lib/services/masters.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const patchUnitSchema = z.object({
  code: z.string().trim().min(1).max(12).optional(),
  name: z.string().trim().min(1).max(60).optional(),
  decimalPlaces: z.number().int().min(0).max(3).optional(),
});

export async function PATCH(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = patchUnitSchema.parse(await req.json());
    return NextResponse.json({ unit: updateUnit(db, businessId, id, body) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

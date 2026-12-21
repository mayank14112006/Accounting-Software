import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listUnits } from "@/lib/services/items.ts";
import { createUnit } from "@/lib/services/masters.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const createUnitSchema = z.object({
  code: z.string().trim().min(1).max(12),
  name: z.string().trim().min(1).max(60),
  decimalPlaces: z.number().int().min(0).max(3).optional(),
});

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ units: listUnits(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = createUnitSchema.parse(await req.json());
    return NextResponse.json({ unit: createUnit(db, businessId, body) }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

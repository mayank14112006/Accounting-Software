import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { createAccountGroup, listAccountGroups } from "@/lib/services/masters.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const createGroupSchema = z.object({
  name: z.string().trim().min(1).max(120),
  nature: z.enum(["asset", "liability", "equity", "income", "expense"]),
  parentId: z.string().optional().nullable(),
  affectsGrossProfit: z.boolean().optional(),
});

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ groups: listAccountGroups(db, businessId) });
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
    const body = createGroupSchema.parse(await req.json());
    return NextResponse.json({ group: createAccountGroup(db, businessId, body) }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { itemInputSchema } from "@/lib/accounting/validators.ts";
import { getItemById, updateItem } from "@/lib/services/items.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const item = getItemById(db, businessId, id);
    return NextResponse.json({ item });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function PATCH(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = await req.json();
    const rawFactor = Number(body?.unitConversionFactor);
    const unitConversionFactor =
      body?.unitConversionFactor !== undefined && body?.unitConversionFactor !== null && body?.unitConversionFactor !== "" && Number.isFinite(rawFactor)
        ? rawFactor
        : undefined;
    const parsed = itemInputSchema.partial().parse(body);
    const item = updateItem(db, businessId, id, parsed, { unitConversionFactor });
    return NextResponse.json({ item });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

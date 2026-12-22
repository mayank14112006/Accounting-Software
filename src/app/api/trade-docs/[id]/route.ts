import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTradeDoc } from "@/lib/services/trade-docs.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ doc: getTradeDoc(db, businessId, id) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

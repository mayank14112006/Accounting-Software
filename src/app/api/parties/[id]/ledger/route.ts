import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getPartyLedger } from "@/lib/services/parties.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const fromDate = req.nextUrl.searchParams.get("fromDate") ?? undefined;
    const toDate = req.nextUrl.searchParams.get("toDate") ?? undefined;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const result = getPartyLedger(db, businessId, id, { fromDate, toDate });
    return NextResponse.json(result);
  } catch (error) {
    return apiErrorResponse(error);
  }
}

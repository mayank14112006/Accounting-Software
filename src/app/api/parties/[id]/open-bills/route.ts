import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listOpenBillsForParty } from "@/lib/services/vouchers.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const asOfDate = req.nextUrl.searchParams.get("asOfDate") ?? undefined;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ bills: listOpenBillsForParty(db, businessId, id, asOfDate) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

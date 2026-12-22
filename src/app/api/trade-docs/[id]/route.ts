import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { TRADE_DOC_META, getTradeDoc } from "@/lib/services/trade-docs.ts";
import { apiErrorResponse, assertCanTradeSide, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const doc = getTradeDoc(db, businessId, id);
    assertCanTradeSide(TRADE_DOC_META[doc.docType].side);
    return NextResponse.json({ doc });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

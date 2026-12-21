import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listOpenBillsForParty } from "@/lib/services/vouchers.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const asOfDate = req.nextUrl.searchParams.get("asOfDate") ?? undefined;
    const dirParam = req.nextUrl.searchParams.get("direction");
    const direction = dirParam === "receivable" || dirParam === "payable" ? dirParam : undefined;
    const excludeCredits = req.nextUrl.searchParams.get("excludeCredits") === "true";
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({
      bills: listOpenBillsForParty(db, businessId, id, asOfDate, { direction, excludeCredits }),
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

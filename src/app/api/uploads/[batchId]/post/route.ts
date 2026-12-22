import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { postConfirmedBankRows } from "@/lib/services/bank-import.ts";
import { apiErrorResponse, assertMayPostWithoutApproval, requireApiAuth } from "@/lib/api-utils.ts";

export async function POST(req: NextRequest,
  context: { params: Promise<{ batchId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    assertMayPostWithoutApproval(db, businessId, ["receipt", "payment", "journal", "contra"]);
    return NextResponse.json(postConfirmedBankRows(db, businessId, batchId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

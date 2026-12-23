import { suggestPayeeGroupsWithAi } from "@/lib/services/payee-ai.ts";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { suggestUnmatchedBankRowsWithAi } from "@/lib/services/bill-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function POST(req: NextRequest,
  context: { params: Promise<{ batchId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    // Round 5: the helper is asked about every unanswered payee (in batches), and may answer only
    // with a party, a new party, or a plain category. Its answers are suggestions on the payee cards.
    const result = await suggestPayeeGroupsWithAi(db, businessId, batchId);
    return NextResponse.json({ ...result, updated: result.suggested });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

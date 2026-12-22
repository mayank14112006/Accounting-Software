import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listBatchPostedVouchers, undoBankBatchImport } from "@/lib/services/bank-import.ts";
import { apiErrorResponse, assertMayChangeVouchers, requireApiAuth } from "@/lib/api-utils.ts";

export async function POST(req: NextRequest,
  context: { params: Promise<{ batchId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    // Undoing cancels every voucher the import posted, so each is checked as a cancellation would be.
    assertMayChangeVouchers(db, businessId, listBatchPostedVouchers(db, businessId, batchId));
    return NextResponse.json(undoBankBatchImport(db, businessId, batchId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

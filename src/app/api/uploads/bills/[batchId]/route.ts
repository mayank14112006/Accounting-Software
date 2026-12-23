import { runBillWorkerTick } from "@/lib/services/bill-import.ts";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getBillBatchDetail } from "@/lib/services/bill-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest,
  context: { params: Promise<{ batchId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const detail = getBillBatchDetail(db, businessId, batchId);
    // D3: a bill still waiting to be read is never left sitting; opening it starts the reader again.
    if (detail.batch.status === "uploaded" || detail.batch.status === "reading") void runBillWorkerTick(db).catch(() => {});
    return NextResponse.json(detail);
  } catch (error) {
    return apiErrorResponse(error);
  }
}

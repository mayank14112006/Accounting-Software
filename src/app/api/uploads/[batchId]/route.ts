import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getUploadBatchDetail } from "@/lib/services/bank-import.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ batchId: string }> }
) {
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json(await getUploadBatchDetail(db, businessId, batchId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

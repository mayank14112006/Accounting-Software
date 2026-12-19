import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getVoucherDetail } from "@/lib/services/vouchers.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json(getVoucherDetail(db, businessId, id));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

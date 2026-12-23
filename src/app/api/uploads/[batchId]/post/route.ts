import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listBatchVoucherTypesToPost, postConfirmedBankRows } from "@/lib/services/bank-import.ts";
import { apiErrorResponse, assertCan, assertMayPostWithoutApproval, requireApiAuth } from "@/lib/api-utils.ts";
import { permissionForVoucherType } from "@/lib/permissions.ts";

export async function POST(req: NextRequest,
  context: { params: Promise<{ batchId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    // Each kind of entry this statement will post needs its own permission, and approval where it applies.
    const kinds = listBatchVoucherTypesToPost(db, businessId, batchId);
    for (const kind of kinds) assertCan(permissionForVoucherType(kind));
    assertMayPostWithoutApproval(db, businessId, kinds);
    // "I have checked the statement; post anyway" for a statement that does not add up.
    const body = (await req.json().catch(() => ({}))) as { confirmBalanceMismatch?: boolean };
    return NextResponse.json(postConfirmedBankRows(db, businessId, batchId, { confirmBalanceMismatch: body?.confirmBalanceMismatch === true }));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

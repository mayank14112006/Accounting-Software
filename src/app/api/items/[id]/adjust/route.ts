import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { stockAdjustmentInputSchema } from "@/lib/accounting/validators.ts";
import { recordStockAdjustment } from "@/lib/services/items.ts";
import { apiErrorResponse, assertMayPostWithoutApproval, requireApiAuth } from "@/lib/api-utils.ts";

export async function POST(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = await req.json();
    const confirmNegativeStock = Boolean(body?.confirmNegativeStock);
    const parsed = stockAdjustmentInputSchema.parse(body);
    assertMayPostWithoutApproval(db, businessId, ["journal"]);
    // Each "confirm" is the user's answer to a question the server asked on an earlier try.
    const result = recordStockAdjustment(db, businessId, id, parsed, {
      confirmNegativeStock,
      confirmUnusualDate: Boolean(body?.confirmUnusualDate),
      valueAtUsualCost: Boolean(body?.valueAtUsualCost),
      // The item's tracked values for this stock: its lot, numbers, kind, place.
      tracked: body?.tracked && typeof body.tracked === "object" ? (body.tracked as Record<string, unknown>) : null,
      allowExpired: Boolean(body?.allowExpired),
    });
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listUnits } from "@/lib/services/items.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function GET() {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ units: listUnits(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

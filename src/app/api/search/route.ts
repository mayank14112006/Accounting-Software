import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { globalSearch } from "@/lib/services/settings.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const q = req.nextUrl.searchParams.get("q") ?? "";
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json(globalSearch(db, businessId, q));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

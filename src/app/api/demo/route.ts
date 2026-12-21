import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { clearDemoData, loadDemoData } from "@/lib/services/demo-data.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const result = loadDemoData(db, businessId);
    return NextResponse.json(result);
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function DELETE(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const includeUserEntries = req.nextUrl.searchParams.get("includeUserEntries") === "true";
    const result = clearDemoData(db, businessId, { includeUserEntries });
    return NextResponse.json(result);
  } catch (error) {
    return apiErrorResponse(error);
  }
}

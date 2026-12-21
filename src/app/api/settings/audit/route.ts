import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listRecentAuditLogs } from "@/lib/services/settings.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ logs: listRecentAuditLogs(db, businessId, 150) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

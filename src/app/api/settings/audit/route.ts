import { NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listRecentAuditLogs } from "@/lib/services/settings.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function GET() {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ logs: listRecentAuditLogs(db, businessId, 150) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

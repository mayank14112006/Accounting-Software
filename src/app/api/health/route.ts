import { NextResponse } from "next/server";
import { getDb, getSqlite } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function GET() {
  try {
    const db = getDb();
    const workspace = ensureDefaultWorkspace(db);
    const journalMode = getSqlite().pragma("journal_mode", { simple: true });
    return NextResponse.json({
      ok: true,
      businessName: workspace.businessName,
      fyLabel: workspace.fyLabel,
      journalMode,
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

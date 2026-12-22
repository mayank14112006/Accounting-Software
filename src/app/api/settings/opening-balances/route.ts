import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { importOpeningBalancesCsv } from "@/lib/services/settings.ts";
import { apiErrorResponse, assertMayEnterOpeningBalance, requireApiAuth } from "@/lib/api-utils.ts";

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const fd = await req.formData();
    const file = fd.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Select a CSV file." }, { status: 400 });
    }
    assertMayEnterOpeningBalance(db, businessId);
    const text = await file.text();
    return NextResponse.json(importOpeningBalancesCsv(db, businessId, text));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

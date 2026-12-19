import { NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { clearDemoData, loadDemoData } from "@/lib/services/demo-data.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function POST() {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const result = loadDemoData(db, businessId);
    return NextResponse.json(result);
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function DELETE() {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const result = clearDemoData(db, businessId);
    return NextResponse.json(result);
  } catch (error) {
    return apiErrorResponse(error);
  }
}

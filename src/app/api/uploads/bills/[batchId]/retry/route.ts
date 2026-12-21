import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getDb } from "@/db/index.ts";
import { extractedDocuments } from "@/db/schema/imports.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getBillBatchDetail, processBillExtraction } from "@/lib/services/bill-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function POST(req: NextRequest,
  context: { params: Promise<{ batchId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = (await req.json().catch(() => ({}))) as { password?: string };

    const doc = db
      .select()
      .from(extractedDocuments)
      .where(eq(extractedDocuments.batchId, batchId))
      .get();
    if (!doc) {
      return NextResponse.json({ error: "Document not found" }, { status: 404 });
    }

    // Password passed ONLY in memory for this single call; never persisted!
    await processBillExtraction(db, {
      businessId,
      batchId,
      docId: doc.id,
      password: body.password || undefined,
    });

    return NextResponse.json(getBillBatchDetail(db, businessId, batchId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

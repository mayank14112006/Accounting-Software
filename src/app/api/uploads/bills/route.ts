import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { enqueueBillUploads, runBillWorkerTick } from "@/lib/services/bill-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const formData = await req.formData();
    const entries = formData.getAll("files");
    const files: Array<{ fileName: string; mimeType: string; buffer: Buffer }> = [];

    for (const entry of entries) {
      if (entry instanceof File && entry.size > 0) {
        files.push({
          fileName: entry.name,
          mimeType: entry.type || "application/octet-stream",
          buffer: Buffer.from(await entry.arrayBuffer()),
        });
      }
    }

    if (files.length === 0) {
      return NextResponse.json({ error: "Select at least one bill photo or PDF." }, { status: 400 });
    }

    const created = enqueueBillUploads(db, { businessId, files });
    // Trigger background worker asynchronously (upload returns instantly!)
    void runBillWorkerTick(db).catch(() => {});

    return NextResponse.json({ batches: created }, { status: 202 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

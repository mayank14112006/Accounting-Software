import fs from "node:fs";
import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db/index.ts";
import { attachments } from "@/db/schema/core.ts";
import { uploadBatches } from "@/db/schema/imports.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ batchId: string }> }
) {
  const { batchId } = await context.params;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);

  const batch = db
    .select()
    .from(uploadBatches)
    .where(and(eq(uploadBatches.id, batchId), eq(uploadBatches.businessId, businessId)))
    .get();
  if (!batch) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const att = db.select().from(attachments).where(eq(attachments.id, batch.attachmentId)).get();
  if (!att || !fs.existsSync(att.storagePath)) {
    return NextResponse.json({ error: "File missing" }, { status: 404 });
  }

  const buffer = fs.readFileSync(att.storagePath);
  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      "Content-Type": att.mimeType || "application/octet-stream",
      "Cache-Control": "private, max-age=300",
    },
  });
}

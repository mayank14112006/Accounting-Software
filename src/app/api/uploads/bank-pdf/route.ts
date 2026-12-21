import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { processBankPdfUpload } from "@/lib/services/bill-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const formData = await req.formData();
    const file = formData.get("file");
    const bankAccountId = String(formData.get("bankAccountId") ?? "");
    const password = String(formData.get("password") ?? ""); // in-memory ONLY, never stored!

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Select a PDF statement file." }, { status: 400 });
    }
    if (!bankAccountId) {
      return NextResponse.json({ error: "Select a bank account." }, { status: 400 });
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const res = await processBankPdfUpload(db, {
      businessId,
      bankAccountId,
      fileName: file.name,
      buffer,
      password: password || undefined,
    });
    return NextResponse.json(res, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import {
  listUploadBatches,
  uploadAndProcessBankStatement,
} from "@/lib/services/bank-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ batches: listUploadBatches(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const formData = await req.formData();
    const file = formData.get("file");
    const bankAccountId = String(formData.get("bankAccountId") ?? "");

    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Please select a CSV or Excel file." }, { status: 400 });
    }
    if (!bankAccountId) {
      return NextResponse.json({ error: "Please select a bank account." }, { status: 400 });
    }
    const lower = file.name.toLowerCase();
    if (!lower.endsWith(".csv") && !lower.endsWith(".xlsx") && !lower.endsWith(".xls")) {
      return NextResponse.json(
        { error: "Please upload a CSV or Excel (.xlsx, .xls) bank statement here." },
        { status: 400 }
      );
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const result = await uploadAndProcessBankStatement(db, {
      businessId,
      bankAccountId,
      fileName: file.name,
      mimeType: file.type,
      buffer,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

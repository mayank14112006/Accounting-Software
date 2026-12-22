import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getGstr2bUpload, matchGstr2b, parseGstr2bFile, saveGstr2bUpload } from "@/lib/services/gstr2b.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const upload = getGstr2bUpload(db, businessId);
    if (!upload) return NextResponse.json({ upload: null, result: null });
    const { invoices, ...info } = upload;
    return NextResponse.json({ upload: { ...info, invoiceCount: invoices.length }, result: matchGstr2b(db, businessId, upload) });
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
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Choose the GSTR-2B file to upload." }, { status: 400 });
    }
    if (file.size > 15 * 1024 * 1024) {
      return NextResponse.json({ error: "This file is larger than 15 MB. Upload one month at a time." }, { status: 400 });
    }
    const invoices = await parseGstr2bFile(file.name, Buffer.from(await file.arrayBuffer()));
    const upload = saveGstr2bUpload(db, businessId, file.name, invoices);
    const { invoices: _all, ...info } = upload;
    void _all;
    return NextResponse.json({ upload: { ...info, invoiceCount: invoices.length }, result: matchGstr2b(db, businessId, upload) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

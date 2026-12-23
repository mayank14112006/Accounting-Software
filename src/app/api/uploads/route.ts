import { autoPostKnownPayees } from "@/lib/services/bank-import.ts";
import { approveSamePayees, getAutoPostKnownPayees } from "@/lib/services/payees.ts";
import { postingRefusal } from "@/lib/services/approvals.ts";
import { requestActor } from "@/lib/api-utils.ts";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import {
  listUploadBatchesPaged,
  uploadAndProcessBankStatement,
} from "@/lib/services/bank-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const page = Number.parseInt(req.nextUrl.searchParams.get("page") ?? "1", 10) || 1;
    const paged = listUploadBatchesPaged(db, businessId, { page, pageSize: 50 });
    return NextResponse.json({ batches: paged.rows, totalCount: paged.totalCount, page: paged.page, pageSize: paged.pageSize, totalPages: paged.totalPages });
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
    // The user's standing approval of known payees, if they switched it on and may post by themselves.
    const uploadedBatchId = (result as { batch?: { id?: string }; batchId?: string }).batch?.id ?? (result as { batchId?: string }).batchId;
    const autoPosted =
      uploadedBatchId && !postingRefusal(db, businessId, requestActor(), ["receipt", "payment"])
        ? autoPostKnownPayees(db, businessId, uploadedBatchId, { isOn: getAutoPostKnownPayees, approveSame: approveSamePayees }, { actorName: requestActor().name })
        : null;
    return NextResponse.json({ ...result, autoPosted }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { createLedgerAccount, listAllLedgers } from "@/lib/services/masters.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

const createSchema = z.object({
  name: z.string().trim().min(1).max(160),
  groupId: z.string().min(1),
  openingBalancePaise: z.number().int().min(0).optional(),
  openingBalanceSide: z.enum(["dr", "cr"]).optional(),
});

export async function GET(req: NextRequest) {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    if (req.nextUrl.searchParams.get("all") === "true") {
      return NextResponse.json({ accounts: listAllLedgers(db, businessId) });
    }
    return NextResponse.json({ accounts: listAccountsForPicker(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = createSchema.parse(await req.json());
    const account = createLedgerAccount(db, businessId, body);
    return NextResponse.json({ account }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

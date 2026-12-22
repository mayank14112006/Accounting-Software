import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { createBankAccount, listBankAccounts } from "@/lib/services/bank-import.ts";
import { apiErrorResponse, assertMayEnterOpeningBalance, requireApiAuth } from "@/lib/api-utils.ts";

const createBankSchema = z.object({
  bankName: z.string().trim().min(2, "Bank name is required").max(80),
  accountHolderName: z.string().trim().max(120).optional().nullable(),
  accountNumber: z.string().trim().max(32).optional().nullable(),
  ifsc: z.string().trim().max(16).optional().nullable(),
  branch: z.string().trim().max(100).optional().nullable(),
  openingBalancePaise: z.number().int().min(0).optional(),
  openingBalanceDate: z.string().optional().nullable(),
});

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ bankAccounts: listBankAccounts(db, businessId) });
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
    const body = createBankSchema.parse(await req.json());
    if ((body.openingBalancePaise ?? 0) !== 0) assertMayEnterOpeningBalance(db, businessId);
    const bankAccount = createBankAccount(db, businessId, body);
    return NextResponse.json({ bankAccount }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

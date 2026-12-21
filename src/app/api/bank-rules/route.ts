import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { createBankRule, listBankRules } from "@/lib/services/bank-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const createRuleSchema = z.object({
  bankAccountId: z.string().optional().nullable(),
  priority: z.number().int().min(1).max(9999).optional(),
  matchField: z.enum(["narration", "ref", "both"]).optional(),
  matchType: z.enum(["contains", "starts_with", "exact", "regex"]).optional(),
  pattern: z.string().trim().min(1, "Pattern is required").max(160),
  targetAccountId: z.string().min(1),
  targetPartyId: z.string().optional().nullable(),
  voucherType: z.enum(["receipt", "payment", "contra", "journal"]),
});

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ rules: listBankRules(db, businessId) });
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
    const body = createRuleSchema.parse(await req.json());
    const rule = createBankRule(db, businessId, body);
    return NextResponse.json({ rule }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

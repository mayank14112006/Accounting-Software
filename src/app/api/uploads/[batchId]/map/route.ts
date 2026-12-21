import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { applyManualMappingAndParse } from "@/lib/services/bank-import.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const mapSchema = z.object({
  bankName: z.string().trim().min(1).max(80),
  dateCol: z.string().min(1),
  narrationCol: z.string().min(1),
  refCol: z.string().optional().nullable(),
  debitCol: z.string().optional().nullable(),
  creditCol: z.string().optional().nullable(),
  amountCol: z.string().optional().nullable(),
  typeCol: z.string().optional().nullable(),
  balanceCol: z.string().optional().nullable(),
  headerRowIndex: z.number().int().min(0),
  saveMapping: z.boolean().optional(),
});

export async function POST(req: NextRequest,
  context: { params: Promise<{ batchId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = mapSchema.parse(await req.json());
    const result = await applyManualMappingAndParse(db, businessId, batchId, body);
    return NextResponse.json(result);
  } catch (error) {
    return apiErrorResponse(error);
  }
}

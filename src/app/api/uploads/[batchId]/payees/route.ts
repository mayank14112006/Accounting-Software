import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb, sqliteOf } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { moveBatchToBank, removeUnusedParties } from "@/lib/services/bank-import.ts";
import { answerPayeeGroup, approveSamePayees, getAutoPostKnownPayees, getBatchPayeeGroups, payeeCategoryChoices } from "@/lib/services/payees.ts";

const answerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("party"), partyId: z.string().min(1), refund: z.boolean().optional() }),
  z.object({ kind: z.literal("new_party"), role: z.enum(["customer", "supplier"]), name: z.string().trim().min(1, "Enter the name.").max(160) }),
  z.object({ kind: z.literal("staff"), name: z.string().trim().min(1, "Enter the staff member's name.").max(80), advance: z.boolean().optional() }),
  z.object({ kind: z.literal("category"), categoryKey: z.string().min(1).max(40), otherBankAccountId: z.string().optional().nullable(), interestPaise: z.number().int().min(0).optional().nullable() }),
  z.object({ kind: z.literal("rule") }),
  z.object({ kind: z.literal("later") }),
]);

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("answer"), key: z.string().min(1), answer: answerSchema }),
  z.object({ action: z.literal("approveSame") }),
  z.object({ action: z.literal("removeParties"), partyIds: z.array(z.string()).max(200) }),
  z.object({ action: z.literal("moveToBank"), bankAccountId: z.string().optional().nullable(), newBankName: z.string().max(80).optional().nullable() }),
]);

/** The payees of one statement, as cards with one question each. */
export async function GET(req: NextRequest, context: { params: Promise<{ batchId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    let autoPosted: { posted: number; payees: number } | null = null;
    try {
      const raw = (sqliteOf(db).prepare("SELECT statement_info_json AS j FROM upload_batches WHERE id = ? AND business_id = ?").get(batchId, businessId) as { j: string | null } | undefined)?.j;
      autoPosted = raw ? ((JSON.parse(raw) as { autoPosted?: { posted: number; payees: number } }).autoPosted ?? null) : null;
    } catch {
      autoPosted = null;
    }
    return NextResponse.json({ ...getBatchPayeeGroups(db, businessId, batchId), choices: payeeCategoryChoices(), autoPost: getAutoPostKnownPayees(db, businessId), autoPosted });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Answers a payee, approves everything that is the same as last time, or removes unused parties after an undo. */
export async function POST(req: NextRequest, context: { params: Promise<{ batchId: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { batchId } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = bodySchema.parse(await req.json());
    if (body.action === "answer") {
      const result = answerPayeeGroup(db, businessId, batchId, body.key, body.answer);
      return NextResponse.json({ result, ...getBatchPayeeGroups(db, businessId, batchId) });
    }
    if (body.action === "approveSame") {
      const result = approveSamePayees(db, businessId, batchId);
      return NextResponse.json({ result, ...getBatchPayeeGroups(db, businessId, batchId) });
    }
    if (body.action === "moveToBank") return NextResponse.json({ result: moveBatchToBank(db, businessId, batchId, body) });
    return NextResponse.json({ result: removeUnusedParties(db, businessId, body.partyIds) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

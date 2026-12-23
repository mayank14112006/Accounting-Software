import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { listCategoryWords, saveCategoryWords } from "@/lib/services/category-words.ts";
import { getAutoPostKnownPayees, setAutoPostKnownPayees } from "@/lib/services/payees.ts";
import { deleteKnownPayee, listKnownPayees, mergeKnownPayees, payeeCategoryChoices, updateKnownPayee } from "@/lib/services/payees.ts";

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("update"),
    id: z.string().min(1),
    answer: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("party"), partyId: z.string().min(1) }),
      z.object({ kind: z.literal("category"), categoryKey: z.string().min(1).max(40) }),
    ]),
  }),
  z.object({ action: z.literal("delete"), id: z.string().min(1) }),
  z.object({ action: z.literal("merge"), keepId: z.string().min(1), otherId: z.string().min(1) }),
  z.object({ action: z.literal("autoPost"), on: z.boolean() }),
  z.object({ action: z.literal("words"), categoryKey: z.string().min(1).max(40), words: z.array(z.string().max(60)).max(300).nullable() }),
]);

/** Known payees: who each remembered bank payee is. */
export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const sp = req.nextUrl.searchParams;
    return NextResponse.json({
      ...listKnownPayees(db, businessId, { search: sp.get("search") ?? "", page: Number(sp.get("page") ?? "1") || 1 }),
      choices: payeeCategoryChoices(),
      words: listCategoryWords(db, businessId),
      autoPost: getAutoPostKnownPayees(db, businessId),
    });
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
    const body = bodySchema.parse(await req.json());
    if (body.action === "update") updateKnownPayee(db, businessId, body.id, body.answer);
    else if (body.action === "delete") deleteKnownPayee(db, businessId, body.id);
    else if (body.action === "merge") mergeKnownPayees(db, businessId, body.keepId, body.otherId);
    else if (body.action === "autoPost") return NextResponse.json({ ok: true, autoPost: setAutoPostKnownPayees(db, businessId, body.on) });
    else {
      saveCategoryWords(db, businessId, body.categoryKey, body.words);
      return NextResponse.json({ ok: true, words: listCategoryWords(db, businessId) });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { applyTradePack, listTradePacks } from "@/lib/services/trade-packs.ts";

/** Trade packs: ready-made set-ups for a kind of business. Nothing is applied until the user asks. */

const postSchema = z.object({ action: z.literal("apply"), key: z.string().max(40) });

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ packs: listTradePacks(db, businessId) });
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
    const body = postSchema.parse(await req.json());
    const result = applyTradePack(db, businessId, body.key, getTodayIST());
    return NextResponse.json({ added: result.added, applied: result.pack, packs: listTradePacks(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

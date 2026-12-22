import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { partyInputSchema } from "@/lib/accounting/validators.ts";
import { getPartyById, updateParty } from "@/lib/services/parties.ts";
import { apiErrorResponse, assertMayEnterOpeningBalance, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const party = getPartyById(db, businessId, id);
    return NextResponse.json({ party });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function PATCH(req: NextRequest,
  context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = await req.json();
    const parsed = partyInputSchema.partial().parse(body);
    // Changing an opening balance cancels the old opening journal and posts a new one.
    if (parsed.openingBalancePaise !== undefined || parsed.openingBalanceSide !== undefined) {
      const current = getPartyById(db, businessId, id);
      const amount = parsed.openingBalancePaise ?? current.openingBalancePaise;
      const side = parsed.openingBalanceSide ?? current.openingBalanceSide;
      if (amount !== current.openingBalancePaise || (amount !== 0 && side !== current.openingBalanceSide)) assertMayEnterOpeningBalance(db, businessId);
    }
    const party = updateParty(db, businessId, id, parsed);
    return NextResponse.json({ party });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

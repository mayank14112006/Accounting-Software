import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { partyInputSchema } from "@/lib/accounting/validators.ts";
import { createParty, listParties } from "@/lib/services/parties.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const typeParam = req.nextUrl.searchParams.get("type");
    const search = req.nextUrl.searchParams.get("search") ?? undefined;
    const includeInactive = req.nextUrl.searchParams.get("includeInactive") === "true";

    const type =
      typeParam === "customer" || typeParam === "supplier" || typeParam === "both"
        ? typeParam
        : undefined;

    const parties = listParties(db, businessId, { type, search, includeInactive });
    return NextResponse.json({ parties });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = await req.json();
    const parsed = partyInputSchema.parse(body);
    const party = createParty(db, businessId, parsed);
    return NextResponse.json({ party }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { partyInputSchema } from "@/lib/accounting/validators.ts";
import { createParty, listPartiesPaged } from "@/lib/services/parties.ts";
import { apiErrorResponse, assertMayEnterOpeningBalance, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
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

    const pageParam = Number(req.nextUrl.searchParams.get("page") ?? "1");
    const limitParam = req.nextUrl.searchParams.get("limit");
    const pageSizeParam = Number(req.nextUrl.searchParams.get("pageSize") ?? limitParam ?? "50");
    const sortParam = req.nextUrl.searchParams.get("sort");
    const sort =
      sortParam === "name_asc" ||
      sortParam === "name_desc" ||
      sortParam === "balance_desc" ||
      sortParam === "balance_asc"
        ? sortParam
        : undefined;

    const paged = listPartiesPaged(db, businessId, {
      type,
      search,
      includeInactive,
      page: Number.isFinite(pageParam) && pageParam > 0 ? Math.floor(pageParam) : 1,
      pageSize:
        Number.isFinite(pageSizeParam) && pageSizeParam > 0
          ? Math.min(200, Math.floor(pageSizeParam))
          : 50,
      sort,
    });
    return NextResponse.json({
      parties: paged.rows,
      totalCount: paged.totalCount,
      page: paged.page,
      pageSize: paged.pageSize,
      totalPages: paged.totalPages,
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
    const body = await req.json();
    const allowDuplicateName = Boolean(body?.allowDuplicateName);
    const parsed = partyInputSchema.parse(body);
    // An opening balance posts a journal at the start of the year.
    if ((parsed.openingBalancePaise ?? 0) !== 0) assertMayEnterOpeningBalance(db, businessId);
    const party = createParty(db, businessId, parsed, { allowDuplicateName });
    return NextResponse.json({ party }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

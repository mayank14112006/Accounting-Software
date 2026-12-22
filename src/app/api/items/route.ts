import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { itemInputSchema } from "@/lib/accounting/validators.ts";
import { createItem, listItemsPaged } from "@/lib/services/items.ts";
import { apiErrorResponse, assertMayEnterOpeningBalance, requestActor, requireApiAuth } from "@/lib/api-utils.ts";
import { maySeeCosts } from "@/lib/permissions.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const search = req.nextUrl.searchParams.get("search") ?? undefined;
    const lowStockOnly = req.nextUrl.searchParams.get("lowStockOnly") === "true";
    const includeInactive = req.nextUrl.searchParams.get("includeInactive") === "true";
    const typeParam = req.nextUrl.searchParams.get("itemType");
    const itemType = typeParam === "goods" || typeParam === "service" ? typeParam : undefined;

    const pageParam = Number(req.nextUrl.searchParams.get("page") ?? "1");
    const limitParam = req.nextUrl.searchParams.get("limit");
    const pageSizeParam = Number(req.nextUrl.searchParams.get("pageSize") ?? limitParam ?? "50");
    const sortParam = req.nextUrl.searchParams.get("sort");
    const sort =
      sortParam === "name_asc" ||
      sortParam === "name_desc" ||
      sortParam === "qty_asc" ||
      sortParam === "qty_desc" ||
      sortParam === "value_desc"
        ? sortParam
        : undefined;

    const paged = listItemsPaged(db, businessId, {
      search,
      lowStockOnly,
      itemType,
      includeInactive,
      page: Number.isFinite(pageParam) && pageParam > 0 ? Math.floor(pageParam) : 1,
      pageSize:
        Number.isFinite(pageSizeParam) && pageSizeParam > 0
          ? Math.min(200, Math.floor(pageSizeParam))
          : 50,
      sort,
    });
    // Buying prices and stock value go only to those who may see costs.
    const costs = maySeeCosts(requestActor());
    return NextResponse.json({
      items: costs ? paged.rows : paged.rows.map((r) => ({ ...r, purchaseRateTenK: 0, avgCostTenK: 0, stockValuePaise: 0 })),
      totalCount: paged.totalCount,
      totalStockValuePaise: costs ? paged.totalStockValuePaise : 0,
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
    const parsed = itemInputSchema.parse(body);
    // Opening stock is posted to the books at the start of the year, like an opening balance.
    if ((parsed.openingQtyMilli ?? 0) > 0) assertMayEnterOpeningBalance(db, businessId);
    const item = createItem(db, businessId, parsed);
    return NextResponse.json({ item }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

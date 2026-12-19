import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { itemInputSchema } from "@/lib/accounting/validators.ts";
import { createItem, listItems } from "@/lib/services/items.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const search = req.nextUrl.searchParams.get("search") ?? undefined;
    const lowStockOnly = req.nextUrl.searchParams.get("lowStockOnly") === "true";
    const includeInactive = req.nextUrl.searchParams.get("includeInactive") === "true";
    const typeParam = req.nextUrl.searchParams.get("itemType");
    const itemType = typeParam === "goods" || typeParam === "service" ? typeParam : undefined;

    const items = listItems(db, businessId, {
      search,
      lowStockOnly,
      itemType,
      includeInactive,
    });
    return NextResponse.json({ items });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = await req.json();
    const parsed = itemInputSchema.parse(body);
    const item = createItem(db, businessId, parsed);
    return NextResponse.json({ item }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

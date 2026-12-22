import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { globalSearch } from "@/lib/services/settings.ts";
import { apiErrorResponse, requestActor, requireApiAuth } from "@/lib/api-utils.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import { can, permissionForVoucherType } from "@/lib/permissions.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const q = req.nextUrl.searchParams.get("q") ?? "";
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    // Results are limited to what the person may open.
    const actor = requestActor();
    const voucherTypes = VOUCHER_TYPES.filter((t) => can(actor, permissionForVoucherType(t)));
    const stockOn = getFeatureSwitches(db, businessId).stock;
    const found = globalSearch(db, businessId, q, {
        voucherTypes: voucherTypes.length === VOUCHER_TYPES.length ? null : voucherTypes,
        items: can(actor, "items"),
        accounts: can(actor, "reportsFinancial"),
      });
    // An item opens its stock ledger; while "Stock" is off it opens the item list instead.
    return NextResponse.json(stockOn ? found : { ...found, items: found.items.map((i) => ({ ...i, href: "/items" })) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

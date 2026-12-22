import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { createLedgerAccount, listAllLedgers } from "@/lib/services/masters.ts";
import { apiErrorResponse, assertMayEnterOpeningBalance, requestActor, requireApiAuth } from "@/lib/api-utils.ts";
import { ForbiddenError } from "@/lib/accounting/errors.ts";
import { canAny } from "@/lib/permissions.ts";

const createSchema = z.object({
  name: z.string().trim().min(1).max(160),
  groupId: z.string().min(1),
  openingBalancePaise: z.number().int().min(0).optional(),
  openingBalanceSide: z.enum(["dr", "cr"]).optional(),
});

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    if (req.nextUrl.searchParams.get("all") === "true") {
      // The full list carries opening balances, so it is for those who manage ledgers or see the accounts.
      if (!canAny(requestActor(), ["settings", "reportsFinancial"])) throw new ForbiddenError();
      return NextResponse.json({ accounts: listAllLedgers(db, businessId) });
    }
    const search = req.nextUrl.searchParams.get("search") ?? undefined;
    const limitRaw = req.nextUrl.searchParams.get("limit");
    const limit = limitRaw ? Math.max(1, Math.min(200, Number(limitRaw) || 30)) : undefined;
    const onlyNonParty = req.nextUrl.searchParams.get("onlyNonParty") === "true";
    const contextParam = req.nextUrl.searchParams.get("context");
    const context =
      contextParam === "sales_line" || contextParam === "purchase_line" || contextParam === "charge"
        ? contextParam
        : undefined;
    return NextResponse.json({
      accounts: listAccountsForPicker(db, businessId, { search, limit, onlyNonParty, context }),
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
    const body = createSchema.parse(await req.json());
    if ((body.openingBalancePaise ?? 0) !== 0) assertMayEnterOpeningBalance(db, businessId);
    const account = createLedgerAccount(db, businessId, body);
    return NextResponse.json({ account }, { status: 201 });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

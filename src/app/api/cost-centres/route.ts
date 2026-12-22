import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { ValidationError } from "@/lib/accounting/errors.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { createCostCentre, listCostCentres, saveBudget, updateCostCentre } from "@/lib/services/cost-centres.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";

/** Cost centres and budgets. Refused while "Cost centres and budgets" is switched off. */

const postSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), name: z.string().max(80) }),
  z.object({ action: z.literal("update"), id: z.string().max(60), name: z.string().max(80).optional(), isActive: z.boolean().optional() }),
  z.object({
    action: z.literal("saveBudget"),
    fyStart: z.string().max(10),
    accountId: z.string().max(60),
    costCentreId: z.string().max(60).optional().nullable(),
    amountPaise: z.number().int().min(0),
  }),
]);

function requireOn(on: boolean) {
  if (!on) throw new ValidationError("Cost centres and budgets are switched off. Switch them on in Settings > Customise > Features.");
}

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    // While the feature is off there is simply nothing to choose from.
    if (!getFeatureSwitches(db, businessId).costCentres) return NextResponse.json({ costCentres: [] });
    return NextResponse.json({ costCentres: listCostCentres(db, businessId, { includeInactive: req.nextUrl.searchParams.get("all") === "1" }) });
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
    requireOn(getFeatureSwitches(db, businessId).costCentres);
    const body = postSchema.parse(await req.json());
    if (body.action === "create") createCostCentre(db, businessId, body.name);
    else if (body.action === "update") updateCostCentre(db, businessId, body.id, { name: body.name, isActive: body.isActive });
    else saveBudget(db, businessId, body);
    return NextResponse.json({ costCentres: listCostCentres(db, businessId, { includeInactive: true }) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

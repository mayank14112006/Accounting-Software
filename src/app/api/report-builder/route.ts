import { can } from "@/lib/permissions.ts";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { ValidationError } from "@/lib/accounting/errors.ts";
import { apiErrorResponse, requestActor, requireApiAuth } from "@/lib/api-utils.ts";
import { listCostCentres } from "@/lib/services/cost-centres.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { deleteView, getBuilderOptions, listSavedViews, listSavedViewsFor, saveView } from "@/lib/services/report-builder.ts";

/** What the report builder offers, and its saved views. Refused while "Insight and automation" is off. */

const postSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), name: z.string().max(80), definition: z.unknown(), replace: z.boolean().optional() }),
  z.object({ action: z.literal("delete"), id: z.string().max(60) }),
]);

function requireInsights(on: boolean) {
  if (!on) throw new ValidationError("Insight and automation is switched off. Switch it on in Settings > Customise > Features.");
}

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const features = getFeatureSwitches(db, businessId);
    requireInsights(features.insights);
    return NextResponse.json({
      datasets: getBuilderOptions(features, { accountsAccess: can(requestActor(), "reportsFinancial") }),
      views: listSavedViewsFor(db, businessId, { accountsAccess: can(requestActor(), "reportsFinancial") }),
      costCentres: features.costCentres ? listCostCentres(db, businessId, { includeInactive: true }) : [],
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
    const features = getFeatureSwitches(db, businessId);
    requireInsights(features.insights);
    const body = postSchema.parse(await req.json());
    if (body.action === "save") {
      const view = saveView(db, businessId, { name: body.name, definition: body.definition, replace: body.replace }, features, requestActor().name);
      return NextResponse.json({ view, views: listSavedViews(db, businessId) }, { status: 201 });
    }
    deleteView(db, businessId, body.id);
    return NextResponse.json({ views: listSavedViews(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getGstRateSettings, saveGstRateSettings } from "@/lib/services/settings.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const gstRatesSchema = z.object({
  activeRatesBps: z.array(z.number().int().min(0).max(10000)).min(1),
  legacyRatesBps: z.array(z.number().int().min(0).max(10000)).optional(),
});

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json(getGstRateSettings(db, businessId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function PATCH(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = gstRatesSchema.parse(await req.json());
    return NextResponse.json(saveGstRateSettings(db, businessId, body));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

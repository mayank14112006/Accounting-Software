import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getAiSettingsSummary, saveAiSettings } from "@/lib/jobs/worker.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const aiSettingsSchema = z.object({
  apiKey: z.string().trim().max(200).optional().nullable(),
  model: z.string().trim().min(1).max(80).optional(),
  dailyLimit: z.number().int().min(0).max(10000).optional(),
});

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json(getAiSettingsSummary(db, businessId));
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
    const body = aiSettingsSchema.parse(await req.json());
    saveAiSettings(db, businessId, body);
    return NextResponse.json(getAiSettingsSummary(db, businessId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getGeminiConfig } from "@/lib/ai/gemini.ts";
import { getAiUsageSummary, setAiDailyLimit } from "@/lib/jobs/worker.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const limitSchema = z.object({
  dailyLimit: z.number().int().min(0).max(10000),
});

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const usage = getAiUsageSummary(db, businessId);
    const config = getGeminiConfig();
    return NextResponse.json({
      ...usage,
      configured: Boolean(config.apiKey),
      model: config.model,
    });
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
    const body = limitSchema.parse(await req.json());
    setAiDailyLimit(db, businessId, body.dailyLimit);
    return NextResponse.json(getAiUsageSummary(db, businessId));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

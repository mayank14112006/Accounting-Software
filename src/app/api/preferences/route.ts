import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getUiPreferences, updateUiPreferences } from "@/lib/services/preferences.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const prefSchema = z.object({
  locale: z.enum(["en", "hi"]).optional(),
  theme: z.enum(["light", "dark"]).optional(),
  uiMode: z.enum(["simple", "pro"]).optional(),
});

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json(getUiPreferences(db, businessId));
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
    const patch = prefSchema.parse(await req.json());
    return NextResponse.json(updateUiPreferences(db, businessId, patch));
  } catch (error) {
    return apiErrorResponse(error);
  }
}

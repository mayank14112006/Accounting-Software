import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import {
  businessProfilePatchSchema,
  getBusinessProfile,
  updateBusinessProfile,
} from "@/lib/services/settings.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ business: getBusinessProfile(db, businessId) });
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
    const body = businessProfilePatchSchema.parse(await req.json());
    const business = updateBusinessProfile(db, businessId, body);
    return NextResponse.json({ business });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

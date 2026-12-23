import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { getAboutBusiness, saveAboutBusiness } from "@/lib/services/about-business.ts";

const names = z.array(z.string().max(80)).max(40);
const bodySchema = z.object({
  sells: z.enum(["goods", "services", "both"]).nullable().optional(),
  manyCustomersWithoutBill: z.boolean().nullable().optional(),
  dailySpendIs: z.enum(["business", "personal"]).nullable().optional(),
  ownerNames: names.optional(),
  staffNames: names.optional(),
  loans: names.optional(),
  ownAccounts: names.optional(),
  notes: z.string().max(2000).optional(),
});

/** "About my business": the owner's plain answers that help the app understand bank lines and bills. */
export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ about: getAboutBusiness(db, businessId) });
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
    const body = bodySchema.parse(await req.json());
    return NextResponse.json({ about: saveAboutBusiness(db, businessId, body) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

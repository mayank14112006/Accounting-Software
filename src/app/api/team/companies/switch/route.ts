import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ForbiddenError } from "@/lib/accounting/errors.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { companyExists } from "@/lib/companies.ts";
import { homePathFor } from "@/lib/permissions.ts";
import { COMPANY_COOKIE_NAME, currentActor, mayOpenCompany } from "@/lib/request-context.ts";

const schema = z.object({ companyId: z.string().max(40) });

/** Chooses the company to work in. Refused for a company the person may not open. */
export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { companyId } = schema.parse(await req.json());
    const actor = currentActor()!;
    if (!companyExists(companyId) || !mayOpenCompany(actor, companyId)) {
      throw new ForbiddenError("You do not have access to that company.");
    }
    const res = NextResponse.json({ ok: true, home: homePathFor(actor) });
    res.cookies.set(COMPANY_COOKIE_NAME, companyId, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 365 * 24 * 60 * 60 });
    return res;
  } catch (error) {
    return apiErrorResponse(error);
  }
}

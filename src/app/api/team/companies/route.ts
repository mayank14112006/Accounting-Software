import { NextRequest, NextResponse } from "next/server";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { listCompanies } from "@/lib/companies.ts";
import { COMPANY_COOKIE_NAME, currentActor, mayOpenCompany, resolveCompanyId } from "@/lib/request-context.ts";

/** The companies the signed-in person may open, and the one they are working in. */
export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const actor = currentActor()!;
    return NextResponse.json({
      companies: listCompanies().filter((c) => mayOpenCompany(actor, c.id)).map((c) => ({ id: c.id, name: c.name })),
      companyId: resolveCompanyId(actor, req.cookies.get(COMPANY_COOKIE_NAME)?.value),
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

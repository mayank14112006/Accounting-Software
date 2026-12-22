import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getControlDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { AUTH_COOKIE_NAME, changeOwnerPassword } from "@/lib/auth.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const changeSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password.").max(128),
  newPassword: z.string().min(6, "Choose a new password of at least 6 characters.").max(128),
});

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getControlDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = changeSchema.parse(await req.json());
    changeOwnerPassword(db, businessId, body.currentPassword, body.newPassword);
    const res = NextResponse.json({
      ok: true,
      message: "Password changed. All sessions have been signed out.",
    });
    res.cookies.set(AUTH_COOKIE_NAME, "", {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });
    return res;
  } catch (error) {
    return apiErrorResponse(error);
  }
}

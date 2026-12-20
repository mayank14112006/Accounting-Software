import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import {
  AUTH_COOKIE_NAME,
  checkOwnerPassword,
  createSessionToken,
  isOwnerPasswordSet,
} from "@/lib/auth.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

const loginSchema = z.object({
  password: z.string().min(1, "Enter your password.").max(128),
});

export async function POST(req: NextRequest) {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    if (!isOwnerPasswordSet(db, businessId)) {
      return NextResponse.json(
        { error: "Set up an owner password first." },
        { status: 409 }
      );
    }
    const body = loginSchema.parse(await req.json());
    if (!checkOwnerPassword(db, businessId, body.password)) {
      return NextResponse.json({ error: "Incorrect password." }, { status: 401 });
    }
    const token = createSessionToken(db, businessId, "Owner");
    const res = NextResponse.json({ ok: true });
    res.cookies.set(AUTH_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 30 * 24 * 60 * 60,
    });
    return res;
  } catch (error) {
    return apiErrorResponse(error);
  }
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getControlDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import {
  AUTH_COOKIE_NAME,
  createSessionToken,
  isOwnerPasswordSet,
  setOwnerPassword,
} from "@/lib/auth.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

const setupSchema = z.object({
  password: z.string().min(6, "Choose a password of at least 6 characters.").max(128),
  ownerName: z.string().trim().min(1).max(80).optional(),
});

export async function POST(req: NextRequest) {
  try {
    const db = getControlDb();
    const { businessId } = ensureDefaultWorkspace(db);
    if (isOwnerPasswordSet(db, businessId)) {
      return NextResponse.json(
        { error: "Owner password is already set. Please sign in instead." },
        { status: 409 }
      );
    }
    const body = setupSchema.parse(await req.json());
    const ownerName = body.ownerName ?? "Owner";
    setOwnerPassword(db, businessId, body.password, ownerName);
    const token = createSessionToken(db, businessId, ownerName);
    const res = NextResponse.json({ ok: true, ownerName });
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

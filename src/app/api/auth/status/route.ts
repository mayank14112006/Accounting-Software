import { NextRequest, NextResponse } from "next/server";
import { getControlDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import {
  AUTH_COOKIE_NAME,
  isOwnerPasswordSet,
  verifySessionToken,
} from "@/lib/auth.ts";

export async function GET(req: NextRequest) {
  const db = getControlDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const needsSetup = !isOwnerPasswordSet(db, businessId);
  const token = req.cookies.get(AUTH_COOKIE_NAME)?.value;
  const session = verifySessionToken(db, businessId, token);
  return NextResponse.json({
    needsSetup,
    authenticated: session.ok,
  });
}

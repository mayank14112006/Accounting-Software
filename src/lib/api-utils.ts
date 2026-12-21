import { NextRequest, NextResponse } from "next/server";
import { ZodError } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "./accounting/engine.ts";
import { AccountingError } from "./accounting/errors.ts";
import { AUTH_COOKIE_NAME, verifySessionToken } from "./auth.ts";

/**
 * Shared server-side authentication guard for every protected `/api/*` route.
 * Verifies the HMAC-signed session cookie against the live database secret.
 * Returns a 401 NextResponse when unauthenticated or forged, or `null` when valid.
 */
export function requireApiAuth(req: NextRequest): NextResponse | null {
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const token = req.cookies.get(AUTH_COOKIE_NAME)?.value;
    const check = verifySessionToken(db, businessId, token);
    if (!check.ok) {
      return NextResponse.json(
        { error: "Please sign in to continue." },
        { status: 401 }
      );
    }
    return null;
  } catch {
    return NextResponse.json(
      { error: "Please sign in to continue." },
      { status: 401 }
    );
  }
}

export function apiErrorResponse(error: unknown) {
  if (error instanceof ZodError) {
    const first = error.issues[0];
    return NextResponse.json(
      {
        error: first?.message ?? "Validation failed",
        issues: error.issues,
      },
      { status: 400 }
    );
  }
  if (error instanceof AccountingError) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: error.statusCode }
    );
  }
  console.error("API error:", error);
  return NextResponse.json(
    { error: "Something went wrong. Please retry." },
    { status: 500 }
  );
}

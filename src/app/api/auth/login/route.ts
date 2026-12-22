import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getControlDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, writeAuditLog } from "@/lib/accounting/engine.ts";
import { actorOf, checkTeamLogin, teamUsernameExists } from "@/lib/team.ts";
import { homePathFor } from "@/lib/permissions.ts";
import {
  AUTH_COOKIE_NAME,
  checkOwnerPassword,
  createSessionToken,
  NAME_MAX_FAILED_ATTEMPTS,
  getLoginLockStatus,
  nameLockKey,
  isOwnerPasswordSet,
  recordFailedLoginAttempt,
  resetLoginAttempts,
} from "@/lib/auth.ts";
import { apiErrorResponse } from "@/lib/api-utils.ts";

const loginSchema = z.object({
  password: z.string().min(1, "Enter your password.").max(128),
  /** Empty for the owner; a team member's sign-in name otherwise. */
  username: z.string().max(40).optional().nullable(),
});

export async function POST(req: NextRequest) {
  try {
    const db = getControlDb();
    const { businessId } = ensureDefaultWorkspace(db);
    if (!isOwnerPasswordSet(db, businessId)) {
      return NextResponse.json(
        { error: "Set up an owner password first." },
        { status: 409 }
      );
    }

    const forwarded = req.headers.get("x-forwarded-for");
    // The address is whatever the caller claims, so it is kept apart from the per-name counters ("src:" against "name:").
    const sourceKey = `src:${(forwarded ? forwarded.split(",")[0] : req.headers.get("x-real-ip"))?.trim() || "local"}`;

    const lock = getLoginLockStatus(db, businessId, sourceKey);
    if (lock.locked) {
      const mins = Math.max(1, Math.ceil(lock.retryAfterSeconds / 60));
      return NextResponse.json(
        { error: `Too many wrong passwords from this device. Sign-in is locked for ${mins} minute(s).` },
        { status: 429 }
      );
    }

    const body = loginSchema.parse(await req.json());
    const username = (body.username ?? "").trim().toLowerCase();
    // A second brake that does not depend on where the request says it comes from.
    // Only real sign-in names get a counter of their own; made-up names share one, so the list cannot be filled with them.
    // A made-up name has no counter at all: it always gets the ordinary "incorrect" answer, so the answer never tells
    // whether a name exists. (Guessing at made-up names can never succeed, so there is nothing to slow down.)
    const realName = !username || username === "owner" || teamUsernameExists(username, db);
    const nameKey = nameLockKey(username);
    const nameLock = realName ? getLoginLockStatus(db, businessId, nameKey) : { locked: false, retryAfterSeconds: 0, attempts: 0 };
    if (nameLock.locked) {
      const mins = Math.max(1, Math.ceil(nameLock.retryAfterSeconds / 60));
      return NextResponse.json({ error: `Too many wrong passwords for this sign-in name. Sign-in with it is locked for ${mins} minute(s).` }, { status: 429 });
    }
    const member = username && username !== "owner" ? checkTeamLogin(username, body.password, db) : null;
    const passwordOk = username && username !== "owner" ? Boolean(member) : checkOwnerPassword(db, businessId, body.password);
    if (!passwordOk) {
      const failed = recordFailedLoginAttempt(db, businessId, sourceKey);
      if (realName) recordFailedLoginAttempt(db, businessId, nameKey, NAME_MAX_FAILED_ATTEMPTS);
      const delayMs = failed.attempts >= 3 ? Math.min(2000, (failed.attempts - 2) * 500) : 250;
      await new Promise((r) => setTimeout(r, delayMs));
      if (failed.locked) {
        return NextResponse.json(
          { error: "Too many wrong passwords from this device. Sign-in is locked for 15 minutes." },
          { status: 429 }
        );
      }
      const left = 5 - failed.attempts;
      return NextResponse.json(
        { error: `Incorrect ${username ? "sign-in name or password" : "password"}. ${left} attempt(s) left before a 15-minute lock.` },
        { status: 401 }
      );
    }

    resetLoginAttempts(db, businessId, sourceKey);
    resetLoginAttempts(db, businessId, nameKey);
    const token = member ? createSessionToken(db, businessId, member.name, member.id) : createSessionToken(db, businessId, "Owner");
    writeAuditLog(db, { businessId, entityType: "session", entityId: member?.id ?? "owner", action: "create", actorName: member?.name ?? "Owner", reason: "Signed in" });
    const res = NextResponse.json({ ok: true, home: member ? homePathFor(actorOf(member)) : "/" });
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

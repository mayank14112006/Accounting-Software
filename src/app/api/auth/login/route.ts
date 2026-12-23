import { clearWrongPasswords, recordWrongPassword, signInWaitSeconds } from "@/lib/auth.ts";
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

    const body = loginSchema.parse(await req.json());
    const username = (body.username ?? "").trim().toLowerCase();
    // B1: the brake is on the sign-in name, never on "everyone from this source". A forwarded-address
    // header is not trusted (anyone can make one up), and on a shop's own computer every device looks
    // like the same source. Made-up names are counted the same way as real ones, so no answer tells
    // whether a name exists.
    const mustWait = signInWaitSeconds(db, businessId, username);
    if (mustWait > 0) {
      return NextResponse.json(
        {
          error: `Too many wrong passwords for this sign-in. Wait ${mustWait} second${mustWait === 1 ? "" : "s"} and try again. If the owner's password is lost, it can be set again on this computer with the command "npm run reset-password".`,
          retryAfterSeconds: mustWait,
        },
        { status: 429 }
      );
    }
    const member = username && username !== "owner" ? checkTeamLogin(username, body.password, db) : null;
    const passwordOk = username && username !== "owner" ? Boolean(member) : checkOwnerPassword(db, businessId, body.password);
    if (!passwordOk) {
      const failed = recordWrongPassword(db, businessId, username);
      await new Promise((r) => setTimeout(r, 250));
      return NextResponse.json(
        {
          error:
            `Incorrect ${username ? "sign-in name or password" : "password"}.` +
            (failed.waitSeconds > 0 ? ` After several wrong tries, the next one must wait ${failed.waitSeconds} second${failed.waitSeconds === 1 ? "" : "s"}.` : ""),
        },
        { status: 401 }
      );
    }

    clearWrongPasswords(db, businessId, username);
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

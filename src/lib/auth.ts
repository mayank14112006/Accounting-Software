import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/db/index.ts";
import { settings } from "@/db/schema/core.ts";
import { newId } from "./accounting/engine.ts";
import { ValidationError } from "./accounting/errors.ts";

export const AUTH_COOKIE_NAME = "acc_session";
const OWNER_AUTH_KEY = "owner_auth";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const MAX_FAILED_ATTEMPTS = 5;
/**
 * The address a sign-in comes from is whatever the caller says it is, so it cannot be the only
 * brake on guessing. Each sign-in name also has its own, much higher, limit: an honest person
 * mistyping never reaches it, and a guesser who keeps changing address is stopped by it.
 */
export const NAME_MAX_FAILED_ATTEMPTS = 30;
/** The most places wrong passwords are remembered for; the oldest are dropped beyond this. */
const MAX_LOCK_SLOTS = 500;

export function nameLockKey(username: string): string {
  return `name:${(username || "owner").trim().toLowerCase()}`;
}

/** How many sources and names currently have wrong passwords remembered against them. */
export function countLoginLockSlots(db: AppDb, businessId: string): number {
  return Object.keys(readAuthRecord(db, businessId)?.locksBySource ?? {}).length;
}
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

interface SourceLockState {
  failedAttempts: number;
  lockedUntil: number | null;
  /** When the last wrong password was tried (round 6). */
  lastAt?: number;
}

interface OwnerAuthRecord {
  passwordHash: string;
  sessionSecret: string;
  ownerName?: string;
  failedAttempts?: number;
  lockedUntil?: number | null;
  locksBySource?: Record<string, SourceLockState>;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hashHex, "hex");
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function readAuthRecord(db: AppDb, businessId: string): OwnerAuthRecord | null {
  const row = db
    .select()
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, OWNER_AUTH_KEY)))
    .get();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.valueJson) as Partial<OwnerAuthRecord>;
    if (typeof parsed.passwordHash === "string" && typeof parsed.sessionSecret === "string") {
      return {
        passwordHash: parsed.passwordHash,
        sessionSecret: parsed.sessionSecret,
        ownerName: parsed.ownerName,
        failedAttempts: typeof parsed.failedAttempts === "number" ? parsed.failedAttempts : 0,
        lockedUntil: typeof parsed.lockedUntil === "number" ? parsed.lockedUntil : null,
        locksBySource:
          parsed.locksBySource && typeof parsed.locksBySource === "object"
            ? parsed.locksBySource
            : {},
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function isOwnerPasswordSet(db: AppDb, businessId: string): boolean {
  return readAuthRecord(db, businessId) !== null;
}

function writeAuthRecord(db: AppDb, businessId: string, record: OwnerAuthRecord): void {
  const now = new Date().toISOString();
  const row = db
    .select({ id: settings.id })
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, OWNER_AUTH_KEY)))
    .get();

  if (row) {
    db.update(settings)
      .set({ valueJson: JSON.stringify(record), updatedAt: now })
      .where(eq(settings.id, row.id))
      .run();
  } else {
    db.insert(settings)
      .values({
        id: newId("set"),
        businessId,
        key: OWNER_AUTH_KEY,
        valueJson: JSON.stringify(record),
        updatedAt: now,
      })
      .run();
  }
}

export function setOwnerPassword(
  db: AppDb,
  businessId: string,
  password: string,
  ownerName = "Owner"
): void {
  if (password.trim().length < 6) {
    throw new ValidationError("Choose a password of at least 6 characters.");
  }
  const existing = readAuthRecord(db, businessId);
  const record: OwnerAuthRecord = {
    passwordHash: hashPassword(password),
    sessionSecret: existing?.sessionSecret ?? crypto.randomBytes(32).toString("hex"),
    ownerName,
    failedAttempts: 0,
    lockedUntil: null,
  };
  writeAuthRecord(db, businessId, record);
}

/**
 * Changes the owner password after verifying the current one and rotates `sessionSecret`
 * so EVERY existing session cookie is immediately invalidated.
 */
export function changeOwnerPassword(
  db: AppDb,
  businessId: string,
  currentPassword: string,
  newPassword: string
): void {
  const existing = readAuthRecord(db, businessId);
  if (!existing) {
    throw new ValidationError("Owner password has not been set up yet.");
  }
  if (!verifyPassword(currentPassword, existing.passwordHash)) {
    throw new ValidationError("Current password is incorrect.");
  }
  if (newPassword.trim().length < 6) {
    throw new ValidationError("Choose a new password of at least 6 characters.");
  }
  writeAuthRecord(db, businessId, {
    ...existing,
    passwordHash: hashPassword(newPassword),
    sessionSecret: crypto.randomBytes(32).toString("hex"),
    failedAttempts: 0,
    lockedUntil: null,
    locksBySource: {},
  });
}

function normalizeSourceKey(sourceKey?: string): string {
  const clean = (sourceKey ?? "local").trim().toLowerCase();
  return clean.slice(0, 64) || "local";
}

export function getLoginLockStatus(
  db: AppDb,
  businessId: string,
  sourceKey = "local"
): { locked: boolean; retryAfterSeconds: number; attempts: number } {
  const rec = readAuthRecord(db, businessId);
  if (!rec) return { locked: false, retryAfterSeconds: 0, attempts: 0 };
  const key = normalizeSourceKey(sourceKey);
  const slot = rec.locksBySource?.[key];
  if (!slot) return { locked: false, retryAfterSeconds: 0, attempts: 0 };
  if (slot.lockedUntil && Date.now() < slot.lockedUntil) {
    return {
      locked: true,
      retryAfterSeconds: Math.max(1, Math.ceil((slot.lockedUntil - Date.now()) / 1000)),
      attempts: slot.failedAttempts ?? MAX_FAILED_ATTEMPTS,
    };
  }
  return { locked: false, retryAfterSeconds: 0, attempts: slot.failedAttempts ?? 0 };
}

export function recordFailedLoginAttempt(
  db: AppDb,
  businessId: string,
  sourceKey = "local",
  maxAttempts = MAX_FAILED_ATTEMPTS
): { locked: boolean; attempts: number; retryAfterSeconds: number } {
  const rec = readAuthRecord(db, businessId);
  if (!rec) return { locked: false, attempts: 0, retryAfterSeconds: 0 };
  const key = normalizeSourceKey(sourceKey);
  const now = Date.now();
  // Forget locks that have run out, and keep the list from growing without limit.
  let map: Record<string, SourceLockState> = Object.fromEntries(
    Object.entries(rec.locksBySource ?? {}).filter(([k, v]) => k === key || !v.lockedUntil || now < v.lockedUntil)
  );
  const keys = Object.keys(map);
  if (keys.length >= MAX_LOCK_SLOTS) {
    // Names and live locks are kept; the oldest plain counters go first.
    const droppable = keys.filter((k) => k !== key && !k.startsWith("name:") && !map[k]!.lockedUntil);
    const drop = new Set(droppable.slice(0, keys.length - MAX_LOCK_SLOTS + 1));
    map = Object.fromEntries(Object.entries(map).filter(([k]) => !drop.has(k)));
  }
  const slot = map[key];
  const expired = slot?.lockedUntil && now >= slot.lockedUntil;
  const attempts = (expired ? 0 : (slot?.failedAttempts ?? 0)) + 1;
  const locked = attempts >= maxAttempts;
  const lockedUntil = locked ? now + LOCKOUT_DURATION_MS : null;
  map[key] = { failedAttempts: attempts, lockedUntil };
  writeAuthRecord(db, businessId, {
    ...rec,
    locksBySource: map,
  });
  return {
    locked,
    attempts,
    retryAfterSeconds: locked ? Math.ceil(LOCKOUT_DURATION_MS / 1000) : 0,
  };
}

/* ----------------------------------------------------------------------------------------------
 * Round 6 B1: wrong passwords slow down the sign-in name they were tried on, and nobody else.
 *
 * The app usually runs directly on the shop's computer, where every device looks like the same
 * source, and a forwarded-address header can be made up by anyone. So the brake is per sign-in
 * name: after 5 wrong passwords for a name, the next try for that name must wait, and the wait
 * doubles with each further wrong password up to one minute. The right password works as soon
 * as the wait is over; no one is shut out for a quarter of an hour. The owner always has a way
 * in: `npm run reset-password` on the computer that holds the data.
 * -------------------------------------------------------------------------------------------- */
const FREE_TRIES = 5;
const MAX_WAIT_SECONDS = 60;
const FORGET_AFTER_MS = 15 * 60 * 1000;

/** How long the next try must wait after this many wrong passwords in a row. */
export function waitSecondsAfter(failures: number): number {
  return failures < FREE_TRIES ? 0 : Math.min(MAX_WAIT_SECONDS, 2 ** (failures - FREE_TRIES));
}

const whoKey = (username: string) => `who:${username.trim().toLowerCase().slice(0, 60) || "owner"}`;

/** Seconds a sign-in name must still wait before its next try (0 when it may try now). */
export function signInWaitSeconds(db: AppDb, businessId: string, username: string, now = Date.now()): number {
  const slot = readAuthRecord(db, businessId)?.locksBySource?.[whoKey(username)];
  if (!slot?.lockedUntil || now >= slot.lockedUntil) return 0;
  return Math.max(1, Math.ceil((slot.lockedUntil - now) / 1000));
}

/** Notes a wrong password for a sign-in name and returns how long its next try must wait. */
export function recordWrongPassword(db: AppDb, businessId: string, username: string, now = Date.now()): { failures: number; waitSeconds: number } {
  const rec = readAuthRecord(db, businessId);
  if (!rec) return { failures: 0, waitSeconds: 0 };
  const key = whoKey(username);
  // Counters that have been quiet for a quarter of an hour are forgotten, and the list is kept short.
  let entries = Object.entries(rec.locksBySource ?? {}).filter(([k, v]) => k === key || !k.startsWith("who:") || now - (v.lastAt ?? 0) < FORGET_AFTER_MS);
  const who = entries.filter(([k]) => k.startsWith("who:") && k !== key);
  if (who.length >= MAX_LOCK_SLOTS) {
    const oldest = new Set(who.sort((a, b) => (a[1].lastAt ?? 0) - (b[1].lastAt ?? 0)).slice(0, who.length - MAX_LOCK_SLOTS + 1).map(([k]) => k));
    entries = entries.filter(([k]) => !oldest.has(k));
  }
  const map: Record<string, SourceLockState> = Object.fromEntries(entries);
  const prev = map[key];
  const failures = (prev && now - (prev.lastAt ?? 0) < FORGET_AFTER_MS ? (prev.failedAttempts ?? 0) : 0) + 1;
  const waitSeconds = waitSecondsAfter(failures);
  map[key] = { failedAttempts: failures, lockedUntil: waitSeconds > 0 ? now + waitSeconds * 1000 : null, lastAt: now };
  writeAuthRecord(db, businessId, { ...rec, locksBySource: map });
  return { failures, waitSeconds };
}

export function clearWrongPasswords(db: AppDb, businessId: string, username: string): void {
  const rec = readAuthRecord(db, businessId);
  const key = whoKey(username);
  if (!rec?.locksBySource?.[key]) return;
  const map = { ...rec.locksBySource };
  delete map[key];
  writeAuthRecord(db, businessId, { ...rec, locksBySource: map });
}

export function resetLoginAttempts(db: AppDb, businessId: string, sourceKey = "local"): void {
  const rec = readAuthRecord(db, businessId);
  if (!rec) return;
  const key = normalizeSourceKey(sourceKey);
  const map: Record<string, SourceLockState> = { ...(rec.locksBySource ?? {}) };
  if (!map[key]) return;
  delete map[key];
  writeAuthRecord(db, businessId, {
    ...rec,
    locksBySource: map,
  });
}

export function checkOwnerPassword(db: AppDb, businessId: string, password: string): boolean {
  const rec = readAuthRecord(db, businessId);
  if (!rec) return false;
  return verifyPassword(password, rec.passwordHash);
}

function signPayload(payloadB64: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

export function createSessionToken(
  db: AppDb,
  businessId: string,
  name = "Owner",
  /** Set for a team member; left out for the owner. */
  userId?: string | null
): string {
  const rec = readAuthRecord(db, businessId);
  if (!rec) {
    throw new ValidationError("Owner password has not been set up yet.");
  }
  const payload = {
    name,
    biz: businessId,
    exp: Date.now() + SESSION_TTL_MS,
    iat: Date.now(),
    ...(userId ? { uid: userId } : {}),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signPayload(payloadB64, rec.sessionSecret);
  return `${payloadB64}.${sig}`;
}

export function verifySessionToken(
  db: AppDb,
  businessId: string,
  token: string | undefined | null
): { ok: boolean; name?: string; userId?: string | null; issuedAt?: number } {
  if (!token) return { ok: false };
  const rec = readAuthRecord(db, businessId);
  if (!rec) return { ok: false };

  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0) return { ok: false };
  const payloadB64 = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!payloadB64 || !sig) return { ok: false };

  const expectedSig = signPayload(payloadB64, rec.sessionSecret);
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false };
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      name?: string;
      biz?: string;
      exp?: number;
      iat?: number;
      uid?: string;
    };
    if (parsed.biz !== businessId) return { ok: false };
    if (typeof parsed.exp !== "number" || Date.now() > parsed.exp) return { ok: false };
    return {
      ok: true,
      name: parsed.name ?? "Owner",
      userId: typeof parsed.uid === "string" ? parsed.uid : null,
      issuedAt: typeof parsed.iat === "number" ? parsed.iat : 0,
    };
  } catch {
    return { ok: false };
  }
}

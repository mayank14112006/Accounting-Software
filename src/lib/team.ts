import { getControlDb, sqliteOf, type AppDb } from "@/db/index.ts";
import { DEFAULT_BUSINESS_ID } from "@/db/seed/chart-of-accounts.ts";
import { newId } from "./accounting/engine.ts";
import { ConflictError, NotFoundError, ValidationError } from "./accounting/errors.ts";
import { hashPassword, verifyPassword, verifySessionToken } from "./auth.ts";
import { ALL_PERMISSIONS, OWNER_ACTOR, ROLES, ROLE_DEFAULTS, cleanPermissions, type Actor, type Permission, type Role } from "./permissions.ts";

/**
 * The people who use the app besides the owner. They are kept in the main database, so the same
 * people and passwords work in every company.
 */

export interface TeamUser {
  id: string;
  name: string;
  username: string;
  role: Role;
  permissions: Permission[];
  /** Companies this person may open; null means every company. */
  companyIds: string[] | null;
  isActive: boolean;
  createdAt: string;
}

interface Row {
  id: string;
  name: string;
  username: string;
  role: string;
  password_hash: string;
  permissions_json: string;
  company_ids_json: string | null;
  is_active: number;
  sessions_valid_after: number;
  created_at: string;
}

function toUser(r: Row): TeamUser {
  const role = (ROLES as readonly string[]).includes(r.role) && r.role !== "owner" ? (r.role as Role) : "viewer";
  let perms: unknown = null;
  let companies: unknown = null;
  try {
    perms = JSON.parse(r.permissions_json);
  } catch {
    perms = null;
  }
  try {
    companies = r.company_ids_json ? JSON.parse(r.company_ids_json) : null;
  } catch {
    companies = null;
  }
  return {
    id: r.id,
    name: r.name,
    username: r.username,
    role,
    permissions: cleanPermissions(perms, role),
    companyIds: Array.isArray(companies) ? companies.filter((c): c is string => typeof c === "string") : null,
    isActive: r.is_active === 1,
    createdAt: r.created_at,
  };
}

const control = (db?: AppDb) => sqliteOf(db ?? getControlDb());

export function listTeamUsers(db?: AppDb): TeamUser[] {
  return (control(db).prepare("SELECT * FROM app_users ORDER BY is_active DESC, name COLLATE NOCASE").all() as Row[]).map(toUser);
}

export function hasTeamUsers(db?: AppDb): boolean {
  return Boolean(control(db).prepare("SELECT 1 FROM app_users WHERE is_active = 1 LIMIT 1").get());
}

function cleanUsername(username: string): string {
  const u = (username ?? "").trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,30}$/.test(u)) {
    throw new ValidationError("The sign-in name must be 3 to 30 characters: letters, digits, dot, dash or underscore.");
  }
  if (u === "owner") throw new ValidationError('"owner" is kept for the owner. Choose another sign-in name.');
  return u;
}

function assertPassword(password: string) {
  if ((password ?? "").trim().length < 6) throw new ValidationError("Choose a password of at least 6 characters.");
}

/** "All companies" is null. A list must name at least one company, or the person could open nothing. */
function assertCompanyList(ids: string[] | null | undefined): void {
  if (Array.isArray(ids) && ids.length === 0) throw new ValidationError("Tick at least one company, or choose all companies.");
}

function assertRole(role: string): Role {
  if (role === "owner") throw new ValidationError("There is one owner. Choose accountant, billing or view only.");
  if (!(ROLES as readonly string[]).includes(role)) throw new ValidationError("Choose a role.");
  return role as Role;
}

export function createTeamUser(
  input: { name: string; username: string; role: string; password: string; permissions?: unknown; companyIds?: string[] | null },
  db?: AppDb
): TeamUser {
  const name = (input.name ?? "").trim();
  if (!name) throw new ValidationError("Enter the person's name.");
  if (name.length > 60) throw new ValidationError("The name can be up to 60 characters.");
  const username = cleanUsername(input.username);
  const role = assertRole(input.role);
  assertPassword(input.password);
  assertCompanyList(input.companyIds);
  const sqlite = control(db);
  if (sqlite.prepare("SELECT 1 FROM app_users WHERE LOWER(username) = ?").get(username)) {
    throw new ConflictError(`The sign-in name "${username}" is already taken.`);
  }
  const id = newId("usr");
  const permissions = input.permissions === undefined ? ROLE_DEFAULTS[role] : cleanPermissions(input.permissions, role);
  sqlite
    .prepare(
      `INSERT INTO app_users (id, name, username, role, password_hash, permissions_json, company_ids_json, is_active, sessions_valid_after, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`
    )
    .run(id, name, username, role, hashPassword(input.password), JSON.stringify(permissions), input.companyIds ? JSON.stringify(input.companyIds) : null, new Date().toISOString());
  return getTeamUser(id, db);
}

export function getTeamUser(id: string, db?: AppDb): TeamUser {
  const row = control(db).prepare("SELECT * FROM app_users WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("That person is no longer in the list.");
  return toUser(row);
}

/**
 * Changes a person's details. Anything that reduces what they may do, or a new password, signs
 * them out everywhere so the change takes effect at once.
 */
export function updateTeamUser(
  id: string,
  patch: { name?: string; role?: string; permissions?: unknown; companyIds?: string[] | null; isActive?: boolean; password?: string },
  db?: AppDb
): TeamUser {
  const current = getTeamUser(id, db);
  const role = patch.role !== undefined ? assertRole(patch.role) : current.role;
  const name = patch.name !== undefined ? patch.name.trim() : current.name;
  if (!name) throw new ValidationError("Enter the person's name.");
  const permissions =
    patch.permissions !== undefined
      ? cleanPermissions(patch.permissions, role)
      : patch.role !== undefined && patch.role !== current.role
        ? ROLE_DEFAULTS[role]
        : cleanPermissions(current.permissions, role);
  const companyIds = patch.companyIds !== undefined ? patch.companyIds : current.companyIds;
  const isActive = patch.isActive !== undefined ? patch.isActive : current.isActive;
  if (patch.password !== undefined) assertPassword(patch.password);
  if (patch.companyIds !== undefined) assertCompanyList(patch.companyIds);
  const sqlite = control(db);
  sqlite
    .prepare("UPDATE app_users SET name = ?, role = ?, permissions_json = ?, company_ids_json = ?, is_active = ?, sessions_valid_after = ? WHERE id = ?")
    .run(name.slice(0, 60), role, JSON.stringify(permissions), companyIds ? JSON.stringify(companyIds) : null, isActive ? 1 : 0, Date.now(), id);
  if (patch.password !== undefined) {
    sqlite.prepare("UPDATE app_users SET password_hash = ? WHERE id = ?").run(hashPassword(patch.password), id);
  }
  return getTeamUser(id, db);
}

/** Checks a team member's sign-in name and password. Returns the person, or null. */
export function checkTeamLogin(username: string, password: string, db?: AppDb): TeamUser | null {
  const row = control(db).prepare("SELECT * FROM app_users WHERE LOWER(username) = ? AND is_active = 1").get((username ?? "").trim().toLowerCase()) as
    | Row
    | undefined;
  if (!row) {
    // Spend the same effort when the name is unknown, so a wrong name and a wrong password look alike.
    verifyPassword(password, "scrypt:00:00");
    return null;
  }
  return verifyPassword(password, row.password_hash) ? toUser(row) : null;
}

export function teamUsernameExists(username: string, db?: AppDb): boolean {
  return Boolean(control(db).prepare("SELECT 1 FROM app_users WHERE LOWER(username) = ?").get((username ?? "").trim().toLowerCase()));
}

export function actorOf(user: TeamUser): Actor {
  return { userId: user.id, name: user.name, role: user.role, permissions: user.permissions };
}

/**
 * Who a sign-in cookie belongs to, checked against the main database every time: the signature,
 * the expiry, and for a team member that they are still active and were not signed out since.
 */
export function actorFromToken(token: string | undefined | null, db?: AppDb): (Actor & { companyIds: string[] | null }) | null {
  const controlDb = db ?? getControlDb();
  const check = verifySessionToken(controlDb, DEFAULT_BUSINESS_ID, token);
  if (!check.ok) return null;
  if (!check.userId) return { ...OWNER_ACTOR, name: check.name ?? "Owner", permissions: [...ALL_PERMISSIONS], companyIds: null };
  const row = sqliteOf(controlDb).prepare("SELECT * FROM app_users WHERE id = ?").get(check.userId) as Row | undefined;
  if (!row || row.is_active !== 1) return null;
  if ((check.issuedAt ?? 0) < row.sessions_valid_after) return null;
  const user = toUser(row);
  return { ...actorOf(user), companyIds: user.companyIds };
}

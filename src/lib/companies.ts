import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createDatabase, ensureCustomisationSchema, ensurePerformanceIndexes, getControlDb, resolveDbPath, sqliteOf, type AppDb } from "@/db/index.ts";
import { runMigrations } from "@/db/migrate.ts";
import { ensureDefaultWorkspace } from "./accounting/engine.ts";
import { ConflictError, NotFoundError, ValidationError } from "./accounting/errors.ts";

/**
 * More than one company. Each company has its own database file, so one company's entries can
 * never appear in another's. The first company lives in the main database; the others in a
 * "companies" folder beside it. The list of companies is kept in the main database.
 */

export const MAIN_COMPANY_ID = "main";

export interface Company {
  id: string;
  name: string;
  isActive: boolean;
  isMain: boolean;
}

function companiesDir(): string {
  const main = resolveDbPath();
  return path.join(path.dirname(path.resolve(main)), "companies");
}

function mainCompanyName(): string {
  try {
    return ensureDefaultWorkspace(getControlDb()).businessName;
  } catch {
    return "My Business";
  }
}

export function listCompanies(includeInactive = false): Company[] {
  const rows = sqliteOf(getControlDb())
    .prepare(`SELECT id, name, is_active AS isActive FROM companies ${includeInactive ? "" : "WHERE is_active = 1"} ORDER BY name COLLATE NOCASE`)
    .all() as Array<{ id: string; name: string; isActive: number }>;
  return [
    { id: MAIN_COMPANY_ID, name: mainCompanyName(), isActive: true, isMain: true },
    ...rows.map((r) => ({ id: r.id, name: r.name, isActive: r.isActive === 1, isMain: false })),
  ];
}

export function companyExists(id: string): boolean {
  if (id === MAIN_COMPANY_ID) return true;
  if (!/^c_[a-f0-9]{12}$/.test(id)) return false;
  return Boolean(sqliteOf(getControlDb()).prepare("SELECT 1 FROM companies WHERE id = ? AND is_active = 1").get(id));
}

/** The database of a company. The main company is the main database itself. */
export function getCompanyDb(id: string): AppDb {
  if (id === MAIN_COMPANY_ID) return getControlDb();
  const open = (globalThis.__companyDbs ??= new Map());
  const cached = open.get(id);
  if (cached) return cached.db;
  const row = sqliteOf(getControlDb()).prepare("SELECT file_name AS fileName FROM companies WHERE id = ?").get(id) as { fileName: string } | undefined;
  if (!row) throw new NotFoundError("That company no longer exists.");
  const file = path.join(companiesDir(), path.basename(row.fileName));
  if (!fs.existsSync(file)) throw new NotFoundError("That company's data file is missing. Restore it from a backup.");
  const created = createDatabase(file);
  ensureCustomisationSchema(created.sqlite);
  ensurePerformanceIndexes(created.sqlite);
  open.set(id, created);
  return created.db;
}

/** Makes a new, empty company with its own chart of accounts. */
export function createCompany(name: string): Company {
  const clean = (name ?? "").trim();
  if (!clean) throw new ValidationError("Enter the company's name.");
  if (clean.length > 80) throw new ValidationError("The name can be up to 80 characters.");
  if (listCompanies(true).some((c) => c.name.trim().toLowerCase() === clean.toLowerCase())) {
    throw new ConflictError(`A company named "${clean}" already exists.`);
  }
  const id = `c_${crypto.randomBytes(6).toString("hex")}`;
  const dir = companiesDir();
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `${id}.db`;
  const created = createDatabase(path.join(dir, fileName));
  try {
    runMigrations(created.db);
    ensureDefaultWorkspace(created.db);
    created.sqlite.prepare("UPDATE businesses SET name = ?, updated_at = ?").run(clean, new Date().toISOString());
  } catch (err) {
    created.sqlite.close();
    fs.rmSync(path.join(dir, fileName), { force: true });
    throw err;
  }
  (globalThis.__companyDbs ??= new Map()).set(id, created);
  sqliteOf(getControlDb())
    .prepare("INSERT INTO companies (id, name, file_name, is_active, created_at) VALUES (?, ?, ?, 1, ?)")
    .run(id, clean, fileName, new Date().toISOString());
  return { id, name: clean, isActive: true, isMain: false };
}

/** Renames a company. The name is also the business name printed on that company's bills. */
export function renameCompany(id: string, name: string): void {
  const clean = (name ?? "").trim();
  if (!clean) throw new ValidationError("Enter the company's name.");
  if (clean.length > 80) throw new ValidationError("The name can be up to 80 characters.");
  if (listCompanies(true).some((c) => c.id !== id && c.name.trim().toLowerCase() === clean.toLowerCase())) {
    throw new ConflictError(`A company named "${clean}" already exists.`);
  }
  const db = getCompanyDb(id);
  sqliteOf(db).prepare("UPDATE businesses SET name = ?, updated_at = ?").run(clean, new Date().toISOString());
  if (id !== MAIN_COMPANY_ID) sqliteOf(getControlDb()).prepare("UPDATE companies SET name = ? WHERE id = ?").run(clean, id);
}

/** Hides a company from the switcher (or shows it again). Its data file is kept. */
export function setCompanyActive(id: string, isActive: boolean): void {
  if (id === MAIN_COMPANY_ID) throw new ValidationError("The first company cannot be hidden.");
  const res = sqliteOf(getControlDb()).prepare("UPDATE companies SET is_active = ? WHERE id = ?").run(isActive ? 1 : 0, id);
  if (res.changes === 0) throw new NotFoundError("That company no longer exists.");
}

/** Every company data file besides the main one, for backup. */
export interface CompanyFile {
  id: string;
  name: string;
  fileName: string;
  fullPath: string;
}

export function listCompanyFiles(): CompanyFile[] {
  const rows = sqliteOf(getControlDb()).prepare("SELECT id, name, file_name AS fileName FROM companies").all() as Array<{ id: string; name: string; fileName: string }>;
  return rows.map((r) => ({ id: r.id, name: r.name, fileName: path.basename(r.fileName), fullPath: path.join(companiesDir(), path.basename(r.fileName)) }));
}

/** Splits the companies into those whose data file is on this computer and the names of those whose file is missing. */
export function companiesMissingFiles(
  files: CompanyFile[],
  exists: (fullPath: string) => boolean = fs.existsSync
): { present: CompanyFile[]; missingNames: string[] } {
  const present = files.filter((f) => exists(f.fullPath));
  return { present, missingNames: files.filter((f) => !exists(f.fullPath)).map((f) => f.name) };
}

/** Writes each open company's pending changes into its file, so the files can be copied. */
/** The connection the app has open on a company's books, if it has one (the backup is copied through it). */
export function openCompanyConnection(id: string): import("better-sqlite3").Database | null {
  return (globalThis.__companyDbs ?? new Map()).get(id)?.sqlite ?? null;
}

export function flushCompanyDbs(): void {
  for (const { sqlite } of (globalThis.__companyDbs ?? new Map()).values()) {
    try {
      sqlite.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // nothing pending
    }
  }
}

/** Closes every other company's database (before files are replaced by a restore). */
export function closeCompanyDbs(): void {
  for (const { sqlite } of (globalThis.__companyDbs ?? new Map()).values()) {
    try {
      sqlite.close();
    } catch {
      // already closed
    }
  }
  globalThis.__companyDbs = new Map();
}

export { companiesDir };

/** Finds which company a customer's view-only link belongs to. */
export function findCompanyDbByCustomerToken(token: string): AppDb | null {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token ?? "")) return null;
  for (const c of listCompanies()) {
    try {
      const db = getCompanyDb(c.id);
      if (sqliteOf(db).prepare("SELECT 1 FROM customer_links WHERE token = ?").get(token)) return db;
    } catch {
      // a company whose file is missing is skipped
    }
  }
  return null;
}

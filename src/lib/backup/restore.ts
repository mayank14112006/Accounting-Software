import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { ValidationError } from "../accounting/errors.ts";
import { readZipBuffer } from "./zip.ts";

const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "utf8");

export const REQUIRED_APP_TABLES = [
  "businesses",
  "accounts",
  "vouchers",
  "journal_lines",
  "parties",
  "items",
] as const;

function timestampSlug(now = new Date()): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

/**
 * Validates that a backup `.zip` contains a real SQLite database with this app's required
 * tables and passes `PRAGMA integrity_check`, creates a timestamped safety copy of the
 * live database first, and only then replaces the database and restores `uploads/*`.
 */
/** The company files a backup's main database says it has. Backups made before companies existed list none. */
function listCompaniesInBackup(mainDb: Buffer): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-restore-check-"));
  const file = path.join(dir, "main.db");
  try {
    fs.writeFileSync(file, mainDb);
    let db: Database.Database | null = null;
    try {
      db = new Database(file, { readonly: true, fileMustExist: true });
      const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'companies'").get();
      if (!has) return [];
      return (db.prepare("SELECT file_name AS f FROM companies").all() as Array<{ f: string }>).map((r) => path.basename(r.f));
    } catch {
      return [];
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function validateAndRestoreBackupZip(params: {
  zipBuffer: Buffer;
  dbPath: string;
  uploadsDir: string;
  /** Where the other companies' data files live. Left out, they are not restored. */
  companiesDir?: string;
  closeActiveDb?: () => void;
}): {
  safetyBackupPath: string;
  restoredFiles: number;
} {
  const entries = readZipBuffer(params.zipBuffer);
  const dbEntry = entries.find((e) => e.name === "app.db");
  if (!dbEntry) {
    throw new ValidationError("Backup archive does not contain a database file.");
  }

  // 1. Verify SQLite 3 file magic header before touching anything
  if (
    dbEntry.data.length < 100 ||
    !dbEntry.data.subarray(0, 16).equals(SQLITE_MAGIC)
  ) {
    throw new ValidationError("Selected backup file is not a valid database file.");
  }

  // 2. Write candidate DB to an isolated temp file and inspect schema + integrity
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-restore-check-"));
  const candidatePath = path.join(tmpDir, "candidate.db");
  try {
    fs.writeFileSync(candidatePath, dbEntry.data);
    let checkDb: Database.Database | null = null;
    try {
      checkDb = new Database(candidatePath, { readonly: true, fileMustExist: true });
      const integrity = checkDb.pragma("integrity_check", { simple: true });
      if (integrity !== "ok") {
        throw new ValidationError("Backup database failed integrity verification and was not restored.");
      }

      const tableRows = checkDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>;
      const tableNames = new Set(tableRows.map((r) => r.name));
      const missing = REQUIRED_APP_TABLES.filter((t) => !tableNames.has(t));
      if (missing.length > 0) {
        throw new ValidationError("This file is not a backup made by this app, or it is from a much older version. Nothing was restored.");
      }
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      throw new ValidationError("Backup database could not be opened as a valid backup.");
    } finally {
      try {
        checkDb?.close();
      } catch {
        // ignore
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2b. Check every company file in the backup the same way, before anything at all is replaced.
  // Any file named like a company file is checked; one that is not a sound database stops the restore.
  const companyEntries = params.companiesDir ? entries.filter((e) => e.name.startsWith("companies/") && /^c_[a-f0-9]{12}\.db$/.test(path.basename(e.name))) : [];
  if (params.companiesDir) {
    // Every company the backup's own list names must have its file in the backup.
    const listed = listCompaniesInBackup(dbEntry.data);
    const present = new Set(companyEntries.map((e) => path.basename(e.name)));
    if (listed.some((f) => !present.has(f))) {
      throw new ValidationError("The backup is missing the file of one of its companies, so nothing was restored. Your books are unchanged.");
    }
  }
  for (const entry of companyEntries) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-restore-check-"));
    const candidate = path.join(dir, "company.db");
    let ok = false;
    try {
      fs.writeFileSync(candidate, entry.data);
      let check: Database.Database | null = null;
      try {
        check = new Database(candidate, { readonly: true, fileMustExist: true });
        const names = new Set((check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name));
        ok = check.pragma("integrity_check", { simple: true }) === "ok" && REQUIRED_APP_TABLES.every((t) => names.has(t));
      } catch {
        ok = false;
      } finally {
        try {
          check?.close();
        } catch {
          // ignore
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (!ok) throw new ValidationError("The backup holds a company file that is damaged, so nothing was restored. Your books are unchanged.");
  }

  // 3. Flush/close live handle cleanly before copying safety backup & replacing DB
  if (params.closeActiveDb) {
    params.closeActiveDb();
  }

  const safetyBackupPath = `${params.dbPath}.pre-restore-${timestampSlug()}.bak`;
  if (fs.existsSync(params.dbPath)) {
    fs.copyFileSync(params.dbPath, safetyBackupPath);
  } else {
    fs.writeFileSync(safetyBackupPath, Buffer.alloc(0));
  }

  // 4. Remove stale WAL/SHM sidecar files before writing validated DB
  for (const ext of ["-wal", "-shm"]) {
    if (fs.existsSync(`${params.dbPath}${ext}`)) {
      fs.rmSync(`${params.dbPath}${ext}`, { force: true });
    }
  }
  const dbDir = path.dirname(path.resolve(params.dbPath));
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
  fs.writeFileSync(params.dbPath, dbEntry.data);

  // 5. Restore uploaded files safely (using basename to prevent path traversal)
  if (!fs.existsSync(params.uploadsDir)) {
    fs.mkdirSync(params.uploadsDir, { recursive: true });
  }
  let restoredFiles = 0;
  for (const entry of entries) {
    if (entry.name.startsWith("uploads/") && entry.name.length > 8) {
      const baseName = path.basename(entry.name);
      if (!baseName || baseName === "." || baseName === "..") continue;
      fs.writeFileSync(path.join(params.uploadsDir, baseName), entry.data);
      restoredFiles += 1;
    }
  }

  // 6. Restore the other companies' data files. Only names this app itself gives a company file
  //    are accepted, and only files that really are databases.
  if (params.companiesDir) {
    for (const entry of companyEntries) {
      const baseName = path.basename(entry.name);
      fs.mkdirSync(params.companiesDir, { recursive: true });
      const target = path.join(params.companiesDir, baseName);
      // A safety copy of the company file being replaced, beside it.
      if (fs.existsSync(target)) fs.copyFileSync(target, `${target}.pre-restore-${timestampSlug()}.bak`);
      for (const ext of ["-wal", "-shm"]) fs.rmSync(`${target}${ext}`, { force: true });
      fs.writeFileSync(target, entry.data);
    }
  }

  return { safetyBackupPath, restoredFiles };
}

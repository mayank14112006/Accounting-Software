import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema/index.ts";

export type AppDb = ReturnType<typeof createDrizzle>;

function createDrizzle(sqlite: Database.Database) {
  return drizzle(sqlite, { schema });
}

export function resolveDbPath(overridePath?: string): string {
  const target =
    overridePath ?? process.env.DATABASE_PATH ?? path.join(process.cwd(), "data", "app.db");
  if (target !== ":memory:") {
    const dir = path.dirname(path.resolve(target));
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  return target;
}

export function openSqliteConnection(dbPath?: string): Database.Database {
  const resolved = resolveDbPath(dbPath);
  const sqlite = new Database(resolved);

  // Non-negotiable SQLite durability and integrity settings
  if (resolved !== ":memory:") {
    sqlite.pragma("journal_mode = WAL");
  }
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("synchronous = NORMAL");

  return sqlite;
}

export function createDatabase(dbPath?: string): { sqlite: Database.Database; db: AppDb } {
  const sqlite = openSqliteConnection(dbPath);
  const db = createDrizzle(sqlite);
  return { sqlite, db };
}

declare global {
  // eslint-disable-next-line no-var
  var __appSqlite: Database.Database | undefined;
  // eslint-disable-next-line no-var
  var __appDb: AppDb | undefined;
}

export function ensurePerformanceIndexes(sqlite: Database.Database): void {
  const statements = [
    `CREATE INDEX IF NOT EXISTS idx_vouchers_biz_date_created ON vouchers (business_id, voucher_date DESC, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_vouchers_biz_status_type_date ON vouchers (business_id, status, voucher_type, voucher_date)`,
    `CREATE INDEX IF NOT EXISTS idx_vouchers_biz_number ON vouchers (business_id, voucher_number)`,
    `CREATE INDEX IF NOT EXISTS idx_journal_biz_acc_date_amt ON journal_lines (business_id, account_id, line_date, debit_paise, credit_paise)`,
    `CREATE INDEX IF NOT EXISTS idx_stock_mov_biz_rev_item ON stock_movements (business_id, is_reversed, item_id, qty_milli, value_paise)`,
    `CREATE INDEX IF NOT EXISTS idx_bill_refs_biz_dir_status_due ON bill_references (business_id, direction, status, due_date)`,
    `CREATE INDEX IF NOT EXISTS idx_parties_biz_active_name ON parties (business_id, is_active, name)`,
    `CREATE INDEX IF NOT EXISTS idx_items_biz_active_name ON items (business_id, is_active, name)`,
  ];
  for (const sql of statements) {
    try {
      sqlite.exec(sql);
    } catch {
      // Ignore if tables do not exist yet on a fresh unmigrated DB
    }
  }
}

export function getDb(): AppDb {
  if (!globalThis.__appDb) {
    const { sqlite, db } = createDatabase();
    globalThis.__appSqlite = sqlite;
    globalThis.__appDb = db;
    // Resume any bill-reading jobs left in "processing" after an unexpected restart
    try {
      sqlite
        .prepare(
          "UPDATE jobs SET status = 'pending', locked_at = NULL, updated_at = ? WHERE status = 'processing'"
        )
        .run(new Date().toISOString());
    } catch {
      // Ignore if jobs table does not exist yet on a fresh unmigrated DB
    }
    ensurePerformanceIndexes(sqlite);
  }
  return globalThis.__appDb;
}

export function getSqlite(): Database.Database {
  if (!globalThis.__appSqlite) {
    getDb();
  }
  return globalThis.__appSqlite!;
}

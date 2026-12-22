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

export function ensureCustomisationSchema(sqlite: Database.Database): void {
  const statements = [
    `CREATE TABLE IF NOT EXISTS custom_field_definitions (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      level TEXT NOT NULL,
      field_key TEXT NOT NULL,
      label TEXT NOT NULL,
      field_type TEXT NOT NULL,
      is_required INTEGER NOT NULL DEFAULT 0,
      default_value TEXT,
      options_json TEXT,
      voucher_types_json TEXT,
      show_in_print INTEGER NOT NULL DEFAULT 1,
      validation_json TEXT,
      use_in_qty_formula INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_custom_field_key ON custom_field_definitions (business_id, level, field_key)`,
    `CREATE INDEX IF NOT EXISTS idx_custom_field_biz_level ON custom_field_definitions (business_id, level, is_active)`,
    `CREATE TABLE IF NOT EXISTS voucher_column_layouts (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      voucher_type TEXT NOT NULL,
      columns_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_voucher_col_layout ON voucher_column_layouts (business_id, voucher_type)`,
    `CREATE TABLE IF NOT EXISTS charge_definitions (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
      calc_type TEXT NOT NULL DEFAULT 'fixed',
      default_value INTEGER NOT NULL DEFAULT 0,
      effect TEXT NOT NULL DEFAULT 'add',
      timing TEXT NOT NULL DEFAULT 'after_tax',
      apply_gst INTEGER NOT NULL DEFAULT 0,
      gst_rate_bps INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_charge_def_biz ON charge_definitions (business_id, is_active, sort_order)`,
    `CREATE TABLE IF NOT EXISTS voucher_behaviour_configs (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      voucher_type TEXT NOT NULL,
      title TEXT NOT NULL,
      default_narration TEXT,
      default_ledger_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
      print_after_save INTEGER NOT NULL DEFAULT 0,
      required_header_fields_json TEXT,
      qty_formula TEXT,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_voucher_behaviour ON voucher_behaviour_configs (business_id, voucher_type)`,
    // Stage 3: what was learned from corrected bills
    `CREATE TABLE IF NOT EXISTS bill_learned_mappings (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      party_id TEXT REFERENCES parties(id) ON DELETE CASCADE,
      source_key TEXT NOT NULL,
      target_party_id TEXT REFERENCES parties(id) ON DELETE CASCADE,
      item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
      account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
      hits INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_bill_learned_lookup ON bill_learned_mappings (business_id, kind, party_id, source_key)`,
    // Stage 2: print designer
    `CREATE TABLE IF NOT EXISTS print_templates (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      voucher_type TEXT NOT NULL,
      name TEXT NOT NULL,
      config_json TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_print_templates_biz_type ON print_templates (business_id, voucher_type)`,
    `CREATE TABLE IF NOT EXISTS party_print_defaults (
      party_id TEXT NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
      voucher_type TEXT NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      template_id TEXT NOT NULL REFERENCES print_templates(id) ON DELETE CASCADE,
      PRIMARY KEY (party_id, voucher_type)
    )`,
  ];
  for (const sql of statements) {
    try {
      sqlite.exec(sql);
    } catch {
      // Ignore if core tables do not exist yet on an unmigrated DB
    }
  }

  // Safely add JSON columns for custom values on parties, items, and voucher_lines
  const columnAdditions: Array<{ table: string; column: string }> = [
    { table: "parties", column: "custom_values_json" },
    { table: "items", column: "custom_values_json" },
    { table: "voucher_lines", column: "custom_values_json" },
    { table: "parties", column: "custom_search_text" },
    { table: "items", column: "custom_search_text" },
    { table: "vouchers", column: "custom_search_text" },
  ];
  for (const { table, column } of columnAdditions) {
    try {
      const cols = sqlite.pragma(`table_info(${table})`) as Array<{ name: string }>;
      if (cols.length > 0 && !cols.some((c) => c.name === column)) {
        sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      }
    } catch {
      // Ignore if table does not exist yet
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
    ensureCustomisationSchema(sqlite);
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

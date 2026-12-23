import { migrate } from "drizzle-orm/better-sqlite3/migrator";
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
  /** Set once by the running app (see src/lib/request-context.ts): resolves and checks each request. */
  // eslint-disable-next-line no-var
  var __requestDbHook: (() => AppDb) | undefined;
  /** Other companies' databases that are open, by company id. */
  // eslint-disable-next-line no-var
  var __companyDbs: Map<string, { sqlite: Database.Database; db: AppDb }> | undefined;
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
    // Stage 8: team and companies. Users and the list of companies are read from the main database only.
    `CREATE TABLE IF NOT EXISTS app_users (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      username TEXT NOT NULL,
      role TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      permissions_json TEXT NOT NULL,
      company_ids_json TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      sessions_valid_after INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_app_users_username_stage8 ON app_users (username COLLATE NOCASE)`,
    `CREATE TABLE IF NOT EXISTS companies (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      file_name TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS approval_requests (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      voucher_type TEXT NOT NULL,
      summary TEXT NOT NULL,
      amount_paise INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      requested_by TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      decided_by TEXT,
      decided_at TEXT,
      decision_note TEXT,
      voucher_id TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_approval_requests_status_stage8 ON approval_requests (business_id, status, requested_at)`,
    // Stage 9: insight and automation (saved report views, cost centres, budgets, rules)
    `CREATE TABLE IF NOT EXISTS report_views (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      definition_json TEXT NOT NULL,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_report_views_name_stage9 ON report_views (business_id, name)`,
    `CREATE TABLE IF NOT EXISTS cost_centres (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_cost_centres_name_stage9 ON cost_centres (business_id, name)`,
    `CREATE TABLE IF NOT EXISTS voucher_cost_centres (
      voucher_id TEXT PRIMARY KEY NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
      business_id TEXT NOT NULL,
      cost_centre_id TEXT NOT NULL REFERENCES cost_centres(id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_voucher_cost_centres_centre_stage9 ON voucher_cost_centres (business_id, cost_centre_id)`,
    `CREATE TABLE IF NOT EXISTS budgets (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      fy_start TEXT NOT NULL,
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      cost_centre_id TEXT NOT NULL DEFAULT '',
      amount_paise INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_budgets_stage9 ON budgets (business_id, fy_start, account_id, cost_centre_id)`,
    `CREATE TABLE IF NOT EXISTS automation_rules (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      trigger_kind TEXT NOT NULL,
      days INTEGER NOT NULL DEFAULT 0,
      action_kind TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 0,
      last_run_date TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_automation_rules_stage9 ON automation_rules (business_id, trigger_kind, days, action_kind)`,
    `CREATE TABLE IF NOT EXISTS rule_hits (
      rule_id TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
      subject_id TEXT NOT NULL,
      hit_date TEXT NOT NULL,
      PRIMARY KEY (rule_id, subject_id)
    )`,
    // Stage 7: getting paid (reminders, recurring invoices, interest, view-only customer links)
    `CREATE TABLE IF NOT EXISTS reminder_log (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      bill_reference_id TEXT NOT NULL,
      bill_voucher_id TEXT,
      ref_number TEXT NOT NULL,
      party_id TEXT NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      run_date TEXT NOT NULL,
      due_date TEXT NOT NULL,
      pending_paise INTEGER NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      channel TEXT,
      acted_at TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_reminder_log_stage7 ON reminder_log (bill_reference_id, kind, run_date)`,
    `CREATE INDEX IF NOT EXISTS idx_reminder_log_status_stage7 ON reminder_log (business_id, status, run_date)`,
    `CREATE TABLE IF NOT EXISTS recurring_invoices (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      party_id TEXT NOT NULL REFERENCES parties(id) ON DELETE RESTRICT,
      frequency TEXT NOT NULL,
      start_date TEXT NOT NULL,
      next_date TEXT NOT NULL,
      end_date TEXT,
      narration TEXT,
      lines_json TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_count INTEGER NOT NULL DEFAULT 0,
      last_voucher_id TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS interest_charges (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      bill_reference_id TEXT NOT NULL,
      bill_voucher_id TEXT,
      party_id TEXT NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
      from_date TEXT NOT NULL,
      to_date TEXT NOT NULL,
      days INTEGER NOT NULL,
      rate_bps INTEGER NOT NULL,
      principal_paise INTEGER NOT NULL,
      interest_paise INTEGER NOT NULL,
      voucher_id TEXT NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_interest_charges_bill_stage7 ON interest_charges (bill_reference_id, to_date)`,
    `CREATE INDEX IF NOT EXISTS idx_interest_charges_billv_stage7 ON interest_charges (bill_voucher_id, to_date)`,
    `CREATE INDEX IF NOT EXISTS idx_reminder_log_billv_stage7 ON reminder_log (bill_voucher_id, kind, run_date)`,
    `CREATE INDEX IF NOT EXISTS idx_interest_charges_voucher_stage7 ON interest_charges (voucher_id)`,
    `CREATE TABLE IF NOT EXISTS customer_links (
      party_id TEXT PRIMARY KEY NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      token TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_links_token_stage7 ON customer_links (token)`,
    // Stage 6: TDS and TCS, year-end closing, and an edit log that cannot be altered
    `CREATE TABLE IF NOT EXISTS tds_sections (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      code TEXT NOT NULL,
      description TEXT NOT NULL,
      rate_bps INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_tds_section_code_stage6 ON tds_sections (business_id, kind, code)`,
    `CREATE TABLE IF NOT EXISTS tds_entries (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      voucher_id TEXT NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      party_id TEXT NOT NULL REFERENCES parties(id) ON DELETE RESTRICT,
      section_code TEXT NOT NULL,
      entry_date TEXT NOT NULL,
      base_paise INTEGER NOT NULL,
      tax_paise INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tds_entries_date_stage6 ON tds_entries (business_id, entry_date)`,
    `CREATE TABLE IF NOT EXISTS year_closings (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      fy_start_date TEXT NOT NULL,
      fy_end_date TEXT NOT NULL,
      period_lock_id TEXT,
      summary_json TEXT NOT NULL,
      closed_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_year_closing_stage6 ON year_closings (business_id, fy_start_date)`,
    `CREATE TRIGGER IF NOT EXISTS audit_logs_no_update_stage6 BEFORE UPDATE ON audit_logs
      BEGIN SELECT RAISE(ABORT, 'The edit log cannot be changed.'); END`,
    `CREATE TRIGGER IF NOT EXISTS audit_logs_no_delete_stage6 BEFORE DELETE ON audit_logs
      BEGIN SELECT RAISE(ABORT, 'The edit log cannot be deleted.'); END`,
    // Stage 5: godowns, transfers between them and physical stock counts
    `CREATE TABLE IF NOT EXISTS godowns (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_godown_name_stage5 ON godowns (business_id, name COLLATE NOCASE)`,
    `CREATE TABLE IF NOT EXISTS godown_transfers (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      transfer_date TEXT NOT NULL,
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
      batch_no TEXT NOT NULL DEFAULT '',
      from_godown TEXT NOT NULL,
      to_godown TEXT NOT NULL,
      qty_milli INTEGER NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_godown_transfers_item_stage5 ON godown_transfers (business_id, item_id)`,
    `CREATE TABLE IF NOT EXISTS stock_counts (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      count_date TEXT NOT NULL,
      note TEXT,
      lines_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    // Stage 4: quotations, orders, challans and goods receipts (these never touch accounts or stock)
    `CREATE TABLE IF NOT EXISTS trade_documents (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      doc_type TEXT NOT NULL,
      doc_number TEXT NOT NULL,
      doc_date TEXT NOT NULL,
      fy_start_year INTEGER NOT NULL,
      party_id TEXT NOT NULL REFERENCES parties(id) ON DELETE RESTRICT,
      source_doc_id TEXT REFERENCES trade_documents(id) ON DELETE SET NULL,
      valid_until TEXT,
      narration TEXT,
      taxable_total_paise INTEGER NOT NULL DEFAULT 0,
      tax_total_paise INTEGER NOT NULL DEFAULT 0,
      grand_total_paise INTEGER NOT NULL DEFAULT 0,
      is_cancelled INTEGER NOT NULL DEFAULT 0,
      is_closed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_trade_doc_number ON trade_documents (business_id, doc_type, fy_start_year, doc_number)`,
    `CREATE INDEX IF NOT EXISTS idx_trade_doc_list ON trade_documents (business_id, doc_type, doc_date)`,
    `CREATE INDEX IF NOT EXISTS idx_trade_doc_source ON trade_documents (source_doc_id)`,
    `CREATE TABLE IF NOT EXISTS trade_document_lines (
      id TEXT PRIMARY KEY NOT NULL,
      doc_id TEXT NOT NULL REFERENCES trade_documents(id) ON DELETE CASCADE,
      line_no INTEGER NOT NULL,
      item_id TEXT REFERENCES items(id) ON DELETE RESTRICT,
      description TEXT,
      qty_milli INTEGER NOT NULL,
      rate_ten_k INTEGER NOT NULL DEFAULT 0,
      discount_paise INTEGER NOT NULL DEFAULT 0,
      gst_rate_bps INTEGER NOT NULL DEFAULT 0
    )`,
    `CREATE INDEX IF NOT EXISTS idx_trade_doc_lines ON trade_document_lines (doc_id, line_no)`,
    `CREATE TABLE IF NOT EXISTS trade_doc_voucher_links (
      voucher_id TEXT PRIMARY KEY NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
      doc_id TEXT NOT NULL REFERENCES trade_documents(id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_trade_doc_voucher_doc ON trade_doc_voucher_links (doc_id)`,
    // Stage 4: price lists, schemes and alternate units
    `CREATE TABLE IF NOT EXISTS price_lists (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS price_list_items (
      id TEXT PRIMARY KEY NOT NULL,
      price_list_id TEXT NOT NULL REFERENCES price_lists(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      min_qty_milli INTEGER NOT NULL DEFAULT 0,
      rate_ten_k INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_price_list_item_slab ON price_list_items (price_list_id, item_id, min_qty_milli)`,
    `CREATE TABLE IF NOT EXISTS party_price_lists (
      party_id TEXT PRIMARY KEY NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
      price_list_id TEXT NOT NULL REFERENCES price_lists(id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS schemes (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      item_id TEXT REFERENCES items(id) ON DELETE CASCADE,
      buy_qty_milli INTEGER NOT NULL DEFAULT 0,
      free_qty_milli INTEGER NOT NULL DEFAULT 0,
      percent_bps INTEGER NOT NULL DEFAULT 0,
      min_bill_paise INTEGER NOT NULL DEFAULT 0,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_schemes_lookup ON schemes (business_id, is_active, item_id)`,
    `CREATE TABLE IF NOT EXISTS item_alt_units (
      id TEXT PRIMARY KEY NOT NULL,
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      unit_id TEXT NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
      base_qty_milli INTEGER NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_item_pack_unit_stage4 ON item_alt_units (item_id, unit_id)`,
    // Stage 4: counter billing
    `CREATE TABLE IF NOT EXISTS counter_held_bills (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      counter_name TEXT NOT NULL,
      label TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS counter_sales (
      voucher_id TEXT PRIMARY KEY NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      counter_name TEXT NOT NULL,
      sale_date TEXT NOT NULL,
      cash_paise INTEGER NOT NULL DEFAULT 0,
      card_paise INTEGER NOT NULL DEFAULT 0,
      upi_paise INTEGER NOT NULL DEFAULT 0,
      credit_paise INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_counter_sales_day ON counter_sales (business_id, sale_date, counter_name)`,
    // Round 5: who a bank payee is, as the user answered it. Checked first on every statement.
    `CREATE TABLE IF NOT EXISTS known_payees (
      id TEXT PRIMARY KEY NOT NULL,
      business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
      payee_key TEXT NOT NULL,
      payee_name TEXT NOT NULL,
      upi_id TEXT,
      bank_code TEXT,
      direction TEXT NOT NULL DEFAULT 'both',
      party_id TEXT REFERENCES parties(id) ON DELETE CASCADE,
      category_key TEXT,
      answer_json TEXT,
      times_confirmed INTEGER NOT NULL DEFAULT 1,
      last_used_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_known_payees_key ON known_payees (business_id, payee_key)`,
    `CREATE INDEX IF NOT EXISTS idx_known_payees_upi ON known_payees (business_id, upi_id)`,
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
    { table: "approval_requests", column: "requested_by_id" },
    // Round 5: the payee read out of each bank line, and what a statement created or found.
    { table: "bank_rows", column: "payee_key" },
    { table: "bank_rows", column: "payee_json" },
    { table: "upload_batches", column: "created_parties_json" },
    { table: "upload_batches", column: "statement_info_json" },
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

/**
 * The underlying connection of a database handle. Works for the main handle and for the handle
 * given inside a transaction, so plain queries can take part in that transaction.
 */
export function sqliteOf(db: AppDb): Database.Database {
  const anyDb = db as unknown as { $client?: Database.Database; session?: { client?: Database.Database } };
  const found = anyDb.$client ?? anyDb.session?.client;
  if (!found) throw new Error("Database connection is not available.");
  return found;
}

/**
 * The main database: the first company's books, and the one place that holds what is shared by
 * every company (users, the list of companies, the sign-in secret).
 */
/** Creates the tables of a data file that has none yet (the same steps as `npm run db:migrate`). */
export function setUpNewDataFile(sqlite: Database.Database, db: AppDb, migrationsFolder = path.join(process.cwd(), "drizzle")): boolean {
  const has = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'businesses'").get();
  if (has) return false;
  if (!fs.existsSync(migrationsFolder)) return false;
  migrate(db, { migrationsFolder });
  ensureCustomisationSchema(sqlite);
  ensurePerformanceIndexes(sqlite);
  return true;
}

export function getControlDb(): AppDb {
  if (!globalThis.__appDb) {
    const { sqlite, db } = createDatabase();
    // Round 6 B12: a brand-new data file is set up by itself on first start, so the app never
    // shows "no such table" to someone who has not run the set-up command.
    setUpNewDataFile(sqlite, db);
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

/**
 * The books of the company the current request is working in.
 *
 * Inside the running app this goes through the request hook, which also checks that the person
 * is signed in and may open the screen being rendered. Outside it (tests, scripts) there is no
 * request, and the main database is returned.
 */
export function getDb(): AppDb {
  const hook = globalThis.__requestDbHook;
  if (hook) return hook();
  if (process.env.NEXT_RUNTIME && process.env.NEXT_PHASE !== "phase-production-build") {
    // Never fall back to unchecked access inside the running app.
    throw new Error("The app is still starting. Please try again in a moment.");
  }
  return getControlDb();
}

export function getSqlite(): Database.Database {
  return sqliteOf(getDb());
}

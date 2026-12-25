import type Database from "better-sqlite3";
import { AccountingError } from "./errors.ts";
import { evaluateQtyFormulaMilli } from "../customisation/formula.ts";

/**
 * Tracked fields: one engine for every bill-line field that means something to stock.
 *
 * A business gives a bill-line field a job (Settings > Customise > Your fields). The jobs that
 * shape stock are "piece" (one number = one piece), "lot", "kind" and "place"; "measure" is a
 * second quantity carried with the stock; "once" and "issued" are document numbers that may be
 * billed once. Batch, expiry, serial number and godown are fields with these jobs like any other.
 *
 * Stock is kept by item + the values of its tracked fields:
 *   tracked_movements  one row for each part of a stock movement, with the key it belongs to
 *   tracked_balances   the sum of those rows for each item and key (kept by the database itself)
 * A key is the item's tracked values as JSON with sorted names, for example
 *   {"batch_no":"B12","godown":"Main"}     {"colour":"Black","imei":"3567..."}     {}
 * and {} is "not sorted": stock whose values were never given.
 *
 * Every change of stock ends in `recalculateAndPersistItemStock`, which calls `settleItem` here,
 * so no screen, upload or import can move stock around these rules.
 */

export type FieldJob = "info" | "qty" | "piece" | "lot" | "kind" | "place" | "measure" | "once" | "issued";
export const STOCK_JOBS: readonly FieldJob[] = ["piece", "lot", "kind", "place", "measure"];
export const NUMBER_JOBS: readonly FieldJob[] = ["once", "issued"];

export interface FieldApplies {
  mode: "all" | "groups" | "items";
  groups?: string[];
  itemIds?: string[];
}

export interface TrackedField {
  key: string;
  label: string;
  job: FieldJob;
  /** The built-in column this field is: its value is read from the line's own batch, serial or godown box. */
  builtin: "batchNo" | "serialNo" | "godown" | null;
  /** Allowed values of a kind or a place. */
  options: string[];
  /** A piece field that is only enforced on lines where numbers are typed (the old serial number column). */
  whenTyped: boolean;
  uniqueAcrossItems: boolean;
  hasExpiry: boolean;
  /** A second measure worked out from other fields of the line, for example "pieces * 2.5". */
  formula: string | null;
  applies: FieldApplies;
}

export class ExpiredLotError extends AccountingError {
  constructor(message: string) {
    super("EXPIRED_BATCH_CONFIRM", message, 409);
  }
}

/** A field's name inside a sentence: the built-in ones as ordinary words ("batch"), the business's own as typed ("IMEI"). */
const low = (f: { label: string; builtin?: unknown }): string => (f.builtin ? f.label.toLowerCase() : f.label);
// A label that ends in a full stop ("Serial no.") must not leave two at the end of a sentence.
const refuse = (message: string) => new AccountingError("VALIDATION_ERROR", message.replace(/\.\.(?!\.)/g, "."), 400);
const fmtQty = (milli: number) => String(Math.round(milli) / 1000);
const dmy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const isRealDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
/** A typed value as text: words and numbers as they are, a list one on each line, anything else nothing. Control characters are dropped. */
export const plain = (v: unknown): string => {
  const t = typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : Array.isArray(v) ? v.filter((x) => typeof x === "string" || typeof x === "number").join("\n") : "";
  // eslint-disable-next-line no-control-regex
  return t.replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim();
};
export const splitNumbers = (text: unknown): string[] => [...new Set(plain(text).split(/[,;\n\t]+/).map((s) => s.trim()).filter(Boolean))];
const norm = (s: string) => s.trim().toUpperCase();
const safeJson = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return (JSON.parse(raw) as T) ?? fallback;
  } catch {
    return fallback;
  }
};

/** The canonical text of a key: names sorted, blanks left out. */
export function keyText(values: Record<string, string>): string {
  const out: Record<string, string> = {};
  for (const k of Object.keys(values).sort()) if (values[k]) out[k] = values[k]!;
  return JSON.stringify(out);
}

/* ------------------------------------------------------------------------------------------ */
/* Tables                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export function ensureTrackedSchema(sqlite: Database.Database): void {
  const has = (table: string) => Boolean(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  if (!has("stock_movements") || !has("custom_field_definitions")) return;
  const addColumn = (table: string, column: string, type: string) => {
    if (!has(table)) return;
    const cols = sqlite.pragma(`table_info(${table})`) as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  addColumn("custom_field_definitions", "job", "TEXT");
  addColumn("custom_field_definitions", "job_options_json", "TEXT");
  addColumn("custom_field_definitions", "applies_json", "TEXT");
  addColumn("items", "item_group", "TEXT");
  addColumn("items", "tracked_options_json", "TEXT");
  addColumn("stock_movements", "tracked_done", "INTEGER NOT NULL DEFAULT 0");
  addColumn("stock_adjustments", "tracked_json", "TEXT");
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS tracked_movements (
      id INTEGER PRIMARY KEY,
      business_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      stock_movement_id TEXT,
      transfer_id TEXT,
      voucher_id TEXT,
      movement_date TEXT NOT NULL,
      key TEXT NOT NULL,
      measure TEXT NOT NULL DEFAULT '',
      qty_milli INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tracked_mov_sm ON tracked_movements (stock_movement_id);
    CREATE INDEX IF NOT EXISTS idx_tracked_mov_item_key ON tracked_movements (business_id, item_id, key, measure, movement_date);
    CREATE INDEX IF NOT EXISTS idx_tracked_mov_transfer ON tracked_movements (transfer_id);
    CREATE TABLE IF NOT EXISTS tracked_balances (
      business_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      key TEXT NOT NULL,
      measure TEXT NOT NULL DEFAULT '',
      qty_milli INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (business_id, item_id, key, measure)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS tracked_key_values (
      business_id TEXT NOT NULL,
      field_key TEXT NOT NULL,
      value TEXT NOT NULL,
      item_id TEXT NOT NULL,
      key TEXT NOT NULL,
      PRIMARY KEY (business_id, field_key, value, item_id, key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_tracked_key_values_item ON tracked_key_values (business_id, item_id, field_key, value);
    CREATE INDEX IF NOT EXISTS idx_tracked_key_values_value ON tracked_key_values (business_id, value);
    CREATE TABLE IF NOT EXISTS tracked_lots (
      business_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      field_key TEXT NOT NULL,
      value TEXT NOT NULL,
      shown TEXT NOT NULL,
      mfg_date TEXT,
      expiry_date TEXT,
      mrp_paise INTEGER,
      first_in_date TEXT,
      PRIMARY KEY (business_id, item_id, field_key, value)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS tracked_numbers (
      id INTEGER PRIMARY KEY,
      business_id TEXT NOT NULL,
      field_key TEXT NOT NULL,
      value_norm TEXT NOT NULL,
      value TEXT NOT NULL,
      status TEXT NOT NULL,
      voucher_id TEXT,
      party_id TEXT,
      note TEXT,
      issued_on TEXT,
      used_on TEXT,
      UNIQUE (business_id, field_key, value_norm)
    );
    CREATE INDEX IF NOT EXISTS idx_tracked_numbers_voucher ON tracked_numbers (voucher_id);
    CREATE INDEX IF NOT EXISTS idx_tracked_numbers_value ON tracked_numbers (business_id, value_norm);
    CREATE INDEX IF NOT EXISTS idx_stock_mov_tracked_pending ON stock_movements (item_id) WHERE tracked_done = 0;
    CREATE TRIGGER IF NOT EXISTS tracked_mov_ai AFTER INSERT ON tracked_movements BEGIN
      INSERT INTO tracked_balances (business_id, item_id, key, measure, qty_milli) VALUES (NEW.business_id, NEW.item_id, NEW.key, NEW.measure, NEW.qty_milli)
      ON CONFLICT (business_id, item_id, key, measure) DO UPDATE SET qty_milli = qty_milli + excluded.qty_milli;
    END;
    CREATE TRIGGER IF NOT EXISTS tracked_mov_ad AFTER DELETE ON tracked_movements BEGIN
      UPDATE tracked_balances SET qty_milli = qty_milli - OLD.qty_milli
      WHERE business_id = OLD.business_id AND item_id = OLD.item_id AND key = OLD.key AND measure = OLD.measure;
    END;
    CREATE TRIGGER IF NOT EXISTS stock_mov_tracked_ad AFTER DELETE ON stock_movements BEGIN
      DELETE FROM tracked_movements WHERE stock_movement_id = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS stock_mov_tracked_au AFTER UPDATE OF is_reversed, qty_milli, item_id ON stock_movements BEGIN
      UPDATE stock_movements SET tracked_done = 0 WHERE id = NEW.id;
    END;`);
}

/* ------------------------------------------------------------------------------------------ */
/* Which fields an item uses                                                                  */
/* ------------------------------------------------------------------------------------------ */

const BUILTIN_FIELDS = [
  { key: "batch_no", label: "Batch", job: "lot" as const, builtin: "batchNo" as const, type: "text", sort: 9001 },
  { key: "serial_no", label: "Serial number", job: "piece" as const, builtin: "serialNo" as const, type: "text", sort: 9002 },
  { key: "godown", label: "Godown", job: "place" as const, builtin: "godown" as const, type: "pick_list", sort: 9003 },
];

function switches(sqlite: Database.Database, businessId: string): { batches: boolean; godowns: boolean } {
  const row = sqlite.prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = 'feature_switches'").get(businessId) as { v: string } | undefined;
  const p = safeJson<{ batches?: boolean; godowns?: boolean }>(row?.v, {});
  // Batches and serial numbers are tracked while the feature is on, and also once any bill has
  // carried one: an expired batch was always refused, whether or not the feature was switched on.
  const seen = p.batches === true || Boolean(sqlite.prepare("SELECT 1 FROM settings WHERE business_id = ? AND key = 'tracked_batches_seen'").get(businessId));
  return { batches: seen, godowns: p.godowns === true };
}

const carriesBatch = (json: string | null | undefined) => Boolean(json && (json.includes('"batchNo"') || json.includes('"serialNo"')));

function markBatchesSeen(sqlite: Database.Database, businessId: string): void {
  sqlite
    .prepare("INSERT OR IGNORE INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, 'tracked_batches_seen', '{}', ?)")
    .run(`set_trkb_${businessId}`, businessId, new Date().toISOString());
}

/** Every bill-line field of the business that has a job beyond information, built-in ones included (when switched on). */
export function loadTrackedFields(sqlite: Database.Database, businessId: string): TrackedField[] {
  const rows = sqlite
    .prepare(
      `SELECT field_key AS key, label, job, job_options_json AS opts, options_json AS options, applies_json AS applies
       FROM custom_field_definitions WHERE business_id = ? AND level = 'voucher_line' AND is_active = 1 AND job IN ('piece', 'lot', 'kind', 'place', 'measure', 'once', 'issued')
       ORDER BY sort_order, label`
    )
    .all(businessId) as Array<{ key: string; label: string; job: FieldJob; opts: string | null; options: string | null; applies: string | null }>;
  const on = switches(sqlite, businessId);
  // A business made after the last start gets its built-in fields the first time they are needed.
  if ((on.batches || on.godowns) && !rows.some((r) => (r.opts ?? "").includes('"builtin"'))) {
    ensureBuiltinTrackedFields(sqlite);
    return loadTrackedFields(sqlite, businessId);
  }
  if (rows.length === 0) return [];
  const out: TrackedField[] = [];
  for (const r of rows) {
    const o = safeJson<{ builtin?: TrackedField["builtin"]; whenTyped?: boolean; uniqueAcrossItems?: boolean; hasExpiry?: boolean; formula?: string }>(r.opts, {});
    const builtin = o.builtin ?? null;
    if ((builtin === "batchNo" || builtin === "serialNo") && !on.batches) continue;
    if (builtin === "godown" && !on.godowns) continue;
    let options = safeJson<string[]>(r.options, []).filter((x) => typeof x === "string" && x.trim());
    if (builtin === "godown") {
      const named = (sqlite.prepare("SELECT name FROM godowns WHERE business_id = ? AND is_active = 1 ORDER BY name").all(businessId) as Array<{ name: string }>).map((g) => g.name);
      options = ["Main", ...named.filter((n) => n.trim().toLowerCase() !== "main")];
    }
    const applies = safeJson<FieldApplies>(r.applies, { mode: "all" });
    out.push({
      key: r.key,
      label: r.label,
      job: r.job,
      builtin,
      options,
      whenTyped: o.whenTyped === true,
      uniqueAcrossItems: o.uniqueAcrossItems === true,
      hasExpiry: builtin === "batchNo" || o.hasExpiry === true,
      formula: typeof o.formula === "string" && o.formula.trim() ? o.formula.trim() : null,
      applies: applies && (applies.mode === "groups" || applies.mode === "items") ? applies : { mode: "all" },
    });
  }
  return out;
}

export function fieldApplies(field: TrackedField, item: { id: string; group: string | null }): boolean {
  if (field.applies.mode === "items") return (field.applies.itemIds ?? []).includes(item.id);
  if (field.applies.mode === "groups") {
    const g = (item.group ?? "").trim().toLowerCase();
    return g !== "" && (field.applies.groups ?? []).some((x) => x.trim().toLowerCase() === g);
  }
  return true;
}

/** Makes sure the three built-in columns exist as fields with jobs. They take effect when their feature is switched on. */
export function ensureBuiltinTrackedFields(sqlite: Database.Database): void {
  const businesses = sqlite.prepare("SELECT id FROM businesses").all() as Array<{ id: string }>;
  const now = new Date().toISOString();
  for (const b of businesses) {
    for (const f of BUILTIN_FIELDS) {
      const have = sqlite.prepare("SELECT 1 FROM custom_field_definitions WHERE business_id = ? AND level = 'voucher_line' AND field_key = ?").get(b.id, f.key);
      if (have) continue;
      sqlite
        .prepare(
          `INSERT INTO custom_field_definitions (id, business_id, level, field_key, label, field_type, is_required, show_in_print, use_in_qty_formula, sort_order, is_active, created_at, updated_at, job, job_options_json, applies_json)
           VALUES (?, ?, 'voucher_line', ?, ?, ?, 0, 1, 0, ?, 1, ?, ?, ?, ?, '{"mode":"all"}')`
        )
        .run(`cfd_builtin_${b.id}_${f.key}`, b.id, f.key, f.label, f.type, f.sort, now, now, f.job, JSON.stringify({ builtin: f.builtin, ...(f.builtin === "serialNo" ? { whenTyped: true } : {}), ...(f.builtin === "batchNo" ? { hasExpiry: true } : {}) }));
    }
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Reading a line's tracked values                                                            */
/* ------------------------------------------------------------------------------------------ */

interface LineSource {
  fields: Record<string, unknown>;
  extras: Record<string, unknown>;
  /** What an earlier save decided (which lots were picked), so a rebuild gives the same answer. */
  tracked?: Array<{ key: string; qtyMilli: number; measures?: Record<string, number> }>;
}

const parseSource = (raw: string | null | undefined): LineSource => {
  const p = safeJson<Partial<LineSource>>(raw, {});
  return {
    fields: p.fields && typeof p.fields === "object" ? (p.fields as Record<string, unknown>) : {},
    extras: p.extras && typeof p.extras === "object" ? (p.extras as Record<string, unknown>) : {},
    tracked: Array.isArray(p.tracked) ? p.tracked : undefined,
  };
};

export function rawValue(field: TrackedField, src: { fields: Record<string, unknown>; extras: Record<string, unknown> }): string {
  const v = field.builtin ? src.extras[field.builtin] : src.fields[field.key];
  return plain(v);
}
const lotDates = (field: TrackedField, src: LineSource) => ({
  expiry: plain(field.builtin === "batchNo" ? src.extras.expiryDate : src.fields[`${field.key}_expiry`]),
  mfg: plain(field.builtin === "batchNo" ? src.extras.mfgDate : src.fields[`${field.key}_mfg`]),
  mrpPaise: Number((field.builtin === "batchNo" ? src.extras.mrpPaise : src.fields[`${field.key}_mrp`]) ?? 0) || 0,
});

const phrase = (field: TrackedField, value: string) =>
  field.job !== "place" ? `${low(field)} ${value}` : value.toLowerCase().includes(field.label.toLowerCase()) ? value : `the ${value} ${low(field)}`;

/**
 * Tracked values given by name (for a stock adjustment, opening stock or a count) in the shape a
 * bill line keeps them: built-in ones in their own boxes, the business's own under their keys.
 */
export function sourceFromValues(fields: readonly TrackedField[], values: Record<string, unknown> | null | undefined): { fields: Record<string, unknown>; extras: Record<string, unknown> } {
  const out = { fields: {} as Record<string, unknown>, extras: {} as Record<string, unknown> };
  for (const [k, v] of Object.entries(values ?? {})) {
    if (v === undefined || v === null || String(v).trim() === "") continue;
    const f = fields.find((x) => x.key === k);
    if (f?.builtin) out.extras[f.builtin] = v;
    else if (k === "expiryDate" || k === "mfgDate" || k === "mrpPaise") out.extras[k] = v;
    else out.fields[k] = v;
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Settling an item                                                                           */
/* ------------------------------------------------------------------------------------------ */

export interface SettleOptions {
  confirmNegativeStock?: boolean;
  allowExpired?: boolean;
  /** Bringing old books up to date: nothing is refused, values are taken as they were entered. */
  repair?: boolean;
}

interface Pending {
  id: string;
  voucherId: string | null;
  voucherLineId: string | null;
  adjustmentId: string | null;
  type: string;
  date: string;
  qty: number;
  reversed: number;
}

/**
 * Brings the tracked stock of one item in step with its stock movements, and refuses what the
 * fields' jobs do not allow. Called inside the save, after the item's movements are written.
 */
export function settleItem(sqlite: Database.Database, businessId: string, itemId: string, options: SettleOptions = {}): void {
  const pending = sqlite
    .prepare(
      `SELECT id, voucher_id AS voucherId, voucher_line_id AS voucherLineId, adjustment_id AS adjustmentId, movement_type AS type,
              movement_date AS date, qty_milli AS qty, is_reversed AS reversed
       FROM stock_movements WHERE item_id = ? AND tracked_done = 0 ORDER BY movement_date, movement_seq, created_at`
    )
    .all(itemId) as Pending[];
  if (pending.length === 0) return;
  const done = sqlite.prepare("UPDATE stock_movements SET tracked_done = 1 WHERE id = ?");
  const item = sqlite.prepare("SELECT id, name, item_group AS grp, tracked_options_json AS opts FROM items WHERE id = ? AND business_id = ?").get(itemId, businessId) as
    | { id: string; name: string; grp: string | null; opts: string | null }
    | undefined;
  const fields = item ? loadTrackedFields(sqlite, businessId).filter((f) => STOCK_JOBS.includes(f.job) && fieldApplies(f, { id: item.id, group: item.grp })) : [];
  const dropChildren = sqlite.prepare("DELETE FROM tracked_movements WHERE stock_movement_id = ?");
  if (item && fields.length === 0 && !options.repair) {
    // The first bill of a business to carry a batch or serial number: from here on they are tracked.
    const first = pending.some((m) => m.voucherLineId && carriesBatch((sqlite.prepare("SELECT custom_values_json AS j FROM voucher_lines WHERE id = ?").get(m.voucherLineId) as { j: string | null } | undefined)?.j));
    if (first && !sqlite.prepare("SELECT 1 FROM settings WHERE business_id = ? AND key = 'tracked_batches_seen'").get(businessId)) {
      markBatchesSeen(sqlite, businessId);
      rebuildTracked(sqlite, businessId);
      return;
    }
  }
  if (!item || fields.length === 0) {
    for (const m of pending) {
      dropChildren.run(m.id);
      done.run(m.id);
    }
    return;
  }

  const lotRule = safeJson<{ lotRule?: string }>(item.opts, {}).lotRule ?? "ask";
  const policy = options.repair ? "allow" : ((sqlite.prepare("SELECT negative_stock_policy AS p FROM businesses WHERE id = ?").get(businessId) as { p: string } | undefined)?.p ?? "warn");
  const pieceFields = fields.filter((f) => f.job === "piece");
  const measureFields = fields.filter((f) => f.job === "measure");
  const dimFields = fields.filter((f) => f.job === "lot" || f.job === "kind" || f.job === "place");
  const balanceOf = (key: string, measure = "") =>
    Number((sqlite.prepare("SELECT qty_milli AS q FROM tracked_balances WHERE business_id = ? AND item_id = ? AND key = ? AND measure = ?").get(businessId, itemId, key, measure) as { q: number } | undefined)?.q ?? 0);
  const addChild = sqlite.prepare("INSERT INTO tracked_movements (business_id, item_id, stock_movement_id, voucher_id, movement_date, key, measure, qty_milli) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const addKeyValue = sqlite.prepare("INSERT OR IGNORE INTO tracked_key_values (business_id, field_key, value, item_id, key) VALUES (?, ?, ?, ?, ?)");
  const lineOf = sqlite.prepare("SELECT vl.custom_values_json AS j, vl.line_no AS n, v.voucher_number AS number FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = ?");
  const adjOf = sqlite.prepare("SELECT tracked_json AS j FROM stock_adjustments WHERE id = ?");
  const saveAllocation = sqlite.prepare("UPDATE voucher_lines SET custom_values_json = ? WHERE id = ?");

  /** Keys this operation took stock out of by name, with how much: checked once everything is written. */
  const asked = new Map<string, { qty: number; words: string }>();
  const pieceKeys = new Map<string, { field: TrackedField; shown: string; where: string }>();

  for (const m of pending) {
    dropChildren.run(m.id);
    if (m.reversed === 1) {
      done.run(m.id);
      continue;
    }
    const line = m.voucherLineId ? (lineOf.get(m.voucherLineId) as { j: string | null; n: number; number: string } | undefined) : undefined;
    const src = parseSource(line ? line.j : m.adjustmentId ? (adjOf.get(m.adjustmentId) as { j: string | null } | undefined)?.j : null);
    const where = line ? `Line ${line.n}` : "This entry";
    const outward = m.qty < 0;
    const abs = Math.abs(m.qty);
    const isBill = m.type === "purchase" || m.type === "sale" || m.type === "sales_return" || m.type === "purchase_return";
    if (!options.repair) {
      for (const f of fields) {
        if (splitNumbers(rawValue(f, src)).some((v) => v.length > 120)) throw refuse(`${where}: that ${low(f)} is too long. Use 120 letters or fewer.`);
      }
    }

    let parts: Array<{ values: Record<string, string>; qty: number; explicit: string[]; measures?: Record<string, number> }> = [];
    const stored =
      options.repair && src.tracked && src.tracked.reduce((s, t) => s + t.qtyMilli, 0) === abs ? src.tracked : null;
    if (stored) {
      parts = stored.map((t) => ({ values: safeJson<Record<string, string>>(t.key, {}), qty: t.qtyMilli, explicit: Object.keys(safeJson<Record<string, string>>(t.key, {})), measures: t.measures }));
    } else {
      const values: Record<string, string> = {};
      const explicit: string[] = [];
      let pickLot: TrackedField | null = null;
      for (const f of dimFields) {
        const raw = rawValue(f, src);
        if (f.job === "lot") {
          const d = lotDates(f, src);
          if (!options.repair) {
            if (d.expiry && !isRealDate(d.expiry)) throw refuse(`${where}: the expiry date "${d.expiry}" is not a date. Enter it as day, month and year, for example 31/12/2028.`);
            if (d.mfg && !isRealDate(d.mfg)) throw refuse(`${where}: the manufacturing date "${d.mfg}" is not a date. Enter it as day, month and year, for example 31/12/2026.`);
            if (d.expiry && d.mfg && d.expiry <= d.mfg) throw refuse(`${where}: the expiry date (${dmy(d.expiry)}) must be after the manufacturing date (${dmy(d.mfg)}).`);
            if (m.type === "purchase" && d.expiry && d.expiry < m.date && !options.allowExpired) {
              throw new ExpiredLotError(`${where}: ${low(f)} ${raw || "(no number)"} of ${item.name} had already expired on ${dmy(d.expiry)} when it was bought. Confirm to enter it anyway.`);
            }
          }
          if (raw) {
            values[f.key] = norm(raw);
            explicit.push(f.key);
            const known = sqlite.prepare("SELECT expiry_date AS e FROM tracked_lots WHERE business_id = ? AND item_id = ? AND field_key = ? AND value = ?").get(businessId, itemId, f.key, norm(raw)) as { e: string | null } | undefined;
            if (!outward) {
              sqlite
                .prepare(
                  `INSERT INTO tracked_lots (business_id, item_id, field_key, value, shown, mfg_date, expiry_date, mrp_paise, first_in_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT (business_id, item_id, field_key, value) DO UPDATE SET
                     mfg_date = COALESCE(tracked_lots.mfg_date, excluded.mfg_date),
                     expiry_date = CASE WHEN ? = 'purchase' AND excluded.expiry_date IS NOT NULL THEN excluded.expiry_date ELSE COALESCE(tracked_lots.expiry_date, excluded.expiry_date) END,
                     mrp_paise = COALESCE(excluded.mrp_paise, tracked_lots.mrp_paise),
                     first_in_date = MIN(COALESCE(tracked_lots.first_in_date, excluded.first_in_date), excluded.first_in_date)`
                )
                .run(businessId, itemId, f.key, norm(raw), raw, d.mfg || null, d.expiry || null, d.mrpPaise || null, m.date, m.type);
            } else if (!options.repair) {
              if (!known) throw refuse(`${where}: ${low(f)} ${raw} of ${item.name} was never bought. Choose a ${low(f)} that is in stock.`);
              const expiry = known.e || d.expiry || null;
              if (m.type === "sale" && expiry && expiry < m.date && !options.allowExpired) {
                throw new ExpiredLotError(`${f.label} ${raw} of ${item.name} expired on ${dmy(expiry)}. Confirm to sell it anyway.`);
              }
            }
          } else if (outward && isBill && !options.repair && (lotRule === "fefo" || lotRule === "oldest")) {
            pickLot = f;
          }
        } else if (f.job === "kind") {
          if (!raw) {
            if (isBill && !options.repair) throw refuse(`${where}: choose the ${low(f)} of ${item.name}. Its stock is kept separately for each ${low(f)}.`);
            continue;
          }
          const match = f.options.find((o) => o.trim().toLowerCase() === raw.toLowerCase());
          if (!match && !options.repair) throw refuse(`${where}: "${raw}" is not one of the ${low(f)} choices of ${item.name} (${f.options.join(", ") || "none are set up"}).`);
          values[f.key] = match ?? raw;
          explicit.push(f.key);
        } else {
          const first = f.options[0] ?? "Main";
          if (!raw) {
            values[f.key] = first;
            continue;
          }
          const match = f.options.find((o) => o.trim().toLowerCase() === raw.toLowerCase());
          if (!match && !options.repair) {
            throw refuse(
              f.builtin === "godown"
                ? `${where}: there is no godown named "${raw}". Choose one from the list, or add it under Items > Godowns.`
                : `${where}: there is no ${low(f)} named "${raw}". Choose one from the list.`
            );
          }
          values[f.key] = match ?? raw;
          explicit.push(f.key);
        }
      }

      // One number = one piece: the quantity is the count of numbers.
      const piece = pieceFields.find((f) => splitNumbers(rawValue(f, src)).length > 0) ?? pieceFields.find((f) => !f.whenTyped) ?? null;
      const numbers = piece ? splitNumbers(rawValue(piece, src)) : [];
      if (piece && numbers.length === 0 && !piece.whenTyped && !options.repair && (isBill || m.type.startsWith("adjustment"))) {
        const n = abs / 1000;
        throw refuse(`${where}: enter the ${low(piece)} of ${!Number.isInteger(n) ? "each" : n === 1 ? "this" : `each of the ${n}`} ${item.name}. Every piece of this item is tracked by its ${low(piece)}.`);
      }
      if (piece && numbers.length > 0) {
        if (abs !== numbers.length * 1000 && !options.repair) {
          const l = low(piece);
          throw refuse(`${where}: ${item.name} has ${numbers.length} ${l}${numbers.length === 1 ? "" : "s"} but a quantity of ${fmtQty(abs)}. Each ${l} is one piece, so the quantity must be ${numbers.length}.`);
        }
        const each = numbers.length > 0 && abs === numbers.length * 1000 ? 1000 : Math.round(abs / numbers.length);
        parts = numbers.map((num) => ({ values: { ...values, [piece.key]: norm(num) }, qty: each, explicit: [...explicit, piece.key] }));
        for (const [i, num] of numbers.entries()) parts[i]!.values[`\u0000shown`] = num;
      } else if (pickLot) {
        // The app picks the lots: first to expire, or oldest, among those that hold stock and match the rest of the line.
        const rows = sqlite
          .prepare(
            `SELECT b.key AS key, b.qty_milli AS qty, l.expiry_date AS expiry, l.first_in_date AS firstIn
             FROM tracked_balances b LEFT JOIN tracked_lots l ON l.business_id = b.business_id AND l.item_id = b.item_id AND l.field_key = ? AND l.value = json_extract(b.key, '$.' || ?)
             WHERE b.business_id = ? AND b.item_id = ? AND b.measure = '' AND b.qty_milli > 0`
          )
          .all(pickLot.key, pickLot.key, businessId, itemId) as Array<{ key: string; qty: number; expiry: string | null; firstIn: string | null }>;
        const fits = rows
          .map((r) => ({ ...r, v: safeJson<Record<string, string>>(r.key, {}) }))
          .filter((r) => r.v[pickLot!.key] && Object.keys(values).every((k) => r.v[k] === values[k]) && Object.keys(r.v).every((k) => k === pickLot!.key || values[k] === r.v[k]))
          .filter((r) => options.allowExpired || !r.expiry || r.expiry >= m.date)
          .sort((a, b) => (lotRule === "fefo" ? (a.expiry ?? "9999").localeCompare(b.expiry ?? "9999") : 0) || (a.firstIn ?? "").localeCompare(b.firstIn ?? ""));
        let left = abs;
        for (const r of fits) {
          if (left <= 0) break;
          const take = Math.min(left, r.qty);
          parts.push({ values: r.v, qty: take, explicit: [...explicit, pickLot.key] });
          left -= take;
        }
        if (left > 0) parts.push({ values, qty: left, explicit });
      } else {
        parts = [{ values, qty: abs, explicit }];
      }
    }

    // A second measure travels with the stock: typed, worked out, or (going out) the share that goes with the quantity.
    const numbersOf: Record<string, number> = {};
    for (const [k, v] of Object.entries(src.fields)) {
      const n = Number(v);
      if (Number.isFinite(n)) numbersOf[k.toLowerCase()] = n;
    }
    numbersOf.qty = abs / 1000;
    const lineMeasure: Record<string, number | null> = {};
    for (const f of measureFields) {
      const typed = rawValue(f, src);
      let milli: number | null = null;
      if (typed !== "" && Number.isFinite(Number(typed))) milli = Math.round(Number(typed) * 1000);
      else if (f.formula) {
        try {
          milli = evaluateQtyFormulaMilli(f.formula, numbersOf);
        } catch {
          milli = null;
        }
      }
      if (milli !== null && milli < 0 && !options.repair) throw refuse(`${where}: the ${low(f)} cannot be less than zero.`);
      lineMeasure[f.key] = milli;
    }

    const sign = outward ? -1 : 1;
    const storedOut: NonNullable<LineSource["tracked"]> = [];
    for (const p of parts) {
      const shown = p.values["\u0000shown"];
      delete p.values["\u0000shown"];
      const key = keyText(p.values);

      const pieceField = pieceFields.find((f) => p.values[f.key]);
      if (pieceField && !options.repair) {
        const value = p.values[pieceField.key]!;
        const label = low(pieceField);
        const typed = shown ?? value;
        if (pieceKeys.has(key)) throw refuse(`${where}: ${label} ${typed} is on this bill twice.`);
        const everywhere = sqlite
          .prepare(
            `SELECT kv.item_id AS itemId, kv.key AS key, COALESCE(b.qty_milli, 0) AS qty, i.name AS name,
                    EXISTS (SELECT 1 FROM tracked_movements t WHERE t.business_id = kv.business_id AND t.item_id = kv.item_id AND t.key = kv.key AND t.measure = '') AS seen
             FROM tracked_key_values kv JOIN items i ON i.id = kv.item_id
             LEFT JOIN tracked_balances b ON b.business_id = kv.business_id AND b.item_id = kv.item_id AND b.key = kv.key AND b.measure = ''
             WHERE kv.business_id = ? AND kv.field_key = ? AND kv.value = ?`
          )
          .all(businessId, pieceField.key, value) as Array<{ itemId: string; key: string; qty: number; name: string; seen: number }>;
        const mine = everywhere.filter((e) => e.itemId === itemId);
        const inStock = mine.filter((e) => e.qty > 0);
        const seen = mine.some((e) => e.seen === 1);
        const elsewhere = pieceField.uniqueAcrossItems ? everywhere.find((e) => e.itemId !== itemId && e.qty > 0) : undefined;
        if (!outward) {
          if (elsewhere) throw refuse(`${where}: ${label} ${typed} is already in stock as ${elsewhere.name}. The same ${label} cannot be on two items.`);
          if (m.type === "sales_return") {
            if (inStock.length > 0) throw refuse(`${where}: ${label} ${typed} of ${item.name} is in stock, not with a customer, so it cannot be taken back.`);
            if (!seen) throw refuse(`${where}: ${label} ${typed} of ${item.name} was never sold, so it cannot be taken back.`);
          } else if (inStock.length > 0 || (m.type === "purchase" && seen)) {
            throw refuse(`${where}: ${label} ${typed} of ${item.name} ${inStock.length > 0 ? "is already in stock" : "was bought and sold before"}. The same ${label} cannot be bought twice.`);
          }
        } else if (balanceOf(key) !== 1000) {
          const gone = lastOut(sqlite, businessId, itemId, mine.map((e) => e.key));
          const verb = m.type === "purchase_return" ? "returned" : m.type === "sale" ? "sold" : "taken out";
          if (inStock.length > 0) {
            const at = describeKey(fields, safeJson<Record<string, string>>(inStock[0]!.key, {}), pieceField.key);
            throw refuse(`${where}: ${label} ${typed} of ${item.name} is in stock${at ? ` in ${at}` : ""}, not where this line says. Correct the line.`);
          }
          throw refuse(`${where}: ${label} ${typed} of ${item.name} ${!seen ? "was never bought" : `has already gone out${gone ? ` (${gone})` : ""}`}, so it cannot be ${verb}.`);
        }
        pieceKeys.set(key, { field: pieceField, shown: typed, where });
      } else if (pieceField) {
        pieceKeys.set(key, { field: pieceField, shown: shown ?? p.values[pieceField.key]!, where });
      }

      addChild.run(businessId, itemId, m.id, m.voucherId, m.date, key, "", sign * p.qty);
      for (const f of fields) if (p.values[f.key]) addKeyValue.run(businessId, f.key, p.values[f.key], itemId, key);
      const measures: Record<string, number> = {};
      for (const f of measureFields) {
        let amount = p.measures?.[f.key];
        if (amount === undefined) {
          const whole = lineMeasure[f.key];
          if (whole !== null && whole !== undefined) amount = Math.round((whole * p.qty) / abs);
          else if (outward) {
            // Nothing typed: the share of the second measure that goes with this much of the stock.
            const haveQty = balanceOf(key) + p.qty; // before this part went out
            const haveMeasure = balanceOf(key, f.key);
            amount = haveQty > 0 ? Math.round((haveMeasure * p.qty) / haveQty) : 0;
          } else amount = 0;
        }
        if (amount) addChild.run(businessId, itemId, m.id, m.voucherId, m.date, key, f.key, sign * amount);
        measures[f.key] = amount;
      }
      storedOut.push({ key, qtyMilli: p.qty, ...(measureFields.length > 0 ? { measures } : {}) });

      if (outward && !pieceField && p.explicit.length > 0) {
        const words = [...dimFields]
          .sort((x, y) => (x.job === "place" ? 1 : 0) - (y.job === "place" ? 1 : 0))
          .filter((f) => p.values[f.key] && (p.explicit.includes(f.key) || f.job === "place"))
          .map((f) => phrase(f, f.job === "lot" ? (sqlite.prepare("SELECT shown FROM tracked_lots WHERE business_id = ? AND item_id = ? AND field_key = ? AND value = ?").get(businessId, itemId, f.key, p.values[f.key]) as { shown: string } | undefined)?.shown ?? p.values[f.key]! : p.values[f.key]!))
          .join(" in ");
        const cur = asked.get(key) ?? { qty: 0, words };
        cur.qty += p.qty;
        asked.set(key, cur);
      }
    }
    // What was decided is kept with the line, so the same lots are named if the books are ever rebuilt.
    if (m.voucherLineId && line && !stored && !options.repair && (storedOut.length > 1 || parts.some((p) => p.explicit.length > 0))) {
      const whole = safeJson<Record<string, unknown>>(line.j, {});
      saveAllocation.run(JSON.stringify({ ...whole, tracked: storedOut }), m.voucherLineId);
    }
    done.run(m.id);
  }

  if (options.repair) return;

  // A piece is in stock once or not at all, whatever was cancelled or changed.
  for (const [key, p] of pieceKeys) {
    const q = balanceOf(key);
    if (q !== 0 && q !== 1000) {
      const label = low(p.field);
      if (q < 0) {
        const gone = lastOut(sqlite, businessId, itemId, [key]);
        throw refuse(`${label[0]!.toUpperCase()}${label.slice(1)} ${p.shown} of ${item.name} has already gone out${gone ? ` (${gone})` : ""}. Cancel or change that entry first.`);
      }
      throw refuse(`${p.where}: ${label} ${p.shown} of ${item.name} is already in stock. The same ${label} cannot be bought twice.`);
    }
  }
  // A lot, a kind or a place can only give what it holds, under the same rule as stock as a whole.
  for (const [key, a] of asked) {
    const after = balanceOf(key);
    if (after >= 0) continue;
    if (policy === "allow" || (policy === "warn" && options.confirmNegativeStock)) continue;
    // A line that names no lot draws on stock not sorted by lot; say so when the item's stock is kept by lot.
    const lot = fields.find((f) => f.job === "lot");
    const hint = lot && !safeJson<Record<string, string>>(key, {})[lot.key] ? ` Stock of ${item.name} is kept by ${low(lot)}: choose the ${low(lot)} on the line.` : "";
    const message = `Not enough of ${item.name} in ${a.words}: ${fmtQty(Math.max(0, after + a.qty))} there, ${fmtQty(a.qty)} on this bill.${hint}`;
    if (policy === "block") throw new AccountingError("VALIDATION_ERROR", `${message} Selling or returning more than you have is blocked in Settings.`, 400);
    throw new AccountingError("NEGATIVE_STOCK_CONFIRM", `${message} Confirm to save anyway.`, 409);
  }
  // Cancelling or changing a purchase may not leave a named lot, kind or place short either.
  if (pending.some((m) => m.reversed === 1 || m.qty > 0)) {
    const shortNow = sqlite
      .prepare("SELECT key, qty_milli AS q FROM tracked_balances WHERE business_id = ? AND item_id = ? AND measure = '' AND qty_milli < 0 AND key <> '{}'")
      .all(businessId, itemId) as Array<{ key: string; q: number }>;
    for (const s of shortNow) {
      if (asked.has(s.key) || pieceKeys.has(s.key)) continue;
      const v = safeJson<Record<string, string>>(s.key, {});
      const piece = pieceFields.find((f) => v[f.key]);
      if (piece) {
        const gone = lastOut(sqlite, businessId, itemId, [s.key]);
        throw refuse(`${piece.label} ${v[piece.key]} of ${item.name} has already gone out${gone ? ` (${gone})` : ""}. Cancel or change that entry first.`);
      }
      if (!pending.some((m) => m.reversed === 1)) continue;
      if (policy === "allow" || (policy === "warn" && options.confirmNegativeStock)) continue;
      const words = describeKey(fields, v);
      const message = `This would leave ${item.name} ${fmtQty(-s.q)} short in ${words}, because that stock has already gone out.`;
      if (policy === "block") throw new AccountingError("VALIDATION_ERROR", `${message} Selling or returning more than you have is blocked in Settings.`, 400);
      throw new AccountingError("NEGATIVE_STOCK_CONFIRM", `${message} Confirm to save anyway.`, 409);
    }
  }
}

function describeKey(fields: readonly TrackedField[], values: Record<string, string>, skip?: string): string {
  return fields
    .filter((f) => f.key !== skip && values[f.key])
    .map((f) => phrase(f, values[f.key]!))
    .join(" in ");
}

/** "sold on INV/0042 to Asha Stores": where a piece or lot last went. */
function lastOut(sqlite: Database.Database, businessId: string, itemId: string, keys: readonly string[]): string {
  if (keys.length === 0) return "";
  const row = sqlite
    .prepare(
      `SELECT v.voucher_number AS number, v.voucher_type AS type, p.name AS party FROM tracked_movements t
       LEFT JOIN vouchers v ON v.id = t.voucher_id LEFT JOIN parties p ON p.id = v.party_id
       WHERE t.business_id = ? AND t.item_id = ? AND t.measure = '' AND t.qty_milli < 0 AND t.key IN (${keys.map(() => "?").join(", ")})
       ORDER BY t.movement_date DESC, t.id DESC LIMIT 1`
    )
    .get(businessId, itemId, ...keys) as { number: string | null; type: string | null; party: string | null } | undefined;
  if (!row?.number) return "";
  return `${row.type === "debit_note" ? "returned" : "sold"} on ${row.number}${row.party ? ` to ${row.party}` : ""}`;
}

/* ------------------------------------------------------------------------------------------ */
/* Moving stock between places (or sorting unsorted stock into kinds and lots)                */
/* ------------------------------------------------------------------------------------------ */

export function moveTracked(
  sqlite: Database.Database,
  businessId: string,
  input: { itemId: string; transferId: string; date: string; fromKey: string; toKey: string; qtyMilli: number }
): void {
  const add = sqlite.prepare("INSERT INTO tracked_movements (business_id, item_id, transfer_id, movement_date, key, measure, qty_milli) VALUES (?, ?, ?, ?, ?, '', ?)");
  add.run(businessId, input.itemId, input.transferId, input.date, input.fromKey, -input.qtyMilli);
  add.run(businessId, input.itemId, input.transferId, input.date, input.toKey, input.qtyMilli);
}

export function removeTrackedTransfer(sqlite: Database.Database, transferId: string): void {
  sqlite.prepare("DELETE FROM tracked_movements WHERE transfer_id = ?").run(transferId);
}

/* ------------------------------------------------------------------------------------------ */
/* Use once, and issue then use                                                               */
/* ------------------------------------------------------------------------------------------ */

/**
 * Claims the document numbers a bill uses and frees the ones it no longer uses. Called in the
 * save of every bill, change and cancel. The database allows one row for each number, so of two
 * bills saved at the same instant with the same number exactly one succeeds.
 */
export function settleVoucherNumbers(sqlite: Database.Database, businessId: string, voucherId: string): void {
  const voucher = sqlite.prepare("SELECT status, voucher_date AS date, party_id AS partyId FROM vouchers WHERE id = ? AND business_id = ?").get(voucherId, businessId) as
    | { status: string; date: string; partyId: string | null }
    | undefined;
  // Free what this bill held: a "use once" number goes, an issued number returns to the register.
  sqlite.prepare("DELETE FROM tracked_numbers WHERE voucher_id = ? AND issued_on IS NULL").run(voucherId);
  sqlite.prepare("UPDATE tracked_numbers SET status = 'free', voucher_id = NULL, used_on = NULL WHERE voucher_id = ?").run(voucherId);
  if (!voucher || voucher.status !== "posted") return;
  const fields = loadTrackedFields(sqlite, businessId).filter((f) => NUMBER_JOBS.includes(f.job));
  if (fields.length === 0) return;
  const lines = sqlite
    .prepare("SELECT vl.line_no AS n, vl.custom_values_json AS j, vl.item_id AS itemId, i.item_group AS grp FROM voucher_lines vl LEFT JOIN items i ON i.id = vl.item_id WHERE vl.voucher_id = ? ORDER BY vl.line_no")
    .all(voucherId) as Array<{ n: number; j: string | null; itemId: string | null; grp: string | null }>;
  const other = sqlite.prepare(
    "SELECT t.status AS status, t.voucher_id AS voucherId, v.voucher_number AS number FROM tracked_numbers t LEFT JOIN vouchers v ON v.id = t.voucher_id WHERE t.business_id = ? AND t.field_key = ? AND t.value_norm = ?"
  );
  for (const l of lines) {
    const src = parseSource(l.j);
    for (const f of fields) {
      if (l.itemId && !fieldApplies(f, { id: l.itemId, group: l.grp })) continue;
      for (const value of splitNumbers(rawValue(f, src))) {
        const label = f.label;
        const found = other.get(businessId, f.key, norm(value)) as { status: string; voucherId: string | null; number: string | null } | undefined;
        if (found?.status === "used") {
          const err = refuse(`Line ${l.n}: ${label} ${value} is already billed on ${found.number ?? "another bill"}. A ${label} can be billed only once.`);
          (err as unknown as { usedOnVoucherId?: string | null }).usedOnVoucherId = found.voucherId;
          throw err;
        }
        if (f.job === "issued") {
          if (!found) throw refuse(`Line ${l.n}: ${label} ${value} is not in the ${label} register. Enter it in the register first, or correct the number.`);
          sqlite.prepare("UPDATE tracked_numbers SET status = 'used', voucher_id = ?, used_on = ? WHERE business_id = ? AND field_key = ? AND value_norm = ? AND status = 'free'").run(voucherId, voucher.date, businessId, f.key, norm(value));
        } else {
          sqlite
            .prepare("INSERT INTO tracked_numbers (business_id, field_key, value_norm, value, status, voucher_id, party_id, used_on) VALUES (?, ?, ?, ?, 'used', ?, ?, ?)")
            .run(businessId, f.key, norm(value), value, voucherId, voucher.partyId, voucher.date);
        }
      }
    }
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Bringing books up to date                                                                  */
/* ------------------------------------------------------------------------------------------ */

/**
 * Works the tracked stock of every item (or the given ones) out again from its movements, taking
 * every value as it was entered and refusing nothing. Used when the books are first opened by a
 * version that has tracked fields, and whenever a field's job, its items or a feature switch changes.
 */
export function rebuildTracked(sqlite: Database.Database, businessId: string, itemIds?: readonly string[]): { items: number } {
  const all = itemIds ?? (sqlite.prepare("SELECT DISTINCT item_id AS id FROM stock_movements WHERE business_id = ?").all(businessId) as Array<{ id: string }>).map((r) => r.id);
  // Only items that a tracked field applies to, or that hold tracked rows from before, need working
  // out. On large books most items are neither, and are settled in one statement.
  const fields = loadTrackedFields(sqlite, businessId).filter((f) => STOCK_JOBS.includes(f.job));
  const groupOf = sqlite.prepare("SELECT item_group AS grp FROM items WHERE id = ?");
  const hasRows = sqlite.prepare("SELECT 1 FROM tracked_movements WHERE business_id = ? AND item_id = ? LIMIT 1");
  const ids = all.filter((id) => {
    if (hasRows.get(businessId, id)) return true;
    if (fields.length === 0) return false;
    const grp = (groupOf.get(id) as { grp: string | null } | undefined)?.grp ?? null;
    return fields.some((f) => fieldApplies(f, { id, group: grp }));
  });
  const run = sqlite.transaction(() => {
    for (const id of ids) {
      sqlite.prepare("DELETE FROM tracked_movements WHERE business_id = ? AND item_id = ? AND stock_movement_id IS NOT NULL").run(businessId, id);
      sqlite.prepare("UPDATE stock_movements SET tracked_done = 0 WHERE business_id = ? AND item_id = ?").run(businessId, id);
      settleItem(sqlite, businessId, id, { repair: true });
    }
    if (!itemIds) {
      sqlite.exec("CREATE TEMP TABLE IF NOT EXISTS tracked_rebuilt (id TEXT PRIMARY KEY)");
      sqlite.exec("DELETE FROM tracked_rebuilt");
      const add = sqlite.prepare("INSERT OR IGNORE INTO tracked_rebuilt (id) VALUES (?)");
      for (const id of ids) add.run(id);
      sqlite.prepare("UPDATE stock_movements SET tracked_done = 1 WHERE business_id = ? AND tracked_done = 0 AND item_id NOT IN (SELECT id FROM tracked_rebuilt)").run(businessId);
    }
    sqlite.prepare("DELETE FROM tracked_balances WHERE business_id = ? AND qty_milli = 0 AND NOT EXISTS (SELECT 1 FROM tracked_movements t WHERE t.business_id = tracked_balances.business_id AND t.item_id = tracked_balances.item_id AND t.key = tracked_balances.key AND t.measure = tracked_balances.measure)").run(businessId);
  });
  run();
  return { items: ids.length };
}

/**
 * The one-time move of older books: batch, serial number and godown become fields with jobs, the
 * godown transfers already made become movements between places, and every item's tracked stock
 * is worked out from its bills as they were entered. Running it again changes nothing.
 */
export function migrateTracked(sqlite: Database.Database): void {
  const has = (table: string) => Boolean(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
  if (!has("stock_movements") || !has("businesses") || !has("settings") || !has("tracked_movements")) return;
  ensureBuiltinTrackedFields(sqlite);
  const businesses = sqlite.prepare("SELECT id FROM businesses").all() as Array<{ id: string }>;
  for (const b of businesses) {
    const flag = sqlite.prepare("SELECT 1 FROM settings WHERE business_id = ? AND key = 'tracked_fields_migrated'").get(b.id);
    if (flag) continue;
    sqlite.transaction(() => {
      if (sqlite.prepare("SELECT 1 FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE v.business_id = ? AND (vl.custom_values_json LIKE '%\"batchNo\"%' OR vl.custom_values_json LIKE '%\"serialNo\"%') LIMIT 1").get(b.id)) {
        markBatchesSeen(sqlite, b.id);
      }
      if (loadTrackedFields(sqlite, b.id).some((f) => STOCK_JOBS.includes(f.job))) {
        rebuildTracked(sqlite, b.id);
        if (has("godown_transfers")) {
          const rows = sqlite.prepare("SELECT id, item_id AS itemId, transfer_date AS date, from_godown AS f, to_godown AS t, batch_no AS batch, qty_milli AS qty FROM godown_transfers WHERE business_id = ?").all(b.id) as Array<{ id: string; itemId: string; date: string; f: string; t: string; batch: string | null; qty: number }>;
          for (const r of rows) {
            if (sqlite.prepare("SELECT 1 FROM tracked_movements WHERE transfer_id = ? LIMIT 1").get(r.id)) continue;
            const lot: Record<string, string> = (r.batch ?? "").trim() ? { batch_no: norm(r.batch!) } : {};
            moveTracked(sqlite, b.id, { itemId: r.itemId, transferId: r.id, date: r.date, fromKey: keyText({ ...lot, godown: r.f }), toKey: keyText({ ...lot, godown: r.t }), qtyMilli: r.qty });
          }
        }
      } else {
        sqlite.prepare("UPDATE stock_movements SET tracked_done = 1 WHERE business_id = ? AND tracked_done = 0").run(b.id);
      }
      sqlite
        .prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, 'tracked_fields_migrated', ?, ?)")
        .run(`set_trk_${b.id}`, b.id, JSON.stringify({ at: new Date().toISOString() }), new Date().toISOString());
    })();
  }
}

/** For every item: the sum of its tracked balances, beside its stock quantity. They must be equal (invariant 6). */
export function trackedVersusStock(sqlite: Database.Database, businessId: string): Array<{ itemId: string; name: string; stockMilli: number; trackedMilli: number }> {
  return sqlite
    .prepare(
      `SELECT i.id AS itemId, i.name AS name, i.current_qty_milli AS stockMilli, COALESCE(SUM(b.qty_milli), 0) AS trackedMilli
       FROM items i JOIN tracked_balances b ON b.business_id = i.business_id AND b.item_id = i.id AND b.measure = ''
       WHERE i.business_id = ? GROUP BY i.id`
    )
    .all(businessId) as Array<{ itemId: string; name: string; stockMilli: number; trackedMilli: number }>;
}

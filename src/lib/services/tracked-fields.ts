import { sqliteOf, type AppDb } from "@/db/index.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import { FIELD_JOBS } from "../customisation/field-jobs.ts";
import { writeAuditLog } from "../accounting/engine.ts";
import {
  NUMBER_JOBS,
  STOCK_JOBS,
  fieldApplies,
  keyText,
  loadTrackedFields,
  rebuildTracked,
  splitNumbers,
  type FieldApplies,
  type FieldJob,
  type TrackedField,
} from "../accounting/tracked.ts";

/**
 * Setting up and looking into tracked fields: what a bill-line field does, which items use it,
 * the register of an "issue, then use" field, and plain-word answers about a number or a lot.
 * The rules themselves live in one place, `accounting/tracked.ts`.
 */

export { FIELD_JOBS };
const JOB_KEYS = new Set(FIELD_JOBS.map((j) => j.job));

export interface FieldJobDTO {
  fieldId: string;
  fieldKey: string;
  label: string;
  job: FieldJob;
  builtin: boolean;
  options: string[];
  applies: FieldApplies;
  uniqueAcrossItems: boolean;
  hasExpiry: boolean;
  formula: string | null;
  /** True once a posted bill has used the field: its job can no longer be changed. */
  inUse: boolean;
  /** The chosen items by name, when the field is limited to chosen items. */
  appliesItems: Array<{ id: string; name: string }>;
}

/** The item groups in use, for the "chosen groups" list. */
export function listItemGroups(db: AppDb, businessId: string): string[] {
  return (sqliteOf(db).prepare("SELECT DISTINCT TRIM(item_group) AS g FROM items WHERE business_id = ? AND item_group IS NOT NULL AND TRIM(item_group) <> '' ORDER BY 1").all(businessId) as Array<{ g: string }>).map((r) => r.g);
}

interface Row {
  id: string;
  key: string;
  label: string;
  job: string | null;
  opts: string | null;
  options: string | null;
  applies: string | null;
  qty: number;
}

const parse = <T>(raw: string | null | undefined, fallback: T): T => {
  if (!raw) return fallback;
  try {
    return (JSON.parse(raw) as T) ?? fallback;
  } catch {
    return fallback;
  }
};

function fieldInUse(db: AppDb, businessId: string, fieldKey: string): boolean {
  const sqlite = sqliteOf(db);
  if (sqlite.prepare("SELECT 1 FROM tracked_key_values WHERE business_id = ? AND field_key = ? LIMIT 1").get(businessId, fieldKey)) return true;
  if (sqlite.prepare("SELECT 1 FROM tracked_numbers WHERE business_id = ? AND field_key = ? AND status = 'used' LIMIT 1").get(businessId, fieldKey)) return true;
  return Boolean(
    sqlite
      .prepare(
        `SELECT 1 FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id
         WHERE v.business_id = ? AND v.status = 'posted' AND json_extract(vl.custom_values_json, '$.fields.' || ?) IS NOT NULL LIMIT 1`
      )
      .get(businessId, fieldKey)
  );
}

export function listFieldJobs(db: AppDb, businessId: string): FieldJobDTO[] {
  const rows = sqliteOf(db)
    .prepare(
      `SELECT id, field_key AS key, label, job, job_options_json AS opts, options_json AS options, applies_json AS applies, use_in_qty_formula AS qty
       FROM custom_field_definitions WHERE business_id = ? AND level = 'voucher_line' AND is_active = 1 ORDER BY sort_order, label`
    )
    .all(businessId) as Row[];
  return rows.map((r) => {
    const o = parse<{ builtin?: string; uniqueAcrossItems?: boolean; hasExpiry?: boolean; formula?: string }>(r.opts, {});
    const job = (r.job && JOB_KEYS.has(r.job as FieldJob) ? r.job : r.qty === 1 ? "qty" : "info") as FieldJob;
    return {
      fieldId: r.id,
      fieldKey: r.key,
      label: r.label,
      job,
      builtin: Boolean(o.builtin),
      options: parse<string[]>(r.options, []),
      applies: parse<FieldApplies>(r.applies, { mode: "all" }),
      uniqueAcrossItems: o.uniqueAcrossItems === true,
      hasExpiry: o.builtin === "batchNo" || o.hasExpiry === true,
      formula: o.formula ?? null,
      inUse: job !== "info" && job !== "qty" ? fieldInUse(db, businessId, r.key) : false,
      appliesItems: (parse<FieldApplies>(r.applies, { mode: "all" }).itemIds ?? []).map((id) => ({ id, name: (sqliteOf(db).prepare("SELECT name FROM items WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? "(removed item)" })),
    };
  });
}

export interface FieldJobInput {
  job: FieldJob;
  /** The values of a kind or a place. */
  options?: string[];
  applies?: FieldApplies;
  uniqueAcrossItems?: boolean;
  hasExpiry?: boolean;
  formula?: string | null;
}

/** Sets what a bill-line field does. The job can be changed only while no posted bill has used the field. */
export function setFieldJob(db: AppDb, businessId: string, fieldId: string, input: FieldJobInput): FieldJobDTO {
  const sqlite = sqliteOf(db);
  const row = sqlite
    .prepare("SELECT id, field_key AS key, label, job, job_options_json AS opts, options_json AS options, level FROM custom_field_definitions WHERE id = ? AND business_id = ?")
    .get(fieldId, businessId) as (Row & { level: string }) | undefined;
  if (!row) throw new NotFoundError("That field no longer exists.");
  if (row.level !== "voucher_line") throw new ValidationError("Only a bill line field can be tied to stock.");
  if (!JOB_KEYS.has(input.job)) throw new ValidationError("Choose what this field does from the list.");
  const old = parse<{ builtin?: string }>(row.opts, {});
  const oldJob = (row.job ?? "info") as FieldJob;
  if (old.builtin && input.job !== oldJob) throw new ValidationError(`${row.label} is a built-in field and keeps its job.`);
  if (input.job !== oldJob && oldJob !== "info" && oldJob !== "qty" && fieldInUse(db, businessId, row.key)) {
    throw new ConflictError(`${row.label} has already been used on posted bills, so what it does cannot be changed: the stock kept under it would no longer mean anything. Make a new field instead.`);
  }
  if (input.job !== oldJob && (oldJob === "info" || oldJob === "qty") && STOCK_JOBS.includes(input.job)) {
    // Text typed on old bills would suddenly count as stock numbers. Start clean with a new field.
    if (fieldInUse(db, businessId, row.key)) {
      throw new ConflictError(`${row.label} is already filled in on posted bills as plain information. To tie it to stock, make a new field: the old bills would otherwise be read as stock entries.`);
    }
  }
  const options = (input.options ?? parse<string[]>(row.options, [])).map((o) => String(o).trim()).filter(Boolean);
  if ((input.job === "kind" || input.job === "place") && !old.builtin && options.length === 0) {
    throw new ValidationError(input.job === "kind" ? "List the values of this kind, for example S, M, L." : "List the places, for example Shop, Godown.");
  }
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new ValidationError("The same value is in the list twice.");
  const applies: FieldApplies =
    input.applies?.mode === "groups"
      ? { mode: "groups", groups: (input.applies.groups ?? []).map((g) => g.trim()).filter(Boolean) }
      : input.applies?.mode === "items"
        ? { mode: "items", itemIds: (input.applies.itemIds ?? []).filter(Boolean) }
        : { mode: "all" };
  if (applies.mode === "groups" && (applies.groups ?? []).length === 0) throw new ValidationError("Choose at least one item group, or choose all items.");
  if (applies.mode === "items" && (applies.itemIds ?? []).length === 0) throw new ValidationError("Choose at least one item, or choose all items.");
  const formula = input.job === "measure" && typeof input.formula === "string" && input.formula.trim() ? input.formula.trim().slice(0, 200) : null;
  const jobOptions = {
    ...(old.builtin ? { builtin: old.builtin } : {}),
    ...(old.builtin === "serialNo" ? { whenTyped: true } : {}),
    ...(input.job === "piece" && input.uniqueAcrossItems ? { uniqueAcrossItems: true } : {}),
    ...(input.job === "lot" && (input.hasExpiry || old.builtin === "batchNo") ? { hasExpiry: true } : {}),
    ...(formula ? { formula } : {}),
  };
  sqlite
    .prepare("UPDATE custom_field_definitions SET job = ?, job_options_json = ?, applies_json = ?, options_json = ?, updated_at = ? WHERE id = ?")
    .run(input.job, JSON.stringify(jobOptions), JSON.stringify(applies), old.builtin ? row.options : JSON.stringify(options), new Date().toISOString(), fieldId);
  // Stock already in the books is sorted under the field's values (or left as "not sorted").
  rebuildTracked(sqlite, businessId);
  writeAuditLog(db, { businessId, entityType: "settings", entityId: fieldId, action: "alter", reason: `${row.label} now does: ${FIELD_JOBS.find((j) => j.job === input.job)?.label ?? input.job}` });
  return listFieldJobs(db, businessId).find((f) => f.fieldId === fieldId)!;
}

/** The item's group and how its lots are picked when a sale does not name one. */
export function setItemTracking(db: AppDb, businessId: string, itemId: string, input: { group?: string | null; lotRule?: "ask" | "fefo" | "oldest" }): void {
  const sqlite = sqliteOf(db);
  const item = sqlite.prepare("SELECT item_group AS grp, tracked_options_json AS opts FROM items WHERE id = ? AND business_id = ?").get(itemId, businessId) as { grp: string | null; opts: string | null } | undefined;
  if (!item) throw new NotFoundError("That item no longer exists.");
  const opts = parse<Record<string, unknown>>(item.opts, {});
  if (input.lotRule) {
    if (!["ask", "fefo", "oldest"].includes(input.lotRule)) throw new ValidationError("Choose how lots are picked from the list.");
    opts.lotRule = input.lotRule;
  }
  const group = input.group === undefined ? item.grp : (input.group ?? "").trim().slice(0, 60) || null;
  sqlite.prepare("UPDATE items SET item_group = ?, tracked_options_json = ? WHERE id = ?").run(group, JSON.stringify(opts), itemId);
  if (group !== item.grp) rebuildTracked(sqlite, businessId, [itemId]);
}

/** The tracked fields one item uses, in the order they are shown. */
export function trackedFieldsOfItem(db: AppDb, businessId: string, itemId: string): TrackedField[] {
  const sqlite = sqliteOf(db);
  const item = sqlite.prepare("SELECT id, item_group AS grp, item_type AS type FROM items WHERE id = ? AND business_id = ?").get(itemId, businessId) as { id: string; grp: string | null; type: string } | undefined;
  if (!item) return [];
  // A service has no stock to sort: only document numbers (use once, issue then use) apply to it.
  return loadTrackedFields(sqlite, businessId).filter((f) => fieldApplies(f, { id: item.id, group: item.grp }) && (item.type !== "service" || !STOCK_JOBS.includes(f.job)));
}

/* ----------------------------------- the register ------------------------------------------ */

/** Enters numbers in the register of an "issue, then use" field. A number already there is refused. */
export function issueNumbers(db: AppDb, businessId: string, fieldKey: string, values: readonly string[] | string, info: { date: string; partyId?: string | null; note?: string | null }): { added: number } {
  const sqlite = sqliteOf(db);
  const field = loadTrackedFields(sqlite, businessId).find((f) => f.key === fieldKey && f.job === "issued");
  if (!field) throw new ValidationError("That field has no register.");
  const list = splitNumbers(Array.isArray(values) ? values.join("\n") : typeof values === "string" || typeof values === "number" ? String(values) : "").filter((v) => v.length <= 120);
  if (list.length === 0) throw new ValidationError(`Enter at least one ${field.label}.`);
  if (list.length > 5000) throw new ValidationError("Enter at most 5,000 numbers at a time.");
  return db.transaction((tx) => {
    const s = sqliteOf(tx as unknown as AppDb);
    for (const v of list) {
      if (s.prepare("SELECT 1 FROM tracked_numbers WHERE business_id = ? AND field_key = ? AND value_norm = ?").get(businessId, fieldKey, v.toUpperCase())) {
        throw new ValidationError(`${field.label} ${v} is already in the register.`);
      }
      s.prepare("INSERT INTO tracked_numbers (business_id, field_key, value_norm, value, status, party_id, note, issued_on) VALUES (?, ?, ?, ?, 'free', ?, ?, ?)").run(businessId, fieldKey, v.toUpperCase(), v, info.partyId ?? null, (info.note ?? "").trim().slice(0, 200) || null, info.date);
    }
    return { added: list.length };
  });
}

/** Takes a free number out of the register. One that a bill has used stays. */
export function withdrawNumber(db: AppDb, businessId: string, fieldKey: string, value: string): void {
  const sqlite = sqliteOf(db);
  const row = sqlite.prepare("SELECT id, status FROM tracked_numbers WHERE business_id = ? AND field_key = ? AND value_norm = ?").get(businessId, fieldKey, String(value ?? "").trim().toUpperCase()) as { id: number; status: string } | undefined;
  if (!row) throw new NotFoundError("That number is not in the register.");
  if (row.status === "used") throw new ConflictError("That number has been billed. Cancel the bill first.");
  sqlite.prepare("DELETE FROM tracked_numbers WHERE id = ?").run(row.id);
}

export function listRegister(db: AppDb, businessId: string, fieldKey: string, opts: { status?: "free" | "used"; search?: string; page?: number; pageSize?: number; asOf?: string } = {}) {
  const sqlite = sqliteOf(db);
  const pageSize = Math.min(200, Math.max(1, opts.pageSize ?? 50));
  const page = Math.max(1, opts.page ?? 1);
  const where = ["t.business_id = ?", "t.field_key = ?"];
  const params: unknown[] = [businessId, fieldKey];
  if (opts.status) {
    where.push("t.status = ?");
    params.push(opts.status);
  }
  if (String(opts.search ?? "").trim()) {
    where.push("t.value_norm LIKE ?");
    params.push(`%${String(opts.search).trim().toUpperCase()}%`);
  }
  const total = (sqlite.prepare(`SELECT COUNT(*) AS n FROM tracked_numbers t WHERE ${where.join(" AND ")}`).get(...params) as { n: number }).n;
  const rows = sqlite
    .prepare(
      `SELECT t.value AS value, t.status AS status, t.issued_on AS issuedOn, t.used_on AS usedOn, t.note AS note, t.voucher_id AS voucherId,
              v.voucher_number AS voucherNumber, COALESCE(pv.name, pi.name) AS partyName
       FROM tracked_numbers t LEFT JOIN vouchers v ON v.id = t.voucher_id LEFT JOIN parties pv ON pv.id = v.party_id LEFT JOIN parties pi ON pi.id = t.party_id
       WHERE ${where.join(" AND ")} ORDER BY COALESCE(t.issued_on, t.used_on) DESC, t.id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize) as Array<{ value: string; status: string; issuedOn: string | null; usedOn: string | null; note: string | null; voucherId: string | null; voucherNumber: string | null; partyName: string | null }>;
  const today = opts.asOf ?? new Date().toISOString().slice(0, 10);
  const age = (from: string | null) => (from ? Math.max(0, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)) : null);
  return { rows: rows.map((r) => ({ ...r, ageDays: r.status === "free" ? age(r.issuedOn) : null })), totalCount: total, page, pageSize };
}

/* ------------------------------ plain answers about a value -------------------------------- */

const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const qtyText = (milli: number) => (Math.round(milli) / 1000).toLocaleString("en-IN");

/** The state of a typed value in plain words, shown beside the box on a bill: "In stock", "Sold on INV/0042 to Asha Stores"... */
export function valueState(db: AppDb, businessId: string, fieldKey: string, value: string, itemId?: string | null): { state: "in" | "out" | "never" | "free" | "used" | "unknown" | "lot"; words: string; voucherId?: string | null } {
  const sqlite = sqliteOf(db);
  const field = loadTrackedFields(sqlite, businessId).find((f) => f.key === fieldKey);
  const v = String(value ?? "").trim();
  if (!field || !v) return { state: "unknown", words: "" };
  if (NUMBER_JOBS.includes(field.job)) {
    const row = sqlite
      .prepare("SELECT t.status AS status, t.voucher_id AS voucherId, v.voucher_number AS number FROM tracked_numbers t LEFT JOIN vouchers v ON v.id = t.voucher_id WHERE t.business_id = ? AND t.field_key = ? AND t.value_norm = ?")
      .get(businessId, fieldKey, v.toUpperCase()) as { status: string; voucherId: string | null; number: string | null } | undefined;
    if (row?.status === "used") return { state: "used", words: `Already billed on ${row.number ?? "another bill"}`, voucherId: row.voucherId };
    if (field.job === "issued") return row ? { state: "free", words: "Free" } : { state: "never", words: "Not in the register" };
    return { state: "free", words: "Free" };
  }
  const rows = sqlite
    .prepare(
      `SELECT kv.item_id AS itemId, kv.key AS key, COALESCE(b.qty_milli, 0) AS qty, i.name AS name
       FROM tracked_key_values kv JOIN items i ON i.id = kv.item_id
       LEFT JOIN tracked_balances b ON b.business_id = kv.business_id AND b.item_id = kv.item_id AND b.key = kv.key AND b.measure = ''
       WHERE kv.business_id = ? AND kv.field_key = ? AND kv.value = ? ${itemId ? "AND kv.item_id = ?" : ""}`
    )
    .all(...(itemId ? [businessId, fieldKey, v.toUpperCase(), itemId] : [businessId, fieldKey, v.toUpperCase()])) as Array<{ itemId: string; key: string; qty: number; name: string }>;
  if (field.job === "lot") {
    if (rows.length === 0) return { state: "never", words: "Not in stock" };
    const left = rows.reduce((s, r) => s + r.qty, 0);
    const lot = sqlite.prepare("SELECT expiry_date AS e FROM tracked_lots WHERE business_id = ? AND field_key = ? AND value = ? AND item_id = ?").get(businessId, fieldKey, v.toUpperCase(), rows[0]!.itemId) as { e: string | null } | undefined;
    return { state: "lot", words: `${lot?.e ? `Expires ${lot.e.slice(5, 7)}/${lot.e.slice(0, 4)}, ` : ""}${qtyText(Math.max(0, left))} left` };
  }
  if (rows.length === 0) return { state: "never", words: "Not in stock" };
  const inStock = rows.find((r) => r.qty > 0);
  if (inStock) return { state: "in", words: itemId ? "In stock" : `In stock (${inStock.name})` };
  const last = sqlite
    .prepare(
      `SELECT v.id AS id, v.voucher_number AS number, p.name AS party, t.movement_date AS date FROM tracked_movements t
       LEFT JOIN vouchers v ON v.id = t.voucher_id LEFT JOIN parties p ON p.id = v.party_id
       WHERE t.business_id = ? AND t.measure = '' AND t.qty_milli < 0 AND t.item_id = ? AND t.key = ? ORDER BY t.movement_date DESC, t.id DESC LIMIT 1`
    )
    .get(businessId, rows[0]!.itemId, rows[0]!.key) as { id: string | null; number: string | null; party: string | null; date: string } | undefined;
  return last?.number
    ? { state: "out", words: `Sold on ${last.number}${last.party ? ` to ${last.party}` : ""}`, voucherId: last.id }
    : { state: "out", words: last ? `Went out on ${ddmmyyyy(last.date)}` : "Not in stock" };
}

export interface AvailableRow {
  value: string;
  qtyMilli: number;
  expiryDate: string | null;
  firstInDate: string | null;
  /** The other tracked values this stock sits under, in words ("Black, Main"). */
  with: string;
}

/** What can be picked for one field of an item: lots that hold stock, numbers in stock, kinds and places with their stock. */
export function listAvailable(db: AppDb, businessId: string, itemId: string, fieldKey: string, opts: { search?: string; limit?: number } = {}): AvailableRow[] {
  const sqlite = sqliteOf(db);
  const fields = trackedFieldsOfItem(db, businessId, itemId);
  const field = fields.find((f) => f.key === fieldKey);
  if (!field) return [];
  const q = String(opts.search ?? "").trim().toUpperCase();
  const rows = sqlite
    .prepare(
      `SELECT kv.value AS value, kv.key AS key, b.qty_milli AS qty, l.shown AS shown, l.expiry_date AS expiry, l.first_in_date AS firstIn
       FROM tracked_key_values kv
       JOIN tracked_balances b ON b.business_id = kv.business_id AND b.item_id = kv.item_id AND b.key = kv.key AND b.measure = '' AND b.qty_milli > 0
       LEFT JOIN tracked_lots l ON l.business_id = kv.business_id AND l.item_id = kv.item_id AND l.field_key = kv.field_key AND l.value = kv.value
       WHERE kv.business_id = ? AND kv.item_id = ? AND kv.field_key = ? ${q ? "AND UPPER(kv.value) LIKE ?" : ""}
       ORDER BY ${field.job === "lot" ? "COALESCE(l.expiry_date, '9999'), l.first_in_date" : "kv.value"} LIMIT ?`
    )
    .all(...(q ? [businessId, itemId, fieldKey, `%${q}%`] : [businessId, itemId, fieldKey]), Math.min(500, opts.limit ?? 100)) as Array<{ value: string; key: string; qty: number; shown: string | null; expiry: string | null; firstIn: string | null }>;
  const merged = new Map<string, AvailableRow>();
  for (const r of rows) {
    const others = parse<Record<string, string>>(r.key, {});
    const withWords = fields.filter((f) => f.key !== fieldKey && others[f.key]).map((f) => others[f.key]).join(", ");
    const id = field.job === "piece" ? r.value : `${r.value}\u0001${withWords}`;
    const cur = merged.get(id) ?? { value: r.shown ?? r.value, qtyMilli: 0, expiryDate: r.expiry, firstInDate: r.firstIn, with: withWords };
    cur.qtyMilli += r.qty;
    merged.set(id, cur);
  }
  return [...merged.values()];
}

/** The life of one number or lot of an item: every movement, oldest first. */
export function valueHistory(db: AppDb, businessId: string, fieldKey: string, value: string, itemId?: string | null) {
  const sqlite = sqliteOf(db);
  return sqlite
    .prepare(
      `SELECT t.movement_date AS date, t.qty_milli AS qtyMilli, t.key AS key, i.id AS itemId, i.name AS itemName, v.id AS voucherId, v.voucher_number AS voucherNumber,
              v.voucher_type AS voucherType, p.name AS partyName, sm.movement_type AS movementType, sm.unit_rate_ten_k AS rateTenK, t.transfer_id AS transferId
       FROM tracked_key_values kv
       JOIN tracked_movements t ON t.business_id = kv.business_id AND t.item_id = kv.item_id AND t.key = kv.key AND t.measure = ''
       JOIN items i ON i.id = t.item_id
       LEFT JOIN stock_movements sm ON sm.id = t.stock_movement_id
       LEFT JOIN vouchers v ON v.id = t.voucher_id LEFT JOIN parties p ON p.id = v.party_id
       WHERE kv.business_id = ? AND kv.field_key = ? AND kv.value = ? ${itemId ? "AND kv.item_id = ?" : ""}
       ORDER BY t.movement_date, t.id`
    )
    .all(...(itemId ? [businessId, fieldKey, String(value ?? "").trim().toUpperCase(), itemId] : [businessId, fieldKey, String(value ?? "").trim().toUpperCase()])) as Array<{
    date: string; qtyMilli: number; key: string; itemId: string; itemName: string; voucherId: string | null; voucherNumber: string | null; voucherType: string | null;
    partyName: string | null; movementType: string | null; rateTenK: number | null; transferId: string | null;
  }>;
}

/** Stock of every item under each combination of its tracked values (the "stock by" report), newest balances included. */
export function trackedStock(db: AppDb, businessId: string, opts: { itemId?: string; fieldKey?: string; page?: number; pageSize?: number; onlyInStock?: boolean } = {}) {
  const sqlite = sqliteOf(db);
  const fields = loadTrackedFields(sqlite, businessId).filter((f) => STOCK_JOBS.includes(f.job));
  const pageSize = Math.min(500, Math.max(1, opts.pageSize ?? 100));
  const page = Math.max(1, opts.page ?? 1);
  const where = ["b.business_id = ?", "b.measure = ''"];
  const params: unknown[] = [businessId];
  if (opts.itemId) {
    where.push("b.item_id = ?");
    params.push(opts.itemId);
  }
  if (opts.onlyInStock !== false) where.push("b.qty_milli <> 0");
  if (opts.fieldKey) {
    where.push("json_extract(b.key, '$.' || ?) IS NOT NULL");
    params.push(opts.fieldKey);
  }
  const total = (sqlite.prepare(`SELECT COUNT(*) AS n FROM tracked_balances b WHERE ${where.join(" AND ")}`).get(...params) as { n: number }).n;
  const rows = sqlite
    .prepare(
      `SELECT b.item_id AS itemId, i.name AS itemName, b.key AS key, b.qty_milli AS qtyMilli, i.avg_cost_ten_k AS avgCostTenK,
              (SELECT MIN(t.movement_date) FROM tracked_movements t WHERE t.business_id = b.business_id AND t.item_id = b.item_id AND t.key = b.key AND t.measure = '' AND t.qty_milli > 0) AS firstIn
       FROM tracked_balances b JOIN items i ON i.id = b.item_id WHERE ${where.join(" AND ")} ORDER BY i.name, b.key LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize) as Array<{ itemId: string; itemName: string; key: string; qtyMilli: number; avgCostTenK: number; firstIn: string | null }>;
  const measureOf = sqlite.prepare("SELECT measure, qty_milli AS q FROM tracked_balances WHERE business_id = ? AND item_id = ? AND key = ? AND measure <> ''");
  return {
    fields: fields.map((f) => ({ key: f.key, label: f.label, job: f.job })),
    rows: rows.map((r) => ({
      ...r,
      values: parse<Record<string, string>>(r.key, {}),
      measures: Object.fromEntries((measureOf.all(businessId, r.itemId, r.key) as Array<{ measure: string; q: number }>).map((m) => [m.measure, m.q])),
      valuePaise: Math.round((r.qtyMilli * r.avgCostTenK) / 100_000),
    })),
    totalCount: total,
    page,
    pageSize,
  };
}

export { keyText };

/* --------------------------------- search and reports -------------------------------------- */

/** Finds a tracked value (a number, a lot, a document number) by its start, for the search box. */
export function searchTrackedValues(db: AppDb, businessId: string, query: string, limit = 6): Array<{ id: string; name: string; subtitle: string; href: string }> {
  const q = String(query ?? "").trim().toUpperCase();
  if (q.length < 2) return [];
  const sqlite = sqliteOf(db);
  const fields = loadTrackedFields(sqlite, businessId);
  const labelOf = (key: string) => fields.find((f) => f.key === key)?.label ?? "Value";
  const out: Array<{ id: string; name: string; subtitle: string; href: string }> = [];
  const stock = sqlite
    .prepare(
      `SELECT kv.field_key AS fieldKey, kv.value AS value, kv.item_id AS itemId, i.name AS itemName, COALESCE(SUM(b.qty_milli), 0) AS qty
       FROM tracked_key_values kv JOIN items i ON i.id = kv.item_id
       LEFT JOIN tracked_balances b ON b.business_id = kv.business_id AND b.item_id = kv.item_id AND b.key = kv.key AND b.measure = ''
       WHERE kv.business_id = ? AND kv.value >= ? AND kv.value < ? GROUP BY kv.field_key, kv.value, kv.item_id ORDER BY kv.value LIMIT ?`
    )
    .all(businessId, q, `${q}\uffff`, limit * 3) as Array<{ fieldKey: string; value: string; itemId: string; itemName: string; qty: number }>;
  for (const r of stock) {
    const f = fields.find((x) => x.key === r.fieldKey);
    if (!f || (f.job !== "piece" && f.job !== "lot")) continue;
    out.push({
      id: `${r.fieldKey}:${r.itemId}:${r.value}`,
      name: r.value,
      subtitle: `${f.label} · ${r.itemName} · ${f.job === "piece" ? (r.qty > 0 ? "in stock" : "not in stock") : `${qtyText(Math.max(0, r.qty))} left`}`,
      href: `/items/${r.itemId}?field=${encodeURIComponent(r.fieldKey)}&value=${encodeURIComponent(r.value)}`,
    });
    if (out.length >= limit) return out;
  }
  const numbers = sqlite
    .prepare(
      `SELECT t.field_key AS fieldKey, t.value AS value, t.status AS status, t.voucher_id AS voucherId, v.voucher_number AS number
       FROM tracked_numbers t LEFT JOIN vouchers v ON v.id = t.voucher_id WHERE t.business_id = ? AND t.value_norm >= ? AND t.value_norm < ? ORDER BY t.value_norm LIMIT ?`
    )
    .all(businessId, q, `${q}\uffff`, limit) as Array<{ fieldKey: string; value: string; status: string; voucherId: string | null; number: string | null }>;
  for (const r of numbers) {
    if (out.length >= limit) break;
    out.push({
      id: `${r.fieldKey}:${r.value}`,
      name: r.value,
      subtitle: `${labelOf(r.fieldKey)} · ${r.status === "used" ? `billed on ${r.number ?? "a bill"}` : "not yet billed"}`,
      href: r.voucherId ? `/vouchers/${r.voucherId}` : `/reports/tracked?view=register&field=${encodeURIComponent(r.fieldKey)}&q=${encodeURIComponent(r.value)}`,
    });
  }
  return out;
}

/** Lots that hold stock and expire on or before `asOf` + `withinDays`, soonest first. */
export function lotsNearExpiry(db: AppDb, businessId: string, asOf: string, withinDays: number) {
  const until = new Date(Date.parse(`${asOf}T00:00:00Z`) + withinDays * 86_400_000).toISOString().slice(0, 10);
  const rows = sqliteOf(db)
    .prepare(
      `SELECT l.field_key AS fieldKey, l.shown AS lot, l.expiry_date AS expiryDate, i.id AS itemId, i.name AS itemName, i.avg_cost_ten_k AS cost, SUM(b.qty_milli) AS qtyMilli
       FROM tracked_lots l JOIN items i ON i.id = l.item_id
       JOIN tracked_key_values kv ON kv.business_id = l.business_id AND kv.item_id = l.item_id AND kv.field_key = l.field_key AND kv.value = l.value
       JOIN tracked_balances b ON b.business_id = kv.business_id AND b.item_id = kv.item_id AND b.key = kv.key AND b.measure = ''
       WHERE l.business_id = ? AND l.expiry_date IS NOT NULL AND l.expiry_date <= ?
       GROUP BY l.field_key, l.value, l.item_id HAVING SUM(b.qty_milli) > 0 ORDER BY l.expiry_date, i.name`
    )
    .all(businessId, until) as Array<{ fieldKey: string; lot: string; expiryDate: string; itemId: string; itemName: string; cost: number; qtyMilli: number }>;
  return rows.map((r) => ({ ...r, daysLeft: Math.round((Date.parse(`${r.expiryDate}T00:00:00Z`) - Date.parse(`${asOf}T00:00:00Z`)) / 86_400_000), valuePaise: Math.round((r.qtyMilli * r.cost) / 100_000) }));
}

/** Every number of a "one number = one piece" field that is in stock, with how long it has been there. */
export function numbersInStock(db: AppDb, businessId: string, fieldKey: string, asOf: string, opts: { search?: string; page?: number; pageSize?: number } = {}) {
  const sqlite = sqliteOf(db);
  const pageSize = Math.min(5000, Math.max(1, opts.pageSize ?? 50));
  const page = Math.max(1, opts.page ?? 1);
  const q = String(opts.search ?? "").trim().toUpperCase();
  const base = `FROM tracked_key_values kv JOIN items i ON i.id = kv.item_id
     JOIN tracked_balances b ON b.business_id = kv.business_id AND b.item_id = kv.item_id AND b.key = kv.key AND b.measure = '' AND b.qty_milli > 0
     WHERE kv.business_id = ? AND kv.field_key = ? ${q ? "AND kv.value LIKE ?" : ""}`;
  const params = q ? [businessId, fieldKey, `%${q}%`] : [businessId, fieldKey];
  const total = (sqlite.prepare(`SELECT COUNT(*) AS n ${base}`).get(...params) as { n: number }).n;
  const rows = sqlite
    .prepare(
      `SELECT kv.value AS value, kv.key AS key, i.id AS itemId, i.name AS itemName,
              (SELECT MAX(t.movement_date) FROM tracked_movements t WHERE t.business_id = kv.business_id AND t.item_id = kv.item_id AND t.key = kv.key AND t.measure = '' AND t.qty_milli > 0) AS since,
              (SELECT sm.unit_rate_ten_k FROM tracked_movements t JOIN stock_movements sm ON sm.id = t.stock_movement_id WHERE t.business_id = kv.business_id AND t.item_id = kv.item_id AND t.key = kv.key AND t.measure = '' AND t.qty_milli > 0 ORDER BY t.movement_date DESC, t.id DESC LIMIT 1) AS rateTenK
       ${base} ORDER BY i.name, kv.value LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize) as Array<{ value: string; key: string; itemId: string; itemName: string; since: string | null; rateTenK: number | null }>;
  return {
    rows: rows.map((r) => ({ ...r, values: parse<Record<string, string>>(r.key, {}), ageDays: r.since ? Math.max(0, Math.round((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${r.since}T00:00:00Z`)) / 86_400_000)) : null })),
    totalCount: total,
    page,
    pageSize,
  };
}

export type TrackedReportView = "stock" | "numbers" | "expiry" | "register" | "life";
export interface TrackedReport {
  title: string;
  columns: Array<{ key: string; header: string; numeric?: boolean }>;
  rows: Array<Record<string, string | number | null> & { _href?: string | null }>;
  totalCount: number;
  page: number;
  pageSize: number;
}

const dmyOrBlank = (iso: string | null | undefined) => (iso ? ddmmyyyy(iso) : "");

/**
 * One of the tracked field reports, as rows of plain text and numbers: the same rows are shown on
 * the screen and written to Excel.
 */
export function buildTrackedReport(
  db: AppDb,
  businessId: string,
  view: TrackedReportView,
  p: { fieldKey?: string; search?: string; days?: number; status?: "free" | "used"; page?: number; pageSize?: number; asOf: string }
): TrackedReport {
  const sqlite = sqliteOf(db);
  const fields = loadTrackedFields(sqlite, businessId);
  const page = Math.max(1, p.page ?? 1);
  const pageSize = Math.min(5000, Math.max(1, p.pageSize ?? 50));
  const qty = (milli: number) => Math.round(milli) / 1000;
  if (view === "numbers") {
    const f = fields.find((x) => x.key === p.fieldKey && x.job === "piece") ?? fields.find((x) => x.job === "piece");
    if (!f) return { title: "Numbers in stock", columns: [], rows: [], totalCount: 0, page, pageSize };
    const r = numbersInStock(db, businessId, f.key, p.asOf, { search: p.search, page, pageSize });
    const others = fields.filter((x) => STOCK_JOBS.includes(x.job) && x.key !== f.key && x.job !== "measure");
    return {
      title: `${f.label} in stock`,
      columns: [{ key: "value", header: f.label }, { key: "item", header: "Item" }, ...others.map((o) => ({ key: `v_${o.key}`, header: o.label })), { key: "since", header: "In stock since" }, { key: "age", header: "Days in stock", numeric: true }, { key: "cost", header: "Cost (₹)", numeric: true }],
      rows: r.rows.map((x) => ({ value: x.value, item: x.itemName, ...Object.fromEntries(others.map((o) => [`v_${o.key}`, x.values[o.key] ?? ""])), since: dmyOrBlank(x.since), age: x.ageDays, cost: x.rateTenK === null ? null : Math.round(x.rateTenK / 100) / 100, _href: `/items/${x.itemId}?field=${encodeURIComponent(f.key)}&value=${encodeURIComponent(x.value)}` })),
      totalCount: r.totalCount, page, pageSize,
    };
  }
  if (view === "expiry") {
    const all = lotsNearExpiry(db, businessId, p.asOf, p.days ?? 60);
    return {
      title: `Lots expiring within ${p.days ?? 60} days`,
      columns: [{ key: "lot", header: "Lot" }, { key: "item", header: "Item" }, { key: "expiry", header: "Expiry date" }, { key: "days", header: "Days left", numeric: true }, { key: "qty", header: "Quantity", numeric: true }, { key: "value", header: "Value (₹)", numeric: true }],
      rows: all.slice((page - 1) * pageSize, page * pageSize).map((x) => ({ lot: x.lot, item: x.itemName, expiry: ddmmyyyy(x.expiryDate), days: x.daysLeft, qty: qty(x.qtyMilli), value: x.valuePaise / 100, _href: `/items/${x.itemId}?field=${encodeURIComponent(x.fieldKey)}&value=${encodeURIComponent(x.lot)}` })),
      totalCount: all.length, page, pageSize,
    };
  }
  if (view === "register") {
    const f = fields.find((x) => x.key === p.fieldKey && NUMBER_JOBS.includes(x.job)) ?? fields.find((x) => NUMBER_JOBS.includes(x.job));
    if (!f) return { title: "Not yet billed", columns: [], rows: [], totalCount: 0, page, pageSize };
    const r = listRegister(db, businessId, f.key, { status: p.status ?? (f.job === "issued" ? "free" : undefined), search: p.search, page, pageSize, asOf: p.asOf });
    return {
      title: f.job === "issued" && (p.status ?? "free") === "free" ? `${f.label}: not yet billed` : `${f.label}: register`,
      columns: [{ key: "value", header: f.label }, { key: "status", header: "State" }, { key: "issued", header: "Entered on" }, { key: "age", header: "Days waiting", numeric: true }, { key: "party", header: "Party" }, { key: "bill", header: "Billed on" }, { key: "note", header: "Note" }],
      rows: r.rows.map((x) => ({ value: x.value, status: x.status === "used" ? "Billed" : "Not yet billed", issued: dmyOrBlank(x.issuedOn), age: x.ageDays, party: x.partyName ?? "", bill: x.voucherNumber ? `${x.voucherNumber}${x.usedOn ? ` (${ddmmyyyy(x.usedOn)})` : ""}` : "", note: x.note ?? "", _href: x.voucherId ? `/vouchers/${x.voucherId}` : null })),
      totalCount: r.totalCount, page, pageSize,
    };
  }
  if (view === "life") {
    const f = fields.find((x) => x.key === p.fieldKey) ?? fields.find((x) => x.job === "piece" || x.job === "lot");
    const value = (p.search ?? "").trim();
    if (!f || !value) return { title: "Movement of one lot or number", columns: [], rows: [], totalCount: 0, page, pageSize };
    const h = valueHistory(db, businessId, f.key, value);
    const words: Record<string, string> = { opening: "Opening stock", purchase: "Bought", sale: "Sold", sales_return: "Returned by customer", purchase_return: "Returned to supplier", adjustment_in: "Added", adjustment_out: "Removed" };
    return {
      title: `${f.label} ${value}`,
      columns: [{ key: "date", header: "Date" }, { key: "what", header: "What happened" }, { key: "item", header: "Item" }, { key: "qty", header: "Quantity", numeric: true }, { key: "party", header: "Party" }, { key: "bill", header: "Bill" }, { key: "rate", header: "Rate (₹)", numeric: true }],
      rows: h.map((x) => ({ date: ddmmyyyy(x.date), what: x.transferId ? (x.qtyMilli > 0 ? "Moved in" : "Moved out") : (words[x.movementType ?? ""] ?? "Stock entry"), item: x.itemName, qty: qty(x.qtyMilli), party: x.partyName ?? "", bill: x.voucherNumber ?? "", rate: x.rateTenK === null ? null : Math.round(x.rateTenK / 100) / 100, _href: x.voucherId ? `/vouchers/${x.voucherId}` : null })),
      totalCount: h.length, page: 1, pageSize: h.length || 1,
    };
  }
  // Stock by any tracked field, or by every combination.
  const s = trackedStock(db, businessId, { fieldKey: p.fieldKey || undefined, page, pageSize });
  const dims = s.fields.filter((f) => f.job !== "measure");
  const measures = s.fields.filter((f) => f.job === "measure");
  return {
    title: p.fieldKey ? `Stock by ${fields.find((f) => f.key === p.fieldKey)?.label ?? "field"}` : "Stock by tracked fields",
    columns: [{ key: "item", header: "Item" }, ...dims.map((d) => ({ key: `v_${d.key}`, header: d.label })), { key: "qty", header: "Quantity", numeric: true }, ...measures.map((m) => ({ key: `m_${m.key}`, header: m.label, numeric: true })), { key: "value", header: "Value (₹)", numeric: true }, { key: "since", header: "In stock since" }],
    rows: s.rows.map((r) => ({ item: r.itemName, ...Object.fromEntries(dims.map((d) => [`v_${d.key}`, r.values[d.key] ?? ""])), qty: qty(r.qtyMilli), ...Object.fromEntries(measures.map((m) => [`m_${m.key}`, qty(r.measures[m.key] ?? 0)])), value: r.valuePaise / 100, since: dmyOrBlank(r.firstIn), _href: `/items/${r.itemId}` })),
    totalCount: s.totalCount, page, pageSize,
  };
}

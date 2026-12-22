import { sqliteOf, type AppDb } from "@/db/index.ts";
import { newId, writeAuditLog } from "../accounting/engine.ts";
import { isValidIsoDate } from "../accounting/dates.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import type { FeatureSwitches } from "../customisation/defaults.ts";

/**
 * Stage 9: the report builder. The user picks what to report on, which columns to show, how to
 * filter and group it, and optionally an earlier period to compare with; the choice can be saved
 * as a named view. Every field offered here is on a fixed list, so what the user picks is never
 * placed into a query as text. Only posted vouchers are read; nothing is written to the books.
 */

export type Dataset = "lines" | "vouchers";
export type FieldKind = "text" | "date" | "money" | "qty" | "number" | "percent";
export type CompareMode = "none" | "previous_period" | "previous_year";

interface FieldDef {
  key: string;
  label: string;
  kind: FieldKind;
  /** The SQL that yields this field. Fixed text; never built from what the user typed. */
  sql: string;
  measure?: boolean;
  /** Can be grouped by. */
  groupable?: boolean;
  /** Only when rows are grouped (for example a count of bills). */
  groupOnly?: boolean;
  /** Shown only while this feature is switched on. */
  feature?: keyof FeatureSwitches;
}

const SIGN = "(CASE WHEN v.voucher_type IN ('credit_note', 'debit_note') THEN -1 ELSE 1 END)";
const TYPE_LABEL = `(CASE v.voucher_type WHEN 'sales' THEN 'Sales invoice' WHEN 'bill_of_supply' THEN 'Bill of supply' WHEN 'credit_note' THEN 'Credit note'
  WHEN 'purchase' THEN 'Purchase bill' WHEN 'debit_note' THEN 'Debit note' WHEN 'receipt' THEN 'Receipt' WHEN 'payment' THEN 'Payment'
  WHEN 'journal' THEN 'Journal' WHEN 'contra' THEN 'Contra' ELSE v.voucher_type END)`;

const COMMON_DIMENSIONS: FieldDef[] = [
  { key: "date", label: "Date", kind: "date", sql: "v.voucher_date", groupable: true },
  { key: "month", label: "Month", kind: "text", sql: "substr(v.voucher_date, 1, 7)", groupable: true },
  { key: "number", label: "Voucher no.", kind: "text", sql: "v.voucher_number" },
  { key: "type", label: "Kind", kind: "text", sql: TYPE_LABEL, groupable: true },
  { key: "party", label: "Party", kind: "text", sql: "COALESCE(p.name, '')", groupable: true },
  { key: "state", label: "Party state code", kind: "text", sql: "COALESCE(p.state_code, '')", groupable: true },
  { key: "gstin", label: "Party GSTIN", kind: "text", sql: "COALESCE(p.gstin, '')", feature: "gst" },
  { key: "costCentre", label: "Cost centre", kind: "text", sql: "COALESCE(c.name, 'Not assigned')", groupable: true, feature: "costCentres" },
];

const DATASETS: Record<Dataset, { label: string; from: string; types: string[]; defaultTypes: string[]; fields: FieldDef[]; billCount: string }> = {
  lines: {
    label: "Items sold and bought (one row per bill line)",
    from: `voucher_lines l JOIN vouchers v ON v.id = l.voucher_id LEFT JOIN parties p ON p.id = v.party_id LEFT JOIN items i ON i.id = l.item_id
           LEFT JOIN voucher_cost_centres vc ON vc.voucher_id = v.id LEFT JOIN cost_centres c ON c.id = vc.cost_centre_id`,
    types: ["sales", "bill_of_supply", "credit_note", "purchase", "debit_note"],
    defaultTypes: ["sales", "bill_of_supply", "credit_note"],
    billCount: "COUNT(DISTINCT v.id)",
    fields: [
      ...COMMON_DIMENSIONS,
      { key: "item", label: "Item", kind: "text", sql: "COALESCE(i.name, l.description, '')", groupable: true },
      { key: "hsn", label: "HSN/SAC", kind: "text", sql: "COALESCE(l.hsn_sac, '')", groupable: true, feature: "gst" },
      { key: "rate", label: "Rate", kind: "number", sql: "l.rate_ten_k / 10000.0" },
      { key: "qty", label: "Quantity", kind: "qty", sql: `${SIGN} * l.qty_milli`, measure: true },
      { key: "taxable", label: "Value before tax", kind: "money", sql: `${SIGN} * l.taxable_value_paise`, measure: true },
      { key: "gst", label: "GST", kind: "money", sql: `${SIGN} * (l.cgst_paise + l.sgst_paise + l.igst_paise + l.cess_paise)`, measure: true, feature: "gst" },
      { key: "total", label: "Total", kind: "money", sql: `${SIGN} * l.line_total_paise`, measure: true },
      { key: "bills", label: "Bills", kind: "number", sql: "COUNT(DISTINCT v.id)", measure: true, groupOnly: true },
    ],
  },
  vouchers: {
    label: "Bills and vouchers (one row per voucher)",
    from: `vouchers v LEFT JOIN parties p ON p.id = v.party_id
           LEFT JOIN voucher_cost_centres vc ON vc.voucher_id = v.id LEFT JOIN cost_centres c ON c.id = vc.cost_centre_id`,
    types: ["sales", "bill_of_supply", "credit_note", "purchase", "debit_note", "receipt", "payment", "journal", "contra"],
    defaultTypes: ["sales", "bill_of_supply", "credit_note"],
    billCount: "COUNT(*)",
    fields: [
      ...COMMON_DIMENSIONS,
      { key: "narration", label: "Narration", kind: "text", sql: "COALESCE(v.narration, '')" },
      { key: "taxable", label: "Value before tax", kind: "money", sql: `${SIGN} * v.taxable_total_paise`, measure: true },
      { key: "gst", label: "GST", kind: "money", sql: `${SIGN} * (v.cgst_total_paise + v.sgst_total_paise + v.igst_total_paise + v.cess_total_paise)`, measure: true, feature: "gst" },
      { key: "total", label: "Total", kind: "money", sql: `${SIGN} * v.grand_total_paise`, measure: true },
      { key: "bills", label: "Vouchers", kind: "number", sql: "COUNT(*)", measure: true, groupOnly: true },
    ],
  },
};

/** Receipts, payments, journals and contras together are the day book, which needs access to the accounts reports. */
const ACCOUNTS_ONLY_TYPES = ["receipt", "payment", "journal", "contra"];

/** True when a report reads kinds of entry that only someone with the accounts reports may see. */
export function definitionNeedsAccountsAccess(def: Pick<ReportDefinition, "filters">): boolean {
  return def.filters.voucherTypes.some((t) => ACCOUNTS_ONLY_TYPES.includes(t));
}

export const VOUCHER_TYPE_NAMES: Record<string, string> = {
  sales: "Sales invoices",
  bill_of_supply: "Bills of supply",
  credit_note: "Credit notes (sales returns)",
  purchase: "Purchase bills",
  debit_note: "Debit notes (purchase returns)",
  receipt: "Receipts",
  payment: "Payments",
  journal: "Journals",
  contra: "Contra entries",
};

export interface ReportDefinition {
  dataset: Dataset;
  /** Columns to show, in order. In a grouped report only the measures among them are used. */
  columns: string[];
  /** A field to group by, or null for one row per line or voucher. */
  groupBy: string | null;
  filters: {
    fromDate: string;
    toDate: string;
    voucherTypes: string[];
    partyId?: string | null;
    itemId?: string | null;
    /** The names shown for the chosen party and item when a saved view is reopened. Display only. */
    partyLabel?: string | null;
    itemLabel?: string | null;
    costCentreId?: string | null;
    /** Bills whose total is at least / at most this. */
    minTotalPaise?: number | null;
    maxTotalPaise?: number | null;
  };
  compare: CompareMode;
  sort?: { key: string; dir: "asc" | "desc" } | null;
}

function fieldsFor(dataset: Dataset, features: FeatureSwitches): FieldDef[] {
  return DATASETS[dataset].fields.filter((f) => !f.feature || features[f.feature]);
}

/** What the builder screen offers, with switched-off features left out. */
export function getBuilderOptions(features: FeatureSwitches, opts: { accountsAccess?: boolean } = {}) {
  const offered = (t: string) => opts.accountsAccess !== false || !ACCOUNTS_ONLY_TYPES.includes(t);
  return (Object.keys(DATASETS) as Dataset[]).map((key) => ({
    key,
    label: DATASETS[key].label,
    voucherTypes: DATASETS[key].types.filter(offered).map((t) => ({ key: t, label: VOUCHER_TYPE_NAMES[t]! })),
    defaultTypes: DATASETS[key].defaultTypes,
    fields: fieldsFor(key, features).map((f) => ({ key: f.key, label: f.label, kind: f.kind, measure: Boolean(f.measure), groupable: Boolean(f.groupable), groupOnly: Boolean(f.groupOnly) })),
  }));
}

const MAX_PAISE = 99_99_99_999_00;

/** Checks a definition and fills in defaults. Throws a plain message when something does not fit. */
export function normaliseDefinition(input: unknown, features: FeatureSwitches): ReportDefinition {
  const raw = (input ?? {}) as { dataset?: unknown; columns?: unknown; groupBy?: unknown; compare?: unknown; sort?: { key?: unknown; dir?: unknown } | null; filters?: Partial<ReportDefinition["filters"]> | null };
  if (raw.dataset !== undefined && raw.dataset !== "lines" && raw.dataset !== "vouchers") throw new ValidationError("Choose what to report on.");
  const dataset: Dataset = raw.dataset === "vouchers" ? "vouchers" : "lines";
  const ds = DATASETS[dataset];
  const fields = fieldsFor(dataset, features);
  const byKey = new Map(fields.map((f) => [f.key, f]));

  // A field that exists but belongs to a switched-off feature is quietly left out, so a view saved
  // while the feature was on still opens. A name that was never a field is refused.
  const everyField = new Map(ds.fields.map((x) => [x.key, x]));
  let groupBy = raw.groupBy ? String(raw.groupBy) : null;
  if (groupBy && !everyField.get(groupBy)?.groupable) throw new ValidationError("Choose a grouping from the list.");
  if (groupBy && !byKey.has(groupBy)) groupBy = null;

  const named = Array.isArray(raw.columns) ? [...new Set(raw.columns.map(String))] : [];
  if (named.some((k) => !everyField.has(k))) throw new ValidationError("Choose columns from the list.");
  const asked = named.filter((k) => byKey.has(k));
  let columns = asked.filter((k) => (groupBy ? byKey.get(k)!.measure : !byKey.get(k)!.groupOnly));
  if (groupBy && columns.length === 0) columns = ["total"];
  if (!groupBy && columns.length === 0) columns = dataset === "lines" ? ["date", "number", "party", "item", "qty", "total"] : ["date", "number", "type", "party", "total"];
  if (columns.length > 12) throw new ValidationError("Choose up to 12 columns.");

  const f: Partial<ReportDefinition["filters"]> = raw.filters ?? {};
  const fromDate = String(f.fromDate ?? "");
  const toDate = String(f.toDate ?? "");
  if (!isValidIsoDate(fromDate) || !isValidIsoDate(toDate)) throw new ValidationError("Enter the dates to report on.");
  if (fromDate > toDate) throw new ValidationError("The first date must not be after the last date.");
  const types: string[] = Array.isArray(f.voucherTypes) && f.voucherTypes.length ? [...new Set(f.voucherTypes.map((t) => String(t)))] : [...ds.defaultTypes];
  if (types.some((t) => !ds.types.includes(t))) throw new ValidationError("Choose the kinds of entry from the list.");
  const amount = (v: unknown, label: string): number | null => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new ValidationError(`${label} must be an amount of 0 or more.`);
    if (n > MAX_PAISE) throw new ValidationError("Amount is too large. The maximum is ₹99,99,99,999.");
    return n;
  };
  const minTotalPaise = amount(f.minTotalPaise, "The smallest bill total");
  const maxTotalPaise = amount(f.maxTotalPaise, "The largest bill total");
  if (minTotalPaise !== null && maxTotalPaise !== null && minTotalPaise > maxTotalPaise) throw new ValidationError("The smallest bill total must not be more than the largest.");

  let compare: CompareMode = raw.compare === "previous_period" || raw.compare === "previous_year" ? raw.compare : "none";
  // A comparison needs a grouping; when the grouping went with a switched-off feature, so does the comparison.
  if (compare !== "none" && !groupBy && raw.groupBy) compare = "none";
  if (compare !== "none") {
    if (!groupBy) throw new ValidationError("To compare with an earlier period, group the report first.");
    if (groupBy === "date") throw new ValidationError("A report grouped by date cannot be compared with an earlier period. Group it by month or by something else.");
    if (groupBy === "month" && compare === "previous_period") throw new ValidationError("A report grouped by month can be compared with the same months of the previous year.");
  }

  let sort: ReportDefinition["sort"] = null;
  if (raw.sort && typeof raw.sort === "object") {
    const key = String(raw.sort.key ?? "");
    const allowed = groupBy ? ["group", ...columns] : columns;
    if (allowed.includes(key)) sort = { key, dir: raw.sort.dir === "asc" ? "asc" : "desc" };
  }

  return {
    dataset,
    columns,
    groupBy,
    filters: {
      fromDate,
      toDate,
      voucherTypes: types,
      partyId: f.partyId ? String(f.partyId) : null,
      itemId: dataset === "lines" && f.itemId ? String(f.itemId) : null,
      partyLabel: f.partyId && f.partyLabel ? String(f.partyLabel).slice(0, 160) : null,
      itemLabel: dataset === "lines" && f.itemId && f.itemLabel ? String(f.itemLabel).slice(0, 160) : null,
      costCentreId: features.costCentres && f.costCentreId ? String(f.costCentreId) : null,
      minTotalPaise,
      maxTotalPaise,
    },
    compare,
    sort,
  };
}

export interface ReportColumn {
  key: string;
  label: string;
  kind: FieldKind;
}

export interface ReportResult {
  columns: ReportColumn[];
  /** Amounts are in paise and quantities in thousandths, as stored; the screen and the Excel file format them. */
  rows: Array<Record<string, string | number | null>>;
  totals: Record<string, number>;
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  period: { fromDate: string; toDate: string };
  comparePeriod: { fromDate: string; toDate: string } | null;
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** The same day `years` away. With `endOfFebruary`, the last day of February stays the last day of February. */
function shiftYears(iso: string, years: number, endOfFebruary = false): string {
  const from = Number(iso.slice(0, 4));
  const y = from + years;
  const rest = iso.slice(4);
  if (rest === "-02-29" || (endOfFebruary && rest === "-02-28" && !isLeap(from))) return `${y}-02-${isLeap(y) ? "29" : "28"}`;
  return `${y}${rest}`;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The earlier period a report is compared with. */
export function comparisonPeriod(def: ReportDefinition): { fromDate: string; toDate: string } | null {
  const { fromDate, toDate } = def.filters;
  // A period that ends on the last day of February ends on the last day of February a year earlier too.
  if (def.compare === "previous_year") return { fromDate: shiftYears(fromDate, -1), toDate: shiftYears(toDate, -1, true) };
  if (def.compare === "previous_period") {
    const days = Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86_400_000) + 1;
    return { fromDate: addDays(fromDate, -days), toDate: addDays(fromDate, -1) };
  }
  return null;
}

function whereOf(def: ReportDefinition, businessId: string, period: { fromDate: string; toDate: string }): { sql: string; args: unknown[] } {
  const parts = ["v.business_id = ?", "v.status = 'posted'", "v.voucher_date >= ?", "v.voucher_date <= ?", `v.voucher_type IN (${def.filters.voucherTypes.map(() => "?").join(", ")})`];
  const args: unknown[] = [businessId, period.fromDate, period.toDate, ...def.filters.voucherTypes];
  if (def.filters.partyId) {
    parts.push("v.party_id = ?");
    args.push(def.filters.partyId);
  }
  if (def.filters.itemId) {
    parts.push("l.item_id = ?");
    args.push(def.filters.itemId);
  }
  if (def.filters.costCentreId) {
    parts.push("vc.cost_centre_id = ?");
    args.push(def.filters.costCentreId);
  }
  if (def.filters.minTotalPaise !== null && def.filters.minTotalPaise !== undefined) {
    parts.push("v.grand_total_paise >= ?");
    args.push(def.filters.minTotalPaise);
  }
  if (def.filters.maxTotalPaise !== null && def.filters.maxTotalPaise !== undefined) {
    parts.push("v.grand_total_paise <= ?");
    args.push(def.filters.maxTotalPaise);
  }
  return { sql: parts.join(" AND "), args };
}

/** The most rows a grouped report or an Excel file will hold. */
const MAX_ROWS = 50_000;

/**
 * Runs a report. `page` and `pageSize` page the result; pass `all: true` for an export.
 * `features` decides which fields exist, so a switched-off feature cannot be reported on.
 */
export function runReport(
  db: AppDb,
  businessId: string,
  input: unknown,
  features: FeatureSwitches,
  opts: { page?: number; pageSize?: number; all?: boolean } = {}
): ReportResult {
  const def = normaliseDefinition(input, features);
  const ds = DATASETS[def.dataset];
  const byKey = new Map(fieldsFor(def.dataset, features).map((f) => [f.key, f]));
  const sqlite = sqliteOf(db);
  const pageSize = opts.all ? MAX_ROWS : Math.min(200, Math.max(1, Math.floor(opts.pageSize ?? 50)));
  const page = opts.all ? 1 : Math.max(1, Math.floor(opts.page ?? 1));
  const period = { fromDate: def.filters.fromDate, toDate: def.filters.toDate };
  const where = whereOf(def, businessId, period);
  const measureSql = (f: FieldDef) => (f.groupOnly ? f.sql : `COALESCE(SUM(${f.sql}), 0)`);

  if (!def.groupBy) {
    const cols = def.columns.map((k) => byKey.get(k)!);
    const select = cols.map((f, i) => `${f.sql} AS c${i}`).join(", ");
    const sortIdx = def.sort ? def.columns.indexOf(def.sort.key) : -1;
    const tie = def.dataset === "lines" ? "v.voucher_date DESC, v.voucher_number DESC, l.line_no" : "v.voucher_date DESC, v.voucher_number DESC";
    const order = sortIdx >= 0 ? `c${sortIdx} ${def.sort!.dir === "asc" ? "ASC" : "DESC"}, ${tie}` : tie;
    const totalCount = (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${ds.from} WHERE ${where.sql}`).get(...where.args) as { n: number }).n;
    const data = sqlite
      .prepare(`SELECT ${select} FROM ${ds.from} WHERE ${where.sql} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...where.args, pageSize, (page - 1) * pageSize) as Array<Record<string, string | number | null>>;
    const measures = cols.filter((f) => f.measure);
    const totals: Record<string, number> = {};
    if (measures.length) {
      const t = sqlite.prepare(`SELECT ${measures.map((f, i) => `${measureSql(f)} AS m${i}`).join(", ")} FROM ${ds.from} WHERE ${where.sql}`).get(...where.args) as Record<string, number>;
      measures.forEach((f, i) => (totals[f.key] = Number(t[`m${i}`] ?? 0)));
    }
    return {
      columns: cols.map((f) => ({ key: f.key, label: f.label, kind: f.kind })),
      rows: data.map((r) => Object.fromEntries(cols.map((f, i) => [f.key, r[`c${i}`] ?? null]))),
      totals,
      totalCount,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      period,
      comparePeriod: null,
    };
  }

  // Grouped: one row per group, each chosen measure added up.
  const group = byKey.get(def.groupBy)!;
  const measures = def.columns.map((k) => byKey.get(k)!);
  const grouped = (w: { sql: string; args: unknown[] }) =>
    sqlite
      .prepare(`SELECT ${group.sql} AS g, ${measures.map((f, i) => `${measureSql(f)} AS m${i}`).join(", ")} FROM ${ds.from} WHERE ${w.sql} GROUP BY g LIMIT ${MAX_ROWS}`)
      .all(...w.args) as Array<Record<string, string | number | null>>;
  const current = grouped(where);
  const comparePeriod = comparisonPeriod(def);
  const primary = measures[0]!;
  const columns: ReportColumn[] = [{ key: "group", label: group.label, kind: group.kind }, ...measures.map((f) => ({ key: f.key, label: f.label, kind: f.kind }))];
  const rowsByKey = new Map<string, Record<string, string | number | null>>();
  for (const r of current) {
    const row: Record<string, string | number | null> = { group: r.g ?? "" };
    measures.forEach((f, i) => (row[f.key] = Number(r[`m${i}`] ?? 0)));
    rowsByKey.set(String(r.g ?? ""), row);
  }
  if (comparePeriod) {
    columns.push({ key: "previous", label: `${primary.label}, earlier period`, kind: primary.kind });
    columns.push({ key: "change", label: "Change", kind: primary.kind });
    columns.push({ key: "changePct", label: "Change %", kind: "percent" });
    const before = grouped(whereOf(def, businessId, comparePeriod));
    for (const r of before) {
      // Months of the earlier year line up with the same months of this year.
      let key = String(r.g ?? "");
      if (def.groupBy === "month" && def.compare === "previous_year") key = `${Number(key.slice(0, 4)) + 1}${key.slice(4)}`;
      const row = rowsByKey.get(key) ?? { group: key, ...Object.fromEntries(measures.map((f) => [f.key, 0])) };
      row.previous = Number(r.m0 ?? 0);
      rowsByKey.set(key, row);
    }
    for (const row of rowsByKey.values()) {
      const prev = Number(row.previous ?? 0);
      const now = Number(row[primary.key] ?? 0);
      row.previous = prev;
      row.change = now - prev;
      // Hundredths of a percent; no percentage when there was nothing to compare with.
      row.changePct = prev !== 0 ? Math.round(((now - prev) * 10000) / Math.abs(prev)) : null;
    }
  }
  const all = [...rowsByKey.values()];
  const sortKey = def.sort?.key ?? (def.groupBy === "month" || def.groupBy === "date" ? "group" : primary.key);
  const dir = def.sort ? (def.sort.dir === "asc" ? 1 : -1) : sortKey === "group" ? 1 : -1;
  all.sort((a, b) => {
    const x = a[sortKey];
    const y = b[sortKey];
    const cmp = typeof x === "number" && typeof y === "number" ? x - y : String(x ?? "").localeCompare(String(y ?? ""));
    return cmp !== 0 ? cmp * dir : String(a.group ?? "").localeCompare(String(b.group ?? ""));
  });
  const totals: Record<string, number> = {};
  for (const c of columns) {
    if (c.key === "group" || c.key === "changePct") continue;
    totals[c.key] = all.reduce((s, r) => s + Number(r[c.key] ?? 0), 0);
  }
  // A count of distinct bills cannot be added across groups (a bill may fall in several); count it once.
  if (measures.some((f) => f.key === "bills")) {
    const countBills = (w: { sql: string; args: unknown[] }) => (sqlite.prepare(`SELECT ${ds.billCount} AS n FROM ${ds.from} WHERE ${w.sql}`).get(...w.args) as { n: number }).n;
    totals.bills = countBills(where);
    // When Bills is the figure being compared, its earlier total and change are counted the same way.
    if (comparePeriod && primary.key === "bills") {
      totals.previous = countBills(whereOf(def, businessId, comparePeriod));
      totals.change = totals.bills - totals.previous;
    }
  }
  return {
    columns,
    rows: all.slice((page - 1) * pageSize, page * pageSize),
    totals,
    totalCount: all.length,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(all.length / pageSize)),
    period,
    comparePeriod,
  };
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A month is kept as 2026-04 so it sorts; people are shown "Apr 2026". Anything else is returned as it is. */
export function monthInWords<T>(v: T): T | string {
  return typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v) ? `${MONTH_NAMES[Number(v.slice(5)) - 1]} ${v.slice(0, 4)}` : v;
}

/** A result ready for an Excel sheet: rupees, quantities and percentages as ordinary numbers. */
export function reportToSheet(result: ReportResult): { columns: Array<{ header: string; key: string; width: number }>; rows: Array<Record<string, string | number | null>> } {
  const conv = (kind: FieldKind, v: string | number | null): string | number | null => {
    if (v === null || v === undefined) return null;
    if (kind === "money") return Number(v) / 100;
    if (kind === "qty") return Number(v) / 1000;
    if (kind === "percent") return Number(v) / 100;
    if (kind === "date") return `${String(v).slice(8, 10)}/${String(v).slice(5, 7)}/${String(v).slice(0, 4)}`;
    return monthInWords(v);
  };
  const rows = result.rows.map((r) => Object.fromEntries(result.columns.map((c) => [c.key, conv(c.kind, r[c.key] ?? null)])));
  if (Object.keys(result.totals).length) {
    rows.push(Object.fromEntries(result.columns.map((c, i) => [c.key, i === 0 && !(c.key in result.totals) ? "Total" : c.key in result.totals ? conv(c.kind, result.totals[c.key]!) : null])));
  }
  return { columns: result.columns.map((c) => ({ header: c.label, key: c.key, width: c.kind === "text" ? 28 : 16 })), rows };
}

/* ------------------------------------------------------------------------------------------ */
/* Saved views                                                                                 */
/* ------------------------------------------------------------------------------------------ */

export interface SavedView {
  id: string;
  name: string;
  definition: ReportDefinition;
  updatedAt: string;
}

export function listSavedViews(db: AppDb, businessId: string): SavedView[] {
  const rows = sqliteOf(db).prepare("SELECT id, name, definition_json AS d, updated_at AS updatedAt FROM report_views WHERE business_id = ? ORDER BY name").all(businessId) as Array<{
    id: string;
    name: string;
    d: string;
    updatedAt: string;
  }>;
  return rows.map((r) => ({ id: r.id, name: r.name, definition: JSON.parse(r.d) as ReportDefinition, updatedAt: r.updatedAt }));
}

/**
 * The saved views a person can actually run. Without the accounts reports, receipts, payments,
 * journals and contras are taken out of a view; a view left with nothing is not offered.
 */
export function listSavedViewsFor(db: AppDb, businessId: string, opts: { accountsAccess: boolean }): SavedView[] {
  const all = listSavedViews(db, businessId);
  if (opts.accountsAccess) return all;
  const out: SavedView[] = [];
  for (const v of all) {
    const allowed = v.definition.filters.voucherTypes.filter((t) => !ACCOUNTS_ONLY_TYPES.includes(t));
    if (allowed.length === 0) continue;
    out.push({ ...v, definition: { ...v.definition, filters: { ...v.definition.filters, voucherTypes: allowed } } });
  }
  return out;
}

/** Saves a view under a name. Saving again under the same name replaces it only when `replace` is set. */
export function saveView(db: AppDb, businessId: string, input: { name: string; definition: unknown; replace?: boolean }, features: FeatureSwitches, savedBy?: string): SavedView {
  const name = (input.name ?? "").trim();
  if (!name) throw new ValidationError("Enter a name for the view.");
  if (name.length > 60) throw new ValidationError("The name can be up to 60 characters.");
  const definition = normaliseDefinition(input.definition, features);
  const sqlite = sqliteOf(db);
  const existing = sqlite.prepare("SELECT id FROM report_views WHERE business_id = ? AND name = ?").get(businessId, name) as { id: string } | undefined;
  const now = new Date().toISOString();
  let id: string;
  if (existing) {
    if (!input.replace) throw new ConflictError(`A view named "${name}" already exists. Save it again to replace it, or choose another name.`);
    id = existing.id;
    sqlite.prepare("UPDATE report_views SET definition_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(definition), now, id);
  } else {
    id = newId("view");
    sqlite
      .prepare("INSERT INTO report_views (id, business_id, name, definition_json, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, businessId, name, JSON.stringify(definition), savedBy ?? null, now, now);
  }
  writeAuditLog(db, { businessId, entityType: "report_view", entityId: id, action: existing ? "alter" : "create", reason: `Report view saved: ${name}` });
  return { id, name, definition, updatedAt: now };
}

export function deleteView(db: AppDb, businessId: string, id: string): void {
  const row = sqliteOf(db).prepare("SELECT name FROM report_views WHERE id = ? AND business_id = ?").get(id, businessId) as { name: string } | undefined;
  if (!row) throw new NotFoundError("That view no longer exists.");
  sqliteOf(db).prepare("DELETE FROM report_views WHERE id = ?").run(id);
  writeAuditLog(db, { businessId, entityType: "report_view", entityId: id, action: "delete", reason: `Report view removed: ${row.name}` });
}

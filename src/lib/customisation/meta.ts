import {
  formatBps,
  formatDateDDMMYYYY,
  formatINR,
  formatQty,
  formatRate,
} from "../accounting/money.ts";
import type { ComputedChargeLine } from "./charges.ts";

/** Optional built-in line details that carry no accounting effect of their own (except free quantity, which moves stock). */
export interface LineExtras {
  freeQtyMilli?: number;
  mrpPaise?: number;
  discountBps?: number;
  batchNo?: string;
  expiryDate?: string;
  serialNo?: string;
  godown?: string;
  /** Stage 5: the batch's manufacturing date and the warranty end date of a serial-numbered sale. */
  mfgDate?: string;
  warrantyUntil?: string;
  /** Quantity as typed in a pack unit (2 BOX); the line quantity itself is always in the item's own unit. */
  altUnitCode?: string;
  altQtyMilli?: number;
}

export interface LineCustomData {
  fields: Record<string, unknown>;
  extras: LineExtras;
}

export function parseLineCustom(raw: string | null | undefined): LineCustomData {
  if (!raw) return { fields: {}, extras: {} };
  try {
    const parsed = JSON.parse(raw) as { fields?: unknown; extras?: unknown };
    const fields =
      parsed && typeof parsed.fields === "object" && parsed.fields !== null
        ? (parsed.fields as Record<string, unknown>)
        : {};
    const extras =
      parsed && typeof parsed.extras === "object" && parsed.extras !== null
        ? (parsed.extras as LineExtras)
        : {};
    return { fields, extras };
  } catch {
    return { fields: {}, extras: {} };
  }
}

function isBlank(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === "string" && v.trim() === "");
}

export function cleanCustomValues(
  values: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values ?? {})) {
    if (isBlank(v)) continue;
    out[k] = typeof v === "string" ? v.trim() : v;
  }
  return out;
}

export function cleanLineExtras(extras: LineExtras | null | undefined): LineExtras {
  const out: LineExtras = {};
  if (!extras) return out;
  if (extras.freeQtyMilli && extras.freeQtyMilli > 0) out.freeQtyMilli = Math.round(extras.freeQtyMilli);
  if (extras.mrpPaise && extras.mrpPaise > 0) out.mrpPaise = Math.round(extras.mrpPaise);
  if (extras.discountBps && extras.discountBps > 0) out.discountBps = Math.round(extras.discountBps);
  if (extras.batchNo?.trim()) out.batchNo = extras.batchNo.trim();
  if (extras.expiryDate?.trim()) out.expiryDate = extras.expiryDate.trim();
  if (extras.serialNo?.trim()) out.serialNo = extras.serialNo.trim();
  if (extras.godown?.trim()) out.godown = extras.godown.trim();
  if (extras.mfgDate?.trim()) out.mfgDate = extras.mfgDate.trim();
  if (extras.warrantyUntil?.trim()) out.warrantyUntil = extras.warrantyUntil.trim();
  if (extras.altUnitCode?.trim() && extras.altQtyMilli && extras.altQtyMilli > 0) {
    out.altUnitCode = extras.altUnitCode.trim().slice(0, 12);
    out.altQtyMilli = Math.round(extras.altQtyMilli);
  }
  return out;
}

export function serializeLineCustom(
  fields: Record<string, unknown> | null | undefined,
  extras: LineExtras | null | undefined
): string | null {
  const f = cleanCustomValues(fields);
  const x = cleanLineExtras(extras);
  if (Object.keys(f).length === 0 && Object.keys(x).length === 0) return null;
  return JSON.stringify({ fields: f, extras: x });
}

export interface ColumnSnapshot {
  key: string;
  label: string;
}

export interface FieldSnapshot {
  key: string;
  label: string;
  fieldType: string;
  showInPrint: boolean;
  /** A field with a job for stock or a document number: it has no column, so it is shown under the item. */
  under?: boolean;
}

/** What a voucher remembers about how it was entered, so it always opens and prints the same way. */
export interface VoucherMeta {
  customValues: Record<string, unknown>;
  headerFields: FieldSnapshot[];
  lineFields: FieldSnapshot[];
  columns: ColumnSnapshot[] | null;
  qtyFormula: string | null;
  charges: ComputedChargeLine[];
  title: string | null;
}

export function emptyVoucherMeta(): VoucherMeta {
  return {
    customValues: {},
    headerFields: [],
    lineFields: [],
    columns: null,
    qtyFormula: null,
    charges: [],
    title: null,
  };
}

export function parseVoucherMeta(raw: string | null | undefined): VoucherMeta {
  const base = emptyVoucherMeta();
  if (!raw) return base;
  try {
    const p = JSON.parse(raw) as Partial<VoucherMeta> | null;
    if (!p || typeof p !== "object") return base;
    return {
      customValues:
        p.customValues && typeof p.customValues === "object" ? p.customValues : {},
      headerFields: Array.isArray(p.headerFields) ? p.headerFields : [],
      lineFields: Array.isArray(p.lineFields) ? p.lineFields : [],
      columns: Array.isArray(p.columns) && p.columns.length > 0 ? p.columns : null,
      qtyFormula: typeof p.qtyFormula === "string" && p.qtyFormula.trim() ? p.qtyFormula : null,
      charges: Array.isArray(p.charges) ? p.charges : [],
      title: typeof p.title === "string" && p.title.trim() ? p.title : null,
    };
  } catch {
    return base;
  }
}

/** The line table every bill had before columns became a setting. Used for bills saved before then. */
export const LEGACY_ENTRY_COLUMNS: readonly ColumnSnapshot[] = [
  { key: "item", label: "Item" },
  { key: "hsn_sac", label: "HSN/SAC" },
  { key: "qty", label: "Qty" },
  { key: "rate", label: "Rate" },
  { key: "discount_amt", label: "Discount" },
  { key: "gst_pct", label: "GST %" },
  { key: "taxable_value", label: "Taxable" },
  { key: "line_total", label: "Total" },
];

export const NUMERIC_COLUMN_KEYS = new Set([
  "qty",
  "free_qty",
  "mrp",
  "rate",
  "discount_pct",
  "discount_amt",
  "gst_pct",
  "cess",
  "taxable_value",
  "line_total",
]);

export interface DisplayLine {
  description: string | null;
  hsnSac: string | null;
  qtyMilli: number;
  rateTenK: number;
  discountPaise: number;
  taxableValuePaise: number;
  gstRateBps: number;
  cessRateBps?: number;
  taxability?: string;
  isTaxInclusive?: boolean | number;
  lineTotalPaise: number;
  customValuesJson?: string | null;
  unitCode?: string | null;
  accountName?: string | null;
}

export function formatCustomValue(value: unknown, fieldType?: string): string {
  if (isBlank(value)) return "";
  if (fieldType === "boolean" || typeof value === "boolean") {
    return value === true || value === "true" || value === "yes" ? "Yes" : "No";
  }
  if (fieldType === "date" && typeof value === "string") return formatDateDDMMYYYY(value);
  return String(value);
}

const TAXABILITY_LABELS: Record<string, string> = {
  taxable: "Taxable",
  exempt: "Exempt",
  nil_rated: "Nil-rated",
  non_gst: "Non-GST",
};

const numbersOf = (v: unknown): string[] => (typeof v === "string" ? v.split(/[,;\n\t]+/).map((s) => s.trim()).filter(Boolean) : []);
/** True for a value that holds several numbers typed or scanned into one line. */
const manyNumbers = (v: unknown): boolean => typeof v === "string" && /[,;\n\t]/.test(v) && numbersOf(v).length > 1;
const numbersText = (v: unknown): string => numbersOf(v).join(", ");

/** Text for one cell of a saved bill line, for the detail screen, print and exports. */
export function formatLineCell(
  columnKey: string,
  line: DisplayLine,
  lineFields: readonly FieldSnapshot[] = []
): string {
  const custom = parseLineCustom(line.customValuesJson);
  const x = custom.extras;
  switch (columnKey) {
    case "item":
    case "description": {
      // Many numbers on one line (serial numbers, IMEIs) are listed under the item, so the
      // number columns stay narrow. One number stays in its own column.
      const under: string[] = [];
      if (manyNumbers(x.serialNo)) under.push(`Serial no.: ${numbersText(x.serialNo)}`);
      const short: string[] = [];
      for (const f of lineFields) {
        const v = custom.fields[f.key];
        if (!f.showInPrint) continue;
        if (manyNumbers(v)) under.push(`${f.label}: ${numbersText(v)}`);
        else if (f.under && !isBlank(v)) short.push(`${f.label}: ${formatCustomValue(v, f.fieldType)}`);
      }
      if (short.length > 0) under.unshift(short.join(" · "));
      return under.length > 0 ? `${line.description ?? ""}\n${under.join("\n")}` : (line.description ?? "");
    }
    case "hsn_sac":
      return line.hsnSac ?? "";
    case "qty":
      return formatQty(line.qtyMilli);
    case "free_qty":
      return x.freeQtyMilli ? formatQty(x.freeQtyMilli) : "";
    case "unit":
      return line.unitCode ?? "";
    case "mrp":
      return x.mrpPaise ? formatINR(x.mrpPaise, { showSymbol: false }) : "";
    case "rate":
      return formatRate(line.rateTenK);
    case "discount_pct":
      return x.discountBps ? formatBps(x.discountBps) : "";
    case "discount_amt":
      return line.discountPaise > 0 ? formatINR(line.discountPaise, { showSymbol: false }) : "";
    case "gst_pct":
      return formatBps(line.gstRateBps);
    case "cess":
      return line.cessRateBps ? formatBps(line.cessRateBps) : "";
    case "taxable_value":
      return formatINR(line.taxableValuePaise, { showSymbol: false });
    case "line_total":
      return formatINR(line.lineTotalPaise, { showSymbol: false });
    case "ledger":
      return line.accountName ?? "";
    case "tax_type":
      return TAXABILITY_LABELS[line.taxability ?? "taxable"] ?? "";
    case "tax_inclusive":
      return line.isTaxInclusive === true || line.isTaxInclusive === 1 ? "Yes" : "No";
    case "batch":
      return x.batchNo ?? "";
    case "expiry":
      return x.expiryDate ? formatDateDDMMYYYY(x.expiryDate) : "";
    case "serial_no":
      return manyNumbers(x.serialNo) ? `${numbersOf(x.serialNo).length} (listed under the item)` : (x.serialNo ?? "");
    case "godown":
      return x.godown ?? "";
    case "mfg":
      return x.mfgDate ? formatDateDDMMYYYY(x.mfgDate) : "";
    case "warranty":
      return x.warrantyUntil ? formatDateDDMMYYYY(x.warrantyUntil) : "";
    case "alt_qty":
      return x.altUnitCode && x.altQtyMilli ? `${formatQty(x.altQtyMilli)} ${x.altUnitCode}` : "";
    default:
      if (columnKey.startsWith("cf:")) {
        const key = columnKey.slice(3);
        const def = lineFields.find((f) => f.key === key);
        if (manyNumbers(custom.fields[key])) return `${numbersOf(custom.fields[key]).length} (listed under the item)`;
        return formatCustomValue(custom.fields[key], def?.fieldType);
      }
      return "";
  }
}

/** All human-readable custom text on a voucher or master record, for search. */
export function customValuesSearchText(values: Record<string, unknown>): string {
  return Object.values(values)
    .filter((v) => !isBlank(v) && typeof v !== "boolean")
    .map((v) => String(v))
    .join(" ")
    .toLowerCase();
}

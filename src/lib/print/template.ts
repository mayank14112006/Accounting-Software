import { parseLineCustom, type ColumnSnapshot, type VoucherMeta } from "../customisation/meta.ts";
import type { ComputedChargeLine } from "../customisation/charges.ts";

/** Everything a saved print template decides. Read by the print page and the designer preview. */
export type PaperSize = "a4" | "a5" | "thermal_2in" | "thermal_3in" | "thermal_4in";

export interface PrintColumnConfig {
  key: string;
  label: string;
  /** Share of the table width in percent; 0 lets the column size itself. */
  widthPct: number;
  visible: boolean;
}

export interface PrintBlocks {
  bankDetails: boolean;
  upiQr: boolean;
  terms: boolean;
  amountInWords: boolean;
  taxBreakup: boolean;
  hsnSummary: boolean;
  customHeaderFields: boolean;
  transportDetails: boolean;
  receivedBalance: boolean;
  youSaved: boolean;
}

export interface PrintTemplateConfig {
  paper: PaperSize;
  orientation: "portrait" | "landscape";
  /** "bill" prints the columns each bill was entered with; "custom" prints the columns chosen here. */
  columnsMode: "bill" | "custom";
  columns: PrintColumnConfig[];
  minRows: number;
  repeatHeader: boolean;
  accentColor: string;
  fontSize: "small" | "medium" | "large";
  logo: string | null;
  headerImage: string | null;
  footerImage: string | null;
  signatureImage: string | null;
  watermarkText: string;
  watermarkImage: string | null;
  headerText: string;
  footerText: string;
  terms: string;
  blocks: PrintBlocks;
  /** Keys of the business's own bill-top fields that belong in the transport box. */
  transportFieldKeys: string[];
  copies: number;
  showCopyLabels: boolean;
  copyLabels: string[];
}

export const PAPER_OPTIONS: ReadonlyArray<{ key: PaperSize; label: string; widthMm: number; heightMm: number }> = [
  { key: "a4", label: "A4", widthMm: 210, heightMm: 297 },
  { key: "a5", label: "A5", widthMm: 148, heightMm: 210 },
  { key: "thermal_2in", label: "Thermal 2 inch (58 mm)", widthMm: 58, heightMm: 0 },
  { key: "thermal_3in", label: "Thermal 3 inch (80 mm)", widthMm: 80, heightMm: 0 },
  { key: "thermal_4in", label: "Thermal 4 inch (104 mm)", widthMm: 104, heightMm: 0 },
];

export const PRINT_COLUMN_OPTIONS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "item", label: "Item" },
  { key: "hsn_sac", label: "HSN/SAC" },
  { key: "qty", label: "Qty" },
  { key: "free_qty", label: "Free Qty" },
  { key: "unit", label: "Unit" },
  { key: "mrp", label: "MRP" },
  { key: "rate", label: "Rate" },
  { key: "discount_pct", label: "Disc %" },
  { key: "discount_amt", label: "Disc Amt" },
  { key: "taxable_value", label: "Taxable" },
  { key: "gst_pct", label: "GST %" },
  { key: "tax_amount", label: "Tax Amt" },
  { key: "cess", label: "Cess %" },
  { key: "line_total", label: "Total" },
  { key: "batch", label: "Batch" },
  { key: "mfg", label: "Mfg. Date" },
  { key: "expiry", label: "Expiry" },
  { key: "serial_no", label: "Serial No." },
  { key: "warranty", label: "Warranty Till" },
  { key: "godown", label: "Godown" },
  { key: "alt_qty", label: "Packs" },
];

export const DEFAULT_COPY_LABELS = [
  "Original for Recipient",
  "Duplicate for Transporter",
  "Triplicate for Supplier",
  "Extra Copy",
];

const DEFAULT_CUSTOM_VISIBLE = new Set(["item", "hsn_sac", "qty", "rate", "gst_pct", "line_total"]);
const THERMAL_VISIBLE = new Set(["item", "qty", "rate", "line_total"]);
/** About 300 KB of picture once encoded; keeps a template quick to load and save. */
export const MAX_IMAGE_CHARS = 420_000;

export function isThermalPaper(paper: PaperSize): boolean {
  return paper.startsWith("thermal");
}

export function paperSizeMm(config: Pick<PrintTemplateConfig, "paper" | "orientation">) {
  const p = PAPER_OPTIONS.find((x) => x.key === config.paper) ?? PAPER_OPTIONS[0]!;
  if (isThermalPaper(p.key) || config.orientation === "portrait") {
    return { widthMm: p.widthMm, heightMm: p.heightMm };
  }
  return { widthMm: p.heightMm, heightMm: p.widthMm };
}

/** The `@page` rule for the printer. Thermal rolls have a fixed width and run as long as the bill. */
export function pageCss(config: Pick<PrintTemplateConfig, "paper" | "orientation">): string {
  const { widthMm } = paperSizeMm(config);
  if (isThermalPaper(config.paper)) return `@page { size: ${widthMm}mm auto; margin: 2mm; }`;
  const name = config.paper === "a5" ? "A5" : "A4";
  return `@page { size: ${name} ${config.orientation}; margin: 8mm; }`;
}

export function defaultPrintTemplateConfig(paper: PaperSize = "a4"): PrintTemplateConfig {
  const thermal = isThermalPaper(paper);
  return {
    paper,
    orientation: "portrait",
    columnsMode: "bill",
    columns: PRINT_COLUMN_OPTIONS.map((c) => ({
      key: c.key,
      label: c.label,
      widthPct: 0,
      visible: thermal ? THERMAL_VISIBLE.has(c.key) : DEFAULT_CUSTOM_VISIBLE.has(c.key),
    })),
    minRows: 0,
    repeatHeader: true,
    accentColor: "#0f5c6e",
    fontSize: "medium",
    logo: null,
    headerImage: null,
    footerImage: null,
    signatureImage: null,
    watermarkText: "",
    watermarkImage: null,
    headerText: "",
    footerText: "Subject to local jurisdiction. Thank you for your business.",
    terms: "",
    blocks: {
      bankDetails: !thermal,
      upiQr: true,
      terms: false,
      amountInWords: !thermal,
      taxBreakup: true,
      hsnSummary: false,
      customHeaderFields: true,
      transportDetails: false,
      receivedBalance: false,
      youSaved: false,
    },
    transportFieldKeys: [],
    copies: 1,
    showCopyLabels: false,
    copyLabels: DEFAULT_COPY_LABELS.slice(0, 3),
  };
}

function cleanImage(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  if (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v)) return null;
  if (v.length > MAX_IMAGE_CHARS) return null;
  return v;
}

function cleanText(v: unknown, max: number): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

/** Turns whatever was saved or sent into a complete, safe template. Unknown values fall back to defaults. */
export function normalizePrintTemplateConfig(raw: unknown): PrintTemplateConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const paper = PAPER_OPTIONS.some((p) => p.key === r.paper) ? (r.paper as PaperSize) : "a4";
  const base = defaultPrintTemplateConfig(paper);

  const columns: PrintColumnConfig[] = [];
  const seen = new Set<string>();
  if (Array.isArray(r.columns)) {
    for (const c of r.columns as Array<Record<string, unknown>>) {
      if (!c || typeof c.key !== "string" || seen.has(c.key)) continue;
      const known = PRINT_COLUMN_OPTIONS.find((o) => o.key === c.key);
      if (!known && !/^cf:[a-z0-9_]{1,60}$/.test(c.key)) continue;
      seen.add(c.key);
      const width = Number(c.widthPct);
      columns.push({
        key: c.key,
        label: cleanText(c.label, 40).trim() || known?.label || c.key.slice(3),
        widthPct: Number.isFinite(width) ? Math.min(80, Math.max(0, Math.round(width))) : 0,
        visible: c.visible === true,
      });
    }
  }
  for (const d of base.columns) if (!seen.has(d.key)) columns.push({ ...d, visible: columns.length === 0 ? d.visible : false });

  const rb = (r.blocks && typeof r.blocks === "object" ? r.blocks : {}) as Record<string, unknown>;
  const blocks = { ...base.blocks };
  for (const k of Object.keys(blocks) as Array<keyof PrintBlocks>) {
    if (typeof rb[k] === "boolean") blocks[k] = rb[k] as boolean;
  }

  const minRows = Number(r.minRows);
  const copies = Number(r.copies);
  const labels = Array.isArray(r.copyLabels)
    ? (r.copyLabels as unknown[]).map((l) => cleanText(l, 40).trim()).filter(Boolean).slice(0, 4)
    : [];

  return {
    paper,
    orientation: r.orientation === "landscape" && !isThermalPaper(paper) ? "landscape" : "portrait",
    columnsMode: r.columnsMode === "custom" ? "custom" : "bill",
    columns,
    minRows: Number.isFinite(minRows) ? Math.min(40, Math.max(0, Math.round(minRows))) : 0,
    repeatHeader: typeof r.repeatHeader === "boolean" ? r.repeatHeader : true,
    accentColor: typeof r.accentColor === "string" && /^#[0-9a-fA-F]{6}$/.test(r.accentColor) ? r.accentColor : base.accentColor,
    fontSize: r.fontSize === "small" || r.fontSize === "large" ? r.fontSize : "medium",
    logo: cleanImage(r.logo),
    headerImage: cleanImage(r.headerImage),
    footerImage: cleanImage(r.footerImage),
    signatureImage: cleanImage(r.signatureImage),
    watermarkText: cleanText(r.watermarkText, 40),
    watermarkImage: cleanImage(r.watermarkImage),
    headerText: cleanText(r.headerText, 200),
    footerText: typeof r.footerText === "string" ? r.footerText.slice(0, 300) : base.footerText,
    terms: cleanText(r.terms, 1500),
    blocks,
    transportFieldKeys: Array.isArray(r.transportFieldKeys)
      ? (r.transportFieldKeys as unknown[]).filter((k): k is string => typeof k === "string").slice(0, 20)
      : [],
    copies: Number.isFinite(copies) ? Math.min(4, Math.max(1, Math.round(copies))) : 1,
    showCopyLabels: r.showCopyLabels === true,
    copyLabels: labels.length > 0 ? labels : base.copyLabels,
  };
}

/** The columns a bill prints with under a template, in order, with optional widths. */
export interface PrintFeatureSwitches {
  gst?: boolean;
  batches?: boolean;
  godowns?: boolean;
  discounts?: boolean;
}

const COLUMN_FEATURE: Record<string, keyof PrintFeatureSwitches> = {
  hsn_sac: "gst",
  gst_pct: "gst",
  tax_amount: "gst",
  tax_inclusive: "gst",
  taxable_value: "gst",
  cess: "gst",
  tax_type: "gst",
  batch: "batches",
  mfg: "batches",
  expiry: "batches",
  godown: "godowns",
  discount_pct: "discounts",
  discount_amt: "discounts",
};

function columnSwitchedOff(key: string, features?: PrintFeatureSwitches, billCarries?: PrintFeatureSwitches): boolean {
  const feature = COLUMN_FEATURE[key];
  if (!feature || !features || features[feature] !== false) return false;
  // Old bills print as they were entered: the column stays when the bill itself has that data.
  return billCarries?.[feature] !== true;
}

/**
 * The amount the printed UPI code asks for: what is still to be received on a sales bill.
 * Nothing is asked for on a purchase bill or a note, or once the bill is fully paid.
 */
export function upiAmountForPrint(voucherType: string, grandTotalPaise: number, pendingPaise: number | null): number | null {
  if (voucherType !== "sales" && voucherType !== "bill_of_supply") return null;
  const amount = pendingPaise ?? grandTotalPaise;
  return amount > 0 ? amount : null;
}

/**
 * What a bill itself carries, so a chosen layout keeps those columns after a feature is switched
 * off. GST counts only when the bill has GST on it: an HSN code alone (items keep theirs while GST
 * is off) does not make it a GST bill.
 */
export function billCarriesOf(
  voucher: { cgstTotalPaise: number; sgstTotalPaise: number; igstTotalPaise: number; cessTotalPaise: number },
  lines: Array<{ gstRateBps: number; discountPaise: number; customValuesJson?: string | null }>
): { gst: boolean; batches: boolean; godowns: boolean; discounts: boolean } {
  return {
    gst: voucher.cgstTotalPaise + voucher.sgstTotalPaise + voucher.igstTotalPaise + voucher.cessTotalPaise > 0 || lines.some((l) => l.gstRateBps > 0),
    batches: lines.some((l) => /"(batchNo|expiryDate|mfgDate)"/.test(l.customValuesJson ?? "")),
    godowns: lines.some((l) => /"godown"/.test(l.customValuesJson ?? "")),
    discounts: lines.some((l) => l.discountPaise > 0),
  };
}

export function resolvePrintColumns(
  config: PrintTemplateConfig,
  meta: Pick<VoucherMeta, "columns" | "lineFields">,
  earlierColumns: readonly ColumnSnapshot[],
  /** Feature switches as they are now. A column chosen in a layout is left out while its feature is off. */
  features?: PrintFeatureSwitches,
  /** What this bill itself carries. A bill entered with GST (or batches, and so on) always prints those columns. */
  billCarries?: PrintFeatureSwitches
): Array<ColumnSnapshot & { widthPct: number }> {
  const thermal = isThermalPaper(config.paper);
  if (config.columnsMode === "custom") {
    const chosen = config.columns
      .filter((c) => c.visible && !columnSwitchedOff(c.key, features, billCarries))
      .map((c) => ({ key: c.key, label: c.label, widthPct: c.widthPct }));
    // A layout with nothing ticked would print a bill with no item table; the bill's own columns are used instead.
    if (chosen.length > 0) return chosen;
  }
  const source = meta.columns ?? earlierColumns;
  return source
    .filter((c) => {
      if (c.key.startsWith("cf:")) {
        const f = meta.lineFields.find((x) => x.key === c.key.slice(3));
        return !thermal && (!f || f.showInPrint);
      }
      return !thermal || THERMAL_VISIBLE.has(c.key) || c.key === "description";
    })
    .map((c) => ({ key: c.key, label: c.label, widthPct: 0 }));
}

export interface HsnSummaryRow {
  hsnSac: string;
  gstRateBps: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalTaxPaise: number;
}

/** Tax by HSN/SAC and rate, as printed under the items. */
export function buildHsnSummary(
  lines: ReadonlyArray<{
    hsnSac: string | null;
    gstRateBps: number;
    taxableValuePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
  }>
): HsnSummaryRow[] {
  const map = new Map<string, HsnSummaryRow>();
  for (const l of lines) {
    const hsn = (l.hsnSac ?? "").trim();
    const key = `${hsn}|${l.gstRateBps}`;
    const row =
      map.get(key) ??
      { hsnSac: hsn, gstRateBps: l.gstRateBps, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, totalTaxPaise: 0 };
    row.taxablePaise += l.taxableValuePaise;
    row.cgstPaise += l.cgstPaise;
    row.sgstPaise += l.sgstPaise;
    row.igstPaise += l.igstPaise;
    row.totalTaxPaise += l.cgstPaise + l.sgstPaise + l.igstPaise;
    map.set(key, row);
  }
  return [...map.values()].sort((a, b) => a.hsnSac.localeCompare(b.hsnSac) || a.gstRateBps - b.gstRateBps);
}

/**
 * "You saved": line discounts, plus the gap between MRP and the price charged where an MRP was
 * entered, plus anything deducted below the items. Never negative.
 */
export function computeYouSavedPaise(
  lines: ReadonlyArray<{
    qtyMilli: number;
    discountPaise: number;
    lineTotalPaise: number;
    customValuesJson?: string | null;
  }>,
  charges: readonly ComputedChargeLine[]
): number {
  let saved = 0;
  for (const l of lines) {
    const mrp = parseLineCustom(l.customValuesJson).extras.mrpPaise ?? 0;
    if (mrp > 0) {
      // MRP includes tax, so it is compared with what the customer pays for the line.
      const atMrp = Math.round((mrp * l.qtyMilli) / 1000);
      saved += Math.max(0, atMrp - l.lineTotalPaise);
    } else {
      saved += Math.max(0, l.discountPaise);
    }
  }
  for (const c of charges) if (c.effect === "deduct") saved += c.totalPaise;
  return Math.max(0, saved);
}

/** Blank rows to add so a short bill still fills the page the way pre-printed stationery expects. */
export function paddingRowCount(lineCount: number, minRows: number): number {
  return Math.max(0, minRows - lineCount);
}

export type CustomFieldLevel = "party" | "item" | "voucher_header" | "voucher_line";
export type CustomFieldType = "text" | "number" | "date" | "boolean" | "select" | "phone" | "url";

export interface EntryColumnConfig {
  key: string; // built-in column key OR "cf:<fieldKey>"
  label: string;
  visible: boolean;
  order: number;
}

export interface BuiltinColumnMeta {
  key: string;
  defaultLabel: string;
  requiresFeature?: keyof FeatureSwitches;
}

export const BUILTIN_ENTRY_COLUMNS: readonly BuiltinColumnMeta[] = [
  { key: "item", defaultLabel: "Item" },
  { key: "description", defaultLabel: "Description" },
  { key: "hsn_sac", defaultLabel: "HSN/SAC", requiresFeature: "gst" },
  { key: "qty", defaultLabel: "Qty" },
  { key: "free_qty", defaultLabel: "Free Qty" },
  { key: "unit", defaultLabel: "Unit" },
  { key: "mrp", defaultLabel: "MRP" },
  { key: "rate", defaultLabel: "Rate" },
  { key: "discount_pct", defaultLabel: "Disc %", requiresFeature: "discounts" },
  { key: "discount_amt", defaultLabel: "Disc Amt", requiresFeature: "discounts" },
  { key: "gst_pct", defaultLabel: "GST %", requiresFeature: "gst" },
  { key: "cess", defaultLabel: "Cess %", requiresFeature: "gst" },
  { key: "taxable_value", defaultLabel: "Taxable Value" },
  { key: "line_total", defaultLabel: "Total" },
  { key: "ledger", defaultLabel: "Ledger" },
  { key: "tax_type", defaultLabel: "Tax Type", requiresFeature: "gst" },
  { key: "tax_inclusive", defaultLabel: "Incl. Tax", requiresFeature: "gst" },
  { key: "batch", defaultLabel: "Batch", requiresFeature: "batches" },
  { key: "mfg", defaultLabel: "Mfg. Date", requiresFeature: "batches" },
  { key: "expiry", defaultLabel: "Expiry", requiresFeature: "batches" },
  { key: "serial_no", defaultLabel: "Serial No." },
  { key: "warranty", defaultLabel: "Warranty Till" },
  { key: "godown", defaultLabel: "Godown", requiresFeature: "godowns" },
  { key: "alt_qty", defaultLabel: "Packs" },
] as const;

export const DEFAULT_VISIBLE_COLUMN_KEYS = new Set([
  "item",
  "qty",
  "rate",
  "gst_pct",
  "line_total",
]);

export function buildDefaultColumns(): EntryColumnConfig[] {
  return BUILTIN_ENTRY_COLUMNS.map((col, idx) => ({
    key: col.key,
    label: col.defaultLabel,
    visible: DEFAULT_VISIBLE_COLUMN_KEYS.has(col.key),
    order: idx,
  }));
}

export interface FeatureSwitches {
  stock: boolean;
  gst: boolean;
  billWise: boolean;
  discounts: boolean;
  batches: boolean;
  godowns: boolean;
  orders: boolean;
  costCentres: boolean;
  counterBilling: boolean;
  eInvoice: boolean;
  tds: boolean;
  gettingPaid: boolean;
  insights: boolean;
}

export const DEFAULT_FEATURE_SWITCHES: FeatureSwitches = {
  stock: true,
  gst: true,
  billWise: true,
  discounts: true,
  batches: false,
  godowns: false,
  orders: false,
  costCentres: false,
  counterBilling: false,
  eInvoice: false,
  tds: false,
  gettingPaid: false,
  insights: false,
};

/** Only switches that already change something on screen are offered. */
export const FEATURE_SWITCH_META: ReadonlyArray<{
  key: keyof FeatureSwitches;
  label: string;
  description: string;
}> = [
  { key: "stock", label: "Stock", description: "Show quantities, stock value, low-stock marks, the stock reports, stock counts and each item's stock ledger. When off, all of these are hidden; goods bought and sold are still counted in the books, so switching it back on shows the right figures." },
  { key: "gst", label: "GST", description: "Show GST rates, HSN/SAC and tax columns on new bills, the GST boxes on items and parties, GST columns in the registers and the GST reports. New bills carry no GST when this is off." },
  { key: "billWise", label: "Bill-wise details", description: "Match receipts and payments against individual bills. When off, money received or paid is kept on account." },
  { key: "discounts", label: "Discounts", description: "Allow discount columns on bill lines. New bills carry no line discount when this is off." },
  { key: "batches", label: "Batches", description: "Batch, manufacturing date and expiry on bill lines, the batch that expires first picked on a sale, stock by batch and the near-expiry report. An expired batch cannot be sold without confirming." },
  { key: "godowns", label: "Godowns", description: "A godown on bill lines, stock by godown and transfers between godowns." },
  { key: "orders", label: "Quotations and orders", description: "Quotations, sales orders, delivery challans, purchase orders and goods receipts, with a report of what is pending. They never change accounts or stock." },
  { key: "counterBilling", label: "Counter billing", description: "A fast billing screen for a shop counter: scan or type items, hold and recall a bill, take cash, card and UPI, and see the day's totals by counter." },
  { key: "eInvoice", label: "e-invoice and e-way bill files", description: "On a sales bill to a registered buyer, buttons that make the e-invoice and e-way bill files for you to upload on the government portals. Nothing is sent from this app." },
  { key: "tds", label: "TDS and TCS", description: "Record tax deducted at source, collect TCS on sales as a charge, and see both by section and party." },
  { key: "costCentres", label: "Cost centres and budgets", description: "Mark a bill, receipt, payment or journal with a cost centre (a branch, a project, a salesman), see income and expense by cost centre, and set yearly budgets for ledgers and compare them with what was actually spent or earned. A cost centre never changes how an entry is posted." },
  { key: "insights", label: "Insight and automation", description: "On the home screen: sales and purchases for the last 12 months, top customers and items, cash position and a to-do list. A report builder with saved views, alerts for credit limits, low stock and overdue bills, and simple rules such as queueing a reminder when a bill is 7 days overdue." },
  { key: "gettingPaid", label: "Getting paid", description: "Share bills and statements as PDF files, payment reminders on a schedule, recurring invoices, interest on overdue bills, and a view-only link where a customer sees their own account." },
];

export const DEFAULT_VOUCHER_TITLES: Record<string, string> = {
  sales: "Sales Invoice",
  bill_of_supply: "Bill of Supply",
  purchase: "Purchase Invoice",
  credit_note: "Credit Note",
  debit_note: "Debit Note",
  receipt: "Receipt",
  payment: "Payment",
  journal: "Journal",
  contra: "Contra",
};

export const HEADER_FIELD_OPTIONS: ReadonlyArray<{ key: string; label: string }> = [
  { key: "partyBillNo", label: "Party bill number" },
  { key: "narration", label: "Narration" },
];

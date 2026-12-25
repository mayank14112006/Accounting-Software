import { sqliteOf, type AppDb } from "@/db/index.ts";
import { newId, writeAuditLog, type VoucherType } from "../accounting/engine.ts";
import { NotFoundError } from "../accounting/errors.ts";
import { BUILTIN_ENTRY_COLUMNS, FEATURE_SWITCH_META, type CustomFieldLevel, type CustomFieldType, type FeatureSwitches } from "../customisation/defaults.ts";
import { createCustomField, getEntryColumns, getFeatureSwitches, getVoucherBehaviour, listCustomFields, saveEntryColumns, saveFeatureSwitches, saveVoucherBehaviour } from "./customisation.ts";
import { createUnit } from "./masters.ts";
import { createPrintTemplate, listPrintTemplates } from "./print-templates.ts";
import { jobLabel } from "../customisation/field-jobs.ts";
import { setFieldJob, type FieldJobInput } from "./tracked-fields.ts";

/**
 * Stage 10: trade packs. A pack is a ready-made set-up for one kind of business: it switches on
 * the features that trade needs and adds its usual fields, units, bill columns and a print
 * layout, all through the same settings the user could change by hand. Applying a pack never
 * removes or overwrites anything the user already set up, and it posts nothing to the books.
 */

interface PackField {
  level: CustomFieldLevel;
  key: string;
  label: string;
  type: CustomFieldType;
  options?: string[];
  defaultValue?: string;
  voucherTypes?: VoucherType[];
  showInPrint?: boolean;
  useInQtyFormula?: boolean;
  /** What the field does for stock (a tracked field). A pack only gives fields jobs; it adds no code of its own. */
  job?: FieldJobInput;
}

export interface TradePack {
  key: string;
  name: string;
  /** Who it is for, in one line. */
  forWhom: string;
  /** Features switched on (true) or off (false). */
  features: Partial<FeatureSwitches>;
  fields: PackField[];
  units: Array<{ code: string; name: string; decimalPlaces: number }>;
  /** Bill columns, in order, for each kind of bill. Item, quantity and rate are always among them. */
  columns: Partial<Record<VoucherType, string[]>>;
  /** A calculated quantity, set only where no formula exists yet. */
  qtyFormula?: { voucherTypes: VoucherType[]; formula: string; inWords: string };
  /** The name of the print layout added for sales bills. */
  printTemplateName: string;
  /** What the user still does by hand afterwards, in plain words. */
  nextSteps: string[];
}

const LEVEL_NAMES: Record<CustomFieldLevel, string> = { party: "party", item: "item", voucher_header: "bill", voucher_line: "bill line" };
const TYPE_NAMES: Partial<Record<VoucherType, string>> = { sales: "sales bills", purchase: "purchase bills" };

export const TRADE_PACKS: TradePack[] = [
  {
    key: "pharma",
    name: "Medical store and pharma distributor",
    forWhom: "Chemists, medical stores and medicine distributors",
    features: { stock: true, batches: true, discounts: true, counterBilling: true },
    fields: [
      { level: "item", key: "drug_schedule", label: "Drug schedule", type: "select", options: ["None", "Schedule G", "Schedule H", "Schedule H1", "Schedule X"], defaultValue: "None" },
      { level: "item", key: "salt", label: "Salt / composition", type: "text" },
      { level: "item", key: "manufacturer", label: "Manufacturer", type: "text" },
      { level: "item", key: "pack_size", label: "Pack (for example 10 tablets in a strip)", type: "text" },
      { level: "party", key: "drug_licence_no", label: "Drug licence no.", type: "text" },
      { level: "voucher_line", key: "rack", label: "Rack", type: "select", options: ["Counter", "Rack A", "Rack B", "Fridge"], voucherTypes: ["sales", "purchase"], job: { job: "place" } },
      { level: "voucher_header", key: "doctor_name", label: "Doctor's name", type: "text", voucherTypes: ["sales"], showInPrint: true },
      { level: "voucher_header", key: "patient_name", label: "Patient's name", type: "text", voucherTypes: ["sales"], showInPrint: true },
    ],
    units: [
      { code: "STRIP", name: "Strip", decimalPlaces: 0 },
      { code: "TAB", name: "Tablet", decimalPlaces: 0 },
      { code: "CAP", name: "Capsule", decimalPlaces: 0 },
      { code: "BTL", name: "Bottle", decimalPlaces: 0 },
      { code: "VIAL", name: "Vial", decimalPlaces: 0 },
    ],
    columns: {
      sales: ["item", "batch", "expiry", "mrp", "qty", "rate", "discount_pct", "gst_pct", "line_total"],
      purchase: ["item", "batch", "mfg", "expiry", "mrp", "qty", "free_qty", "rate", "discount_pct", "gst_pct", "line_total"],
    },
    printTemplateName: "Medical bill",
    nextSteps: [
      "On each medicine, fill in the drug schedule, salt and manufacturer (Items > open the item).",
      "For a medicine bought by the strip and sold by the tablet, add the tablet as a pack unit on the item.",
      "Enter the batch and expiry on purchase bills; a sale then picks the batch that expires first.",
    ],
  },
  {
    key: "fmcg",
    name: "FMCG distributor",
    forWhom: "Distributors and wholesalers who sell on routes and from vans",
    features: { stock: true, discounts: true, orders: true, godowns: true },
    fields: [
      { level: "party", key: "route", label: "Route", type: "text" },
      { level: "party", key: "area", label: "Area", type: "text" },
      { level: "party", key: "salesman", label: "Salesman", type: "text" },
      { level: "party", key: "beat_day", label: "Beat day", type: "select", options: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] },
      { level: "voucher_header", key: "salesman", label: "Salesman", type: "text", voucherTypes: ["sales"], showInPrint: true },
      { level: "voucher_header", key: "route", label: "Route", type: "text", voucherTypes: ["sales"], showInPrint: true },
      { level: "voucher_header", key: "van_no", label: "Van no.", type: "text", voucherTypes: ["sales"], showInPrint: true },
    ],
    units: [
      { code: "CASE", name: "Case", decimalPlaces: 0 },
      { code: "CTN", name: "Carton", decimalPlaces: 0 },
      { code: "DOZ", name: "Dozen", decimalPlaces: 0 },
    ],
    columns: {
      sales: ["item", "godown", "mrp", "qty", "free_qty", "rate", "discount_pct", "gst_pct", "line_total"],
      purchase: ["item", "godown", "mrp", "qty", "free_qty", "rate", "discount_pct", "gst_pct", "line_total"],
    },
    printTemplateName: "Distributor bill",
    nextSteps: [
      "Add your schemes (free quantity, percentage off, bill discount) in Settings > Price Lists & Schemes.",
      "For van sales, add each van as a godown, transfer the day's load to it, and choose it on the bill.",
      "Fill in the route, area and salesman on each customer (Parties > open the customer).",
    ],
  },
  {
    key: "dimensions",
    name: "Garments, tiles, timber and steel",
    forWhom: "Trades that sell by size and colour, or by pieces, length and width",
    features: { stock: true, discounts: true },
    fields: [
      { level: "voucher_line", key: "size", label: "Size", type: "text", voucherTypes: ["sales", "purchase"], showInPrint: true },
      { level: "voucher_line", key: "colour", label: "Colour", type: "text", voucherTypes: ["sales", "purchase"], showInPrint: true },
      { level: "voucher_line", key: "pieces", label: "Pieces", type: "number", defaultValue: "1", voucherTypes: ["sales", "purchase"], showInPrint: true, useInQtyFormula: true },
      { level: "voucher_line", key: "length", label: "Length", type: "number", defaultValue: "1", voucherTypes: ["sales", "purchase"], showInPrint: true, useInQtyFormula: true },
      { level: "voucher_line", key: "width", label: "Width", type: "number", defaultValue: "1", voucherTypes: ["sales", "purchase"], showInPrint: true, useInQtyFormula: true },
    ],
    units: [
      { code: "SQFT", name: "Square foot", decimalPlaces: 2 },
      { code: "SQM", name: "Square metre", decimalPlaces: 2 },
      { code: "CFT", name: "Cubic foot", decimalPlaces: 3 },
      { code: "RFT", name: "Running foot", decimalPlaces: 2 },
    ],
    columns: {
      sales: ["item", "cf:size", "cf:colour", "cf:pieces", "cf:length", "cf:width", "qty", "rate", "gst_pct", "line_total"],
      purchase: ["item", "cf:size", "cf:colour", "cf:pieces", "cf:length", "cf:width", "qty", "rate", "gst_pct", "line_total"],
    },
    qtyFormula: { voucherTypes: ["sales", "purchase"], formula: "pieces * length * width", inWords: "quantity = pieces x length x width" },
    printTemplateName: "Size and measure bill",
    nextSteps: [
      "For garments, enter the size, colour and pieces; leave length and width at 1.",
      "For tiles, timber or steel, enter pieces, length and width; the quantity is worked out for you.",
      "Hide any column you do not use in Settings > Customise > Entry columns.",
    ],
  },
  {
    key: "services",
    name: "Services",
    forWhom: "Consultants, agencies, repair and maintenance, and others who bill for time",
    // Only Stock is switched off. Batches and godowns are left as the business has them.
    features: { stock: false, gettingPaid: true },
    fields: [
      { level: "voucher_line", key: "work_date", label: "Work date", type: "date", voucherTypes: ["sales"], showInPrint: true },
      { level: "voucher_line", key: "hours", label: "Hours", type: "number", defaultValue: "1", voucherTypes: ["sales"], showInPrint: true, useInQtyFormula: true },
      { level: "voucher_line", key: "people", label: "People", type: "number", defaultValue: "1", voucherTypes: ["sales"], showInPrint: true, useInQtyFormula: true },
      { level: "voucher_header", key: "project", label: "Project", type: "text", voucherTypes: ["sales"], showInPrint: true },
      { level: "voucher_header", key: "po_number", label: "PO number", type: "text", voucherTypes: ["sales"], showInPrint: true },
    ],
    units: [
      // "HR" is one of the units every business starts with, so it is reused rather than doubled.
      { code: "HR", name: "Hour", decimalPlaces: 2 },
      { code: "DAY", name: "Days", decimalPlaces: 2 },
      { code: "JOB", name: "Job", decimalPlaces: 0 },
    ],
    columns: {
      sales: ["item", "description", "cf:work_date", "cf:hours", "cf:people", "qty", "rate", "gst_pct", "line_total"],
    },
    qtyFormula: { voucherTypes: ["sales"], formula: "hours * people", inWords: "quantity = hours x people" },
    printTemplateName: "Service invoice",
    nextSteps: [
      "Add each service you sell as an item of the kind \"service\" with its SAC code and rate per hour.",
      "For work billed every month, add a recurring invoice in Getting Paid > Recurring invoices.",
      "For a fixed-price job, leave hours and people at 1 and type the price as the rate.",
    ],
  },
];


/** Lines of the two kinds of bill a tracked field is typed on. */
const BOTH: VoucherType[] = ["sales", "purchase", "credit_note", "debit_note"];
const group = (...groups: string[]) => ({ mode: "groups" as const, groups });
const plainPack = (p: Pick<TradePack, "key" | "name" | "forWhom" | "fields" | "nextSteps"> & Partial<TradePack>): TradePack => ({
  features: { stock: true },
  units: [],
  columns: {},
  printTemplateName: `${p.name} bill`,
  ...p,
});

/**
 * Tracked-field packs. Each one only switches on fields with jobs (see accounting/tracked.ts);
 * none has code of its own. A field that numbers or sorts stock applies to one item group, so
 * the same company can sell other things by plain quantity.
 */
const TRACKED_PACKS: TradePack[] = [
  plainPack({
    key: "mobiles",
    name: "Mobiles and electronics",
    forWhom: "Mobile phone, laptop and electronics shops",
    fields: [
      { level: "voucher_line", key: "imei", label: "IMEI / Serial no.", type: "text", voucherTypes: BOTH, showInPrint: true, job: { job: "piece", applies: group("Mobiles") } },
      { level: "voucher_line", key: "colour", label: "Colour", type: "select", options: ["Black", "White", "Blue", "Silver", "Gold", "Green", "Red", "Grey"], voucherTypes: BOTH, showInPrint: true, job: { job: "kind", applies: group("Mobiles") } },
      { level: "voucher_line", key: "warranty_until", label: "Warranty until", type: "date", voucherTypes: ["sales"], showInPrint: true },
    ],
    nextSteps: [
      "Open each phone or gadget under Items and set its item group to Mobiles. Covers, chargers and other things without numbers stay as they are.",
      "Enter the phones you already have from each item's page: Adjust stock, with one IMEI on each line.",
      "Add or remove colours under Settings > Customise > Your fields.",
    ],
  }),
  plainPack({
    key: "garments",
    name: "Garments and footwear",
    forWhom: "Readymade garment and shoe shops",
    fields: [
      { level: "voucher_line", key: "size", label: "Size", type: "select", options: ["XS", "S", "M", "L", "XL", "XXL", "6", "7", "8", "9", "10", "11"], voucherTypes: BOTH, showInPrint: true, job: { job: "kind", applies: group("Garments", "Footwear") } },
      { level: "voucher_line", key: "colour", label: "Colour", type: "select", options: ["Black", "White", "Blue", "Red", "Green", "Yellow", "Grey", "Brown", "Pink"], voucherTypes: BOTH, showInPrint: true, job: { job: "kind", applies: group("Garments", "Footwear") } },
    ],
    nextSteps: [
      "Set the item group of each design to Garments or Footwear under Items. Its stock is then kept for each size and colour.",
      "Change the lists of sizes and colours under Settings > Customise > Your fields.",
      "Enter what you have from each item's page: Adjust stock, once for each size and colour.",
    ],
  }),
  plainPack({
    key: "steel",
    name: "Steel, pipes, tiles and plywood",
    forWhom: "Traders who sell by pieces and length, and keep stock by heat or lot",
    fields: [
      { level: "voucher_line", key: "pieces", label: "Pieces", type: "number", defaultValue: "1", voucherTypes: BOTH, showInPrint: true, useInQtyFormula: true },
      { level: "voucher_line", key: "length", label: "Length", type: "number", defaultValue: "1", voucherTypes: BOTH, showInPrint: true, useInQtyFormula: true },
      { level: "voucher_line", key: "heat_no", label: "Heat / lot no.", type: "text", voucherTypes: BOTH, showInPrint: true, job: { job: "lot" } },
      { level: "voucher_line", key: "weight", label: "Weight", type: "number", voucherTypes: BOTH, showInPrint: true, job: { job: "measure" } },
    ],
    qtyFormula: { voucherTypes: ["sales", "purchase"], formula: "pieces * length", inWords: "quantity = pieces x length" },
    nextSteps: [
      "Type the heat or lot number on each purchase line; a sale then names the heat it is cut from.",
      "Type the weight on each line. The reports show quantity and weight side by side.",
    ],
  }),
  plainPack({
    key: "cloth",
    name: "Cloth",
    forWhom: "Cloth merchants who keep stock by roll or than",
    fields: [
      { level: "voucher_line", key: "roll_no", label: "Roll / than no.", type: "text", voucherTypes: BOTH, showInPrint: true, job: { job: "lot" } },
      { level: "voucher_line", key: "metres", label: "Metres", type: "number", voucherTypes: BOTH, showInPrint: true, job: { job: "measure" } },
    ],
    nextSteps: [
      "Type the roll number and its metres on each purchase line. A sale names the roll it is cut from and the metres cut.",
      "Enter the rolls you already have from each item's page: Adjust stock, once for each roll.",
    ],
  }),
  plainPack({
    key: "jewellery",
    name: "Jewellery",
    forWhom: "Jewellers who tag every piece",
    fields: [
      { level: "voucher_line", key: "tag_no", label: "Tag no.", type: "text", voucherTypes: BOTH, showInPrint: true, job: { job: "piece", uniqueAcrossItems: true, applies: group("Jewellery") } },
      { level: "voucher_line", key: "purity", label: "Purity", type: "select", options: ["24K", "22K", "18K", "14K", "Silver 925"], voucherTypes: BOTH, showInPrint: true, job: { job: "kind", applies: group("Jewellery") } },
      { level: "voucher_line", key: "gross_weight", label: "Gross weight", type: "number", voucherTypes: BOTH, showInPrint: true, job: { job: "measure", applies: group("Jewellery") } },
      { level: "voucher_line", key: "net_weight", label: "Net weight", type: "number", voucherTypes: BOTH, showInPrint: true, job: { job: "measure", applies: group("Jewellery") } },
    ],
    nextSteps: [
      "Set the item group of each kind of ornament to Jewellery under Items.",
      "Enter each tagged piece on its own line, with its tag number, purity and weights.",
    ],
  }),
  plainPack({
    key: "vehicles",
    name: "Vehicles",
    forWhom: "Two-wheeler and car dealers",
    fields: [
      { level: "voucher_line", key: "chassis_no", label: "Chassis no.", type: "text", voucherTypes: BOTH, showInPrint: true, job: { job: "piece", uniqueAcrossItems: true, applies: group("Vehicles") } },
      { level: "voucher_line", key: "engine_no", label: "Engine no.", type: "text", voucherTypes: BOTH, showInPrint: true },
      { level: "voucher_line", key: "colour", label: "Colour", type: "select", options: ["Black", "White", "Red", "Blue", "Silver", "Grey"], voucherTypes: BOTH, showInPrint: true, job: { job: "kind", applies: group("Vehicles") } },
    ],
    nextSteps: [
      "Set the item group of each model to Vehicles under Items.",
      "Each vehicle is one line with its chassis number, engine number and colour. The chassis number is what the stock is kept by.",
    ],
  }),
  plainPack({
    key: "autoparts",
    name: "Auto parts and hardware",
    forWhom: "Spare parts and hardware shops with racks",
    features: { stock: true },
    fields: [
      { level: "voucher_line", key: "part_no", label: "Part no.", type: "text", voucherTypes: BOTH, showInPrint: true },
      { level: "voucher_line", key: "rack", label: "Rack", type: "select", options: ["Counter", "Rack A", "Rack B", "Rack C", "Store"], voucherTypes: BOTH, job: { job: "place" } },
    ],
    nextSteps: [
      "Change the list of racks under Settings > Customise > Your fields. Stock with no rack named is taken as at the first one.",
      "Type the maker's part number on a line when you want it printed; it is found by the search box.",
    ],
  }),
  plainPack({
    key: "grain",
    name: "Grain and FMCG wholesale",
    forWhom: "Grain merchants and wholesalers who keep lots in godowns",
    features: { stock: true, godowns: true },
    fields: [
      { level: "voucher_line", key: "lot_no", label: "Lot", type: "text", voucherTypes: BOTH, showInPrint: true, job: { job: "lot", hasExpiry: true } },
      { level: "voucher_line", key: "bags", label: "Bags", type: "number", voucherTypes: BOTH, showInPrint: true, job: { job: "measure" } },
      { level: "voucher_line", key: "weight", label: "Weight", type: "number", voucherTypes: BOTH, showInPrint: true, job: { job: "measure" } },
    ],
    nextSteps: [
      "Add your godowns under Items > Godowns. The Godown column on a bill line says where the stock is.",
      "Type the lot, bags and weight on each purchase line; a sale names the lot.",
    ],
  }),
  plainPack({
    key: "transport",
    name: "Transport",
    forWhom: "Transporters who bill against GR (bilty) numbers",
    features: { stock: false },
    fields: [
      { level: "voucher_line", key: "gr_no", label: "GR no.", type: "text", voucherTypes: ["sales"], showInPrint: true, job: { job: "issued" } },
      { level: "voucher_line", key: "vehicle_no", label: "Vehicle no.", type: "text", voucherTypes: ["sales"], showInPrint: true },
      { level: "voucher_line", key: "from_place", label: "From", type: "text", voucherTypes: ["sales"], showInPrint: true },
      { level: "voucher_line", key: "to_place", label: "To", type: "text", voucherTypes: ["sales"], showInPrint: true },
      { level: "voucher_line", key: "charged_weight", label: "Charged weight", type: "number", defaultValue: "1", voucherTypes: ["sales"], showInPrint: true, useInQtyFormula: true },
    ],
    qtyFormula: { voucherTypes: ["sales"], formula: "charged_weight", inWords: "quantity = charged weight" },
    nextSteps: [
      "Add Freight as an item of the kind \"service\" with its SAC code.",
      "Enter each GR in the register as it is made: Reports > Tracked Fields > Not yet billed. A bill can then use only a GR that is in the register, and only once.",
    ],
  }),
  plainPack({
    key: "jobwork",
    name: "Job work and repairs",
    forWhom: "Workshops, service centres and repair shops",
    features: { stock: true },
    fields: [
      { level: "voucher_line", key: "job_card_no", label: "Job card no.", type: "text", voucherTypes: ["sales"], showInPrint: true, job: { job: "issued" } },
      { level: "voucher_line", key: "customer_item_serial", label: "Customer's item serial", type: "text", voucherTypes: ["sales"], showInPrint: true },
    ],
    nextSteps: [
      "Enter each job card in the register when the work comes in: Reports > Tracked Fields > Not yet billed shows the jobs still to be billed, with their age.",
      "Add each kind of work as an item of the kind \"service\".",
    ],
  }),
];
TRADE_PACKS.push(...TRACKED_PACKS);

export interface PackStep {
  /** What the step sets up, in plain words. */
  label: string;
  /** "new": will be (or was) added. "there": already set up, left as it is. "kept": differs from the pack and is left alone. */
  state: "new" | "there" | "kept";
}

export interface PackPreview {
  key: string;
  name: string;
  forWhom: string;
  steps: PackStep[];
  nextSteps: string[];
  /** The date it was last applied, if ever. */
  appliedOn: string | null;
}

function getPack(key: string): TradePack {
  const pack = TRADE_PACKS.find((p) => p.key === key);
  if (!pack) throw new NotFoundError("That trade pack does not exist.");
  return pack;
}

function appliedDates(db: AppDb, businessId: string): Record<string, string> {
  const row = sqliteOf(db).prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = 'trade_packs_applied'").get(businessId) as { v: string } | undefined;
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.v) as Record<string, string>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Works through a pack. With `apply` false it only reports what would happen; with `apply` true
 * it does it. Both walk the same steps, so the preview can never promise something else.
 */
function walk(db: AppDb, businessId: string, pack: TradePack, apply: boolean): PackStep[] {
  const steps: PackStep[] = [];
  const sqlite = sqliteOf(db);

  // 1. Features.
  const current = getFeatureSwitches(db, businessId);
  const change: Partial<FeatureSwitches> = {};
  for (const [key, want] of Object.entries(pack.features) as Array<[keyof FeatureSwitches, boolean]>) {
    const label = FEATURE_SWITCH_META.find((m) => m.key === key)?.label ?? key;
    if (current[key] === want) steps.push({ label: `${label} is already switched ${want ? "on" : "off"}`, state: "there" });
    else {
      steps.push({ label: want ? `Switch on: ${label}` : `Switch off: ${label} (quantities and stock screens are hidden; nothing is deleted)`, state: "new" });
      change[key] = want;
    }
  }
  if (apply && Object.keys(change).length) saveFeatureSwitches(db, businessId, change);

  // 2. Units.
  const haveUnit = sqlite.prepare("SELECT 1 FROM units WHERE business_id = ? AND UPPER(code) = ?");
  for (const u of pack.units) {
    if (haveUnit.get(businessId, u.code)) steps.push({ label: `Unit ${u.name} (${u.code})`, state: "there" });
    else {
      steps.push({ label: `Unit ${u.name} (${u.code})`, state: "new" });
      if (apply) createUnit(db, businessId, u);
    }
  }

  // 3. The business's own fields. A field the user removed earlier is not brought back.
  const existing = listCustomFields(db, businessId, { includeInactive: true });
  const addedFieldColumns = new Set<string>();
  for (const f of pack.fields) {
    const label = `Field "${f.label}" on each ${LEVEL_NAMES[f.level]}${f.job ? ` (${jobLabel(f.job.job).toLowerCase()}${f.job.applies?.mode === "groups" ? `, for items in the group ${(f.job.applies.groups ?? []).join(" or ")}` : ""})` : ""}`;
    if (existing.some((e) => e.level === f.level && e.fieldKey === f.key)) steps.push({ label, state: "there" });
    else {
      steps.push({ label, state: "new" });
      // A field with a job for stock is shown under each line whose item uses it, not as a column.
      if (f.level === "voucher_line" && (!f.job || f.job.job === "info" || f.job.job === "qty")) addedFieldColumns.add(`cf:${f.key}`);
      if (apply) {
        createCustomField(db, businessId, {
          level: f.level,
          fieldKey: f.key,
          label: f.label,
          fieldType: f.type,
          options: f.options,
          defaultValue: f.defaultValue ?? null,
          voucherTypes: f.voucherTypes ?? null,
          showInPrint: f.showInPrint ?? false,
          useInQtyFormula: f.useInQtyFormula ?? false,
        });
        if (f.job && f.level === "voucher_line") {
          const made = listCustomFields(db, businessId, { includeInactive: true }).find((e) => e.level === "voucher_line" && e.fieldKey === f.key);
          if (made) setFieldJob(db, businessId, made.id, { ...f.job, options: f.job.options ?? f.options });
        }
      }
    }
  }

  // 4. Calculated quantity: only where there is no formula yet.
  if (pack.qtyFormula) {
    for (const type of pack.qtyFormula.voucherTypes) {
      const now = getVoucherBehaviour(db, businessId, type).qtyFormula;
      const label = `Calculated quantity on ${TYPE_NAMES[type] ?? type}: ${pack.qtyFormula.inWords}`;
      // The formula needs each of its number fields on this kind of bill. A field of the same
      // name that the user made earlier for other bills only is left as it is, and so is the quantity.
      const needed = pack.qtyFormula.formula.split(/[^a-z_0-9]+/i).filter((w) => /^[a-z_]/i.test(w));
      const usable = (key: string) => {
        const own = existing.find((e) => e.level === "voucher_line" && e.fieldKey === key);
        if (own) return own.isActive && own.fieldType === "number" && (!own.voucherTypes || own.voucherTypes.length === 0 || own.voucherTypes.includes(type));
        const fromPack = pack.fields.find((f) => f.level === "voucher_line" && f.key === key);
        return Boolean(fromPack && fromPack.type === "number" && (!fromPack.voucherTypes || fromPack.voucherTypes.includes(type)));
      };
      if (now && now.replace(/\s+/g, "") === pack.qtyFormula.formula.replace(/\s+/g, "")) steps.push({ label, state: "there" });
      else if (now) steps.push({ label: `${label} (your own formula is kept)`, state: "kept" });
      else if (!needed.every(usable)) steps.push({ label: `${label} (not set: one of your own fields with the same name is not used on these bills)`, state: "kept" });
      else {
        steps.push({ label, state: "new" });
        if (apply) saveVoucherBehaviour(db, businessId, type, { qtyFormula: pack.qtyFormula.formula });
      }
    }
  }

  // 5. Bill columns: the pack's columns become visible, in its order; columns the user already shows stay shown.
  for (const [type, asked] of Object.entries(pack.columns) as Array<[VoucherType, string[]]>) {
    // A column for one of the business's own fields exists only where that field is used on this
    // kind of bill; a field of the same name the user made for other bills only is not forced on.
    const wanted = asked.filter((k) => {
      // A column that belongs to a feature which is off (GST, say) cannot be shown, so it is not asked for.
      const needs = BUILTIN_ENTRY_COLUMNS.find((b) => b.key === k)?.requiresFeature;
      if (needs && !{ ...current, ...change }[needs]) return false;
      if (!k.startsWith("cf:")) return true;
      const key = k.slice(3);
      const own = existing.find((e) => e.level === "voucher_line" && e.fieldKey === key);
      if (own) return own.isActive && (!own.voucherTypes || own.voucherTypes.length === 0 || own.voucherTypes.includes(type));
      const fromPack = pack.fields.find((f) => f.level === "voucher_line" && f.key === key);
      return Boolean(fromPack && (!fromPack.voucherTypes || fromPack.voucherTypes.includes(type)));
    });
    const cols = apply ? getEntryColumns(db, businessId, type) : null;
    const visibleNow = new Set((cols ?? getEntryColumns(db, businessId, type)).filter((c) => c.visible).map((c) => c.key));
    const missing = wanted.filter((k) => !visibleNow.has(k));
    const label = `Columns on ${TYPE_NAMES[type] ?? type}: ${wanted.length} columns for this trade`;
    // A column for a field this pack has just added still has to be put in its place on the bill.
    const justAdded = wanted.some((k) => addedFieldColumns.has(k));
    if (missing.length === 0 && !justAdded) {
      steps.push({ label, state: "there" });
      continue;
    }
    steps.push({ label, state: "new" });
    if (apply && cols) {
      const order = new Map(wanted.map((k, i) => [k, i]));
      // The bill may show at most 15 columns: the pack's come first, then as many of the user's own as fit.
      const extras = cols.filter((c) => c.visible && !order.has(c.key)).slice(0, Math.max(0, 15 - wanted.length)).map((c) => c.key);
      const show = new Set([...wanted, ...extras]);
      const next = cols
        .filter((c) => order.has(c.key) || !wanted.includes(c.key))
        .map((c) => ({ ...c, visible: show.has(c.key) }))
        .sort((a, b) => (order.get(a.key) ?? 100 + a.order) - (order.get(b.key) ?? 100 + b.order))
        .map((c, i) => ({ ...c, order: i }));
      saveEntryColumns(db, businessId, type, next);
    }
  }

  // 6. A print layout for sales bills that follows the bill's own columns. It is not made the default.
  const hasTemplate = listPrintTemplates(db, businessId, "sales").some((t) => t.name.toLowerCase() === pack.printTemplateName.toLowerCase());
  const label = `Print layout "${pack.printTemplateName}" for sales bills`;
  if (hasTemplate) steps.push({ label, state: "there" });
  else {
    steps.push({ label, state: "new" });
    if (apply) createPrintTemplate(db, businessId, { voucherType: "sales", name: pack.printTemplateName });
  }
  return steps;
}

export function listTradePacks(db: AppDb, businessId: string): PackPreview[] {
  const applied = appliedDates(db, businessId);
  return TRADE_PACKS.map((p) => ({ key: p.key, name: p.name, forWhom: p.forWhom, steps: walk(db, businessId, p, false), nextSteps: p.nextSteps, appliedOn: applied[p.key] ?? null }));
}

/**
 * Applies a pack. Everything is done together or not at all. Applying it again does nothing
 * more: whatever is already there is left exactly as it is.
 */
export function applyTradePack(db: AppDb, businessId: string, key: string, today: string): { pack: PackPreview; added: number } {
  const pack = getPack(key);
  let steps: PackStep[] = [];
  db.transaction((tx) => {
    const t = tx as unknown as AppDb;
    steps = walk(t, businessId, pack, true);
    const applied = { ...appliedDates(t, businessId), [pack.key]: today };
    const sqlite = sqliteOf(t);
    const row = sqlite.prepare("SELECT id FROM settings WHERE business_id = ? AND key = 'trade_packs_applied'").get(businessId) as { id: string } | undefined;
    const now = new Date().toISOString();
    if (row) sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(applied), now, row.id);
    else sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, 'trade_packs_applied', ?, ?)").run(newId("set"), businessId, JSON.stringify(applied), now);
    const added = steps.filter((s) => s.state === "new").length;
    writeAuditLog(t, { businessId, entityType: "trade_pack", entityId: pack.key, action: "alter", reason: `Trade pack applied: ${pack.name} (${added} thing${added === 1 ? "" : "s"} set up)` });
  });
  return {
    pack: { key: pack.key, name: pack.name, forWhom: pack.forWhom, steps, nextSteps: pack.nextSteps, appliedOn: today },
    added: steps.filter((s) => s.state === "new").length,
  };
}

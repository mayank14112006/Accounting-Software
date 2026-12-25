import { listFieldJobs, listItemGroups } from "./tracked-fields.ts";
import { assertBillLineLedger, billLineLedgerRefusal } from "./line-ledger.ts";
import { and, asc, eq } from "drizzle-orm";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { rebuildTracked } from "../accounting/tracked.ts";
import { settings } from "@/db/schema/core.ts";
import { accounts, voucherSeries, VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import {
  chargeDefinitions,
  customFieldDefinitions,
  voucherBehaviourConfigs,
  voucherColumnLayouts,
} from "@/db/schema/customisation.ts";
import { newId, writeAuditLog, type VoucherType } from "../accounting/engine.ts";
import { NotFoundError, ValidationError } from "../accounting/errors.ts";
import {
  BUILTIN_ENTRY_COLUMNS,
  buildDefaultColumns,
  DEFAULT_FEATURE_SWITCHES,
  DEFAULT_VISIBLE_COLUMN_KEYS,
  DEFAULT_VOUCHER_TITLES,
  type CustomFieldLevel,
  type CustomFieldType,
  type EntryColumnConfig,
  type FeatureSwitches,
} from "../customisation/defaults.ts";
import { validateQtyFormula } from "../customisation/formula.ts";
import type { AppliedChargeInput } from "../customisation/charges.ts";
import {
  cleanCustomValues,
  customValuesSearchText,
  parseVoucherMeta,
  type ColumnSnapshot,
  type FieldSnapshot,
} from "../customisation/meta.ts";
import { vouchers } from "@/db/schema/accounting.ts";
import type { VoucherCustomisationInput } from "./voucher-extras.ts";
import { listAccountsForPicker } from "./vouchers.ts";

export type { AppliedChargeInput, ComputedChargeLine } from "../customisation/charges.ts";
export { computeAppliedCharges } from "../customisation/charges.ts";

const FEATURE_SWITCHES_KEY = "feature_switches";

export interface FieldValidationRule {
  min?: number;
  max?: number;
  pattern?: string;
}

export interface CustomFieldDefDTO {
  id: string;
  level: CustomFieldLevel;
  fieldKey: string;
  label: string;
  fieldType: CustomFieldType;
  isRequired: boolean;
  defaultValue: string | null;
  options: string[];
  voucherTypes: string[] | null;
  showInPrint: boolean;
  validation: FieldValidationRule | null;
  useInQtyFormula: boolean;
  sortOrder: number;
  isActive: boolean;
}

export interface ChargeDefDTO {
  id: string;
  name: string;
  accountId: string;
  accountName: string;
  calcType: "percentage" | "fixed";
  defaultValue: number; // bps for percentage, paise for fixed
  effect: "add" | "deduct";
  timing: "before_tax" | "after_tax";
  applyGst: boolean;
  gstRateBps: number;
  sortOrder: number;
  isActive: boolean;
}

export interface VoucherBehaviourDTO {
  voucherType: VoucherType;
  title: string;
  defaultNarration: string | null;
  defaultLedgerId: string | null;
  printAfterSave: boolean;
  requiredHeaderFields: string[];
  qtyFormula: string | null;
}

export interface VoucherSeriesDTO {
  id: string;
  voucherType: VoucherType;
  name: string;
  prefix: string;
  suffix: string;
  padding: number;
  nextNumber: number;
  resetPolicy: "fy" | "never";
  isDefault: boolean;
  isActive: boolean;
}

export function normalizeFieldKey(raw: string): string {
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 38);
  // A label in another script leaves nothing, and a name starting with a digit cannot be used in a
  // quantity formula; both get a plain prefix so the field always works.
  if (!key) return raw.trim() ? `f_${Array.from(raw.trim()).reduce((h, ch) => (h * 31 + ch.codePointAt(0)!) % 1_000_000, 7)}` : "";
  return /^[0-9]/.test(key) ? `f_${key}` : key;
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseCustomValues(raw: string | null | undefined): Record<string, unknown> {
  const parsed = safeParseJson<unknown>(raw, {});
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

/* -------------------------------------------------------------------------- */
/*                              Feature Switches                              */
/* -------------------------------------------------------------------------- */

export function getFeatureSwitches(db: AppDb, businessId: string): FeatureSwitches {
  const row = db
    .select({ valueJson: settings.valueJson })
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, FEATURE_SWITCHES_KEY)))
    .get();
  if (!row) return { ...DEFAULT_FEATURE_SWITCHES };
  const parsed = safeParseJson<Partial<FeatureSwitches>>(row.valueJson, {});
  return {
    stock: typeof parsed.stock === "boolean" ? parsed.stock : DEFAULT_FEATURE_SWITCHES.stock,
    gst: typeof parsed.gst === "boolean" ? parsed.gst : DEFAULT_FEATURE_SWITCHES.gst,
    billWise: typeof parsed.billWise === "boolean" ? parsed.billWise : DEFAULT_FEATURE_SWITCHES.billWise,
    discounts: typeof parsed.discounts === "boolean" ? parsed.discounts : DEFAULT_FEATURE_SWITCHES.discounts,
    batches: typeof parsed.batches === "boolean" ? parsed.batches : DEFAULT_FEATURE_SWITCHES.batches,
    godowns: typeof parsed.godowns === "boolean" ? parsed.godowns : DEFAULT_FEATURE_SWITCHES.godowns,
    orders: typeof parsed.orders === "boolean" ? parsed.orders : DEFAULT_FEATURE_SWITCHES.orders,
    costCentres: typeof parsed.costCentres === "boolean" ? parsed.costCentres : DEFAULT_FEATURE_SWITCHES.costCentres,
    counterBilling:
      typeof parsed.counterBilling === "boolean" ? parsed.counterBilling : DEFAULT_FEATURE_SWITCHES.counterBilling,
    eInvoice: typeof parsed.eInvoice === "boolean" ? parsed.eInvoice : DEFAULT_FEATURE_SWITCHES.eInvoice,
    tds: typeof parsed.tds === "boolean" ? parsed.tds : DEFAULT_FEATURE_SWITCHES.tds,
    gettingPaid: typeof parsed.gettingPaid === "boolean" ? parsed.gettingPaid : DEFAULT_FEATURE_SWITCHES.gettingPaid,
    insights: typeof parsed.insights === "boolean" ? parsed.insights : DEFAULT_FEATURE_SWITCHES.insights,
  };
}

export function saveFeatureSwitches(
  db: AppDb,
  businessId: string,
  patch: Partial<FeatureSwitches>
): FeatureSwitches {
  const current = getFeatureSwitches(db, businessId);
  const next: FeatureSwitches = { ...current, ...patch };
  const now = new Date().toISOString();
  const existing = db
    .select({ id: settings.id })
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, FEATURE_SWITCHES_KEY)))
    .get();
  if (existing) {
    db.update(settings)
      .set({ valueJson: JSON.stringify(next), updatedAt: now })
      .where(eq(settings.id, existing.id))
      .run();
  } else {
    db.insert(settings)
      .values({ id: newId("set"), businessId, key: FEATURE_SWITCHES_KEY, valueJson: JSON.stringify(next), updatedAt: now })
      .run();
  }
  // Batch, serial number and godown are tracked fields that apply while their feature is on.
  if (current.batches !== next.batches || current.godowns !== next.godowns) rebuildTracked(sqliteOf(db), businessId);
  writeAuditLog(db, {
    businessId,
    entityType: "settings",
    entityId: FEATURE_SWITCHES_KEY,
    action: "alter",
    oldValue: current,
    newValue: next,
  });
  return next;
}

/* -------------------------------------------------------------------------- */
/*                               Custom Fields                                */
/* -------------------------------------------------------------------------- */

function mapFieldRow(r: typeof customFieldDefinitions.$inferSelect): CustomFieldDefDTO {
  return {
    id: r.id,
    level: r.level as CustomFieldLevel,
    fieldKey: r.fieldKey,
    label: r.label,
    fieldType: r.fieldType as CustomFieldType,
    isRequired: r.isRequired === 1,
    defaultValue: r.defaultValue ?? null,
    options: safeParseJson<string[]>(r.optionsJson, []),
    voucherTypes: r.voucherTypesJson ? safeParseJson<string[]>(r.voucherTypesJson, []) : null,
    showInPrint: r.showInPrint === 1,
    validation: r.validationJson ? safeParseJson<FieldValidationRule>(r.validationJson, {}) : null,
    useInQtyFormula: r.useInQtyFormula === 1,
    sortOrder: r.sortOrder,
    isActive: r.isActive === 1,
  };
}

export function listCustomFields(
  db: AppDb,
  businessId: string,
  options?: { level?: CustomFieldLevel; voucherType?: string; includeInactive?: boolean }
): CustomFieldDefDTO[] {
  const conds = [eq(customFieldDefinitions.businessId, businessId)];
  if (options?.level) conds.push(eq(customFieldDefinitions.level, options.level));
  if (!options?.includeInactive) conds.push(eq(customFieldDefinitions.isActive, 1));
  const rows = db
    .select()
    .from(customFieldDefinitions)
    .where(and(...conds))
    .orderBy(asc(customFieldDefinitions.sortOrder), asc(customFieldDefinitions.label))
    .all()
    // Batch, serial number and godown are fields with jobs, but they keep their own columns on
    // the bill, so they are not listed again among the business's own fields.
    .filter((r) => !r.id.startsWith("cfd_builtin_"))
    .map(mapFieldRow);

  if (options?.voucherType) {
    return rows.filter(
      (f) => !f.voucherTypes || f.voucherTypes.length === 0 || f.voucherTypes.includes(options.voucherType!)
    );
  }
  return rows;
}

export function createCustomField(
  db: AppDb,
  businessId: string,
  input: {
    level: CustomFieldLevel;
    fieldKey?: string;
    label: string;
    fieldType: CustomFieldType;
    isRequired?: boolean;
    defaultValue?: string | null;
    options?: string[];
    voucherTypes?: string[] | null;
    showInPrint?: boolean;
    validation?: FieldValidationRule | null;
    useInQtyFormula?: boolean;
    sortOrder?: number;
  }
): CustomFieldDefDTO {
  const label = input.label.trim();
  if (!label) throw new ValidationError("Enter a label for the custom field.");
  const fieldKey = normalizeFieldKey(input.fieldKey || label);
  if (!fieldKey) throw new ValidationError("Enter a valid field name using letters or numbers.");
  const existing = db
    .select({ id: customFieldDefinitions.id })
    .from(customFieldDefinitions)
    .where(
      and(
        eq(customFieldDefinitions.businessId, businessId),
        eq(customFieldDefinitions.level, input.level),
        eq(customFieldDefinitions.fieldKey, fieldKey)
      )
    )
    .get();
  if (existing) {
    throw new ValidationError(`A field named "${label}" already exists on this level.`);
  }
  const now = new Date().toISOString();
  const id = newId("cfd");
  db.insert(customFieldDefinitions)
    .values({
      id,
      businessId,
      level: input.level,
      fieldKey,
      label,
      fieldType: input.fieldType,
      isRequired: input.isRequired ? 1 : 0,
      defaultValue: input.defaultValue ?? null,
      optionsJson: input.fieldType === "select" ? JSON.stringify(input.options ?? []) : null,
      voucherTypesJson:
        input.voucherTypes && input.voucherTypes.length > 0
          ? JSON.stringify(input.voucherTypes)
          : null,
      showInPrint: input.showInPrint === false ? 0 : 1,
      validationJson: input.validation ? JSON.stringify(input.validation) : null,
      useInQtyFormula:
        input.level === "voucher_line" && input.fieldType === "number" && input.useInQtyFormula ? 1 : 0,
      sortOrder: input.sortOrder ?? 100,
      isActive: 1,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const created = db.select().from(customFieldDefinitions).where(eq(customFieldDefinitions.id, id)).get()!;
  writeAuditLog(db, {
    businessId,
    entityType: "custom_field",
    entityId: id,
    action: "create",
    newValue: { level: input.level, fieldKey, label, fieldType: input.fieldType },
  });
  return mapFieldRow(created);
}

export function updateCustomField(
  db: AppDb,
  businessId: string,
  fieldId: string,
  patch: Partial<{
    label: string;
    isRequired: boolean;
    defaultValue: string | null;
    options: string[];
    voucherTypes: string[] | null;
    showInPrint: boolean;
    validation: FieldValidationRule | null;
    useInQtyFormula: boolean;
    sortOrder: number;
    isActive: boolean;
  }>
): CustomFieldDefDTO {
  const existing = db
    .select()
    .from(customFieldDefinitions)
    .where(and(eq(customFieldDefinitions.id, fieldId), eq(customFieldDefinitions.businessId, businessId)))
    .get();
  if (!existing) throw new NotFoundError("Custom field not found.");
  const now = new Date().toISOString();
  db.update(customFieldDefinitions)
    .set({
      label: patch.label !== undefined ? patch.label.trim() || existing.label : existing.label,
      isRequired: patch.isRequired !== undefined ? (patch.isRequired ? 1 : 0) : existing.isRequired,
      defaultValue: patch.defaultValue !== undefined ? patch.defaultValue : existing.defaultValue,
      optionsJson: patch.options !== undefined ? JSON.stringify(patch.options) : existing.optionsJson,
      voucherTypesJson:
        patch.voucherTypes !== undefined
          ? patch.voucherTypes && patch.voucherTypes.length > 0
            ? JSON.stringify(patch.voucherTypes)
            : null
          : existing.voucherTypesJson,
      showInPrint: patch.showInPrint !== undefined ? (patch.showInPrint ? 1 : 0) : existing.showInPrint,
      validationJson:
        patch.validation !== undefined
          ? patch.validation
            ? JSON.stringify(patch.validation)
            : null
          : existing.validationJson,
      useInQtyFormula:
        patch.useInQtyFormula !== undefined
          ? existing.level === "voucher_line" && existing.fieldType === "number" && patch.useInQtyFormula
            ? 1
            : 0
          : existing.useInQtyFormula,
      sortOrder: patch.sortOrder ?? existing.sortOrder,
      isActive: patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.isActive,
      updatedAt: now,
    })
    .where(eq(customFieldDefinitions.id, fieldId))
    .run();
  const updated = db.select().from(customFieldDefinitions).where(eq(customFieldDefinitions.id, fieldId)).get()!;
  if (patch.isActive !== undefined && (existing.level === "party" || existing.level === "item")) rebuildMasterSearchText(db, businessId, existing.level);
  return mapFieldRow(updated);
}

/**
 * Parties and items are found by the values of the business's own fields. When a field is
 * switched off, switched back on or removed, what each party or item can be found by is worked
 * out again from the fields in use, so a hidden field is hidden from search too. Values are kept.
 */
function rebuildMasterSearchText(db: AppDb, businessId: string, level: "party" | "item"): void {
  const sqlite = (db as unknown as { $client?: import("better-sqlite3").Database; session?: { client?: import("better-sqlite3").Database } });
  const conn = sqlite.$client ?? sqlite.session?.client;
  if (!conn) return;
  const table = level === "party" ? "parties" : "items";
  const active = new Set(listCustomFields(db, businessId, { level }).map((f) => f.fieldKey));
  const rows = conn.prepare(`SELECT id, custom_values_json AS j FROM ${table} WHERE business_id = ? AND custom_values_json IS NOT NULL`).all(businessId) as Array<{ id: string; j: string }>;
  const update = conn.prepare(`UPDATE ${table} SET custom_search_text = ? WHERE id = ?`);
  for (const r of rows) {
    const values = parseCustomValues(r.j);
    const shown = Object.fromEntries(Object.entries(values).filter(([k]) => active.has(k)));
    update.run(customValuesSearchText(shown) || null, r.id);
  }
}

export function deleteCustomField(db: AppDb, businessId: string, fieldId: string) {
  const existing = db
    .select()
    .from(customFieldDefinitions)
    .where(and(eq(customFieldDefinitions.id, fieldId), eq(customFieldDefinitions.businessId, businessId)))
    .get();
  if (!existing) throw new NotFoundError("Custom field not found.");
  db.delete(customFieldDefinitions).where(eq(customFieldDefinitions.id, fieldId)).run();
  if (existing.level === "party" || existing.level === "item") rebuildMasterSearchText(db, businessId, existing.level);
  writeAuditLog(db, {
    businessId,
    entityType: "custom_field",
    entityId: fieldId,
    action: "delete",
    oldValue: { label: existing.label, fieldKey: existing.fieldKey, level: existing.level },
  });
  return { ok: true };
}

/**
 * Validates supplied custom field values against the business's active field definitions.
 */
export function validateCustomFieldValues(
  defs: readonly CustomFieldDefDTO[],
  values: Record<string, unknown> | null | undefined
): void {
  const map = values ?? {};
  for (const def of defs) {
    if (!def.isActive) continue;
    const raw = map[def.fieldKey];
    const isEmpty = raw === undefined || raw === null || String(raw).trim() === "";
    if (def.isRequired && isEmpty) {
      throw new ValidationError(`"${def.label}" is required.`);
    }
    if (isEmpty) continue;

    if (def.fieldType === "number") {
      const n = Number(raw);
      if (!Number.isFinite(n)) {
        throw new ValidationError(`"${def.label}" must be a valid number.`);
      }
      if (def.validation?.min !== undefined && n < def.validation.min) {
        throw new ValidationError(`"${def.label}" must be at least ${def.validation.min}.`);
      }
      if (def.validation?.max !== undefined && n > def.validation.max) {
        throw new ValidationError(`"${def.label}" cannot be more than ${def.validation.max}.`);
      }
    } else if (def.fieldType === "date") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(raw)) || Number.isNaN(Date.parse(String(raw)))) {
        throw new ValidationError(`"${def.label}" must be a valid date.`);
      }
    } else if (def.fieldType === "select") {
      if (def.options.length > 0 && !def.options.includes(String(raw))) {
        throw new ValidationError(`"${def.label}" must be one of: ${def.options.join(", ")}.`);
      }
    } else if (def.fieldType === "phone") {
      if (!/^[0-9+\-\s()]{6,20}$/.test(String(raw))) {
        throw new ValidationError(`"${def.label}" must be a valid phone number.`);
      }
    } else if (def.fieldType === "url") {
      if (!/^https?:\/\/\S+$/i.test(String(raw))) {
        throw new ValidationError(`"${def.label}" must be a link starting with http:// or https://.`);
      }
    } else if (def.validation?.pattern) {
      try {
        const re = new RegExp(def.validation.pattern);
        if (!re.test(String(raw))) {
          throw new ValidationError(`"${def.label}" does not match the required format.`);
        }
      } catch (err) {
        if (err instanceof ValidationError) throw err;
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/*                               Entry Columns                                */
/* -------------------------------------------------------------------------- */

export function getEntryColumns(
  db: AppDb,
  businessId: string,
  voucherType: VoucherType
): EntryColumnConfig[] {
  const features = getFeatureSwitches(db, businessId);
  const trackedKeys = new Set(listFieldJobs(db, businessId).filter((j) => j.job !== "info" && j.job !== "qty").map((j) => j.fieldKey));
  const customLineFields = listCustomFields(db, businessId, {
    level: "voucher_line",
    voucherType,
  })
    // A field with a job for stock (a tracked field) is shown under each line whose item uses it, not as a column.
    .filter((f) => !trackedKeys.has(f.fieldKey));

  const row = db
    .select()
    .from(voucherColumnLayouts)
    .where(
      and(
        eq(voucherColumnLayouts.businessId, businessId),
        eq(voucherColumnLayouts.voucherType, voucherType)
      )
    )
    .get();

  let cols: EntryColumnConfig[] = row
    ? safeParseJson<EntryColumnConfig[]>(row.columnsJson, buildDefaultColumns())
    : buildDefaultColumns();

  // Merge in any newly created built-in or custom line columns not yet in saved layout
  const knownKeys = new Set(cols.map((c) => c.key));
  let nextOrder = cols.reduce((m, c) => Math.max(m, c.order), -1) + 1;

  for (const b of BUILTIN_ENTRY_COLUMNS) {
    if (!knownKeys.has(b.key)) {
      cols.push({ key: b.key, label: b.defaultLabel, visible: false, order: nextOrder++ });
      knownKeys.add(b.key);
    }
  }
  const activeCustomKeys = new Set(customLineFields.map((f) => `cf:${f.fieldKey}`));
  for (const f of customLineFields) {
    const key = `cf:${f.fieldKey}`;
    if (!knownKeys.has(key)) {
      cols.push({ key, label: f.label, visible: true, order: nextOrder++ });
      knownKeys.add(key);
    }
  }

  // Drop deleted custom field columns & hide columns whose feature switch is off
  const builtinMeta = new Map(BUILTIN_ENTRY_COLUMNS.map((b) => [b.key, b]));
  cols = cols
    .filter((c) => !c.key.startsWith("cf:") || activeCustomKeys.has(c.key))
    .map((c) => {
      const meta = builtinMeta.get(c.key);
      if (meta?.requiresFeature && !features[meta.requiresFeature]) {
        return { ...c, visible: false };
      }
      return c;
    })
    .sort((a, b) => a.order - b.order);

  return cols;
}

export function saveEntryColumns(
  db: AppDb,
  businessId: string,
  voucherType: VoucherType,
  incoming: EntryColumnConfig[]
): EntryColumnConfig[] {
  // A column whose feature is switched off is shown to the screen as hidden. What the user chose
  // for it before is kept, so switching the feature back on brings the column back.
  const featuresNow = getFeatureSwitches(db, businessId);
  const builtin = new Map(BUILTIN_ENTRY_COLUMNS.map((b) => [b.key, b]));
  const maskedNow = (key: string) => {
    const needs = builtin.get(key)?.requiresFeature;
    return Boolean(needs && !featuresNow[needs]);
  };
  const storedRow = db
    .select({ columnsJson: voucherColumnLayouts.columnsJson })
    .from(voucherColumnLayouts)
    .where(and(eq(voucherColumnLayouts.businessId, businessId), eq(voucherColumnLayouts.voucherType, voucherType)))
    .get();
  const storedVisible = new Map((storedRow ? safeParseJson<EntryColumnConfig[]>(storedRow.columnsJson, []) : []).map((c) => [c.key, c.visible]));
  const columns = incoming.map((c) => (maskedNow(c.key) ? { ...c, visible: storedVisible.get(c.key) ?? DEFAULT_VISIBLE_COLUMN_KEYS.has(c.key) } : c));
  const visibleCount = columns.filter((c) => c.visible && !maskedNow(c.key)).length;
  if (visibleCount < 3 || visibleCount > 15) {
    throw new ValidationError("Choose between 3 and 15 columns for the bill line table.");
  }
  const visibleKeys = new Set(columns.filter((c) => c.visible).map((c) => c.key));
  for (const required of ["item", "qty", "rate"]) {
    if (!visibleKeys.has(required)) {
      throw new ValidationError("Item, quantity and rate are always needed on a bill and cannot be hidden.");
    }
  }
  const normalized = columns.map((c, idx) => ({
    key: c.key,
    label: c.label.trim() || c.key,
    visible: Boolean(c.visible),
    order: idx,
  }));
  const now = new Date().toISOString();
  const existing = db
    .select({ id: voucherColumnLayouts.id })
    .from(voucherColumnLayouts)
    .where(
      and(
        eq(voucherColumnLayouts.businessId, businessId),
        eq(voucherColumnLayouts.voucherType, voucherType)
      )
    )
    .get();
  if (existing) {
    db.update(voucherColumnLayouts)
      .set({ columnsJson: JSON.stringify(normalized), updatedAt: now })
      .where(eq(voucherColumnLayouts.id, existing.id))
      .run();
  } else {
    db.insert(voucherColumnLayouts)
      .values({
        id: newId("vcl"),
        businessId,
        voucherType,
        columnsJson: JSON.stringify(normalized),
        updatedAt: now,
      })
      .run();
  }
  writeAuditLog(db, {
    businessId,
    entityType: "column_layout",
    entityId: voucherType,
    action: "alter",
    newValue: { voucherType, visibleCount },
  });
  return getEntryColumns(db, businessId, voucherType);
}

/* -------------------------------------------------------------------------- */
/*                            Bill-Level Charges                              */
/* -------------------------------------------------------------------------- */

/** A charge ledger must leave stock, party balances, GST ledgers and gross profit untouched. */
export function assertChargeLedgerAllowed(db: AppDb, businessId: string, accountId: string, chargeName: string) {
  const allowed = listAccountsForPicker(db, businessId, { context: "charge" }).some((a) => a.id === accountId);
  if (!allowed) {
    throw new ValidationError(
      `The ledger chosen for "${chargeName}" cannot be used for a bill charge. Choose an income, expense or tax ledger that is not a sales, purchase, stock, GST, party, cash or bank ledger.`
    );
  }
}

export function listChargeDefinitions(
  db: AppDb,
  businessId: string,
  includeInactive = false
): ChargeDefDTO[] {
  const conds = [eq(chargeDefinitions.businessId, businessId)];
  if (!includeInactive) conds.push(eq(chargeDefinitions.isActive, 1));
  return db
    .select({
      def: chargeDefinitions,
      accountName: accounts.name,
    })
    .from(chargeDefinitions)
    .innerJoin(accounts, eq(chargeDefinitions.accountId, accounts.id))
    .where(and(...conds))
    .orderBy(asc(chargeDefinitions.sortOrder), asc(chargeDefinitions.name))
    .all()
    .map((r) => ({
      id: r.def.id,
      name: r.def.name,
      accountId: r.def.accountId,
      accountName: r.accountName,
      calcType: r.def.calcType as "percentage" | "fixed",
      defaultValue: r.def.defaultValue,
      effect: r.def.effect as "add" | "deduct",
      timing: r.def.timing as "before_tax" | "after_tax",
      applyGst: r.def.applyGst === 1,
      gstRateBps: r.def.gstRateBps,
      sortOrder: r.def.sortOrder,
      isActive: r.def.isActive === 1,
    }));
}

export function createChargeDefinition(
  db: AppDb,
  businessId: string,
  input: {
    name: string;
    accountId: string;
    calcType: "percentage" | "fixed";
    defaultValue: number;
    effect: "add" | "deduct";
    timing: "before_tax" | "after_tax";
    applyGst?: boolean;
    gstRateBps?: number;
    sortOrder?: number;
  }
): ChargeDefDTO {
  if (!input.name.trim()) throw new ValidationError("Enter a name for the charge.");
  const acc = db
    .select({ id: accounts.id, name: accounts.name })
    .from(accounts)
    .where(and(eq(accounts.id, input.accountId), eq(accounts.businessId, businessId)))
    .get();
  if (!acc) throw new NotFoundError("Selected ledger account was not found.");
  assertChargeLedgerAllowed(db, businessId, input.accountId, input.name.trim());
  const now = new Date().toISOString();
  const id = newId("chg");
  db.insert(chargeDefinitions)
    .values({
      id,
      businessId,
      name: input.name.trim(),
      accountId: input.accountId,
      calcType: input.calcType,
      defaultValue: Math.max(0, Math.round(input.defaultValue)),
      effect: input.effect,
      timing: input.timing,
      applyGst: input.applyGst ? 1 : 0,
      gstRateBps: input.applyGst ? Math.max(0, Math.round(input.gstRateBps ?? 0)) : 0,
      sortOrder: input.sortOrder ?? 100,
      isActive: 1,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return listChargeDefinitions(db, businessId, true).find((c) => c.id === id)!;
}

export function updateChargeDefinition(
  db: AppDb,
  businessId: string,
  chargeId: string,
  patch: Partial<{
    name: string;
    accountId: string;
    calcType: "percentage" | "fixed";
    defaultValue: number;
    effect: "add" | "deduct";
    timing: "before_tax" | "after_tax";
    applyGst: boolean;
    gstRateBps: number;
    sortOrder: number;
    isActive: boolean;
  }>
): ChargeDefDTO {
  const existing = db
    .select()
    .from(chargeDefinitions)
    .where(and(eq(chargeDefinitions.id, chargeId), eq(chargeDefinitions.businessId, businessId)))
    .get();
  if (!existing) throw new NotFoundError("Charge not found.");
  if (patch.accountId) {
    const acc = db
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.id, patch.accountId), eq(accounts.businessId, businessId)))
      .get();
    if (!acc) throw new NotFoundError("Selected ledger account was not found.");
    assertChargeLedgerAllowed(db, businessId, patch.accountId, patch.name ?? existing.name);
  }
  const applyGst = patch.applyGst !== undefined ? (patch.applyGst ? 1 : 0) : existing.applyGst;
  db.update(chargeDefinitions)
    .set({
      name: patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
      accountId: patch.accountId ?? existing.accountId,
      calcType: patch.calcType ?? existing.calcType,
      defaultValue:
        patch.defaultValue !== undefined ? Math.max(0, Math.round(patch.defaultValue)) : existing.defaultValue,
      effect: patch.effect ?? existing.effect,
      timing: patch.timing ?? existing.timing,
      applyGst,
      gstRateBps: applyGst === 1 ? (patch.gstRateBps ?? existing.gstRateBps) : 0,
      sortOrder: patch.sortOrder ?? existing.sortOrder,
      isActive: patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.isActive,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(chargeDefinitions.id, chargeId))
    .run();
  return listChargeDefinitions(db, businessId, true).find((c) => c.id === chargeId)!;
}

export function deleteChargeDefinition(db: AppDb, businessId: string, chargeId: string) {
  db.delete(chargeDefinitions)
    .where(and(eq(chargeDefinitions.id, chargeId), eq(chargeDefinitions.businessId, businessId)))
    .run();
  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/*                      Voucher Behaviour & Number Series                     */
/* -------------------------------------------------------------------------- */

export function getVoucherBehaviour(
  db: AppDb,
  businessId: string,
  voucherType: VoucherType
): VoucherBehaviourDTO {
  const row = db
    .select()
    .from(voucherBehaviourConfigs)
    .where(
      and(
        eq(voucherBehaviourConfigs.businessId, businessId),
        eq(voucherBehaviourConfigs.voucherType, voucherType)
      )
    )
    .get();
  if (!row) {
    return {
      voucherType,
      title: DEFAULT_VOUCHER_TITLES[voucherType] ?? voucherType,
      defaultNarration: null,
      defaultLedgerId: null,
      printAfterSave: false,
      requiredHeaderFields: [],
      qtyFormula: null,
    };
  }
  return {
    voucherType: row.voucherType as VoucherType,
    title: row.title,
    defaultNarration: row.defaultNarration ?? null,
    // A usual ledger saved before the bill-line rule existed, or one that no longer fits it, counts as "none".
    defaultLedgerId:
      row.defaultLedgerId && !billLineLedgerRefusal(db, businessId, voucherType, row.defaultLedgerId) ? row.defaultLedgerId : null,
    printAfterSave: row.printAfterSave === 1,
    requiredHeaderFields: safeParseJson<string[]>(row.requiredHeaderFieldsJson, []),
    qtyFormula: row.qtyFormula ?? null,
  };
}

export function saveVoucherBehaviour(
  db: AppDb,
  businessId: string,
  voucherType: VoucherType,
  input: {
    title?: string;
    defaultNarration?: string | null;
    defaultLedgerId?: string | null;
    printAfterSave?: boolean;
    requiredHeaderFields?: string[];
    qtyFormula?: string | null;
  }
): VoucherBehaviourDTO {
  if (input.qtyFormula && input.qtyFormula.trim()) {
    const lineNumFields = listCustomFields(db, businessId, {
      level: "voucher_line",
      voucherType,
    })
      .filter((f) => f.fieldType === "number")
      .map((f) => f.fieldKey);
    const check = validateQtyFormula(input.qtyFormula, lineNumFields);
    if (!check.valid) {
      throw new ValidationError(check.error ?? "Invalid quantity formula.");
    }
  }
  if (input.defaultLedgerId) assertBillLineLedger(db, businessId, voucherType, input.defaultLedgerId);
  const current = getVoucherBehaviour(db, businessId, voucherType);
  const now = new Date().toISOString();
  const next = {
    title: input.title?.trim() || current.title,
    defaultNarration:
      input.defaultNarration !== undefined ? input.defaultNarration?.trim() || null : current.defaultNarration,
    defaultLedgerId:
      input.defaultLedgerId !== undefined ? input.defaultLedgerId || null : current.defaultLedgerId,
    printAfterSave: input.printAfterSave !== undefined ? (input.printAfterSave ? 1 : 0) : current.printAfterSave ? 1 : 0,
    requiredHeaderFieldsJson: JSON.stringify(input.requiredHeaderFields ?? current.requiredHeaderFields),
    qtyFormula: input.qtyFormula !== undefined ? input.qtyFormula?.trim() || null : current.qtyFormula,
    updatedAt: now,
  };
  const existing = db
    .select({ id: voucherBehaviourConfigs.id })
    .from(voucherBehaviourConfigs)
    .where(
      and(
        eq(voucherBehaviourConfigs.businessId, businessId),
        eq(voucherBehaviourConfigs.voucherType, voucherType)
      )
    )
    .get();
  if (existing) {
    db.update(voucherBehaviourConfigs).set(next).where(eq(voucherBehaviourConfigs.id, existing.id)).run();
  } else {
    db.insert(voucherBehaviourConfigs)
      .values({ id: newId("vbh"), businessId, voucherType, ...next })
      .run();
  }
  writeAuditLog(db, {
    businessId,
    entityType: "voucher_behaviour",
    entityId: voucherType,
    action: "alter",
    newValue: next,
  });
  return getVoucherBehaviour(db, businessId, voucherType);
}

export function listVoucherSeries(
  db: AppDb,
  businessId: string,
  voucherType?: VoucherType
): VoucherSeriesDTO[] {
  const conds = [eq(voucherSeries.businessId, businessId)];
  if (voucherType) conds.push(eq(voucherSeries.voucherType, voucherType));
  return db
    .select()
    .from(voucherSeries)
    .where(and(...conds))
    .orderBy(asc(voucherSeries.voucherType), asc(voucherSeries.name))
    .all()
    .map((s) => ({
      id: s.id,
      voucherType: s.voucherType as VoucherType,
      name: s.name,
      prefix: s.prefix,
      suffix: s.suffix,
      padding: s.padding,
      nextNumber: s.nextNumber,
      resetPolicy: s.resetPolicy as "fy" | "never",
      isDefault: s.isDefault === 1,
      isActive: s.isActive === 1,
    }));
}

function assertSeriesDistinct(
  db: AppDb,
  businessId: string,
  voucherType: VoucherType,
  next: { name: string; prefix: string; suffix: string },
  ignoreId?: string
) {
  const others = db
    .select()
    .from(voucherSeries)
    .where(and(eq(voucherSeries.businessId, businessId), eq(voucherSeries.voucherType, voucherType)))
    .all()
    .filter((s) => s.id !== ignoreId);
  if (others.some((s) => s.name.trim().toLowerCase() === next.name.trim().toLowerCase())) {
    throw new ValidationError(`A numbering series named "${next.name.trim()}" already exists for this voucher type.`);
  }
  // "B" and "B2": the number B20001 of the second would be read as number 20001 of the first.
  const reads = (a: { prefix: string; suffix: string }, b: { prefix: string; suffix: string }) =>
    a.suffix === b.suffix && b.prefix !== a.prefix && b.prefix.startsWith(a.prefix) && /^[0-9]+$/.test(b.prefix.slice(a.prefix.length));
  const overlap = others.find((s) => reads(s, next) || reads(next, s));
  if (overlap) {
    throw new ValidationError(`Numbers of this series could be mistaken for numbers of the series "${overlap.name}". End the prefix with a letter or a sign such as "/" or "-".`);
  }
  if (others.some((s) => s.prefix === next.prefix && s.suffix === next.suffix)) {
    throw new ValidationError(
      "Another series of this voucher type already uses the same prefix and suffix. Give this series a different prefix so numbers never clash."
    );
  }
}

export function createVoucherSeries(
  db: AppDb,
  businessId: string,
  input: {
    voucherType: VoucherType;
    name: string;
    prefix?: string;
    suffix?: string;
    padding?: number;
    nextNumber?: number;
    resetPolicy?: "fy" | "never";
    isDefault?: boolean;
  }
): VoucherSeriesDTO {
  if (!input.name.trim()) throw new ValidationError("Enter a name for the numbering series.");
  assertSeriesDistinct(db, businessId, input.voucherType, {
    name: input.name,
    prefix: (input.prefix ?? "").trim(),
    suffix: (input.suffix ?? "").trim(),
  });
  const id = newId("vsr");
  const now = new Date().toISOString();
  if (input.isDefault) {
    db.update(voucherSeries)
      .set({ isDefault: 0 })
      .where(and(eq(voucherSeries.businessId, businessId), eq(voucherSeries.voucherType, input.voucherType)))
      .run();
  }
  db.insert(voucherSeries)
    .values({
      id,
      businessId,
      voucherType: input.voucherType,
      name: input.name.trim(),
      prefix: (input.prefix ?? "").trim(),
      suffix: (input.suffix ?? "").trim(),
      padding: Math.max(1, Math.min(8, input.padding ?? 4)),
      nextNumber: Math.max(1, input.nextNumber ?? 1),
      resetPolicy: input.resetPolicy ?? "fy",
      isDefault: input.isDefault ? 1 : 0,
      isActive: 1,
      createdAt: now,
    })
    .run();
  return listVoucherSeries(db, businessId, input.voucherType).find((s) => s.id === id)!;
}

export function updateVoucherSeries(
  db: AppDb,
  businessId: string,
  seriesId: string,
  patch: Partial<{
    name: string;
    prefix: string;
    suffix: string;
    padding: number;
    nextNumber: number;
    resetPolicy: "fy" | "never";
    isDefault: boolean;
    isActive: boolean;
  }>
): VoucherSeriesDTO {
  const existing = db
    .select()
    .from(voucherSeries)
    .where(and(eq(voucherSeries.id, seriesId), eq(voucherSeries.businessId, businessId)))
    .get();
  if (!existing) throw new NotFoundError("Numbering series not found.");
  assertSeriesDistinct(
    db,
    businessId,
    existing.voucherType as VoucherType,
    {
      name: patch.name ?? existing.name,
      prefix: patch.prefix !== undefined ? patch.prefix.trim() : existing.prefix,
      suffix: patch.suffix !== undefined ? patch.suffix.trim() : existing.suffix,
    },
    seriesId
  );
  if (patch.isActive === false && (existing.isDefault === 1 || patch.isDefault)) {
    throw new ValidationError("The default series cannot be switched off. Make another series the default first.");
  }
  if (patch.isDefault) {
    db.update(voucherSeries)
      .set({ isDefault: 0 })
      .where(and(eq(voucherSeries.businessId, businessId), eq(voucherSeries.voucherType, existing.voucherType)))
      .run();
  }
  db.update(voucherSeries)
    .set({
      name: patch.name !== undefined ? patch.name.trim() || existing.name : existing.name,
      prefix: patch.prefix !== undefined ? patch.prefix.trim() : existing.prefix,
      suffix: patch.suffix !== undefined ? patch.suffix.trim() : existing.suffix,
      padding: patch.padding !== undefined ? Math.max(1, Math.min(8, patch.padding)) : existing.padding,
      nextNumber: patch.nextNumber !== undefined ? Math.max(1, patch.nextNumber) : existing.nextNumber,
      resetPolicy: patch.resetPolicy ?? existing.resetPolicy,
      isDefault: patch.isDefault !== undefined ? (patch.isDefault ? 1 : 0) : existing.isDefault,
      isActive: patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.isActive,
    })
    .where(eq(voucherSeries.id, seriesId))
    .run();
  return listVoucherSeries(db, businessId, existing.voucherType as VoucherType).find((s) => s.id === seriesId)!;
}

export interface VoucherTypeCustomisation {
  columns: EntryColumnConfig[];
  headerFields: CustomFieldDefDTO[];
  lineFields: CustomFieldDefDTO[];
  behaviour: VoucherBehaviourDTO;
  series: VoucherSeriesDTO[];
}

export interface CustomisationBundle {
  features: FeatureSwitches;
  charges: ChargeDefDTO[];
  byType: Record<string, VoucherTypeCustomisation>;
}

/** Everything the entry screens need, for every voucher type, in one small read. */
export function getCustomisationBundle(db: AppDb, businessId: string): CustomisationBundle {
  const byType: Record<string, VoucherTypeCustomisation> = {};
  const allSeries = listVoucherSeries(db, businessId).filter((s) => s.isActive);
  for (const t of VOUCHER_TYPES) {
    byType[t] = {
      columns: getEntryColumns(db, businessId, t),
      headerFields: listCustomFields(db, businessId, { level: "voucher_header", voucherType: t }),
      lineFields: listCustomFields(db, businessId, { level: "voucher_line", voucherType: t }),
      behaviour: getVoucherBehaviour(db, businessId, t),
      series: allSeries.filter((s) => s.voucherType === t),
    };
  }
  return {
    features: getFeatureSwitches(db, businessId),
    charges: listChargeDefinitions(db, businessId, false),
    byType,
  };
}

/** Everything the Customise settings screen edits. */
export function getCustomiseSettings(db: AppDb, businessId: string) {
  return {
    features: getFeatureSwitches(db, businessId),
    fields: listCustomFields(db, businessId, { includeInactive: true }),
    // What each bill-line field does (tracked fields), and the item groups a field can be limited to.
    fieldJobs: listFieldJobs(db, businessId),
    itemGroups: listItemGroups(db, businessId),
    charges: listChargeDefinitions(db, businessId, true),
    columnsByType: Object.fromEntries(
      VOUCHER_TYPES.map((t) => [t, getEntryColumns(db, businessId, t)])
    ) as Record<string, EntryColumnConfig[]>,
    behaviours: VOUCHER_TYPES.map((t) => getVoucherBehaviour(db, businessId, t)),
    series: listVoucherSeries(db, businessId),
  };
}

function toFieldSnapshot(f: CustomFieldDefDTO): FieldSnapshot {
  return { key: f.fieldKey, label: f.label, fieldType: f.fieldType, showInPrint: f.showInPrint };
}

const BUILTIN_HEADER_LABELS: Record<string, string> = {
  partyBillNo: "Party bill number",
  narration: "Narration",
};

/**
 * Checks what the user typed against the saved settings and returns what the bill should
 * remember. A new bill takes the current settings; an edited bill keeps the layout, formula
 * and title it was first entered with.
 */
export function resolveVoucherCustomisation(
  db: AppDb,
  businessId: string,
  voucherType: VoucherType,
  input: {
    customValues?: Record<string, unknown> | null;
    lineCustomValues?: ReadonlyArray<Record<string, unknown> | null | undefined>;
    charges?: readonly AppliedChargeInput[];
    builtinHeader?: { partyBillNo?: string | null; narration?: string | null };
    existingVoucherId?: string | null;
  }
): VoucherCustomisationInput {
  const headerDefs = listCustomFields(db, businessId, { level: "voucher_header", voucherType });
  const lineDefs = listCustomFields(db, businessId, { level: "voucher_line", voucherType });
  const behaviour = getVoucherBehaviour(db, businessId, voucherType);

  let stored: ReturnType<typeof parseVoucherMeta> | null = null;
  if (input.existingVoucherId) {
    const row = db
      .select({ metadataJson: vouchers.metadataJson })
      .from(vouchers)
      .where(and(eq(vouchers.id, input.existingVoucherId), eq(vouchers.businessId, businessId)))
      .get();
    stored = parseVoucherMeta(row?.metadataJson);
  }

  const headerValues = cleanCustomValues(input.customValues);
  // On an edited bill, a field added after it was entered is welcome but never forced.
  const storedHeaderKeys = new Set(stored?.headerFields.map((f) => f.key) ?? []);
  const storedLineKeys = new Set(stored?.lineFields.map((f) => f.key) ?? []);
  const relax = (defs: CustomFieldDefDTO[], known: Set<string>) =>
    stored ? defs.map((d) => (known.has(d.fieldKey) ? d : { ...d, isRequired: false })) : defs;

  validateCustomFieldValues(relax(headerDefs, storedHeaderKeys), headerValues);
  const lineDefsForCheck = relax(lineDefs, storedLineKeys);
  (input.lineCustomValues ?? []).forEach((vals, idx) => {
    try {
      validateCustomFieldValues(lineDefsForCheck, cleanCustomValues(vals ?? {}));
    } catch (err) {
      if (err instanceof ValidationError) throw new ValidationError(`Line ${idx + 1}: ${err.message}`);
      throw err;
    }
  });

  if (!stored) {
    for (const key of behaviour.requiredHeaderFields) {
      const label = BUILTIN_HEADER_LABELS[key];
      if (!label) continue;
      const val = input.builtinHeader?.[key as "partyBillNo" | "narration"];
      if (!val || !val.trim()) throw new ValidationError(`${label} is required.`);
    }
  }

  // While GST is switched off, a new bill carries no GST on its charges either. An edited bill keeps what it was entered with.
  const gstOffForNewBill = !stored && !getFeatureSwitches(db, businessId).gst;
  const charges = [...(input.charges ?? [])].map((ch) => (gstOffForNewBill ? { ...ch, applyGst: false, gstRateBps: 0 } : ch));
  for (const ch of charges) {
    if (!ch.name.trim()) throw new ValidationError("Every charge needs a name.");
    const acc = db
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.id, ch.accountId), eq(accounts.businessId, businessId)))
      .get();
    if (!acc) throw new ValidationError(`Choose a ledger for the charge "${ch.name}".`);
    assertChargeLedgerAllowed(db, businessId, ch.accountId, ch.name);
  }

  // A field with a job for stock or a document number has no column: the bill remembers to show it under the item.
  const underKeys = new Set(listFieldJobs(db, businessId).filter((j) => j.job !== "info" && j.job !== "qty").map((j) => j.fieldKey));
  const lineSnapshot = (f: CustomFieldDefDTO): FieldSnapshot => (underKeys.has(f.fieldKey) ? { ...toFieldSnapshot(f), under: true } : toFieldSnapshot(f));
  const mergeSnapshots = (current: FieldSnapshot[], old: FieldSnapshot[]) => {
    const keys = new Set(current.map((f) => f.key));
    return [...current, ...old.filter((f) => !keys.has(f.key))];
  };

  if (stored && (stored.columns || stored.headerFields.length > 0 || stored.lineFields.length > 0)) {
    return {
      customValues: headerValues,
      charges,
      qtyFormula: stored.qtyFormula,
      columns: stored.columns,
      headerFields: mergeSnapshots(headerDefs.map(toFieldSnapshot), stored.headerFields),
      lineFields: mergeSnapshots(lineDefs.map(lineSnapshot), stored.lineFields),
      title: stored.title,
    };
  }
  if (stored) {
    // A bill from before layouts were saved keeps its old layout; it only gains what was typed now.
    return {
      customValues: headerValues,
      charges,
      qtyFormula: null,
      columns: null,
      headerFields: headerDefs.map(toFieldSnapshot),
      lineFields: lineDefs.map(lineSnapshot),
      title: null,
    };
  }

  const columns: ColumnSnapshot[] = getEntryColumns(db, businessId, voucherType)
    .filter((c) => c.visible)
    .map((c) => ({ key: c.key, label: c.label }));
  return {
    customValues: headerValues,
    charges,
    qtyFormula: behaviour.qtyFormula,
    columns,
    headerFields: headerDefs.map(toFieldSnapshot),
    lineFields: lineDefs.map(lineSnapshot),
    title: behaviour.title,
  };
}

/** Checks and packs the custom field values of a party or an item for saving. */
export function prepareMasterCustomValues(
  db: AppDb,
  businessId: string,
  level: "party" | "item",
  values: Record<string, unknown> | null | undefined
): { json: string | null; searchText: string | null } {
  const clean = cleanCustomValues(values);
  validateCustomFieldValues(listCustomFields(db, businessId, { level }), clean);
  if (Object.keys(clean).length === 0) return { json: null, searchText: null };
  // Found only by the values of fields in use; the values of a switched-off field are kept but not searched.
  const inUse = new Set(listCustomFields(db, businessId, { level }).map((f) => f.fieldKey));
  const searchable = Object.fromEntries(Object.entries(clean).filter(([k]) => inUse.has(k)));
  return { json: JSON.stringify(clean), searchText: customValuesSearchText(searchable) || null };
}

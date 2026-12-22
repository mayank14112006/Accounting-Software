import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { businesses } from "./core.ts";
import { accounts, VOUCHER_TYPES } from "./accounting.ts";

export const CUSTOM_FIELD_LEVELS = [
  "party",
  "item",
  "voucher_header",
  "voucher_line",
] as const;

export const CUSTOM_FIELD_TYPES = [
  "text",
  "number",
  "date",
  "boolean",
  "select",
  "phone",
  "url",
] as const;

export const customFieldDefinitions = sqliteTable(
  "custom_field_definitions",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    level: text("level", { enum: CUSTOM_FIELD_LEVELS }).notNull(),
    fieldKey: text("field_key").notNull(),
    label: text("label").notNull(),
    fieldType: text("field_type", { enum: CUSTOM_FIELD_TYPES }).notNull(),
    isRequired: integer("is_required").notNull().default(0),
    defaultValue: text("default_value"),
    optionsJson: text("options_json"), // JSON array of strings for pick list
    voucherTypesJson: text("voucher_types_json"), // JSON array of voucher types (null = all)
    showInPrint: integer("show_in_print").notNull().default(1),
    validationJson: text("validation_json"), // { min?, max?, pattern? }
    useInQtyFormula: integer("use_in_qty_formula").notNull().default(0),
    sortOrder: integer("sort_order").notNull().default(0),
    isActive: integer("is_active").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_custom_field_key").on(table.businessId, table.level, table.fieldKey),
    index("idx_custom_field_biz_level").on(table.businessId, table.level, table.isActive),
  ]
);

export const voucherColumnLayouts = sqliteTable(
  "voucher_column_layouts",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    voucherType: text("voucher_type", { enum: VOUCHER_TYPES }).notNull(),
    columnsJson: text("columns_json").notNull(), // JSON array of { key, label, visible, order }
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_voucher_col_layout").on(table.businessId, table.voucherType),
  ]
);

export const chargeDefinitions = sqliteTable(
  "charge_definitions",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "restrict" }),
    calcType: text("calc_type", { enum: ["percentage", "fixed"] }).notNull().default("fixed"),
    // For percentage: basis points (e.g. 250 = 2.5%). For fixed: paise (e.g. 50000 = ₹500).
    defaultValue: integer("default_value").notNull().default(0),
    effect: text("effect", { enum: ["add", "deduct"] }).notNull().default("add"),
    timing: text("timing", { enum: ["before_tax", "after_tax"] }).notNull().default("after_tax"),
    applyGst: integer("apply_gst").notNull().default(0),
    gstRateBps: integer("gst_rate_bps").notNull().default(0),
    sortOrder: integer("sort_order").notNull().default(0),
    isActive: integer("is_active").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_charge_def_biz").on(table.businessId, table.isActive, table.sortOrder),
  ]
);

export const voucherBehaviourConfigs = sqliteTable(
  "voucher_behaviour_configs",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    voucherType: text("voucher_type", { enum: VOUCHER_TYPES }).notNull(),
    title: text("title").notNull(),
    defaultNarration: text("default_narration"),
    defaultLedgerId: text("default_ledger_id").references(() => accounts.id, {
      onDelete: "set null",
    }),
    printAfterSave: integer("print_after_save").notNull().default(0),
    requiredHeaderFieldsJson: text("required_header_fields_json"), // JSON array of header keys
    qtyFormula: text("qty_formula"), // e.g. "pieces * length * width"
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_voucher_behaviour").on(table.businessId, table.voucherType),
  ]
);

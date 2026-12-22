import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { businesses } from "./core.ts";
import { voucherLines, vouchers } from "./accounting.ts";

export const units = sqliteTable(
  "units",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    code: text("code").notNull(), // PCS, KG, MTR, BOX, LTR, NOS
    name: text("name").notNull(),
    decimalPlaces: integer("decimal_places").notNull().default(0),
    isSystem: integer("is_system").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => [uniqueIndex("uq_units_business_code").on(table.businessId, table.code)]
);

export const items = sqliteTable(
  "items",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    sku: text("sku"),
    name: text("name").notNull(),
    description: text("description"),
    hsnSac: text("hsn_sac"),
    itemType: text("item_type", { enum: ["goods", "service"] })
      .notNull()
      .default("goods"),
    taxability: text("taxability", {
      enum: ["taxable", "exempt", "nil_rated", "non_gst"],
    })
      .notNull()
      .default("taxable"),
    // Rates in basis points (18% = 1800)
    gstRateBps: integer("gst_rate_bps").notNull().default(0),
    cessRateBps: integer("cess_rate_bps").notNull().default(0),
    baseUnitId: text("base_unit_id")
      .notNull()
      .references(() => units.id, { onDelete: "restrict" }),
    // Unit rates in ten-thousandths of a rupee (4 decimals)
    saleRateTenK: integer("sale_rate_ten_k").notNull().default(0),
    purchaseRateTenK: integer("purchase_rate_ten_k").notNull().default(0),
    isTaxInclusiveSale: integer("is_tax_inclusive_sale").notNull().default(0),
    isTaxInclusivePurchase: integer("is_tax_inclusive_purchase")
      .notNull()
      .default(0),
    // Quantities in thousandths (3 decimals)
    openingQtyMilli: integer("opening_qty_milli").notNull().default(0),
    openingRateTenK: integer("opening_rate_ten_k").notNull().default(0),
    openingValuePaise: integer("opening_value_paise").notNull().default(0),
    currentQtyMilli: integer("current_qty_milli").notNull().default(0),
    avgCostTenK: integer("avg_cost_ten_k").notNull().default(0),
    lowStockMilli: integer("low_stock_milli").notNull().default(0),
    // V2 placeholders (data fields only)
    batchTrackingEnabled: integer("batch_tracking_enabled").notNull().default(0),
    serialTrackingEnabled: integer("serial_tracking_enabled").notNull().default(0),
    customValuesJson: text("custom_values_json"),
    customSearchText: text("custom_search_text"),
    isActive: integer("is_active").notNull().default(1),
    isDemo: integer("is_demo").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_items_business_name").on(table.businessId, table.name),
    index("idx_items_hsn").on(table.businessId, table.hsnSac),
    uniqueIndex("uq_items_business_sku").on(table.businessId, table.sku),
  ]
);

export const itemUnitConversions = sqliteTable(
  "item_unit_conversions",
  {
    id: text("id").primaryKey(),
    itemId: text("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "cascade" }),
    alternateUnitId: text("alternate_unit_id")
      .notNull()
      .references(() => units.id, { onDelete: "restrict" }),
    // Number of base units in 1 alternate unit, scaled ×1000
    factorMilli: integer("factor_milli").notNull(),
  },
  (table) => [
    uniqueIndex("uq_item_alt_unit").on(table.itemId, table.alternateUnitId),
  ]
);

export const stockAdjustments = sqliteTable(
  "stock_adjustments",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    itemId: text("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "restrict" }),
    adjustmentDate: text("adjustment_date").notNull(), // YYYY-MM-DD
    adjustmentType: text("adjustment_type", {
      enum: ["increase", "decrease"],
    }).notNull(),
    qtyMilli: integer("qty_milli").notNull(),
    rateTenK: integer("rate_ten_k").notNull(),
    valuePaise: integer("value_paise").notNull(),
    reason: text("reason").notNull(),
    voucherId: text("voucher_id").references(() => vouchers.id, {
      onDelete: "restrict",
    }),
    createdBy: text("created_by").notNull().default("Owner"),
    isDemo: integer("is_demo").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_stock_adj_item_date").on(
      table.businessId,
      table.itemId,
      table.adjustmentDate
    ),
  ]
);

export const stockMovements = sqliteTable(
  "stock_movements",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    itemId: text("item_id")
      .notNull()
      .references(() => items.id, { onDelete: "restrict" }),
    voucherId: text("voucher_id").references(() => vouchers.id, {
      onDelete: "restrict",
    }),
    voucherLineId: text("voucher_line_id").references(() => voucherLines.id, {
      onDelete: "set null",
    }),
    adjustmentId: text("adjustment_id").references(() => stockAdjustments.id, {
      onDelete: "restrict",
    }),
    movementType: text("movement_type", {
      enum: [
        "opening",
        "purchase",
        "sale",
        "sales_return",
        "purchase_return",
        "adjustment_in",
        "adjustment_out",
        "cancel_reversal",
      ],
    }).notNull(),
    movementDate: text("movement_date").notNull(), // YYYY-MM-DD
    movementSeq: integer("movement_seq").notNull().default(0),
    // Signed quantity in thousandths (+inward, -outward)
    qtyMilli: integer("qty_milli").notNull(),
    unitRateTenK: integer("unit_rate_ten_k").notNull(),
    valuePaise: integer("value_paise").notNull(),
    // Running snapshots for deterministic back-dated recalculation
    runningQtyMilli: integer("running_qty_milli").notNull(),
    runningValuePaise: integer("running_value_paise").notNull(),
    runningAvgCostTenK: integer("running_avg_cost_ten_k").notNull(),
    cogsPaise: integer("cogs_paise").notNull().default(0),
    isReversed: integer("is_reversed").notNull().default(0),
    isDemo: integer("is_demo").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_stock_mov_item_order").on(
      table.itemId,
      table.movementDate,
      table.movementSeq,
      table.id
    ),
    index("idx_stock_mov_voucher").on(table.voucherId),
    index("idx_stock_mov_date").on(table.businessId, table.movementDate),
  ]
);

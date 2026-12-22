import {
  type AnySQLiteColumn,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { businesses, financialYears } from "./core.ts";

export const accountGroups = sqliteTable(
  "account_groups",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    name: text("name").notNull(),
    parentId: text("parent_id").references((): AnySQLiteColumn => accountGroups.id, {
      onDelete: "restrict",
    }),
    nature: text("nature", {
      enum: ["asset", "liability", "equity", "income", "expense"],
    }).notNull(),
    affectsGrossProfit: integer("affects_gross_profit").notNull().default(0),
    isSystem: integer("is_system").notNull().default(1),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_account_groups_code").on(table.businessId, table.code),
    index("idx_account_groups_parent").on(table.parentId),
  ]
);

export const accounts = sqliteTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => accountGroups.id, { onDelete: "restrict" }),
    code: text("code").notNull(),
    name: text("name").notNull(),
    isSystem: integer("is_system").notNull().default(0),
    isPartyLedger: integer("is_party_ledger").notNull().default(0),
    isBankAccount: integer("is_bank_account").notNull().default(0),
    // Money in INTEGER paise (never floats)
    openingBalancePaise: integer("opening_balance_paise").notNull().default(0),
    openingBalanceSide: text("opening_balance_side", { enum: ["dr", "cr"] })
      .notNull()
      .default("dr"),
    isActive: integer("is_active").notNull().default(1),
    isDemo: integer("is_demo").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_accounts_business_code").on(table.businessId, table.code),
    index("idx_accounts_group").on(table.businessId, table.groupId),
    index("idx_accounts_name").on(table.businessId, table.name),
  ]
);

export const parties = sqliteTable(
  "parties",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "restrict" }),
    type: text("type", { enum: ["customer", "supplier", "both"] }).notNull(),
    name: text("name").notNull(),
    tradeName: text("trade_name"),
    gstin: text("gstin"),
    pan: text("pan"),
    gstRegistrationType: text("gst_registration_type", {
      enum: ["regular", "composition", "unregistered", "consumer"],
    })
      .notNull()
      .default("unregistered"),
    stateCode: text("state_code").notNull().default("07"),
    phone: text("phone"),
    email: text("email"),
    billingAddress: text("billing_address"),
    shippingAddress: text("shipping_address"),
    city: text("city"),
    pincode: text("pincode"),
    creditLimitPaise: integer("credit_limit_paise").notNull().default(0),
    creditDays: integer("credit_days").notNull().default(0),
    openingBalancePaise: integer("opening_balance_paise").notNull().default(0),
    openingBalanceSide: text("opening_balance_side", { enum: ["dr", "cr"] })
      .notNull()
      .default("dr"),
    notes: text("notes"),
    customValuesJson: text("custom_values_json"),
    customSearchText: text("custom_search_text"),
    isActive: integer("is_active").notNull().default(1),
    isDemo: integer("is_demo").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_parties_account").on(table.accountId),
    index("idx_parties_business_type").on(table.businessId, table.type),
    index("idx_parties_name").on(table.businessId, table.name),
    index("idx_parties_gstin").on(table.businessId, table.gstin),
  ]
);

export const VOUCHER_TYPES = [
  "sales",
  "purchase",
  "credit_note",
  "debit_note",
  "receipt",
  "payment",
  "journal",
  "contra",
  "bill_of_supply",
] as const;

export const voucherSeries = sqliteTable(
  "voucher_series",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    voucherType: text("voucher_type", { enum: VOUCHER_TYPES }).notNull(),
    name: text("name").notNull(),
    prefix: text("prefix").notNull().default(""),
    suffix: text("suffix").notNull().default(""),
    padding: integer("padding").notNull().default(4),
    nextNumber: integer("next_number").notNull().default(1),
    resetPolicy: text("reset_policy", { enum: ["fy", "never"] })
      .notNull()
      .default("fy"),
    isDefault: integer("is_default").notNull().default(1),
    isActive: integer("is_active").notNull().default(1),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_voucher_series_name").on(
      table.businessId,
      table.voucherType,
      table.name
    ),
  ]
);

export const vouchers = sqliteTable(
  "vouchers",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    financialYearId: text("financial_year_id")
      .notNull()
      .references(() => financialYears.id, { onDelete: "restrict" }),
    seriesId: text("series_id").references(() => voucherSeries.id, {
      onDelete: "restrict",
    }),
    voucherType: text("voucher_type", { enum: VOUCHER_TYPES }).notNull(),
    voucherNumber: text("voucher_number").notNull(),
    voucherDate: text("voucher_date").notNull(), // YYYY-MM-DD
    dueDate: text("due_date"), // YYYY-MM-DD
    partyId: text("party_id").references(() => parties.id, {
      onDelete: "restrict",
    }),
    placeOfSupplyStateCode: text("place_of_supply_state_code"),
    isInterstate: integer("is_interstate").notNull().default(0),
    isReverseCharge: integer("is_reverse_charge").notNull().default(0),
    supplyType: text("supply_type", {
      enum: ["taxable", "exempt", "nil_rated", "non_gst"],
    })
      .notNull()
      .default("taxable"),
    partyBillNo: text("party_bill_no"),
    partyBillDate: text("party_bill_date"),
    referenceVoucherId: text("reference_voucher_id").references(
      (): AnySQLiteColumn => vouchers.id,
      { onDelete: "restrict" }
    ),
    // Money totals in INTEGER paise
    subtotalPaise: integer("subtotal_paise").notNull().default(0),
    discountTotalPaise: integer("discount_total_paise").notNull().default(0),
    taxableTotalPaise: integer("taxable_total_paise").notNull().default(0),
    cgstTotalPaise: integer("cgst_total_paise").notNull().default(0),
    sgstTotalPaise: integer("sgst_total_paise").notNull().default(0),
    igstTotalPaise: integer("igst_total_paise").notNull().default(0),
    cessTotalPaise: integer("cess_total_paise").notNull().default(0),
    roundOffPaise: integer("round_off_paise").notNull().default(0),
    grandTotalPaise: integer("grand_total_paise").notNull().default(0),
    status: text("status", { enum: ["draft", "posted", "cancelled"] })
      .notNull()
      .default("draft"),
    reversesVoucherId: text("reverses_voucher_id").references(
      (): AnySQLiteColumn => vouchers.id,
      { onDelete: "restrict" }
    ),
    reversedByVoucherId: text("reversed_by_voucher_id").references(
      (): AnySQLiteColumn => vouchers.id,
      { onDelete: "restrict" }
    ),
    narration: text("narration"),
    sourceType: text("source_type", {
      enum: ["manual", "bank_import", "bill_import", "opening"],
    })
      .notNull()
      .default("manual"),
    sourceBatchId: text("source_batch_id"),
    idempotencyKey: text("idempotency_key"),
    // V3 placeholders (data fields only; never faked)
    eInvoiceIrn: text("e_invoice_irn"),
    eWayBillNo: text("e_way_bill_no"),
    // V2/V3 extensibility (transport, custom fields, etc.)
    metadataJson: text("metadata_json"),
    // Lower-cased custom field values of the voucher and its lines, for search
    customSearchText: text("custom_search_text"),
    isDemo: integer("is_demo").notNull().default(0),
    createdBy: text("created_by").notNull().default("Owner"),
    updatedBy: text("updated_by"),
    cancelledBy: text("cancelled_by"),
    cancelledAt: text("cancelled_at"),
    cancelReason: text("cancel_reason"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_voucher_number").on(
      table.businessId,
      table.voucherType,
      table.financialYearId,
      table.voucherNumber
    ),
    uniqueIndex("uq_voucher_idempotency").on(table.idempotencyKey),
    index("idx_vouchers_date").on(table.businessId, table.voucherDate),
    index("idx_vouchers_party").on(table.businessId, table.partyId),
    index("idx_vouchers_type_status").on(
      table.businessId,
      table.voucherType,
      table.status
    ),
    index("idx_vouchers_party_bill").on(
      table.businessId,
      table.partyId,
      table.partyBillNo
    ),
  ]
);

export const voucherLines = sqliteTable(
  "voucher_lines",
  {
    id: text("id").primaryKey(),
    voucherId: text("voucher_id")
      .notNull()
      .references(() => vouchers.id, { onDelete: "cascade" }),
    lineNo: integer("line_no").notNull(),
    itemId: text("item_id"),
    accountId: text("account_id").references(() => accounts.id, {
      onDelete: "restrict",
    }),
    description: text("description"),
    hsnSac: text("hsn_sac"),
    // Quantity in thousandths (3 decimals)
    qtyMilli: integer("qty_milli").notNull().default(0),
    unitId: text("unit_id"),
    altQtyMilli: integer("alt_qty_milli"),
    altUnitId: text("alt_unit_id"),
    // Rate in ten-thousandths of a rupee (4 decimals)
    rateTenK: integer("rate_ten_k").notNull().default(0),
    isTaxInclusive: integer("is_tax_inclusive").notNull().default(0),
    // Amounts in INTEGER paise
    grossAmountPaise: integer("gross_amount_paise").notNull().default(0),
    discountPaise: integer("discount_paise").notNull().default(0),
    taxableValuePaise: integer("taxable_value_paise").notNull().default(0),
    taxability: text("taxability", {
      enum: ["taxable", "exempt", "nil_rated", "non_gst"],
    })
      .notNull()
      .default("taxable"),
    // Rates in basis points (18% = 1800)
    gstRateBps: integer("gst_rate_bps").notNull().default(0),
    cessRateBps: integer("cess_rate_bps").notNull().default(0),
    cgstPaise: integer("cgst_paise").notNull().default(0),
    sgstPaise: integer("sgst_paise").notNull().default(0),
    igstPaise: integer("igst_paise").notNull().default(0),
    cessPaise: integer("cess_paise").notNull().default(0),
    lineTotalPaise: integer("line_total_paise").notNull().default(0),
    cogsPaise: integer("cogs_paise").notNull().default(0),
    customValuesJson: text("custom_values_json"),
  },
  (table) => [
    index("idx_voucher_lines_voucher").on(table.voucherId),
    index("idx_voucher_lines_item").on(table.itemId),
  ]
);

export const journalLines = sqliteTable(
  "journal_lines",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    voucherId: text("voucher_id")
      .notNull()
      .references(() => vouchers.id, { onDelete: "restrict" }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "restrict" }),
    partyId: text("party_id").references(() => parties.id, {
      onDelete: "restrict",
    }),
    lineDate: text("line_date").notNull(), // YYYY-MM-DD
    // Non-negative integer paise; invariant enforced in app transaction: sum(debit) = sum(credit)
    debitPaise: integer("debit_paise").notNull().default(0),
    creditPaise: integer("credit_paise").notNull().default(0),
    narration: text("narration"),
    isReversal: integer("is_reversal").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_journal_voucher").on(table.voucherId),
    index("idx_journal_account_date").on(
      table.businessId,
      table.accountId,
      table.lineDate
    ),
    index("idx_journal_party_date").on(
      table.businessId,
      table.partyId,
      table.lineDate
    ),
    index("idx_journal_date").on(table.businessId, table.lineDate),
  ]
);

export const billReferences = sqliteTable(
  "bill_references",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    partyId: text("party_id")
      .notNull()
      .references(() => parties.id, { onDelete: "restrict" }),
    voucherId: text("voucher_id").references(() => vouchers.id, {
      onDelete: "restrict",
    }),
    refNumber: text("ref_number").notNull(),
    refDate: text("ref_date").notNull(), // YYYY-MM-DD
    dueDate: text("due_date").notNull(), // YYYY-MM-DD
    direction: text("direction", { enum: ["receivable", "payable"] }).notNull(),
    originalAmountPaise: integer("original_amount_paise").notNull(),
    settledAmountPaise: integer("settled_amount_paise").notNull().default(0),
    status: text("status", {
      enum: ["open", "partial", "settled", "cancelled"],
    })
      .notNull()
      .default("open"),
    isOpening: integer("is_opening").notNull().default(0),
    isDemo: integer("is_demo").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_bill_refs_party_status").on(
      table.businessId,
      table.partyId,
      table.status
    ),
    index("idx_bill_refs_due_date").on(table.businessId, table.dueDate),
  ]
);

export const billAllocations = sqliteTable(
  "bill_allocations",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    voucherId: text("voucher_id")
      .notNull()
      .references(() => vouchers.id, { onDelete: "restrict" }),
    partyId: text("party_id")
      .notNull()
      .references(() => parties.id, { onDelete: "restrict" }),
    billReferenceId: text("bill_reference_id").references(
      () => billReferences.id,
      { onDelete: "restrict" }
    ),
    allocationType: text("allocation_type", {
      enum: ["against_ref", "new_ref", "advance", "on_account"],
    }).notNull(),
    amountPaise: integer("amount_paise").notNull(),
    direction: text("direction", { enum: ["dr", "cr"] }).notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_bill_alloc_voucher").on(table.voucherId),
    index("idx_bill_alloc_party").on(table.businessId, table.partyId),
    index("idx_bill_alloc_ref").on(table.billReferenceId),
  ]
);

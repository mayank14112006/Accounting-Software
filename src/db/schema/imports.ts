import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { attachments, businesses } from "./core.ts";
import { accounts, parties, vouchers } from "./accounting.ts";

export const bankAccounts = sqliteTable(
  "bank_accounts",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "restrict" }),
    bankName: text("bank_name").notNull(),
    accountHolderName: text("account_holder_name"),
    accountNumberMasked: text("account_number_masked"),
    accountNumberLast4: text("account_number_last4"),
    ifsc: text("ifsc"),
    branch: text("branch"),
    openingBalancePaise: integer("opening_balance_paise").notNull().default(0),
    openingBalanceDate: text("opening_balance_date"),
    isActive: integer("is_active").notNull().default(1),
    isDemo: integer("is_demo").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_bank_accounts_ledger").on(table.accountId),
    index("idx_bank_accounts_business").on(table.businessId),
  ]
);

export const bankColumnMappings = sqliteTable(
  "bank_column_mappings",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    bankName: text("bank_name").notNull(),
    signature: text("signature").notNull(), // normalized header fingerprint
    dateCol: text("date_col").notNull(),
    narrationCol: text("narration_col").notNull(),
    refCol: text("ref_col"),
    debitCol: text("debit_col"),
    creditCol: text("credit_col"),
    amountCol: text("amount_col"),
    typeCol: text("type_col"),
    balanceCol: text("balance_col"),
    dateFormat: text("date_format").notNull().default("DD/MM/YYYY"),
    headerRowIndex: integer("header_row_index").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_bank_mapping_sig").on(table.businessId, table.signature),
  ]
);

export const bankRules = sqliteTable(
  "bank_rules",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    bankAccountId: text("bank_account_id").references(() => bankAccounts.id, {
      onDelete: "cascade",
    }),
    priority: integer("priority").notNull().default(100),
    matchField: text("match_field", {
      enum: ["narration", "ref", "both"],
    })
      .notNull()
      .default("narration"),
    matchType: text("match_type", {
      enum: ["contains", "starts_with", "exact", "regex"],
    })
      .notNull()
      .default("contains"),
    pattern: text("pattern").notNull(),
    targetAccountId: text("target_account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "restrict" }),
    targetPartyId: text("target_party_id").references(() => parties.id, {
      onDelete: "set null",
    }),
    voucherType: text("voucher_type", {
      enum: ["receipt", "payment", "contra", "journal"],
    }).notNull(),
    hitCount: integer("hit_count").notNull().default(0),
    isActive: integer("is_active").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_bank_rules_priority").on(
      table.businessId,
      table.isActive,
      table.priority
    ),
  ]
);

export const uploadBatches = sqliteTable(
  "upload_batches",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => attachments.id, { onDelete: "restrict" }),
    detectedType: text("detected_type", {
      enum: ["bank_statement", "bill"],
    }).notNull(),
    confirmedType: text("confirmed_type", {
      enum: ["bank_statement", "bill"],
    }).notNull(),
    bankAccountId: text("bank_account_id").references(() => bankAccounts.id, {
      onDelete: "restrict",
    }),
    status: text("status", {
      enum: [
        "uploaded",
        "reading",
        "ready_to_review",
        "needs_manual_entry",
        "partial_posted",
        "posted",
        "failed_retry",
        "undone",
      ],
    })
      .notNull()
      .default("uploaded"),
    openingBalancePaise: integer("opening_balance_paise"),
    closingBalancePaise: integer("closing_balance_paise"),
    computedClosingPaise: integer("computed_closing_paise"),
    balanceCheckPassed: integer("balance_check_passed"),
    totalRows: integer("total_rows").notNull().default(0),
    matchedRows: integer("matched_rows").notNull().default(0),
    postedRows: integer("posted_rows").notNull().default(0),
    errorMessage: text("error_message"),
    isDemo: integer("is_demo").notNull().default(0),
    uploadedBy: text("uploaded_by").notNull().default("Owner"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_upload_batches_status").on(table.businessId, table.status),
    index("idx_upload_batches_created").on(table.businessId, table.createdAt),
  ]
);

export const bankRows = sqliteTable(
  "bank_rows",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    batchId: text("batch_id")
      .notNull()
      .references(() => uploadBatches.id, { onDelete: "cascade" }),
    bankAccountId: text("bank_account_id")
      .notNull()
      .references(() => bankAccounts.id, { onDelete: "restrict" }),
    rowIndex: integer("row_index").notNull(),
    txnDate: text("txn_date").notNull(), // YYYY-MM-DD
    valueDate: text("value_date"),
    narration: text("narration").notNull(),
    referenceNo: text("reference_no"),
    debitPaise: integer("debit_paise").notNull().default(0),
    creditPaise: integer("credit_paise").notNull().default(0),
    balancePaise: integer("balance_paise"),
    // SHA-256 of date + amount + normalized narration + balance for duplicate detection
    rowFingerprint: text("row_fingerprint").notNull(),
    isDuplicate: integer("is_duplicate").notNull().default(0),
    matchSource: text("match_source", {
      enum: ["rule", "fuzzy_party", "ai", "manual", "suspense"],
    })
      .notNull()
      .default("suspense"),
    matchedRuleId: text("matched_rule_id").references(() => bankRules.id, {
      onDelete: "set null",
    }),
    suggestedAccountId: text("suggested_account_id").references(
      () => accounts.id,
      { onDelete: "restrict" }
    ),
    suggestedPartyId: text("suggested_party_id").references(() => parties.id, {
      onDelete: "set null",
    }),
    suggestedVoucherType: text("suggested_voucher_type", {
      enum: ["receipt", "payment", "contra", "journal"],
    }),
    // 0..10000 basis points
    confidenceBps: integer("confidence_bps").notNull().default(0),
    reviewStatus: text("review_status", {
      enum: ["pending", "confirmed", "skipped", "posted"],
    })
      .notNull()
      .default("pending"),
    postedVoucherId: text("posted_voucher_id").references(() => vouchers.id, {
      onDelete: "restrict",
    }),
    rawJson: text("raw_json"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_bank_rows_batch").on(table.batchId, table.rowIndex),
    index("idx_bank_rows_fingerprint").on(
      table.businessId,
      table.bankAccountId,
      table.rowFingerprint
    ),
    index("idx_bank_rows_date").on(table.businessId, table.txnDate),
  ]
);

export const extractedDocuments = sqliteTable(
  "extracted_documents",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    batchId: text("batch_id")
      .notNull()
      .references(() => uploadBatches.id, { onDelete: "cascade" }),
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => attachments.id, { onDelete: "restrict" }),
    documentKind: text("document_kind", {
      enum: ["purchase_bill", "sales_bill", "bank_statement_page"],
    }).notNull(),
    aiModel: text("ai_model"),
    aiRawJson: text("ai_raw_json"),
    aiTotalPaise: integer("ai_total_paise"),
    computedTotalPaise: integer("computed_total_paise"),
    hasTotalMismatch: integer("has_total_mismatch").notNull().default(0),
    duplicateOfVoucherId: text("duplicate_of_voucher_id").references(
      () => vouchers.id,
      { onDelete: "set null" }
    ),
    matchedPartyId: text("matched_party_id").references(() => parties.id, {
      onDelete: "set null",
    }),
    confidenceJson: text("confidence_json"),
    reviewStatus: text("review_status", {
      enum: ["pending", "confirmed", "skipped", "posted", "needs_manual_entry"],
    })
      .notNull()
      .default("pending"),
    postedVoucherId: text("posted_voucher_id").references(() => vouchers.id, {
      onDelete: "restrict",
    }),
    reviewedBy: text("reviewed_by"),
    reviewedAt: text("reviewed_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_extracted_docs_batch").on(table.batchId),
    index("idx_extracted_docs_status").on(table.businessId, table.reviewStatus),
  ]
);

export const aiUsageLogs = sqliteTable(
  "ai_usage_logs",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    usageDate: text("usage_date").notNull(), // YYYY-MM-DD
    model: text("model").notNull(),
    documentCount: integer("document_count").notNull().default(1),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    // Micro-USD integer (1 USD = 1,000,000 micro-USD)
    estimatedCostMicroUsd: integer("estimated_cost_micro_usd")
      .notNull()
      .default(0),
    batchId: text("batch_id").references(() => uploadBatches.id, {
      onDelete: "set null",
    }),
    status: text("status", { enum: ["success", "retry", "failed"] }).notNull(),
    errorMessage: text("error_message"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_ai_usage_date").on(table.businessId, table.usageDate)]
);

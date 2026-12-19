import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const businesses = sqliteTable("businesses", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  legalName: text("legal_name"),
  gstin: text("gstin"),
  pan: text("pan"),
  stateCode: text("state_code").notNull().default("07"),
  gstRegistrationType: text("gst_registration_type", {
    enum: ["regular", "composition", "unregistered"],
  })
    .notNull()
    .default("regular"),
  address: text("address"),
  city: text("city"),
  pincode: text("pincode"),
  phone: text("phone"),
  email: text("email"),
  bankName: text("bank_name"),
  bankAccountNo: text("bank_account_no"),
  bankIfsc: text("bank_ifsc"),
  bankBranch: text("bank_branch"),
  upiId: text("upi_id"),
  logoPath: text("logo_path"),
  defaultTemplate: text("default_template", {
    enum: ["a4_classic", "a4_modern", "thermal_80mm"],
  })
    .notNull()
    .default("a4_classic"),
  invoiceHeaderText: text("invoice_header_text"),
  invoiceFooterText: text("invoice_footer_text"),
  invoiceWatermark: text("invoice_watermark"),
  negativeStockPolicy: text("negative_stock_policy", {
    enum: ["warn", "block", "allow"],
  })
    .notNull()
    .default("warn"),
  uiMode: text("ui_mode", { enum: ["simple", "pro"] })
    .notNull()
    .default("simple"),
  isDemo: integer("is_demo").notNull().default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const financialYears = sqliteTable(
  "financial_years",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    label: text("label").notNull(), // e.g. "2026-27"
    startDate: text("start_date").notNull(), // YYYY-MM-DD (April 1)
    endDate: text("end_date").notNull(), // YYYY-MM-DD (March 31)
    isCurrent: integer("is_current").notNull().default(0),
    isClosed: integer("is_closed").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_fy_business_label").on(table.businessId, table.label),
    index("idx_fy_business_dates").on(
      table.businessId,
      table.startDate,
      table.endDate
    ),
  ]
);

export const periodLocks = sqliteTable(
  "period_locks",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    fromDate: text("from_date").notNull(), // YYYY-MM-DD
    toDate: text("to_date").notNull(), // YYYY-MM-DD
    isLocked: integer("is_locked").notNull().default(1),
    reason: text("reason"),
    lockedBy: text("locked_by"),
    lockedAt: text("locked_at").notNull(),
  },
  (table) => [
    index("idx_period_locks_business_dates").on(
      table.businessId,
      table.fromDate,
      table.toDate
    ),
  ]
);

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email"),
    role: text("role", { enum: ["owner", "staff", "accountant"] })
      .notNull()
      .default("owner"),
    isActive: integer("is_active").notNull().default(1),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_users_business").on(table.businessId),
    uniqueIndex("uq_users_business_email").on(table.businessId, table.email),
  ]
);

export const settings = sqliteTable(
  "settings",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    valueJson: text("value_json").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("uq_settings_business_key").on(table.businessId, table.key),
  ]
);

export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    action: text("action", {
      enum: [
        "create",
        "alter",
        "cancel",
        "delete",
        "lock",
        "unlock",
        "import",
        "undo",
      ],
    }).notNull(),
    actorUserId: text("actor_user_id"),
    actorName: text("actor_name").notNull().default("Owner"),
    oldValueJson: text("old_value_json"),
    newValueJson: text("new_value_json"),
    reason: text("reason"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_audit_entity").on(table.businessId, table.entityType, table.entityId),
    index("idx_audit_created").on(table.businessId, table.createdAt),
  ]
);

export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    payloadJson: text("payload_json").notNull(),
    status: text("status", {
      enum: ["pending", "processing", "completed", "failed", "dead"],
    })
      .notNull()
      .default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    runAfter: text("run_after").notNull(),
    lockedAt: text("locked_at"),
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_jobs_status_run_after").on(table.status, table.runAfter),
    index("idx_jobs_business").on(table.businessId),
  ]
);

export const attachments = sqliteTable(
  "attachments",
  {
    id: text("id").primaryKey(),
    businessId: text("business_id")
      .notNull()
      .references(() => businesses.id, { onDelete: "cascade" }),
    originalName: text("original_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256Hash: text("sha256_hash").notNull(),
    storagePath: text("storage_path").notNull(),
    category: text("category", {
      enum: ["bank_statement", "bill", "logo", "other"],
    }).notNull(),
    isDemo: integer("is_demo").notNull().default(0),
    uploadedBy: text("uploaded_by"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_attachments_hash").on(table.businessId, table.sha256Hash),
    index("idx_attachments_created").on(table.businessId, table.createdAt),
  ]
);

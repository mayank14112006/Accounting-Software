/**
 * Centralized UI text (English).
 * No hardcoded user-facing strings in components.
 */
export const en = {
  app: {
    name: "Upload & Done",
    subtitle: "Accounting, Billing & Stock",
    localFirstBadge: "Local-first",
    defaultBusinessName: "My Business",
    defaultFyLabel: "FY 2026-27",
  },
  nav: {
    dashboard: "Dashboard",
    uploads: "Upload & Review",
    sales: "Sales",
    purchases: "Purchases",
    vouchers: "Vouchers",
    parties: "Parties",
    items: "Items & Stock",
    reports: "Reports",
    settings: "Settings",
    newMenu: "+ New",
    uploadFab: "Upload",
    searchPlaceholder: "Search parties, bills, items...",
    searchShortcut: "Ctrl+K",
    shortcutsButton: "Keyboard shortcuts",
  },
  quickActions: {
    newInvoice: "New Invoice",
    upload: "Upload Statement / Bill",
    addReceipt: "Add Receipt",
    addExpense: "Add Expense",
    comingInPhase: "Scheduled for upcoming phase",
  },
  home: {
    title: "Foundation Ready (Phase 0)",
    description:
      "Local SQLite schema, Tally-style Chart of Accounts seed, design system, and application shell are set up. Feature modules unlock phase by phase.",
    tiles: {
      toCollect: "Money to collect",
      toPay: "Money to pay",
      cashAndBank: "Cash + Bank",
      stockValue: "Stock value",
      monthSales: "This month's sales",
      monthPurchases: "This month's purchases",
      overdueCustomers: "Overdue customers",
      lowStock: "Low stock items",
      pendingReview: "Pending review",
    },
    emptyValue: "₹0.00",
    emptyValueDr: "₹0.00 Dr",
    emptyValueCr: "₹0.00 Cr",
    emptyCount: "0",
    setupChecklistTitle: "Phase 0 Setup Status",
    setupItems: {
      dbSchema: "SQLite schema (WAL mode, integer paise, FK integrity)",
      coaSeed: "Tally-style Chart of Accounts seed (21 groups, 44 ledgers)",
      designSystem: "Design system & responsive shell (desktop sidebar, mobile nav)",
      i18n: "Centralized translation strings (src/lib/i18n/en.ts)",
      docs: "Tracking docs (DECISIONS.md, ACCOUNTING_RULES.md, PROGRESS.md)",
    },
    nextPhaseNote:
      "Next phase (Phase 1): Double-entry accounting engine, money/GST/rounding helpers, audit log, period lock, Parties & Items CRUD with ledgers.",
    comingSoonLabel: "Coming soon",
  },
  shortcuts: {
    title: "Keyboard Shortcuts",
    close: "Close",
    items: [
      { key: "Ctrl+K", desc: "Global search (Phase 6)" },
      { key: "Ctrl+S", desc: "Save voucher (Phase 2)" },
      { key: "Ctrl+N", desc: "New voucher line (Phase 2)" },
      { key: "Ctrl+D", desc: "Delete voucher line (Phase 2)" },
      { key: "Alt+S", desc: "Quick Sales Invoice (Phase 2)" },
      { key: "Alt+P", desc: "Quick Purchase Invoice (Phase 2)" },
      { key: "Alt+R", desc: "Quick Receipt (Phase 2)" },
      { key: "?", desc: "Open shortcuts help" },
    ],
  },
} as const;

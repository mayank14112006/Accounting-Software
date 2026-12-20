/**
 * Formats immutable audit log entries in plain words and Indian Standard Time (Asia/Kolkata).
 */

const ACTION_LABELS: Record<string, string> = {
  create: "Created",
  alter: "Edited",
  cancel: "Cancelled",
  delete: "Deleted",
  lock: "Locked period",
  unlock: "Unlocked period",
  import: "Imported",
  undo: "Undid import",
};

const ENTITY_LABELS: Record<string, string> = {
  voucher: "Voucher",
  party: "Party",
  item: "Item",
  stock_adjustment: "Stock adjustment",
  account: "Ledger",
  account_group: "Account group",
  unit: "Unit",
  period_lock: "Period lock",
  bank_rule: "Bank rule",
  bank_account: "Bank account",
  bank_statement_batch: "Bank statement import",
  bill_import_batch: "Bill import",
  opening_balances: "Opening balances",
  business: "Business profile",
  settings: "Settings",
};

export function formatAuditAction(action: string): string {
  return ACTION_LABELS[action] ?? action.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

export function formatAuditEntity(entityType: string): string {
  return (
    ENTITY_LABELS[entityType] ??
    entityType.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase())
  );
}

/**
 * Converts an ISO timestamp string into DD/MM/YYYY hh:mm AM/PM in Asia/Kolkata (IST).
 */
export function formatAuditTimestampIST(isoString: string): string {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;

  const parts = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(date);

  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("day")}/${get("month")}/${get("year")} ${get("hour")}:${get("minute")} ${get("dayPeriod").toUpperCase()}`;
}

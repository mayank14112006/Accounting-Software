import crypto from "node:crypto";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { getAccountByCode, newId } from "../accounting/engine.ts";
import { assertValidIsoDate } from "../accounting/dates.ts";
import { NotFoundError, ValidationError } from "../accounting/errors.ts";
import { assertQtyInRange } from "../accounting/limits.ts";
import { formatDateDDMMYYYY, formatINR } from "../accounting/money.ts";
import { buildUpiPaymentUri } from "../print/upi-qr.ts";
import { createItemVoucher, diffDaysIso, type VoucherLineInput } from "./vouchers.ts";

/**
 * Getting paid: reminder schedules with a log, recurring invoices, interest on overdue bills and a
 * view-only link for a customer. Reminders are prepared by the app and sent by the user with one
 * click through WhatsApp or their email program; the app itself never sends a message.
 */

const client = sqliteOf;

function readSetting<T>(db: AppDb, businessId: string, key: string, fallback: T): T {
  const row = client(db).prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = ?").get(businessId, key) as
    | { v: string }
    | undefined;
  if (!row) return fallback;
  try {
    return { ...fallback, ...(JSON.parse(row.v) as object) } as T;
  } catch {
    return fallback;
  }
}

function writeSetting(db: AppDb, businessId: string, key: string, value: unknown): void {
  const sqlite = client(db);
  const now = new Date().toISOString();
  const existing = sqlite.prepare("SELECT id FROM settings WHERE business_id = ? AND key = ?").get(businessId, key) as { id: string } | undefined;
  if (existing) sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(value), now, existing.id);
  else sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)").run(newId("set"), businessId, key, JSON.stringify(value), now);
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/* --------------------------------- Reminders --------------------------------- */

export interface ReminderSchedule {
  /** Nothing is prepared or sent while this is off. */
  enabled: boolean;
  beforeDue: boolean;
  beforeDays: number;
  onDue: boolean;
  afterDue: boolean;
  /** After the due date, remind again every this many days. */
  afterEveryDays: number;
}

export const DEFAULT_REMINDER_SCHEDULE: ReminderSchedule = {
  enabled: false,
  beforeDue: true,
  beforeDays: 3,
  onDue: true,
  afterDue: true,
  afterEveryDays: 7,
};

export function getReminderSchedule(db: AppDb, businessId: string): ReminderSchedule {
  const s = readSetting(db, businessId, "reminder_schedule", DEFAULT_REMINDER_SCHEDULE);
  const int = (v: unknown, min: number, max: number, d: number) => (Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : d);
  return {
    enabled: s.enabled === true,
    beforeDue: s.beforeDue !== false,
    beforeDays: int(s.beforeDays, 1, 60, 3),
    onDue: s.onDue !== false,
    afterDue: s.afterDue !== false,
    afterEveryDays: int(s.afterEveryDays, 1, 90, 7),
  };
}

export function saveReminderSchedule(db: AppDb, businessId: string, patch: Partial<ReminderSchedule>): ReminderSchedule {
  const next = { ...getReminderSchedule(db, businessId), ...patch };
  if (!Number.isInteger(next.beforeDays) || next.beforeDays < 1 || next.beforeDays > 60) {
    throw new ValidationError("Days before the due date must be between 1 and 60.");
  }
  if (!Number.isInteger(next.afterEveryDays) || next.afterEveryDays < 1 || next.afterEveryDays > 90) {
    throw new ValidationError("Days between reminders after the due date must be between 1 and 90.");
  }
  writeSetting(db, businessId, "reminder_schedule", next);
  return getReminderSchedule(db, businessId);
}

export interface ReminderBill {
  billId: string;
  /** The voucher the bill came from; it stays the same when the bill is edited. Opening bills have none. */
  voucherId: string | null;
  partyId: string;
  partyName: string;
  partyPhone: string | null;
  partyEmail: string | null;
  refNumber: string;
  refDate: string;
  dueDate: string;
  pendingPaise: number;
  /** Days past the due date; 0 when not yet overdue (the same rule the ageing report uses). */
  overdueDays: number;
}

/** Customers' open bills with something still to receive. The same bills the receivables ageing lists. */
export function listOpenReceivableBills(db: AppDb, businessId: string, today: string): ReminderBill[] {
  return (
    client(db)
      .prepare(
        `SELECT b.id AS billId, b.voucher_id AS voucherId, b.party_id AS partyId, p.name AS partyName, p.phone AS partyPhone, p.email AS partyEmail,
                b.ref_number AS refNumber, b.ref_date AS refDate, b.due_date AS dueDate,
                b.original_amount_paise - b.settled_amount_paise AS pendingPaise
         FROM bill_references b JOIN parties p ON p.id = b.party_id
         WHERE b.business_id = ? AND b.direction = 'receivable' AND b.status IN ('open', 'partial')
           AND b.original_amount_paise > 0 AND (b.original_amount_paise - b.settled_amount_paise) > 0
         ORDER BY b.due_date, b.ref_date`
      )
      .all(businessId) as Array<Omit<ReminderBill, "overdueDays">>
  ).map((b) => ({ ...b, pendingPaise: Number(b.pendingPaise), overdueDays: Math.max(0, diffDaysIso(b.dueDate, today)) }));
}

export type ReminderKind = "before_due" | "on_due" | "after_due";

export function buildReminderMessage(input: {
  businessName: string;
  bill: ReminderBill;
  kind: ReminderKind;
  upiId?: string | null;
  customerLink?: string | null;
}): string {
  const { bill } = input;
  const amount = formatINR(bill.pendingPaise);
  const when =
    input.kind === "before_due"
      ? `is due on ${formatDateDDMMYYYY(bill.dueDate)}`
      : input.kind === "on_due"
        ? "is due today"
        : `was due on ${formatDateDDMMYYYY(bill.dueDate)} and is overdue by ${bill.overdueDays} day${bill.overdueDays === 1 ? "" : "s"}`;
  const lines = [
    `Dear ${bill.partyName},`,
    `Bill ${bill.refNumber} dated ${formatDateDDMMYYYY(bill.refDate)} for ${amount} ${when}.`,
    input.kind === "after_due" ? "Kindly arrange the payment at the earliest." : "Kindly arrange the payment on time.",
  ];
  if (input.upiId) lines.push(`You can pay by UPI to ${input.upiId}.`);
  if (input.customerLink) lines.push(`Your account and bills: ${input.customerLink}`);
  lines.push(`Thank you, ${input.businessName}`);
  return lines.join("\n");
}

/**
 * Prepares today's reminders according to the schedule and writes them to the log as "queued".
 * Does nothing at all while the schedule is off. Running it again on the same day adds nothing.
 */
export function runReminders(db: AppDb, businessId: string, today: string, opts: { baseUrl?: string | null } = {}): { ran: boolean; queued: number } {
  assertValidIsoDate(today, "Date");
  const schedule = getReminderSchedule(db, businessId);
  if (!schedule.enabled) return { ran: false, queued: 0 };
  const sqlite = client(db);
  const biz = sqlite.prepare("SELECT name, upi_id AS upiId FROM businesses WHERE id = ?").get(businessId) as { name: string; upiId: string | null };
  // Looked up by the bill's voucher as well, so the rhythm is kept when a bill is edited.
  const lastAfter = sqlite.prepare(
    "SELECT MAX(run_date) AS d FROM reminder_log WHERE kind = 'after_due' AND (bill_reference_id = ? OR (bill_voucher_id IS NOT NULL AND bill_voucher_id = ?))"
  );
  const linkOf = sqlite.prepare("SELECT token FROM customer_links WHERE party_id = ? AND business_id = ?");
  const sameDay = sqlite.prepare("SELECT 1 FROM reminder_log WHERE bill_voucher_id = ? AND kind = ? AND run_date = ? LIMIT 1");
  const insert = sqlite.prepare(
    `INSERT OR IGNORE INTO reminder_log (id, business_id, bill_reference_id, bill_voucher_id, ref_number, party_id, kind, run_date, due_date, pending_paise, message, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`
  );
  let queued = 0;
  const now = new Date().toISOString();
  for (const bill of listOpenReceivableBills(db, businessId, today)) {
    const daysToDue = diffDaysIso(today, bill.dueDate);
    let kind: ReminderKind | null = null;
    if (bill.overdueDays > 0) {
      if (schedule.afterDue) {
        const last = (lastAfter.get(bill.billId, bill.voucherId) as { d: string | null }).d;
        if (!last || diffDaysIso(last, today) >= schedule.afterEveryDays) kind = "after_due";
      }
    } else if (daysToDue === 0) {
      if (schedule.onDue) kind = "on_due";
    } else if (daysToDue === schedule.beforeDays) {
      if (schedule.beforeDue) kind = "before_due";
    }
    if (!kind) continue;
    // Editing a bill gives it a new bill record, so "already prepared today" is asked of the voucher too.
    if (bill.voucherId && sameDay.get(bill.voucherId, kind, today)) continue;
    const token = (linkOf.get(bill.partyId, businessId) as { token: string } | undefined)?.token;
    const message = buildReminderMessage({
      businessName: biz.name,
      bill,
      kind,
      upiId: biz.upiId,
      customerLink: token && opts.baseUrl ? `${opts.baseUrl.replace(/\/$/, "")}/p/${token}` : null,
    });
    const res = insert.run(newId("rem"), businessId, bill.billId, bill.voucherId, bill.refNumber, bill.partyId, kind, today, bill.dueDate, bill.pendingPaise, message, now);
    queued += res.changes;
  }
  writeSetting(db, businessId, "reminder_last_run", { date: today });
  return { ran: true, queued };
}

/** Runs the schedule once a day, the first time the app is opened that day. Does nothing while it is off. */
export function ensureDailyReminderRun(db: AppDb, businessId: string, today: string, opts: { baseUrl?: string | null } = {}): void {
  if (!getReminderSchedule(db, businessId).enabled) return;
  const last = readSetting<{ date: string }>(db, businessId, "reminder_last_run", { date: "" });
  if (last.date === today) return;
  runReminders(db, businessId, today, opts);
}

export interface ReminderRow {
  id: string;
  billId: string;
  partyId: string;
  partyName: string;
  partyPhone: string | null;
  partyEmail: string | null;
  refNumber: string;
  kind: ReminderKind;
  runDate: string;
  dueDate: string;
  pendingPaise: number;
  /** What is still to receive on the bill now; 0 when it has since been paid. */
  pendingNowPaise: number;
  message: string;
  status: "queued" | "sent" | "skipped";
  channel: string | null;
  actedAt: string | null;
}

export function listReminders(db: AppDb, businessId: string, opts: { status?: "queued" | "sent" | "skipped" | "all"; page?: number; pageSize?: number } = {}) {
  const sqlite = client(db);
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.max(1, Math.min(200, opts.pageSize ?? 50));
  const where = ["r.business_id = ?"];
  const params: unknown[] = [businessId];
  if (opts.status && opts.status !== "all") {
    where.push("r.status = ?");
    params.push(opts.status);
  }
  const whereSql = where.join(" AND ");
  const total = Number((sqlite.prepare(`SELECT COUNT(*) AS n FROM reminder_log r WHERE ${whereSql}`).get(...params) as { n: number }).n);
  const rows = (
    sqlite
      .prepare(
        `SELECT r.id, r.bill_reference_id AS billId, r.party_id AS partyId, p.name AS partyName, p.phone AS partyPhone, p.email AS partyEmail,
                r.ref_number AS refNumber, r.kind, r.run_date AS runDate, r.due_date AS dueDate, r.pending_paise AS pendingPaise,
                COALESCE(
                  (SELECT CASE WHEN b.status IN ('open', 'partial') THEN b.original_amount_paise - b.settled_amount_paise ELSE 0 END
                   FROM bill_references b WHERE b.id = r.bill_reference_id),
                  (SELECT CASE WHEN b.status IN ('open', 'partial') THEN b.original_amount_paise - b.settled_amount_paise ELSE 0 END
                   FROM bill_references b WHERE r.bill_voucher_id IS NOT NULL AND b.voucher_id = r.bill_voucher_id LIMIT 1),
                  0) AS pendingNowPaise,
                r.message, r.status, r.channel, r.acted_at AS actedAt
         FROM reminder_log r JOIN parties p ON p.id = r.party_id
         WHERE ${whereSql} ORDER BY r.run_date DESC, r.created_at DESC, r.id LIMIT ? OFFSET ?`
      )
      .all(...params, pageSize, (page - 1) * pageSize) as ReminderRow[]
  ).map((r) => ({ ...r, pendingPaise: Number(r.pendingPaise), pendingNowPaise: Math.max(0, Number(r.pendingNowPaise)) }));
  return { rows, totalCount: total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

/** Records what the user did with a prepared reminder. */
export function markReminder(db: AppDb, businessId: string, id: string, status: "sent" | "skipped" | "queued", channel?: "whatsapp" | "email" | "other" | null): void {
  const res = client(db)
    .prepare("UPDATE reminder_log SET status = ?, channel = ?, acted_at = ? WHERE id = ? AND business_id = ?")
    .run(status, status === "sent" ? (channel ?? "other") : null, status === "queued" ? null : new Date().toISOString(), id, businessId);
  if (res.changes === 0) throw new NotFoundError("That reminder is no longer in the list.");
}

/* ----------------------------- Recurring invoices ----------------------------- */

export const RECURRING_FREQUENCIES = ["weekly", "monthly", "quarterly", "yearly"] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

export interface RecurringLine {
  itemId?: string | null;
  accountId?: string | null;
  description?: string | null;
  qtyMilli: number;
  rateTenK: number;
  gstRateBps: number;
}

/** The date of the n-th invoice (0 = the first). Month ends are kept: 31 January, 28 February, 31 March. */
export function recurringDate(startDate: string, frequency: RecurringFrequency, n: number): string {
  if (frequency === "weekly") return addDays(startDate, 7 * n);
  const months = (frequency === "monthly" ? 1 : frequency === "quarterly" ? 3 : 12) * n;
  const [y, m, d] = startDate.split("-").map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return `${ny}-${String(nm).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
}

export interface RecurringDTO {
  id: string;
  name: string;
  partyId: string;
  partyName: string;
  frequency: RecurringFrequency;
  startDate: string;
  nextDate: string;
  endDate: string | null;
  narration: string | null;
  lines: RecurringLine[];
  isActive: boolean;
  createdCount: number;
  lastVoucherId: string | null;
  /** Invoices that have fallen due and are waiting to be created. */
  dueCount: number;
  amountPaise: number;
}

function dueDates(r: { startDate: string; frequency: RecurringFrequency; createdCount: number; endDate: string | null; isActive: boolean }, today: string, cap = 24): string[] {
  if (!r.isActive) return [];
  const out: string[] = [];
  for (let n = r.createdCount; out.length < cap; n++) {
    const d = recurringDate(r.startDate, r.frequency, n);
    if (d > today || (r.endDate && d > r.endDate)) break;
    out.push(d);
  }
  return out;
}

export function listRecurringInvoices(db: AppDb, businessId: string, today: string): RecurringDTO[] {
  return (
    client(db)
      .prepare(
        `SELECT r.id, r.name, r.party_id AS partyId, p.name AS partyName, r.frequency, r.start_date AS startDate, r.next_date AS nextDate,
                r.end_date AS endDate, r.narration, r.lines_json AS linesJson, r.is_active AS isActive, r.created_count AS createdCount,
                r.last_voucher_id AS lastVoucherId
         FROM recurring_invoices r JOIN parties p ON p.id = r.party_id WHERE r.business_id = ? ORDER BY r.is_active DESC, r.next_date, r.name COLLATE NOCASE`
      )
      .all(businessId) as Array<Omit<RecurringDTO, "lines" | "isActive" | "dueCount" | "amountPaise"> & { linesJson: string; isActive: number }>
  ).map((r) => {
    let lines: RecurringLine[] = [];
    try {
      lines = JSON.parse(r.linesJson) as RecurringLine[];
    } catch {
      lines = [];
    }
    const isActive = r.isActive === 1;
    const { linesJson: _drop, ...rest } = r;
    void _drop;
    return {
      ...rest,
      lines,
      isActive,
      createdCount: Number(r.createdCount),
      dueCount: dueDates({ ...r, isActive, createdCount: Number(r.createdCount) }, today).length,
      amountPaise: lines.reduce((s, l) => s + Math.round((l.qtyMilli * l.rateTenK * (10000 + l.gstRateBps)) / 10000 / 100_000), 0),
    };
  });
}

export function createRecurringInvoice(
  db: AppDb,
  businessId: string,
  input: { name: string; partyId: string; frequency: RecurringFrequency; startDate: string; endDate?: string | null; narration?: string | null; lines: readonly RecurringLine[] }
): string {
  const name = (input.name ?? "").trim();
  if (!name) throw new ValidationError("Give the recurring invoice a name, for example Monthly rent.");
  if (name.length > 60) throw new ValidationError("The name can be up to 60 characters.");
  if (!(RECURRING_FREQUENCIES as readonly string[]).includes(input.frequency)) throw new ValidationError("Choose how often the invoice repeats.");
  assertValidIsoDate(input.startDate, "First invoice date");
  if (input.endDate) {
    assertValidIsoDate(input.endDate, "Last date");
    if (input.endDate < input.startDate) throw new ValidationError("The last date cannot be before the first invoice date.");
  }
  const sqlite = client(db);
  if (!sqlite.prepare("SELECT id FROM parties WHERE id = ? AND business_id = ?").get(input.partyId, businessId)) throw new ValidationError("Choose a customer.");
  if (input.lines.length === 0) throw new ValidationError("Add at least one line.");
  if (input.lines.length > 50) throw new ValidationError("A recurring invoice can have at most 50 lines.");
  const lines: RecurringLine[] = input.lines.map((l, i) => {
    if (!l.itemId && !l.accountId) throw new ValidationError(`Line ${i + 1}: choose an item or a ledger.`);
    if (!l.itemId && !(l.description ?? "").trim()) throw new ValidationError(`Line ${i + 1}: describe what is being charged.`);
    if (!Number.isInteger(l.qtyMilli) || l.qtyMilli <= 0) throw new ValidationError(`Line ${i + 1}: enter a quantity greater than zero.`);
    assertQtyInRange(l.qtyMilli, `Line ${i + 1} quantity`);
    if (!Number.isInteger(l.rateTenK) || l.rateTenK <= 0) throw new ValidationError(`Line ${i + 1}: enter a rate greater than zero.`);
    if (!Number.isInteger(l.gstRateBps) || l.gstRateBps < 0 || l.gstRateBps > 10000) throw new ValidationError(`Line ${i + 1}: choose a GST rate.`);
    return {
      itemId: l.itemId || null,
      accountId: l.itemId ? null : l.accountId || null,
      description: (l.description ?? "").trim().slice(0, 200) || null,
      qtyMilli: l.qtyMilli,
      rateTenK: l.rateTenK,
      gstRateBps: l.gstRateBps,
    };
  });
  const id = newId("rec");
  sqlite
    .prepare(
      `INSERT INTO recurring_invoices (id, business_id, name, party_id, frequency, start_date, next_date, end_date, narration, lines_json, is_active, created_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`
    )
    .run(id, businessId, name, input.partyId, input.frequency, input.startDate, input.startDate, input.endDate || null, (input.narration ?? "").trim().slice(0, 300) || null, JSON.stringify(lines), new Date().toISOString());
  return id;
}

export function setRecurringActive(db: AppDb, businessId: string, id: string, isActive: boolean): void {
  const res = client(db).prepare("UPDATE recurring_invoices SET is_active = ? WHERE id = ? AND business_id = ?").run(isActive ? 1 : 0, id, businessId);
  if (res.changes === 0) throw new NotFoundError("That recurring invoice no longer exists.");
}

export function deleteRecurringInvoice(db: AppDb, businessId: string, id: string): void {
  client(db).prepare("DELETE FROM recurring_invoices WHERE id = ? AND business_id = ?").run(id, businessId);
}

/**
 * Creates every invoice that has fallen due, each dated on its own due date. An invoice that
 * cannot be created (for example its date is in a locked year) is reported and the rest carry on.
 */
export function runRecurringInvoices(db: AppDb, businessId: string, today: string, opts: { ids?: readonly string[] } = {}) {
  assertValidIsoDate(today, "Date");
  const created: Array<{ recurringId: string; name: string; voucherId: string; voucherNumber: string; date: string }> = [];
  const problems: Array<{ recurringId: string; name: string; date: string; reason: string }> = [];
  for (const r of listRecurringInvoices(db, businessId, today)) {
    if (opts.ids && !opts.ids.includes(r.id)) continue;
    let n = r.createdCount;
    for (const date of dueDates(r, today)) {
      try {
        db.transaction((tx) => {
          const tdb = tx as unknown as AppDb;
          const { voucher } = createItemVoucher(tdb, {
            businessId,
            voucherType: "sales",
            voucherDate: date,
            partyId: r.partyId,
            narration: r.narration ?? `${r.name} (recurring)`,
            idempotencyKey: `recur_${r.id}_${date}`,
            lines: r.lines.map<VoucherLineInput>((l) => ({
              itemId: l.itemId ?? null,
              accountId: l.accountId ?? null,
              description: l.description ?? null,
              qtyMilli: l.qtyMilli,
              rateTenK: l.rateTenK,
              gstRateBps: l.gstRateBps,
            })),
          });
          n += 1;
          client(tdb)
            .prepare("UPDATE recurring_invoices SET created_count = ?, next_date = ?, last_voucher_id = ? WHERE id = ?")
            .run(n, recurringDate(r.startDate, r.frequency, n), voucher.id, r.id);
          created.push({ recurringId: r.id, name: r.name, voucherId: voucher.id, voucherNumber: voucher.voucherNumber, date });
        });
      } catch (err) {
        problems.push({ recurringId: r.id, name: r.name, date, reason: err instanceof Error ? err.message : "This invoice could not be created." });
        break;
      }
    }
  }
  return { created, problems };
}

/* ------------------------------ Interest on overdue ----------------------------- */

export interface InterestSettings {
  /** Yearly rate in hundredths of a percent (1800 = 18% a year). */
  annualRateBps: number;
  /** A bill overdue by this many days or fewer carries no interest. */
  graceDays: number;
}

export function getInterestSettings(db: AppDb, businessId: string): InterestSettings {
  const s = readSetting<InterestSettings>(db, businessId, "interest_settings", { annualRateBps: 1800, graceDays: 0 });
  return {
    annualRateBps: Number.isInteger(s.annualRateBps) && s.annualRateBps >= 0 && s.annualRateBps <= 10000 ? s.annualRateBps : 1800,
    graceDays: Number.isInteger(s.graceDays) && s.graceDays >= 0 && s.graceDays <= 365 ? s.graceDays : 0,
  };
}

export function saveInterestSettings(db: AppDb, businessId: string, input: InterestSettings): InterestSettings {
  if (!Number.isInteger(input.annualRateBps) || input.annualRateBps < 0 || input.annualRateBps > 10000) {
    throw new ValidationError("Enter a yearly rate between 0 and 100 percent.");
  }
  if (!Number.isInteger(input.graceDays) || input.graceDays < 0 || input.graceDays > 365) {
    throw new ValidationError("Days allowed without interest must be between 0 and 365.");
  }
  writeSetting(db, businessId, "interest_settings", input);
  return getInterestSettings(db, businessId);
}

/** Simple interest on an amount for a number of days at a yearly rate, to the nearest paisa. */
export function computeInterestPaise(principalPaise: number, annualRateBps: number, days: number): number {
  if (principalPaise <= 0 || annualRateBps <= 0 || days <= 0) return 0;
  return Math.round((principalPaise * annualRateBps * days) / (10000 * 365));
}

export interface InterestRow extends ReminderBill {
  /** Interest runs from this day (the due date, or the day up to which it was last charged). */
  fromDate: string;
  days: number;
  interestPaise: number;
}

/** Interest that could be charged today on each overdue bill. Bills that are themselves interest carry none. */
export function getInterestDue(db: AppDb, businessId: string, asOfDate: string): { rows: InterestRow[]; totalPaise: number; settings: InterestSettings } {
  assertValidIsoDate(asOfDate, "Date");
  const settings = getInterestSettings(db, businessId);
  const sqlite = client(db);
  const interestBills = new Set(
    (
      sqlite
        .prepare(
          `SELECT b.id FROM bill_references b JOIN interest_charges ic ON ic.voucher_id = b.voucher_id WHERE b.business_id = ? GROUP BY b.id`
        )
        .all(businessId) as Array<{ id: string }>
    ).map((r) => r.id)
  );
  // Looked up by the bill's voucher as well: editing a bill must never let interest be charged twice.
  const lastCharged = sqlite.prepare(
    `SELECT MAX(ic.to_date) AS d FROM interest_charges ic JOIN vouchers v ON v.id = ic.voucher_id AND v.status = 'posted'
     WHERE ic.bill_reference_id = ? OR (ic.bill_voucher_id IS NOT NULL AND ic.bill_voucher_id = ?)`
  );
  const rows: InterestRow[] = [];
  for (const bill of listOpenReceivableBills(db, businessId, asOfDate)) {
    if (bill.overdueDays <= settings.graceDays || interestBills.has(bill.billId)) continue;
    const last = (lastCharged.get(bill.billId, bill.voucherId) as { d: string | null }).d;
    const fromDate = last && last > bill.dueDate ? last : bill.dueDate;
    const days = diffDaysIso(fromDate, asOfDate);
    const interestPaise = computeInterestPaise(bill.pendingPaise, settings.annualRateBps, days);
    if (interestPaise <= 0) continue;
    rows.push({ ...bill, fromDate, days, interestPaise });
  }
  return { rows, totalPaise: rows.reduce((s, r) => s + r.interestPaise, 0), settings };
}

/**
 * Charges interest: one invoice per customer, with a line for each overdue bill, credited to
 * Interest Received. The invoice is an ordinary bill, so it shows in the customer's ledger and
 * in ageing. Interest already charged up to a date is never charged again.
 */
export function chargeInterest(db: AppDb, businessId: string, input: { asOfDate: string; billIds?: readonly string[] }) {
  const due = getInterestDue(db, businessId, input.asOfDate);
  const chosen = due.rows.filter((r) => !input.billIds || input.billIds.includes(r.billId));
  if (chosen.length === 0) throw new ValidationError("There is no interest to charge.");
  const ledger = getAccountByCode(db, businessId, "INTEREST_RECEIVED");
  const byParty = new Map<string, InterestRow[]>();
  for (const r of chosen) byParty.set(r.partyId, [...(byParty.get(r.partyId) ?? []), r]);
  const pct = (due.settings.annualRateBps / 100).toString();
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const sqlite = client(tdb);
    const vouchers: Array<{ voucherId: string; voucherNumber: string; partyName: string; interestPaise: number }> = [];
    for (const [partyId, rows] of byParty) {
      const { voucher } = createItemVoucher(tdb, {
        businessId,
        voucherType: "sales",
        voucherDate: input.asOfDate,
        partyId,
        narration: "Interest on overdue bills",
        // Interest is charged to the paisa, not rounded to the rupee.
        applyRoundOff: false,
        lines: rows.map<VoucherLineInput>((r) => ({
          accountId: ledger.id,
          description: `Interest on ${r.refNumber}: ${formatINR(r.pendingPaise)} for ${r.days} days at ${pct}% a year`,
          qtyMilli: 1000,
          // Rates are kept in ten-thousandths of a rupee, so one paisa is 100.
          rateTenK: r.interestPaise * 100,
          gstRateBps: 0,
          taxability: "exempt",
        })),
      });
      const ins = sqlite.prepare(
        `INSERT INTO interest_charges (id, business_id, bill_reference_id, bill_voucher_id, party_id, from_date, to_date, days, rate_bps, principal_paise, interest_paise, voucher_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const r of rows) {
        ins.run(newId("int"), businessId, r.billId, r.voucherId, partyId, r.fromDate, input.asOfDate, r.days, due.settings.annualRateBps, r.pendingPaise, r.interestPaise, voucher.id, new Date().toISOString());
      }
      vouchers.push({ voucherId: voucher.id, voucherNumber: voucher.voucherNumber, partyName: rows[0]!.partyName, interestPaise: rows.reduce((s, r) => s + r.interestPaise, 0) });
    }
    return { vouchers, totalPaise: vouchers.reduce((s, v) => s + v.interestPaise, 0) };
  });
}

/* ------------------------------ View-only customer link ----------------------------- */

/** Makes (or replaces) the view-only link of a party. The old link stops working. */
export function createCustomerLink(db: AppDb, businessId: string, partyId: string): string {
  const sqlite = client(db);
  if (!sqlite.prepare("SELECT id FROM parties WHERE id = ? AND business_id = ?").get(partyId, businessId)) throw new NotFoundError("That party no longer exists.");
  const token = crypto.randomBytes(24).toString("base64url");
  sqlite
    .prepare(
      `INSERT INTO customer_links (party_id, business_id, token, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(party_id) DO UPDATE SET token = excluded.token, created_at = excluded.created_at`
    )
    .run(partyId, businessId, token, new Date().toISOString());
  return token;
}

export function getCustomerLinkToken(db: AppDb, businessId: string, partyId: string): string | null {
  const row = client(db).prepare("SELECT token FROM customer_links WHERE party_id = ? AND business_id = ?").get(partyId, businessId) as { token: string } | undefined;
  return row?.token ?? null;
}

export function revokeCustomerLink(db: AppDb, businessId: string, partyId: string): void {
  client(db).prepare("DELETE FROM customer_links WHERE party_id = ? AND business_id = ?").run(partyId, businessId);
}

export interface CustomerView {
  businessName: string;
  businessPhone: string | null;
  partyName: string;
  /** Positive: the customer owes this much. Negative: the business owes the customer. */
  balancePaise: number;
  openBills: Array<{ refNumber: string; refDate: string; dueDate: string; pendingPaise: number; overdueDays: number }>;
  entries: Array<{ date: string; voucherNumber: string; narration: string; debitPaise: number; creditPaise: number }>;
  upiId: string | null;
  upiUri: string | null;
}

/**
 * What a customer sees through their link: their own balance, open bills and recent ledger entries
 * and nothing else. Returns null for an unknown or withdrawn link.
 */
export function getCustomerView(db: AppDb, token: string, today: string): CustomerView | null {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token ?? "")) return null;
  const sqlite = client(db);
  const link = sqlite
    .prepare(
      `SELECT l.party_id AS partyId, l.business_id AS businessId, p.name AS partyName, p.account_id AS accountId,
              b.name AS businessName, b.phone AS businessPhone, b.upi_id AS upiId
       FROM customer_links l JOIN parties p ON p.id = l.party_id JOIN businesses b ON b.id = l.business_id WHERE l.token = ?`
    )
    .get(token) as
    | { partyId: string; businessId: string; partyName: string; accountId: string; businessName: string; businessPhone: string | null; upiId: string | null }
    | undefined;
  if (!link) return null;
  const balance = Number(
    (
      sqlite
        .prepare(
          `SELECT COALESCE(SUM(jl.debit_paise - jl.credit_paise), 0) AS n FROM journal_lines jl WHERE jl.account_id = ?`
        )
        .get(link.accountId) as { n: number }
    ).n
  );
  const openBills = listOpenReceivableBills(db, link.businessId, today)
    .filter((b) => b.partyId === link.partyId)
    .map((b) => ({ refNumber: b.refNumber, refDate: b.refDate, dueDate: b.dueDate, pendingPaise: b.pendingPaise, overdueDays: b.overdueDays }));
  const entries = sqlite
    .prepare(
      // The customer is shown what kind of entry it is, never the business's own notes on it.
      `SELECT v.voucher_date AS date, v.voucher_number AS voucherNumber,
              (CASE v.voucher_type WHEN 'sales' THEN 'Invoice' WHEN 'bill_of_supply' THEN 'Invoice' WHEN 'credit_note' THEN 'Credit note' WHEN 'receipt' THEN 'Payment received'
                WHEN 'payment' THEN 'Payment made' WHEN 'purchase' THEN 'Purchase' WHEN 'debit_note' THEN 'Debit note' ELSE 'Adjustment' END) AS narration,
              jl.debit_paise AS debitPaise, jl.credit_paise AS creditPaise
       FROM journal_lines jl JOIN vouchers v ON v.id = jl.voucher_id
       WHERE jl.account_id = ? AND v.status = 'posted' ORDER BY v.voucher_date DESC, v.created_at DESC LIMIT 50`
    )
    .all(link.accountId) as CustomerView["entries"];
  return {
    businessName: link.businessName,
    businessPhone: link.businessPhone,
    partyName: link.partyName,
    balancePaise: balance,
    openBills,
    entries,
    upiId: link.upiId,
    upiUri:
      link.upiId && balance > 0
        ? buildUpiPaymentUri({ upiId: link.upiId, payeeName: link.businessName, amountPaise: balance, note: `Payment ${link.partyName}`.slice(0, 30) })
        : null,
  };
}


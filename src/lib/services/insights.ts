import { sqliteOf, type AppDb } from "@/db/index.ts";
import { newId, writeAuditLog } from "../accounting/engine.ts";
import { assertValidIsoDate } from "../accounting/dates.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import { buildReminderMessage, listOpenReceivableBills } from "./collect.ts";
import { getFeatureSwitches } from "./customisation.ts";
import { getPendingOrders } from "./trade-docs.ts";

/**
 * Stage 9: what the home screen shows beyond the tiles (trend, top lists, cash position, to-do),
 * the alerts, and the simple rules. Everything here reads the books; the only thing a rule ever
 * writes is a reminder waiting in the Getting Paid list, which the user still sends by hand.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function addMonths(ym: string, delta: number): string {
  const [y, m] = ym.split("-").map(Number) as [number, number];
  const total = y * 12 + (m - 1) + delta;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
}

function minusDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

export interface TrendMonth {
  month: string;
  label: string;
  salesPaise: number;
  purchasesPaise: number;
}

/** Sales and purchases (bill totals, less returns) for the 12 months ending with the month of `today`. */
export function getSalesPurchaseTrend(db: AppDb, businessId: string, today: string): TrendMonth[] {
  assertValidIsoDate(today, "Date");
  const last = today.slice(0, 7);
  const first = addMonths(last, -11);
  const rows = sqliteOf(db)
    .prepare(
      `SELECT substr(voucher_date, 1, 7) AS ym,
              COALESCE(SUM(CASE WHEN voucher_type IN ('sales', 'bill_of_supply') THEN grand_total_paise WHEN voucher_type = 'credit_note' THEN -grand_total_paise ELSE 0 END), 0) AS sales,
              COALESCE(SUM(CASE WHEN voucher_type = 'purchase' THEN grand_total_paise WHEN voucher_type = 'debit_note' THEN -grand_total_paise ELSE 0 END), 0) AS purchases
       FROM vouchers
       WHERE business_id = ? AND status = 'posted' AND voucher_date >= ? AND voucher_date <= ?
         AND voucher_type IN ('sales', 'bill_of_supply', 'credit_note', 'purchase', 'debit_note')
       GROUP BY ym`
    )
    .all(businessId, `${first}-01`, `${last}-31`) as Array<{ ym: string; sales: number; purchases: number }>;
  const byMonth = new Map(rows.map((r) => [r.ym, r]));
  const out: TrendMonth[] = [];
  for (let i = 0; i < 12; i++) {
    const ym = addMonths(first, i);
    const r = byMonth.get(ym);
    out.push({ month: ym, label: `${MONTHS[Number(ym.slice(5)) - 1]} ${ym.slice(2, 4)}`, salesPaise: Number(r?.sales ?? 0), purchasesPaise: Number(r?.purchases ?? 0) });
  }
  return out;
}

export interface TopRow {
  id: string;
  name: string;
  amountPaise: number;
}

/** The customers billed the most (bill totals, less returns) in the 12 months ending with `today`'s month. */
export function getTopCustomers(db: AppDb, businessId: string, today: string, limit = 5): TopRow[] {
  const first = `${addMonths(today.slice(0, 7), -11)}-01`;
  return (
    sqliteOf(db)
      .prepare(
        `SELECT p.id AS id, p.name AS name,
                SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -v.grand_total_paise ELSE v.grand_total_paise END) AS amountPaise
         FROM vouchers v JOIN parties p ON p.id = v.party_id
         WHERE v.business_id = ? AND v.status = 'posted' AND v.voucher_type IN ('sales', 'bill_of_supply', 'credit_note')
           AND v.voucher_date >= ? AND v.voucher_date <= ?
         GROUP BY p.id HAVING amountPaise > 0 ORDER BY amountPaise DESC, p.name LIMIT ?`
      )
      .all(businessId, first, `${today.slice(0, 7)}-31`, limit) as TopRow[]
  ).map((r) => ({ ...r, amountPaise: Number(r.amountPaise) }));
}

/** The items sold the most (value before tax, less returns) in the same 12 months. */
export function getTopItems(db: AppDb, businessId: string, today: string, limit = 5): TopRow[] {
  const first = `${addMonths(today.slice(0, 7), -11)}-01`;
  return (
    sqliteOf(db)
      .prepare(
        `SELECT i.id AS id, i.name AS name,
                SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -l.taxable_value_paise ELSE l.taxable_value_paise END) AS amountPaise
         FROM vouchers v JOIN voucher_lines l ON l.voucher_id = v.id JOIN items i ON i.id = l.item_id
         WHERE v.business_id = ? AND v.status = 'posted' AND v.voucher_type IN ('sales', 'bill_of_supply', 'credit_note')
           AND v.voucher_date >= ? AND v.voucher_date <= ?
         GROUP BY i.id HAVING amountPaise > 0 ORDER BY amountPaise DESC, i.name LIMIT ?`
      )
      .all(businessId, first, `${today.slice(0, 7)}-31`, limit) as TopRow[]
  ).map((r) => ({ ...r, amountPaise: Number(r.amountPaise) }));
}

export interface CashPosition {
  /** Each cash and bank ledger with its balance; a negative balance is an overdraft. */
  accounts: Array<{ id: string; name: string; isBank: boolean; balancePaise: number }>;
  totalPaise: number;
}

export function getCashPosition(db: AppDb, businessId: string): CashPosition {
  const rows = sqliteOf(db)
    .prepare(
      `SELECT a.id AS id, a.name AS name, g.code AS groupCode,
              (CASE WHEN a.opening_balance_side = 'dr' THEN a.opening_balance_paise ELSE -a.opening_balance_paise END) + COALESCE(j.net, 0) AS balancePaise
       FROM accounts a JOIN account_groups g ON g.id = a.group_id
       LEFT JOIN (SELECT account_id, SUM(debit_paise - credit_paise) AS net FROM journal_lines WHERE business_id = ? GROUP BY account_id) j ON j.account_id = a.id
       WHERE a.business_id = ? AND g.code IN ('CASH_IN_HAND', 'BANK_ACCOUNTS') AND a.is_active = 1
       ORDER BY g.code DESC, a.name`
    )
    .all(businessId, businessId) as Array<{ id: string; name: string; groupCode: string; balancePaise: number }>;
  const accounts = rows.map((r) => ({ id: r.id, name: r.name, isBank: r.groupCode === "BANK_ACCOUNTS", balancePaise: Number(r.balancePaise) }));
  return { accounts, totalPaise: accounts.reduce((s, a) => s + a.balancePaise, 0) };
}

export interface TodoCard {
  key: string;
  label: string;
  count: number;
  amountPaise: number | null;
  href: string;
  /** A card that says something rather than counts something. */
  note?: string;
}

/** Things waiting for the user. Only cards with something in them are returned. */
export function getTodoCards(db: AppDb, businessId: string, today: string): TodoCard[] {
  const sqlite = sqliteOf(db);
  const features = getFeatureSwitches(db, businessId);
  const cards: TodoCard[] = [];
  // B11: a registered business that has not typed its GSTIN in sells without GST until it does.
  const biz = sqlite.prepare("SELECT gstin, gst_registration_type AS reg FROM businesses WHERE id = ?").get(businessId) as { gstin: string | null; reg: string } | undefined;
  if (biz && biz.reg === "regular" && !biz.gstin?.trim() && features.gst) {
    cards.push({ key: "no_gstin", label: "GSTIN not entered", count: 0, amountPaise: null, href: "/settings", note: "Your bills carry no GST until you add it." });
  }
  const bills = (direction: "receivable" | "payable") =>
    sqlite
      .prepare(
        `SELECT COUNT(*) AS c, COALESCE(SUM(original_amount_paise - settled_amount_paise), 0) AS amt FROM bill_references
         WHERE business_id = ? AND direction = ? AND status IN ('open', 'partial') AND original_amount_paise > 0
           AND (original_amount_paise - settled_amount_paise) > 0 AND due_date < ?`
      )
      .get(businessId, direction, today) as { c: number; amt: number };
  const toCollect = bills("receivable");
  if (toCollect.c > 0) cards.push({ key: "overdue_receivable", label: "Customer bills overdue", count: toCollect.c, amountPaise: Number(toCollect.amt), href: "/reports/outstanding-receivable" });
  const toPay = bills("payable");
  if (toPay.c > 0) cards.push({ key: "overdue_payable", label: "Supplier bills overdue", count: toPay.c, amountPaise: Number(toPay.amt), href: "/reports/outstanding-payable" });

  const uploads = sqlite
    .prepare("SELECT COUNT(*) AS c FROM upload_batches WHERE business_id = ? AND status IN ('ready_to_review', 'needs_manual_entry', 'partial_posted')")
    .get(businessId) as { c: number };
  if (uploads.c > 0) cards.push({ key: "uploads", label: "Uploads waiting for review", count: uploads.c, amountPaise: null, href: "/uploads" });

  const approvals = sqlite.prepare("SELECT COUNT(*) AS c, COALESCE(SUM(amount_paise), 0) AS amt FROM approval_requests WHERE business_id = ? AND status = 'pending'").get(businessId) as {
    c: number;
    amt: number;
  };
  if (approvals.c > 0) cards.push({ key: "approvals", label: "Entries waiting for approval", count: approvals.c, amountPaise: Number(approvals.amt), href: "/approvals" });

  if (features.gettingPaid) {
    const reminders = sqlite.prepare("SELECT COUNT(*) AS c FROM reminder_log WHERE business_id = ? AND status = 'queued'").get(businessId) as { c: number };
    if (reminders.c > 0) cards.push({ key: "reminders", label: "Payment reminders to send", count: reminders.c, amountPaise: null, href: "/collect" });
  }
  if (features.stock) {
    const low = sqlite
      .prepare("SELECT COUNT(*) AS c FROM items WHERE business_id = ? AND is_active = 1 AND item_type = 'goods' AND low_stock_milli > 0 AND current_qty_milli <= low_stock_milli")
      .get(businessId) as { c: number };
    if (low.c > 0) cards.push({ key: "low_stock", label: "Items at or below their low-stock level", count: low.c, amountPaise: null, href: "/items?lowStockOnly=true" });
  }
  if (features.orders) {
    // The same list the pending-orders report shows, so the two always agree.
    const pending = getPendingOrders(db, businessId, "sales", "party");
    const count = pending.rows.reduce((n, r) => n + r.docCount, 0);
    if (count > 0) cards.push({ key: "orders", label: "Sales orders still to deliver or bill", count, amountPaise: pending.totalPendingValuePaise, href: "/reports/pending-orders" });
  }
  return cards;
}

/* ------------------------------------------------------------------------------------------ */
/* Rules and alerts                                                                            */
/* ------------------------------------------------------------------------------------------ */

export const RULE_TRIGGERS = [
  { key: "bill_overdue", label: "a customer's bill is overdue by", needsDays: true },
  { key: "credit_limit", label: "a customer owes more than their credit limit", needsDays: false },
  { key: "stock_low", label: "an item is at or below its low-stock level", needsDays: false },
] as const;
export type RuleTrigger = (typeof RULE_TRIGGERS)[number]["key"];

export const RULE_ACTIONS = [
  { key: "alert", label: "show an alert" },
  { key: "queue_reminder", label: "queue a payment reminder" },
] as const;
export type RuleAction = (typeof RULE_ACTIONS)[number]["key"];

export interface Rule {
  id: string;
  trigger: RuleTrigger;
  days: number;
  action: RuleAction;
  isActive: boolean;
  lastRunDate: string | null;
  /** The rule in one plain sentence. */
  sentence: string;
}

interface RuleRow {
  id: string;
  trigger_kind: string;
  days: number;
  action_kind: string;
  is_active: number;
  last_run_date: string | null;
}

function sentenceOf(trigger: RuleTrigger, days: number, action: RuleAction): string {
  const when =
    trigger === "bill_overdue"
      ? `When a customer's bill is ${days} day${days === 1 ? "" : "s"} or more overdue`
      : trigger === "credit_limit"
        ? "When a customer owes more than their credit limit"
        : "When an item is at or below its low-stock level";
  return `${when}, ${action === "queue_reminder" ? "queue a payment reminder" : "show an alert"}.`;
}

function toRule(r: RuleRow): Rule {
  const trigger = r.trigger_kind as RuleTrigger;
  const action = r.action_kind as RuleAction;
  return { id: r.id, trigger, days: r.days, action, isActive: r.is_active === 1, lastRunDate: r.last_run_date, sentence: sentenceOf(trigger, r.days, action) };
}

/** The rules of a business. The three alert rules are made the first time, switched on; the reminder rule starts off. */
export function listRules(db: AppDb, businessId: string): Rule[] {
  const sqlite = sqliteOf(db);
  const seeded = sqlite.prepare("SELECT 1 FROM settings WHERE business_id = ? AND key = 'automation_rules_seeded'").get(businessId);
  if (!seeded) {
    const now = new Date().toISOString();
    const insert = sqlite.prepare(
      "INSERT OR IGNORE INTO automation_rules (id, business_id, trigger_kind, days, action_kind, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    insert.run(newId("rule"), businessId, "bill_overdue", 1, "alert", 1, now);
    insert.run(newId("rule"), businessId, "credit_limit", 0, "alert", 1, now);
    insert.run(newId("rule"), businessId, "stock_low", 0, "alert", 1, now);
    insert.run(newId("rule"), businessId, "bill_overdue", 7, "queue_reminder", 0, now);
    sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, 'automation_rules_seeded', 'true', ?)").run(newId("set"), businessId, now);
  }
  return (
    sqlite.prepare("SELECT * FROM automation_rules WHERE business_id = ? ORDER BY trigger_kind, action_kind, days, created_at").all(businessId) as RuleRow[]
  ).map(toRule);
}

function assertRuleShape(trigger: string, days: number, action: string): { trigger: RuleTrigger; days: number; action: RuleAction } {
  const t = RULE_TRIGGERS.find((x) => x.key === trigger);
  if (!t) throw new ValidationError("Choose what the rule watches for.");
  if (!RULE_ACTIONS.some((x) => x.key === action)) throw new ValidationError("Choose what the rule does.");
  if (action === "queue_reminder" && t.key !== "bill_overdue") throw new ValidationError("A reminder can be queued only for an overdue bill.");
  let d = 0;
  if (t.needsDays) {
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new ValidationError("Days overdue must be a whole number from 1 to 365.");
    d = days;
  }
  return { trigger: t.key, days: d, action: action as RuleAction };
}

export function createRule(db: AppDb, businessId: string, input: { trigger: string; days: number; action: string; isActive?: boolean }): Rule {
  const shape = assertRuleShape(input.trigger, input.days, input.action);
  listRules(db, businessId);
  const sqlite = sqliteOf(db);
  const dup = sqlite
    .prepare("SELECT id FROM automation_rules WHERE business_id = ? AND trigger_kind = ? AND days = ? AND action_kind = ?")
    .get(businessId, shape.trigger, shape.days, shape.action);
  if (dup) throw new ConflictError("That rule already exists.");
  const id = newId("rule");
  sqlite
    .prepare("INSERT INTO automation_rules (id, business_id, trigger_kind, days, action_kind, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, businessId, shape.trigger, shape.days, shape.action, input.isActive === false ? 0 : 1, new Date().toISOString());
  const rule = listRules(db, businessId).find((r) => r.id === id)!;
  writeAuditLog(db, { businessId, entityType: "rule", entityId: id, action: "create", reason: `Rule added: ${rule.sentence}` });
  return rule;
}

export function setRuleActive(db: AppDb, businessId: string, id: string, isActive: boolean): Rule {
  const res = sqliteOf(db).prepare("UPDATE automation_rules SET is_active = ? WHERE id = ? AND business_id = ?").run(isActive ? 1 : 0, id, businessId);
  if (res.changes === 0) throw new NotFoundError("That rule no longer exists.");
  const rule = listRules(db, businessId).find((r) => r.id === id)!;
  writeAuditLog(db, { businessId, entityType: "rule", entityId: id, action: "alter", reason: `Rule switched ${isActive ? "on" : "off"}: ${rule.sentence}` });
  return rule;
}

export function deleteRule(db: AppDb, businessId: string, id: string): void {
  const rule = listRules(db, businessId).find((r) => r.id === id);
  if (!rule) throw new NotFoundError("That rule no longer exists.");
  sqliteOf(db).prepare("DELETE FROM automation_rules WHERE id = ? AND business_id = ?").run(id, businessId);
  writeAuditLog(db, { businessId, entityType: "rule", entityId: id, action: "delete", reason: `Rule removed: ${rule.sentence}` });
}

export interface RuleRunResult {
  ran: boolean;
  /** Reminders added to the Getting Paid list by this run. */
  queued: number;
  /** Why reminder rules did nothing, in plain words, when that is the case. */
  note: string | null;
}

/**
 * Runs the rules that do something (today: queueing a reminder). A bill is picked up by a rule
 * once, however many times the rules run. The reminder only waits in the list; the user sends it.
 */
export function runRules(db: AppDb, businessId: string, today: string, opts: { baseUrl?: string | null } = {}): RuleRunResult {
  assertValidIsoDate(today, "Date");
  const features = getFeatureSwitches(db, businessId);
  if (!features.insights) return { ran: false, queued: 0, note: null };
  const rules = listRules(db, businessId).filter((r) => r.isActive && r.action === "queue_reminder");
  const sqlite = sqliteOf(db);
  let queued = 0;
  let note: string | null = null;
  if (rules.length > 0 && !features.gettingPaid) {
    note = "Reminder rules need \"Getting paid\" switched on in Settings > Customise > Features.";
  } else if (rules.length > 0) {
    const biz = sqlite.prepare("SELECT name, upi_id AS upiId FROM businesses WHERE id = ?").get(businessId) as { name: string; upiId: string | null };
    const linkOf = sqlite.prepare("SELECT token FROM customer_links WHERE party_id = ? AND business_id = ?");
    const seen = sqlite.prepare("SELECT 1 FROM rule_hits WHERE rule_id = ? AND subject_id = ?");
    const hit = sqlite.prepare("INSERT OR IGNORE INTO rule_hits (rule_id, subject_id, hit_date) VALUES (?, ?, ?)");
    const insert = sqlite.prepare(
      `INSERT OR IGNORE INTO reminder_log (id, business_id, bill_reference_id, bill_voucher_id, ref_number, party_id, kind, run_date, due_date, pending_paise, message, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'after_due', ?, ?, ?, ?, 'queued', ?)`
    );
    const now = new Date().toISOString();
    const bills = listOpenReceivableBills(db, businessId, today);
    const run = sqlite.transaction(() => {
      for (const rule of rules) {
        for (const bill of bills) {
          if (bill.overdueDays < rule.days) continue;
          // The bill's voucher stays the same when the bill is edited, so the rule does not fire again.
          const subject = bill.voucherId ?? bill.billId;
          if (seen.get(rule.id, subject)) continue;
          const token = (linkOf.get(bill.partyId, businessId) as { token: string } | undefined)?.token;
          const message = buildReminderMessage({
            businessName: biz.name,
            bill,
            kind: "after_due",
            upiId: biz.upiId,
            customerLink: token && opts.baseUrl ? `${opts.baseUrl.replace(/\/$/, "")}/p/${token}` : null,
          });
          queued += insert.run(newId("rem"), businessId, bill.billId, bill.voucherId, bill.refNumber, bill.partyId, today, bill.dueDate, bill.pendingPaise, message, now).changes;
          hit.run(rule.id, subject, today);
        }
      }
    });
    run();
  }
  sqlite.prepare("UPDATE automation_rules SET last_run_date = ? WHERE business_id = ? AND is_active = 1").run(today, businessId);
  return { ran: true, queued, note };
}

/** Runs the rules once a day, the first time the home screen is opened that day. */
export function ensureDailyRuleRun(db: AppDb, businessId: string, today: string, opts: { baseUrl?: string | null } = {}): void {
  if (!getFeatureSwitches(db, businessId).insights) return;
  const sqlite = sqliteOf(db);
  const row = sqlite.prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = 'automation_last_run'").get(businessId) as { v: string } | undefined;
  if (row && row.v === JSON.stringify(today)) return;
  runRules(db, businessId, today, opts);
  if (row) sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE business_id = ? AND key = 'automation_last_run'").run(JSON.stringify(today), new Date().toISOString(), businessId);
  else sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, 'automation_last_run', ?, ?)").run(newId("set"), businessId, JSON.stringify(today), new Date().toISOString());
}

export type AlertKind = "bill_overdue" | "credit_limit" | "stock_low";

export interface AlertRow {
  kind: AlertKind;
  id: string;
  title: string;
  detail: string;
  amountPaise: number | null;
  href: string;
}

export interface AlertSummary {
  kind: AlertKind;
  label: string;
  count: number;
  amountPaise: number | null;
}

/** The smallest "days overdue" among the active overdue-bill alert rules; null when there is none. */
function overdueAlertDays(rules: Rule[]): number | null {
  const days = rules.filter((r) => r.isActive && r.action === "alert" && r.trigger === "bill_overdue").map((r) => r.days);
  return days.length ? Math.min(...days) : null;
}

const CREDIT_SQL = `
  SELECT p.id AS id, p.name AS name, p.credit_limit_paise AS limitPaise,
         (CASE WHEN a.opening_balance_side = 'dr' THEN a.opening_balance_paise ELSE -a.opening_balance_paise END) + COALESCE(j.net, 0) AS balancePaise
  FROM parties p JOIN accounts a ON a.id = p.account_id
  LEFT JOIN (SELECT account_id, SUM(debit_paise - credit_paise) AS net FROM journal_lines WHERE business_id = ? GROUP BY account_id) j ON j.account_id = p.account_id
  WHERE p.business_id = ? AND p.is_active = 1 AND p.credit_limit_paise > 0`;

/** How many alerts of each kind there are now. A kind whose rule is off is left out. */
export function getAlertSummary(db: AppDb, businessId: string, today: string): AlertSummary[] {
  const sqlite = sqliteOf(db);
  const rules = listRules(db, businessId);
  const out: AlertSummary[] = [];
  const days = overdueAlertDays(rules);
  if (days !== null) {
    const r = sqlite
      .prepare(
        `SELECT COUNT(*) AS c, COALESCE(SUM(original_amount_paise - settled_amount_paise), 0) AS amt FROM bill_references
         WHERE business_id = ? AND direction = 'receivable' AND status IN ('open', 'partial') AND original_amount_paise > 0
           AND (original_amount_paise - settled_amount_paise) > 0 AND due_date <= ?`
      )
      .get(businessId, minusDays(today, days)) as { c: number; amt: number };
    out.push({ kind: "bill_overdue", label: `Bills overdue by ${days} day${days === 1 ? "" : "s"} or more`, count: r.c, amountPaise: Number(r.amt) });
  }
  if (rules.some((r) => r.isActive && r.action === "alert" && r.trigger === "credit_limit")) {
    const r = sqlite.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(balancePaise - limitPaise), 0) AS amt FROM (${CREDIT_SQL}) WHERE balancePaise > limitPaise`).get(businessId, businessId) as {
      c: number;
      amt: number;
    };
    out.push({ kind: "credit_limit", label: "Customers over their credit limit", count: r.c, amountPaise: Number(r.amt) });
  }
  if (getFeatureSwitches(db, businessId).stock && rules.some((r) => r.isActive && r.action === "alert" && r.trigger === "stock_low")) {
    const r = sqlite
      .prepare("SELECT COUNT(*) AS c FROM items WHERE business_id = ? AND is_active = 1 AND item_type = 'goods' AND low_stock_milli > 0 AND current_qty_milli <= low_stock_milli")
      .get(businessId) as { c: number };
    out.push({ kind: "stock_low", label: "Items at or below their low-stock level", count: r.c, amountPaise: null });
  }
  return out;
}

const fmtDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const fmtQty = (milli: number) => (milli / 1000).toLocaleString("en-IN", { maximumFractionDigits: 3 });

/** One kind of alert, a page at a time. */
export function listAlerts(
  db: AppDb,
  businessId: string,
  today: string,
  opts: { kind: AlertKind; page?: number; pageSize?: number }
): { rows: AlertRow[]; totalCount: number; page: number; pageSize: number; totalPages: number } {
  const sqlite = sqliteOf(db);
  const pageSize = Math.min(200, Math.max(1, Math.floor(opts.pageSize ?? 50)));
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const offset = (page - 1) * pageSize;
  const summary = getAlertSummary(db, businessId, today).find((s) => s.kind === opts.kind);
  const done = (rows: AlertRow[]) => ({ rows, totalCount: summary?.count ?? 0, page, pageSize, totalPages: Math.max(1, Math.ceil((summary?.count ?? 0) / pageSize)) });
  if (!summary) return done([]);

  if (opts.kind === "bill_overdue") {
    const days = overdueAlertDays(listRules(db, businessId))!;
    const rows = sqlite
      .prepare(
        `SELECT b.id AS id, b.ref_number AS refNumber, b.due_date AS dueDate, b.party_id AS partyId, p.name AS partyName,
                b.original_amount_paise - b.settled_amount_paise AS pending,
                CAST(julianday(?) - julianday(b.due_date) AS INTEGER) AS overdue
         FROM bill_references b JOIN parties p ON p.id = b.party_id
         WHERE b.business_id = ? AND b.direction = 'receivable' AND b.status IN ('open', 'partial') AND b.original_amount_paise > 0
           AND (b.original_amount_paise - b.settled_amount_paise) > 0 AND b.due_date <= ?
         ORDER BY b.due_date, b.id LIMIT ? OFFSET ?`
      )
      .all(today, businessId, minusDays(today, days), pageSize, offset) as Array<{ id: string; refNumber: string; dueDate: string; partyId: string; partyName: string; pending: number; overdue: number }>;
    return done(
      rows.map((r) => ({
        kind: "bill_overdue",
        id: r.id,
        title: `${r.partyName}: ${r.refNumber}`,
        detail: `Due ${fmtDate(r.dueDate)}, ${r.overdue} day${r.overdue === 1 ? "" : "s"} overdue`,
        amountPaise: Number(r.pending),
        href: `/parties/${r.partyId}`,
      }))
    );
  }
  if (opts.kind === "credit_limit") {
    const rows = sqlite
      .prepare(`SELECT * FROM (${CREDIT_SQL}) WHERE balancePaise > limitPaise ORDER BY (balancePaise - limitPaise) DESC, name LIMIT ? OFFSET ?`)
      .all(businessId, businessId, pageSize, offset) as Array<{ id: string; name: string; limitPaise: number; balancePaise: number }>;
    const rupees = (p: number) => `₹${(p / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    return done(
      rows.map((r) => ({
        kind: "credit_limit",
        id: r.id,
        title: r.name,
        detail: `Owes ${rupees(Number(r.balancePaise))} against a limit of ${rupees(Number(r.limitPaise))}`,
        amountPaise: Number(r.balancePaise) - Number(r.limitPaise),
        href: `/parties/${r.id}`,
      }))
    );
  }
  const rows = sqlite
    .prepare(
      `SELECT id, name, current_qty_milli AS qty, low_stock_milli AS low FROM items
       WHERE business_id = ? AND is_active = 1 AND item_type = 'goods' AND low_stock_milli > 0 AND current_qty_milli <= low_stock_milli
       ORDER BY (current_qty_milli - low_stock_milli), name LIMIT ? OFFSET ?`
    )
    .all(businessId, pageSize, offset) as Array<{ id: string; name: string; qty: number; low: number }>;
  return done(
    rows.map((r) => ({ kind: "stock_low", id: r.id, title: r.name, detail: `In stock ${fmtQty(r.qty)}, low-stock level ${fmtQty(r.low)}`, amountPaise: null, href: `/items/${r.id}` }))
  );
}

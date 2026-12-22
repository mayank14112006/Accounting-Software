import { sqliteOf, type AppDb } from "@/db/index.ts";
import { getAccountByCode, getTrialBalance, lockPeriod, newId, unlockPeriod, writeAuditLog } from "../accounting/engine.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import { getProfitAndLoss } from "./reports.ts";

/**
 * Year-end closing. Ledgers run on from one year to the next, so every balance and the stock are
 * carried forward as they stand. Closing a year checks the books, records what was carried
 * forward, and locks the year so nothing in it can be added, changed or cancelled.
 */

export interface YearSummary {
  netProfitPaise: number;
  grossProfitPaise: number;
  closingStockPaise: number;
  totalDebitPaise: number;
  totalCreditPaise: number;
  /** Ledgers carried forward with a balance. */
  ledgersCarried: number;
  voucherCount: number;
}

export interface YearRow {
  startDate: string;
  endDate: string;
  label: string;
  isClosed: boolean;
  closedAt: string | null;
  /** The figures recorded at closing, or the figures as they stand now for an open year. */
  summary: YearSummary;
  /** Why the year cannot be closed yet; empty when it can. */
  blockers: string[];
}

function fyOf(startYear: number) {
  return {
    startDate: `${startYear}-04-01`,
    endDate: `${startYear + 1}-03-31`,
    label: `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`,
  };
}

/** Stock value from the stock records, as it stood at the end of a day. */
export function stockValueAsOf(db: AppDb, businessId: string, asOfDate: string): number {
  const r = sqliteOf(db)
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN qty_milli >= 0 THEN value_paise ELSE -value_paise END), 0) AS v
       FROM stock_movements WHERE business_id = ? AND is_reversed = 0 AND movement_date <= ?`
    )
    .get(businessId, asOfDate) as { v: number };
  return Number(r.v);
}

/** Balance of the Stock-in-Hand ledger as it stood at the end of a day. */
export function stockLedgerAsOf(db: AppDb, businessId: string, asOfDate: string): number {
  const row = getTrialBalance(db, { businessId, asOfDate }).rows.find(
    (r) => r.accountId === getAccountByCode(db, businessId, "STOCK").id
  );
  return row ? row.debitPaise - row.creditPaise : 0;
}

function summarise(db: AppDb, businessId: string, startDate: string, endDate: string): YearSummary {
  const tb = getTrialBalance(db, { businessId, asOfDate: endDate });
  const pnl = getProfitAndLoss(db, businessId, startDate, endDate);
  const count = sqliteOf(db)
    .prepare("SELECT COUNT(*) AS n FROM vouchers WHERE business_id = ? AND status = 'posted' AND voucher_date >= ? AND voucher_date <= ?")
    .get(businessId, startDate, endDate) as { n: number };
  return {
    netProfitPaise: pnl.netProfitPaise,
    grossProfitPaise: pnl.grossProfitPaise,
    closingStockPaise: stockValueAsOf(db, businessId, endDate),
    totalDebitPaise: tb.totalDebitPaise,
    totalCreditPaise: tb.totalCreditPaise,
    ledgersCarried: tb.rows.filter((r) => r.debitPaise !== r.creditPaise).length,
    voucherCount: Number(count.n),
  };
}

/** Every financial year that has entries, oldest first, with whether it is closed. */
export function listFinancialYears(db: AppDb, businessId: string, today: string): YearRow[] {
  const sqlite = sqliteOf(db);
  const span = sqlite
    .prepare("SELECT MIN(voucher_date) AS first, MAX(voucher_date) AS last FROM vouchers WHERE business_id = ? AND status = 'posted'")
    .get(businessId) as { first: string | null; last: string | null };
  const startYearOf = (iso: string) => (Number(iso.slice(5, 7)) >= 4 ? Number(iso.slice(0, 4)) : Number(iso.slice(0, 4)) - 1);
  const firstYear = startYearOf(span.first ?? today);
  const lastYear = Math.max(startYearOf(span.last ?? today), startYearOf(today));
  const closings = new Map(
    (
      sqlite.prepare("SELECT fy_start_date AS s, summary_json AS j, closed_at AS c FROM year_closings WHERE business_id = ?").all(businessId) as Array<{
        s: string;
        j: string;
        c: string;
      }>
    ).map((r) => [r.s, r])
  );
  const rows: YearRow[] = [];
  for (let y = firstYear; y <= lastYear; y++) {
    const fy = fyOf(y);
    const closed = closings.get(fy.startDate);
    let summary: YearSummary | null = null;
    if (closed) {
      try {
        summary = JSON.parse(closed.j) as YearSummary;
      } catch {
        summary = null;
      }
    }
    summary = summary ?? summarise(db, businessId, fy.startDate, fy.endDate);
    const blockers: string[] = [];
    if (!closed) {
      if (fy.endDate >= today) blockers.push("This year has not ended yet.");
      if (rows.some((r) => !r.isClosed)) blockers.push("Close the earlier year first.");
      if (summary.totalDebitPaise !== summary.totalCreditPaise) {
        blockers.push("The trial balance does not agree. Find and correct the difference first.");
      }
      if (stockLedgerAsOf(db, businessId, fy.endDate) !== summary.closingStockPaise) {
        blockers.push("The Stock-in-Hand ledger does not agree with the stock summary at the year end.");
      }
    }
    rows.push({ ...fy, isClosed: Boolean(closed), closedAt: closed?.c ?? null, summary, blockers });
  }
  return rows;
}

/** Closes a financial year: records what is carried forward and locks the year. */
export function closeFinancialYear(db: AppDb, businessId: string, startDate: string, today: string): YearRow {
  const year = listFinancialYears(db, businessId, today).find((y) => y.startDate === startDate);
  if (!year) throw new NotFoundError("That financial year has no entries.");
  if (year.isClosed) throw new ConflictError(`${year.label} is already closed.`);
  if (year.blockers.length > 0) throw new ValidationError(year.blockers[0]!);
  const closedAt = new Date().toISOString();
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const lock = lockPeriod(tdb, { businessId, fromDate: year.startDate, toDate: year.endDate, reason: `Year ${year.label} closed` });
    sqliteOf(tdb)
      .prepare(
        "INSERT INTO year_closings (id, business_id, fy_start_date, fy_end_date, period_lock_id, summary_json, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(newId("ycl"), businessId, year.startDate, year.endDate, lock.id, JSON.stringify(year.summary), closedAt);
    sqliteOf(tdb).prepare("UPDATE financial_years SET is_closed = 1 WHERE business_id = ? AND start_date = ?").run(businessId, year.startDate);
    writeAuditLog(tdb, {
      businessId,
      entityType: "financial_year",
      entityId: year.startDate,
      action: "lock",
      newValue: { closed: true, ...year.summary },
      reason: `Year ${year.label} closed`,
    });
    return { ...year, isClosed: true, closedAt, blockers: [] };
  });
}

/** Reopens the most recently closed year so that a correction can be made. Later years must be open. */
export function reopenFinancialYear(db: AppDb, businessId: string, startDate: string): void {
  const sqlite = sqliteOf(db);
  const row = sqlite
    .prepare("SELECT id, period_lock_id AS lockId FROM year_closings WHERE business_id = ? AND fy_start_date = ?")
    .get(businessId, startDate) as { id: string; lockId: string | null } | undefined;
  if (!row) throw new NotFoundError("That year is not closed.");
  const later = sqlite.prepare("SELECT 1 FROM year_closings WHERE business_id = ? AND fy_start_date > ?").get(businessId, startDate);
  if (later) throw new ConflictError("Reopen the later year first.");
  db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    if (row.lockId) unlockPeriod(tdb, { businessId, lockId: row.lockId, reason: "Year reopened" });
    sqliteOf(tdb).prepare("DELETE FROM year_closings WHERE id = ?").run(row.id);
    sqliteOf(tdb).prepare("UPDATE financial_years SET is_closed = 0 WHERE business_id = ? AND start_date = ?").run(businessId, startDate);
    writeAuditLog(tdb, {
      businessId,
      entityType: "financial_year",
      entityId: startDate,
      action: "unlock",
      newValue: { closed: false },
      reason: "Year reopened",
    });
  });
}

/* ------------------------------------ Edit log ----------------------------------- */

export interface EditLogRow {
  id: string;
  createdAt: string;
  actorName: string;
  action: string;
  /** The bill or record the entry is about, in words the user knows. */
  subject: string;
  /** Where to open it, when it can be opened. */
  href: string | null;
  reason: string | null;
}

const ENTITY_WORDS: Record<string, string> = {
  voucher: "Voucher",
  party: "Party",
  item: "Item",
  account: "Ledger",
  period_lock: "Locked period",
  upload_batch: "Uploaded statement",
  extracted_document: "Uploaded bill",
  financial_year: "Financial year",
  stock_adjustment: "Stock adjustment",
  settings: "Settings",
  business: "Business profile",
  session: "Sign-in",
  team_user: "Team member",
  company: "Company",
  approval: "Approval request",
  rule: "Rule",
  report_view: "Report view",
  cost_centre: "Cost centre",
  budget: "Budget",
  stock_setup: "Godowns and transfers",
  trade_document: "Quotation or order",
  getting_paid: "Getting paid",
  pricing: "Price lists and schemes",
  print_template: "Print layout",
  counter: "Counter billing",
  tds_setup: "TDS and TCS set-up",
  trade_pack: "Trade pack",
  account_group: "Ledger group",
  bank_account: "Bank account",
  bank_rule: "Bank statement rule",
  column_layout: "Bill columns",
  custom_field: "Custom field",
  voucher_behaviour: "Voucher settings",
  demo_data: "Sample data",
  opening_balances: "Opening balances",
  unit: "Unit",
};

/** The edit log, newest first. It is written by every change and has no switch to turn it off. */
export function listEditLogPaged(
  db: AppDb,
  businessId: string,
  opts: { page?: number; pageSize?: number; fromDate?: string; toDate?: string; action?: string; search?: string } = {}
) {
  const sqlite = sqliteOf(db);
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.max(1, Math.min(200, opts.pageSize ?? 50));
  const where = ["a.business_id = ?"];
  const params: unknown[] = [businessId];
  if (opts.fromDate) {
    where.push("a.created_at >= ?");
    params.push(`${opts.fromDate}T00:00:00`);
  }
  if (opts.toDate) {
    where.push("a.created_at <= ?");
    params.push(`${opts.toDate}T23:59:59.999Z`);
  }
  if (opts.action) {
    where.push("a.action = ?");
    params.push(opts.action);
  }
  const q = opts.search?.trim().toLowerCase();
  if (q) {
    where.push(
      "(LOWER(COALESCE(v.voucher_number, '')) LIKE ? OR LOWER(COALESCE(p.name, '')) LIKE ? OR LOWER(COALESCE(i.name, '')) LIKE ? OR LOWER(COALESCE(a.reason, '')) LIKE ?)"
    );
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  const joins = `LEFT JOIN vouchers v ON a.entity_type = 'voucher' AND v.id = a.entity_id
                 LEFT JOIN parties p ON a.entity_type = 'party' AND p.id = a.entity_id
                 LEFT JOIN items i ON a.entity_type = 'item' AND i.id = a.entity_id
                 LEFT JOIN accounts ac ON a.entity_type = 'account' AND ac.id = a.entity_id`;
  const whereSql = where.join(" AND ");
  const total = Number((sqlite.prepare(`SELECT COUNT(*) AS n FROM audit_logs a ${joins} WHERE ${whereSql}`).get(...params) as { n: number }).n);
  const rows: EditLogRow[] = (
    sqlite
      .prepare(
        `SELECT a.id, a.created_at AS createdAt, a.actor_name AS actorName, a.action, a.entity_type AS entityType, a.entity_id AS entityId,
                a.reason, COALESCE(v.voucher_number, p.name, i.name, ac.name) AS name
         FROM audit_logs a ${joins} WHERE ${whereSql} ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`
      )
      .all(...params, pageSize, (page - 1) * pageSize) as Array<{
      id: string;
      createdAt: string;
      actorName: string;
      action: string;
      entityType: string;
      entityId: string;
      reason: string | null;
      name: string | null;
    }>
  ).map((r) => ({
    id: r.id,
    createdAt: r.createdAt,
    actorName: r.actorName,
    action: r.action,
    subject: `${ENTITY_WORDS[r.entityType] ?? "Record"}${r.name ? ` ${r.name}` : ""}`,
    href:
      r.entityType === "voucher" && r.name
        ? `/vouchers/${r.entityId}`
        : r.entityType === "party" && r.name
          ? `/parties/${r.entityId}`
          : r.entityType === "item" && r.name
            ? `/items/${r.entityId}`
            : null,
    reason: r.reason,
  }));
  return { rows, totalCount: total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

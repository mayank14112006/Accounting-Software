import { sqliteOf, type AppDb } from "@/db/index.ts";
import { newId, writeAuditLog } from "../accounting/engine.ts";
import { assertValidIsoDate } from "../accounting/dates.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import { getFeatureSwitches } from "./customisation.ts";

/**
 * Stage 9: cost centres and budgets. A cost centre is a label on a voucher (a branch, a project,
 * a salesman). It is information only: it never changes what is posted, so the accounting
 * invariants cannot be affected by it. Budgets are yearly amounts for income and expense ledgers.
 */

export interface CostCentre {
  id: string;
  name: string;
  isActive: boolean;
}

export function listCostCentres(db: AppDb, businessId: string, opts: { includeInactive?: boolean } = {}): CostCentre[] {
  return (
    sqliteOf(db)
      .prepare(`SELECT id, name, is_active AS isActive FROM cost_centres WHERE business_id = ? ${opts.includeInactive ? "" : "AND is_active = 1"} ORDER BY name`)
      .all(businessId) as Array<{ id: string; name: string; isActive: number }>
  ).map((r) => ({ id: r.id, name: r.name, isActive: r.isActive === 1 }));
}

function cleanName(name: string): string {
  const n = (name ?? "").trim();
  if (!n) throw new ValidationError("Enter a name for the cost centre.");
  if (n.length > 60) throw new ValidationError("The name can be up to 60 characters.");
  return n;
}

export function createCostCentre(db: AppDb, businessId: string, name: string): CostCentre {
  const clean = cleanName(name);
  const sqlite = sqliteOf(db);
  if (sqlite.prepare("SELECT 1 FROM cost_centres WHERE business_id = ? AND name = ?").get(businessId, clean)) {
    throw new ConflictError(`A cost centre named "${clean}" already exists.`);
  }
  const id = newId("cc");
  sqlite.prepare("INSERT INTO cost_centres (id, business_id, name, is_active, created_at) VALUES (?, ?, ?, 1, ?)").run(id, businessId, clean, new Date().toISOString());
  writeAuditLog(db, { businessId, entityType: "cost_centre", entityId: id, action: "create", reason: `Cost centre added: ${clean}` });
  return { id, name: clean, isActive: true };
}

export function updateCostCentre(db: AppDb, businessId: string, id: string, patch: { name?: string; isActive?: boolean }): CostCentre {
  const sqlite = sqliteOf(db);
  const row = sqlite.prepare("SELECT id, name, is_active AS isActive FROM cost_centres WHERE id = ? AND business_id = ?").get(id, businessId) as
    | { id: string; name: string; isActive: number }
    | undefined;
  if (!row) throw new NotFoundError("That cost centre no longer exists.");
  const name = patch.name !== undefined ? cleanName(patch.name) : row.name;
  if (sqlite.prepare("SELECT 1 FROM cost_centres WHERE business_id = ? AND name = ? AND id <> ?").get(businessId, name, id)) {
    throw new ConflictError(`A cost centre named "${name}" already exists.`);
  }
  const isActive = patch.isActive !== undefined ? patch.isActive : row.isActive === 1;
  sqlite.prepare("UPDATE cost_centres SET name = ?, is_active = ? WHERE id = ?").run(name, isActive ? 1 : 0, id);
  writeAuditLog(db, { businessId, entityType: "cost_centre", entityId: id, action: "alter", reason: `Cost centre changed: ${name}${isActive ? "" : " (no longer offered)"}` });
  return { id, name, isActive };
}

/** The cost centre marked on a voucher, if any. */
export function getVoucherCostCentre(db: AppDb, voucherId: string): CostCentre | null {
  const row = sqliteOf(db)
    .prepare("SELECT c.id, c.name, c.is_active AS isActive FROM voucher_cost_centres vc JOIN cost_centres c ON c.id = vc.cost_centre_id WHERE vc.voucher_id = ?")
    .get(voucherId) as { id: string; name: string; isActive: number } | undefined;
  return row ? { id: row.id, name: row.name, isActive: row.isActive === 1 } : null;
}

/**
 * Marks a voucher with a cost centre, or clears the mark. Does nothing while the feature is off,
 * so a switched-off feature leaves no trace on new vouchers.
 */
export function setVoucherCostCentre(db: AppDb, businessId: string, voucherId: string, costCentreId: string | null | undefined): void {
  if (!getFeatureSwitches(db, businessId).costCentres) return;
  const sqlite = sqliteOf(db);
  if (!costCentreId) {
    sqlite.prepare("DELETE FROM voucher_cost_centres WHERE voucher_id = ?").run(voucherId);
    return;
  }
  const centre = sqlite.prepare("SELECT is_active AS isActive FROM cost_centres WHERE id = ? AND business_id = ?").get(costCentreId, businessId) as { isActive: number } | undefined;
  if (!centre) throw new ValidationError("Choose a cost centre from the list.");
  const current = sqlite.prepare("SELECT cost_centre_id AS c FROM voucher_cost_centres WHERE voucher_id = ?").get(voucherId) as { c: string } | undefined;
  if (current?.c === costCentreId) return;
  // A centre that is no longer offered stays on vouchers that already carry it, but cannot be newly chosen.
  if (centre.isActive !== 1) throw new ValidationError("That cost centre is no longer offered. Choose another.");
  if (!sqlite.prepare("SELECT 1 FROM vouchers WHERE id = ? AND business_id = ?").get(voucherId, businessId)) throw new NotFoundError("Voucher not found");
  sqlite
    .prepare("INSERT INTO voucher_cost_centres (voucher_id, business_id, cost_centre_id) VALUES (?, ?, ?) ON CONFLICT(voucher_id) DO UPDATE SET cost_centre_id = excluded.cost_centre_id")
    .run(voucherId, businessId, costCentreId);
}

export interface CostCentreSummaryRow {
  id: string | null;
  name: string;
  incomePaise: number;
  expensePaise: number;
  netPaise: number;
}

/**
 * Income, expense and what is left for each cost centre between two dates, from the same ledger
 * entries the Profit & Loss report reads. Entries on vouchers without a cost centre are shown as
 * "Not assigned", so the rows always add up to the Profit & Loss net profit.
 */
export function getCostCentreSummary(db: AppDb, businessId: string, fromDate: string, toDate: string): { rows: CostCentreSummaryRow[]; total: CostCentreSummaryRow } {
  assertValidIsoDate(fromDate, "From date");
  assertValidIsoDate(toDate, "To date");
  const raw = sqliteOf(db)
    .prepare(
      `SELECT c.id AS id, c.name AS name,
              COALESCE(SUM(CASE WHEN g.nature = 'income' THEN j.credit_paise - j.debit_paise ELSE 0 END), 0) AS income,
              COALESCE(SUM(CASE WHEN g.nature = 'expense' THEN j.debit_paise - j.credit_paise ELSE 0 END), 0) AS expense
       FROM journal_lines j
       JOIN accounts a ON a.id = j.account_id
       JOIN account_groups g ON g.id = a.group_id
       LEFT JOIN voucher_cost_centres vc ON vc.voucher_id = j.voucher_id
       LEFT JOIN cost_centres c ON c.id = vc.cost_centre_id
       WHERE j.business_id = ? AND j.line_date >= ? AND j.line_date <= ? AND g.nature IN ('income', 'expense')
       GROUP BY c.id`
    )
    .all(businessId, fromDate, toDate) as Array<{ id: string | null; name: string | null; income: number; expense: number }>;
  const rows: CostCentreSummaryRow[] = raw
    .map((r) => ({ id: r.id, name: r.name ?? "Not assigned", incomePaise: Number(r.income), expensePaise: Number(r.expense), netPaise: Number(r.income) - Number(r.expense) }))
    .sort((a, b) => (a.id === null ? 1 : b.id === null ? -1 : a.name.localeCompare(b.name)));
  const total: CostCentreSummaryRow = {
    id: null,
    name: "Total",
    incomePaise: rows.reduce((s, r) => s + r.incomePaise, 0),
    expensePaise: rows.reduce((s, r) => s + r.expensePaise, 0),
    netPaise: rows.reduce((s, r) => s + r.netPaise, 0),
  };
  return { rows, total };
}

/* ------------------------------------------------------------------------------------------ */
/* Budgets                                                                                     */
/* ------------------------------------------------------------------------------------------ */

/** The largest budget accepted, in paise: ₹99,99,99,999. */
const MAX_BUDGET_PAISE = 99_99_99_999_00;

export interface BudgetLedger {
  id: string;
  name: string;
  groupName: string;
  nature: "income" | "expense";
}

/** The ledgers a budget can be set for: income and expense ledgers. */
export function listBudgetLedgers(db: AppDb, businessId: string): BudgetLedger[] {
  return sqliteOf(db)
    .prepare(
      `SELECT a.id AS id, a.name AS name, g.name AS groupName, g.nature AS nature FROM accounts a JOIN account_groups g ON g.id = a.group_id
       WHERE a.business_id = ? AND a.is_active = 1 AND g.nature IN ('income', 'expense') ORDER BY g.nature, a.name`
    )
    .all(businessId) as BudgetLedger[];
}

function fyEnd(fyStart: string): string {
  return `${Number(fyStart.slice(0, 4)) + 1}-03-31`;
}

function assertFyStart(fyStart: string): void {
  assertValidIsoDate(fyStart, "Year");
  if (!fyStart.endsWith("-04-01")) throw new ValidationError("Choose a financial year.");
}

/** Sets the year's budget for a ledger (optionally within one cost centre). An amount of 0 removes it. */
export function saveBudget(db: AppDb, businessId: string, input: { fyStart: string; accountId: string; costCentreId?: string | null; amountPaise: number }): void {
  assertFyStart(input.fyStart);
  if (!Number.isInteger(input.amountPaise) || input.amountPaise < 0) throw new ValidationError("Enter the budget as an amount of 0 or more.");
  if (input.amountPaise > MAX_BUDGET_PAISE) throw new ValidationError("Amount is too large. The maximum is ₹99,99,99,999.");
  const sqlite = sqliteOf(db);
  const ledger = sqlite
    .prepare("SELECT a.name AS name, g.nature AS nature FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.id = ? AND a.business_id = ?")
    .get(input.accountId, businessId) as { name: string; nature: string } | undefined;
  if (!ledger || (ledger.nature !== "income" && ledger.nature !== "expense")) throw new ValidationError("A budget can be set only for an income or expense ledger.");
  const centre = input.costCentreId ?? "";
  if (centre && !sqlite.prepare("SELECT 1 FROM cost_centres WHERE id = ? AND business_id = ?").get(centre, businessId)) throw new ValidationError("Choose a cost centre from the list.");
  if (input.amountPaise === 0) {
    sqlite.prepare("DELETE FROM budgets WHERE business_id = ? AND fy_start = ? AND account_id = ? AND cost_centre_id = ?").run(businessId, input.fyStart, input.accountId, centre);
  } else {
    sqlite
      .prepare(
        `INSERT INTO budgets (id, business_id, fy_start, account_id, cost_centre_id, amount_paise, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(business_id, fy_start, account_id, cost_centre_id) DO UPDATE SET amount_paise = excluded.amount_paise, updated_at = excluded.updated_at`
      )
      .run(newId("bud"), businessId, input.fyStart, input.accountId, centre, input.amountPaise, new Date().toISOString());
  }
  writeAuditLog(db, { businessId, entityType: "budget", entityId: `${input.fyStart}:${input.accountId}:${centre}`, action: "alter", reason: `Budget for ${ledger.name} set to ₹${(input.amountPaise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}` });
}

export interface BudgetRow {
  accountId: string;
  accountName: string;
  nature: "income" | "expense";
  costCentreId: string | null;
  costCentreName: string | null;
  budgetPaise: number;
  /** What was actually earned (income ledger) or spent (expense ledger) in the year, up to `asOf`. */
  actualPaise: number;
  /** Budget less actual. Negative for an expense means over budget. */
  remainingPaise: number;
  /** Actual as a percentage of budget, in hundredths of a percent. */
  usedBps: number;
  /** An expense over its budget. */
  isOver: boolean;
}

/** Each budget of a financial year against what actually happened, up to and including `asOf`. */
export function getBudgetVsActual(db: AppDb, businessId: string, fyStart: string, asOf: string): BudgetRow[] {
  assertFyStart(fyStart);
  assertValidIsoDate(asOf, "Date");
  const end = asOf < fyEnd(fyStart) ? asOf : fyEnd(fyStart);
  const sqlite = sqliteOf(db);
  const budgets = sqlite
    .prepare(
      `SELECT b.account_id AS accountId, a.name AS accountName, g.nature AS nature, b.cost_centre_id AS costCentreId, c.name AS costCentreName, b.amount_paise AS budgetPaise
       FROM budgets b JOIN accounts a ON a.id = b.account_id JOIN account_groups g ON g.id = a.group_id
       LEFT JOIN cost_centres c ON c.id = b.cost_centre_id
       WHERE b.business_id = ? AND b.fy_start = ? ORDER BY g.nature DESC, a.name, c.name`
    )
    .all(businessId, fyStart) as Array<{ accountId: string; accountName: string; nature: "income" | "expense"; costCentreId: string; costCentreName: string | null; budgetPaise: number }>;
  const whole = sqlite.prepare("SELECT COALESCE(SUM(debit_paise - credit_paise), 0) AS net FROM journal_lines WHERE business_id = ? AND account_id = ? AND line_date >= ? AND line_date <= ?");
  const byCentre = sqlite.prepare(
    `SELECT COALESCE(SUM(j.debit_paise - j.credit_paise), 0) AS net FROM journal_lines j JOIN voucher_cost_centres vc ON vc.voucher_id = j.voucher_id
     WHERE j.business_id = ? AND j.account_id = ? AND j.line_date >= ? AND j.line_date <= ? AND vc.cost_centre_id = ?`
  );
  return budgets.map((b) => {
    const net = end < fyStart ? 0 : Number(((b.costCentreId ? byCentre.get(businessId, b.accountId, fyStart, end, b.costCentreId) : whole.get(businessId, b.accountId, fyStart, end)) as { net: number }).net);
    // "0 - net" so that nothing earned shows as 0 and never as a minus zero.
    const actual = b.nature === "expense" ? net : 0 - net;
    const budget = Number(b.budgetPaise);
    return {
      accountId: b.accountId,
      accountName: b.accountName,
      nature: b.nature,
      costCentreId: b.costCentreId || null,
      costCentreName: b.costCentreName,
      budgetPaise: budget,
      actualPaise: actual,
      remainingPaise: budget - actual,
      usedBps: budget > 0 ? Math.round((actual * 10000) / budget) : 0,
      isOver: b.nature === "expense" && actual > budget,
    };
  });
}

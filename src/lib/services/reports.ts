import { accountTotalsSql } from "../accounting/totals.ts";
import ExcelJS from "exceljs";
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { hasAccountTotals, sqliteOf, type AppDb } from "@/db/index.ts";
import { businesses } from "@/db/schema/core.ts";
import {
  accountGroups,
  accounts,
  billReferences,
  journalLines,
  parties,
  voucherLines,
  vouchers,
} from "@/db/schema/accounting.ts";
import { getAccountsByGroupCodes, getTrialBalance } from "../accounting/engine.ts";
import { formatDateDDMMYYYY, formatINR, toSignedDrMinusCr } from "../accounting/money.ts";
import { getTodayIST } from "../accounting/dates.ts";
import { listItems } from "./items.ts";
import { getAgingBucket } from "./vouchers.ts";
import { getFeatureSwitches, listCustomFields } from "./customisation.ts";
import { formatCustomValue, parseVoucherMeta } from "../customisation/meta.ts";

export interface ReportTableData {
  key: string;
  title: string;
  subtitle?: string;
  columns: Array<{ key: string; label: string; align?: "left" | "right" }>;
  rows: Array<Record<string, string | number | null>>;
  summary?: Array<{ label: string; value: string; tone?: "success" | "danger" | "neutral" }>;
}

/** 1. Day Book */
export function getDayBook(db: AppDb, businessId: string, fromDate: string, toDate: string) {
  return getDayBookPaged(db, businessId, fromDate, toDate, { page: 1, pageSize: 50_000 }).rows;
}

export function getDayBookPaged(
  db: AppDb,
  businessId: string,
  fromDate: string,
  toDate: string,
  options?: { page?: number; pageSize?: number; search?: string; sort?: "date_asc" | "date_desc" | "amount_desc" }
) {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const page = Math.max(1, options?.page ?? 1);
  const pageSize = Math.max(1, Math.min(50_000, options?.pageSize ?? 50));
  const offset = (page - 1) * pageSize;

  const whereParts = ["v.business_id = ?", "v.voucher_date >= ?", "v.voucher_date <= ?"];
  const params: unknown[] = [businessId, fromDate, toDate];
  const q = options?.search?.trim().toLowerCase() ?? "";
  if (q) {
    const like = `%${q}%`;
    whereParts.push("(LOWER(v.voucher_number) LIKE ? OR LOWER(COALESCE(p.name, '')) LIKE ? OR LOWER(COALESCE(v.narration, '')) LIKE ?)");
    params.push(like, like, like);
  }
  const whereSql = whereParts.join(" AND ");
  const countRow = sqlite
    .prepare(`SELECT COUNT(*) AS cnt FROM vouchers v LEFT JOIN parties p ON p.id = v.party_id WHERE ${whereSql}`)
    .get(...params) as { cnt: number };
  const totalCount = Number(countRow?.cnt ?? 0);

  let orderSql = "v.voucher_date ASC, v.created_at ASC";
  if (options?.sort === "date_desc") orderSql = "v.voucher_date DESC, v.created_at DESC";
  else if (options?.sort === "amount_desc") orderSql = "v.grand_total_paise DESC, v.voucher_date DESC";

  const rows = sqlite
    .prepare(
      `
      SELECT
        v.id,
        v.voucher_date AS date,
        v.voucher_number AS voucherNumber,
        v.voucher_type AS voucherType,
        p.name AS partyName,
        v.narration,
        v.grand_total_paise AS grandTotalPaise,
        v.status
      FROM vouchers v
      LEFT JOIN parties p ON p.id = v.party_id
      WHERE ${whereSql}
      ORDER BY ${orderSql}
      LIMIT ? OFFSET ?
      `
    )
    .all(...params, pageSize, offset) as Array<{
    id: string;
    date: string;
    voucherNumber: string;
    voucherType: string;
    partyName: string | null;
    narration: string | null;
    grandTotalPaise: number;
    status: string;
  }>;

  return {
    rows,
    totalCount,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

/** 2. Cash / Bank Book */
export function getCashBankBook(db: AppDb, businessId: string, fromDate: string, toDate: string) {
  return getCashBankBookPaged(db, businessId, fromDate, toDate, { page: 1, pageSize: 50_000 });
}

export function getCashBankBookPaged(
  db: AppDb,
  businessId: string,
  fromDate: string,
  toDate: string,
  options?: { page?: number; pageSize?: number }
) {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const cbAccounts = getAccountsByGroupCodes(db, businessId, ["CASH_IN_HAND", "BANK_ACCOUNTS"]);
  const cbIds = cbAccounts.map((a) => a.id);
  if (cbIds.length === 0) {
    return { openingPaise: 0, totalInPaise: 0, totalOutPaise: 0, closingPaise: 0, totalCount: 0, page: 1, pageSize: 50, totalPages: 1, entries: [] };
  }

  let openingTotal = 0;
  for (const a of cbAccounts) {
    openingTotal += toSignedDrMinusCr(a.openingBalancePaise, a.openingBalanceSide as "dr" | "cr");
  }

  const placeholders = cbIds.map(() => "?").join(", ");
  const preRow = sqlite
    .prepare(
      `SELECT COALESCE(SUM(debit_paise - credit_paise), 0) AS net FROM journal_lines WHERE business_id = ? AND account_id IN (${placeholders}) AND line_date < ?`
    )
    .get(businessId, ...cbIds, fromDate) as { net: number };
  openingTotal += Number(preRow?.net ?? 0);

  const aggRow = sqlite
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(debit_paise), 0) AS tin, COALESCE(SUM(credit_paise), 0) AS tout
       FROM journal_lines WHERE business_id = ? AND account_id IN (${placeholders}) AND line_date >= ? AND line_date <= ?`
    )
    .get(businessId, ...cbIds, fromDate, toDate) as { cnt: number; tin: number; tout: number };

  const totalCount = Number(aggRow?.cnt ?? 0);
  const periodIn = Number(aggRow?.tin ?? 0);
  const periodOut = Number(aggRow?.tout ?? 0);
  const page = Math.max(1, options?.page ?? 1);
  const pageSize = Math.max(1, Math.min(50_000, options?.pageSize ?? 50));
  const offset = (page - 1) * pageSize;

  const entries = sqlite
    .prepare(
      `
      SELECT
        jl.id,
        jl.account_id AS accountId,
        a.name AS accountName,
        jl.line_date AS date,
        jl.debit_paise AS debitPaise,
        jl.credit_paise AS creditPaise,
        jl.narration,
        v.id AS voucherId,
        v.voucher_number AS voucherNumber,
        v.voucher_type AS voucherType
      FROM journal_lines jl
      INNER JOIN accounts a ON a.id = jl.account_id
      INNER JOIN vouchers v ON v.id = jl.voucher_id
      WHERE jl.business_id = ? AND jl.account_id IN (${placeholders}) AND jl.line_date >= ? AND jl.line_date <= ?
      ORDER BY jl.line_date ASC, v.created_at ASC, jl.id ASC
      LIMIT ? OFFSET ?
      `
    )
    .all(businessId, ...cbIds, fromDate, toDate, pageSize, offset) as Array<{
    id: string;
    accountId: string;
    accountName: string;
    date: string;
    debitPaise: number;
    creditPaise: number;
    narration: string | null;
    voucherId: string;
    voucherNumber: string;
    voucherType: string;
  }>;

  return {
    openingPaise: openingTotal,
    totalInPaise: periodIn,
    totalOutPaise: periodOut,
    closingPaise: openingTotal + periodIn - periodOut,
    totalCount,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
    entries,
  };
}

/** 3. Profit & Loss (SQL GROUP BY) */
export function getProfitAndLoss(db: AppDb, businessId: string, fromDate: string, toDate: string) {
  // B4: whole months come from the kept month totals; only the part-months at the two ends are read entry by entry.
  const totals = hasAccountTotals(sqliteOf(db)) ? accountTotalsSql(businessId, fromDate, toDate) : null;
  const rows = totals
    ? (sqliteOf(db)
        .prepare(
          `SELECT a.id AS accountId, a.name AS accountName, g.name AS groupName, g.nature AS nature, g.affects_gross_profit AS affectsGrossProfit, x.debit_paise AS dr, x.credit_paise AS cr
           FROM ${totals.sql} AS x JOIN accounts a ON a.id = x.account_id JOIN account_groups g ON g.id = a.group_id
           WHERE g.nature IN ('income', 'expense')`
        )
        .all(...totals.params) as Array<{ accountId: string; accountName: string; groupName: string; nature: "income" | "expense"; affectsGrossProfit: number; dr: number; cr: number }>)
    : db
    .select({
      accountId: accounts.id,
      accountName: accounts.name,
      groupName: accountGroups.name,
      nature: accountGroups.nature,
      affectsGrossProfit: accountGroups.affectsGrossProfit,
      dr: sql<number>`COALESCE(SUM(${journalLines.debitPaise}), 0)`,
      cr: sql<number>`COALESCE(SUM(${journalLines.creditPaise}), 0)`,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(journalLines.accountId, accounts.id))
    .innerJoin(accountGroups, eq(accounts.groupId, accountGroups.id))
    .where(
      and(
        eq(journalLines.businessId, businessId),
        gte(journalLines.lineDate, fromDate),
        lte(journalLines.lineDate, toDate),
        inArray(accountGroups.nature, ["income", "expense"])
      )
    )
    .groupBy(accounts.id)
    .all();

  const all = rows
    .map((r) => ({
      accountId: r.accountId,
      accountName: r.accountName,
      groupName: r.groupName,
      nature: r.nature,
      affectsGross: r.affectsGrossProfit === 1,
      amountPaise:
        r.nature === "income"
          ? Number(r.cr) - Number(r.dr)
          : Number(r.dr) - Number(r.cr),
    }))
    .filter((x) => x.amountPaise !== 0);
  const directIncome = all.filter((x) => x.nature === "income" && x.affectsGross);
  const directExpense = all.filter((x) => x.nature === "expense" && x.affectsGross);
  const indirectIncome = all.filter((x) => x.nature === "income" && !x.affectsGross);
  const indirectExpense = all.filter((x) => x.nature === "expense" && !x.affectsGross);

  const sum = (xs: typeof all) => xs.reduce((s, r) => s + r.amountPaise, 0);
  const totalDirectIncome = sum(directIncome);
  const totalDirectExpense = sum(directExpense);
  const grossProfitPaise = totalDirectIncome - totalDirectExpense;
  const totalIndirectIncome = sum(indirectIncome);
  const totalIndirectExpense = sum(indirectExpense);
  const netProfitPaise = grossProfitPaise + totalIndirectIncome - totalIndirectExpense;

  return {
    directIncome,
    directExpense,
    indirectIncome,
    indirectExpense,
    totalIncomePaise: totalDirectIncome + totalIndirectIncome,
    totalExpensePaise: totalDirectExpense + totalIndirectExpense,
    grossProfitPaise,
    netProfitPaise,
  };
}

/** 4. Balance Sheet (reconciles Assets === Liabilities + Equity + Net Profit) */
export function getBalanceSheet(db: AppDb, businessId: string, asOfDate: string) {
  const tb = getTrialBalance(db, { businessId, asOfDate });
  const assets: typeof tb.rows = [];
  const liabilitiesAndEquity: typeof tb.rows = [];
  let totalAssetsPaise = 0;
  let totalLiabEquityPaise = 0;
  let netIncomeExpensePaise = 0; // Cr - Dr for income/expense = profit

  for (const r of tb.rows) {
    const drMinusCr = r.debitPaise - r.creditPaise;
    if (r.nature === "asset") {
      assets.push(r);
      totalAssetsPaise += drMinusCr;
    } else if (r.nature === "liability" || r.nature === "equity") {
      // N10: a supplier (Sundry Creditor) with a debit balance is an advance paid — show under Assets!
      if (r.groupCode === "SUNDRY_CREDITORS" && drMinusCr > 0) {
        assets.push({
          ...r,
          groupCode: "ADVANCES_TO_SUPPLIERS",
          groupName: "Advances to Suppliers",
        });
        totalAssetsPaise += drMinusCr;
      } else {
        liabilitiesAndEquity.push(r);
        totalLiabEquityPaise += -drMinusCr;
      }
    } else {
      netIncomeExpensePaise += -drMinusCr;
    }
  }

  const totalLiabEqWithProfit = totalLiabEquityPaise + netIncomeExpensePaise;
  const differencePaise = totalAssetsPaise - totalLiabEqWithProfit;

  return {
    assets,
    liabilitiesAndEquity,
    currentProfitPaise: netIncomeExpensePaise,
    totalAssetsPaise,
    totalLiabilitiesAndEquityPaise: totalLiabEqWithProfit,
    differencePaise,
    isBalanced: differencePaise === 0,
  };
}

/** 5. Outstanding & Aging (0–30, 31–60, 61–90, 90+) */
export function getOutstandingAging(
  db: AppDb,
  businessId: string,
  direction: "receivable" | "payable",
  asOfDate = getTodayIST()
) {
  return getOutstandingAgingPaged(db, businessId, direction, asOfDate, { page: 1, pageSize: 50_000 });
}

export function getOutstandingAgingPaged(
  db: AppDb,
  businessId: string,
  direction: "receivable" | "payable",
  asOfDate = getTodayIST(),
  options?: { page?: number; pageSize?: number; search?: string }
) {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const page = Math.max(1, options?.page ?? 1);
  const pageSize = Math.max(1, Math.min(50_000, options?.pageSize ?? 50));
  const offset = (page - 1) * pageSize;

  const whereParts = [
    "b.business_id = ?",
    "b.direction = ?",
    "b.status IN ('open', 'partial')",
    "b.original_amount_paise > 0",
    "(b.original_amount_paise - b.settled_amount_paise) > 0",
  ];
  const params: unknown[] = [businessId, direction];
  const q = options?.search?.trim().toLowerCase() ?? "";
  if (q) {
    const like = `%${q}%`;
    whereParts.push("(LOWER(p.name) LIKE ? OR LOWER(b.ref_number) LIKE ?)");
    params.push(like, like);
  }
  const whereSql = whereParts.join(" AND ");

  const bucketRow = sqlite
    .prepare(
      `
      SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(b.original_amount_paise - b.settled_amount_paise), 0) AS total_pending,
        COALESCE(SUM(CASE WHEN b.due_date >= ? THEN (b.original_amount_paise - b.settled_amount_paise) ELSE 0 END), 0) AS not_due,
        COALESCE(SUM(CASE WHEN b.due_date < ? AND (julianday(?) - julianday(b.due_date)) <= 30 THEN (b.original_amount_paise - b.settled_amount_paise) ELSE 0 END), 0) AS b_0_30,
        COALESCE(SUM(CASE WHEN (julianday(?) - julianday(b.due_date)) > 30 AND (julianday(?) - julianday(b.due_date)) <= 60 THEN (b.original_amount_paise - b.settled_amount_paise) ELSE 0 END), 0) AS b_31_60,
        COALESCE(SUM(CASE WHEN (julianday(?) - julianday(b.due_date)) > 60 AND (julianday(?) - julianday(b.due_date)) <= 90 THEN (b.original_amount_paise - b.settled_amount_paise) ELSE 0 END), 0) AS b_61_90,
        COALESCE(SUM(CASE WHEN (julianday(?) - julianday(b.due_date)) > 90 THEN (b.original_amount_paise - b.settled_amount_paise) ELSE 0 END), 0) AS b_90_plus
      FROM bill_references b
      INNER JOIN parties p ON p.id = b.party_id
      WHERE ${whereSql}
      `
    )
    .get(asOfDate, asOfDate, asOfDate, asOfDate, asOfDate, asOfDate, asOfDate, asOfDate, ...params) as {
    cnt: number;
    total_pending: number;
    not_due: number;
    b_0_30: number;
    b_31_60: number;
    b_61_90: number;
    b_90_plus: number;
  };

  const totalCount = Number(bucketRow?.cnt ?? 0);
  const refs = sqlite
    .prepare(
      `
      SELECT
        b.id,
        b.voucher_id AS voucherId,
        b.party_id AS partyId,
        p.name AS partyName,
        p.phone AS partyPhone,
        b.ref_number AS refNumber,
        b.ref_date AS refDate,
        b.due_date AS dueDate,
        b.original_amount_paise AS originalAmountPaise,
        b.settled_amount_paise AS settledAmountPaise
      FROM bill_references b
      INNER JOIN parties p ON p.id = b.party_id
      WHERE ${whereSql}
      ORDER BY b.due_date ASC, b.ref_date ASC
      LIMIT ? OFFSET ?
      `
    )
    .all(...params, pageSize, offset) as Array<{
    id: string;
    voucherId: string | null;
    partyId: string;
    partyName: string;
    partyPhone: string | null;
    refNumber: string;
    refDate: string;
    dueDate: string;
    originalAmountPaise: number;
    settledAmountPaise: number;
  }>;

  const rows = refs.map((ref) => {
    const pending = ref.originalAmountPaise - ref.settledAmountPaise;
    const aging = getAgingBucket(ref.dueDate, asOfDate);
    return {
      ...ref,
      pendingAmountPaise: pending,
      overdueDays: aging.overdueDays,
      agingBucket: aging.agingBucket,
    };
  });

  // N8: Include unallocated advances & on-account credits from live posted vouchers
  const partyTypes = direction === "receivable" ? ["customer", "both"] : ["supplier"];
  const creditDir = direction === "receivable" ? "cr" : "dr";
  const unallocWhere = [
    "ba.business_id = ?",
    "ba.allocation_type IN ('advance', 'on_account')",
    "ba.amount_paise > 0",
    "v.status = 'posted'",
    "ba.direction = ?",
    `p.type IN (${partyTypes.map(() => "?").join(", ")})`,
  ];
  const unallocParams: unknown[] = [businessId, creditDir, ...partyTypes];
  if (q) {
    const like = `%${q}%`;
    unallocWhere.push("(LOWER(p.name) LIKE ? OR LOWER(v.voucher_number) LIKE ?)");
    unallocParams.push(like, like);
  }
  const unallocRows = sqlite
    .prepare(
      `
      SELECT
        ba.id,
        ba.voucher_id AS voucherId,
        ba.party_id AS partyId,
        p.name AS partyName,
        p.phone AS partyPhone,
        v.voucher_number AS refNumber,
        v.voucher_date AS refDate,
        ba.allocation_type AS allocationType,
        ba.amount_paise AS amountPaise
      FROM bill_allocations ba
      INNER JOIN vouchers v ON v.id = ba.voucher_id
      INNER JOIN parties p ON p.id = ba.party_id
      WHERE ${unallocWhere.join(" AND ")}
      ORDER BY v.voucher_date ASC, ba.created_at ASC
      `
    )
    .all(...unallocParams) as Array<{
    id: string;
    voucherId: string;
    partyId: string;
    partyName: string;
    partyPhone: string | null;
    refNumber: string;
    refDate: string;
    allocationType: "advance" | "on_account";
    amountPaise: number;
  }>;

  let unallocTotal = 0;
  for (const u of unallocRows) {
    const neg = -Number(u.amountPaise);
    unallocTotal += neg;
    if (page === 1) {
      rows.push({
        id: `unalloc_${u.id}`,
        voucherId: u.voucherId,
        partyId: u.partyId,
        partyName: u.partyName,
        partyPhone: u.partyPhone,
        refNumber: `${u.refNumber} (${u.allocationType === "advance" ? "Advance" : "On Account"})`,
        refDate: u.refDate,
        dueDate: u.refDate,
        originalAmountPaise: neg,
        settledAmountPaise: 0,
        pendingAmountPaise: neg,
        overdueDays: 0,
        agingBucket: "not_due",
      });
    }
  }

  return {
    rows,
    buckets: {
      not_due: Number(bucketRow?.not_due ?? 0) + unallocTotal,
      "0_30": Number(bucketRow?.b_0_30 ?? 0),
      "31_60": Number(bucketRow?.b_31_60 ?? 0),
      "61_90": Number(bucketRow?.b_61_90 ?? 0),
      "90_plus": Number(bucketRow?.b_90_plus ?? 0),
    },
    totalPendingPaise: Number(bucketRow?.total_pending ?? 0) + unallocTotal,
    totalCount: totalCount + unallocRows.length,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil((totalCount + unallocRows.length) / pageSize)),
  };
}

/**
 * The business's own bill-level fields that show as extra columns in a register, and whether
 * the GST columns show at all (they disappear when GST is switched off).
 */
export function getRegisterLayout(db: AppDb, businessId: string, side: "sales" | "purchase") {
  const types =
    side === "sales" ? ["sales", "bill_of_supply", "credit_note"] : ["purchase", "debit_note"];
  const seen = new Set<string>();
  const customColumns: Array<{ key: string; label: string; fieldType: string }> = [];
  for (const t of types) {
    for (const f of listCustomFields(db, businessId, { level: "voucher_header", voucherType: t })) {
      if (seen.has(f.fieldKey)) continue;
      seen.add(f.fieldKey);
      customColumns.push({ key: f.fieldKey, label: f.label, fieldType: f.fieldType });
    }
  }
  return { customColumns, showGst: getFeatureSwitches(db, businessId).gst };
}

/** The value of one of the business's own fields on a register row, ready to show. */
export function registerCustomValue(
  metadataJson: string | null,
  column: { key: string; fieldType: string }
): string {
  if (!metadataJson) return "";
  return formatCustomValue(parseVoucherMeta(metadataJson).customValues[column.key], column.fieldType);
}

/** 6. Sales / Purchase Register */
export function getSalesPurchaseRegister(
  db: AppDb,
  businessId: string,
  side: "sales" | "purchase",
  fromDate: string,
  toDate: string
) {
  return getSalesPurchaseRegisterPaged(db, businessId, side, fromDate, toDate, { page: 1, pageSize: 50_000 }).rows;
}

export function getSalesPurchaseRegisterPaged(
  db: AppDb,
  businessId: string,
  side: "sales" | "purchase",
  fromDate: string,
  toDate: string,
  options?: { page?: number; pageSize?: number; search?: string }
) {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const types =
    side === "sales" ? ["sales", "bill_of_supply", "credit_note"] : ["purchase", "debit_note"];
  const page = Math.max(1, options?.page ?? 1);
  const pageSize = Math.max(1, Math.min(50_000, options?.pageSize ?? 50));
  const offset = (page - 1) * pageSize;

  const whereParts = [
    "v.business_id = ?",
    `v.voucher_type IN (${types.map(() => "?").join(", ")})`,
    "v.voucher_date >= ?",
    "v.voucher_date <= ?",
    "v.status = 'posted'",
  ];
  const params: unknown[] = [businessId, ...types, fromDate, toDate];
  const q = options?.search?.trim().toLowerCase() ?? "";
  if (q) {
    const like = `%${q}%`;
    whereParts.push(
      "(LOWER(v.voucher_number) LIKE ? OR LOWER(COALESCE(p.name, '')) LIKE ? OR COALESCE(v.custom_search_text, '') LIKE ?)"
    );
    params.push(like, like, like);
  }
  const whereSql = whereParts.join(" AND ");
  const countRow = sqlite
    .prepare(`SELECT COUNT(*) AS cnt FROM vouchers v LEFT JOIN parties p ON p.id = v.party_id WHERE ${whereSql}`)
    .get(...params) as { cnt: number };
  const totalCount = Number(countRow?.cnt ?? 0);

  const rows = sqlite
    .prepare(
      `
      SELECT
        v.id,
        v.voucher_date AS date,
        v.voucher_number AS voucherNumber,
        v.voucher_type AS voucherType,
        p.name AS partyName,
        p.gstin AS partyGstin,
        v.taxable_total_paise AS taxablePaise,
        v.cgst_total_paise AS cgstPaise,
        v.sgst_total_paise AS sgstPaise,
        v.igst_total_paise AS igstPaise,
        v.cess_total_paise AS cessPaise,
        v.round_off_paise AS roundOffPaise,
        v.grand_total_paise AS grandTotalPaise,
        v.status,
        v.metadata_json AS metadataJson
      FROM vouchers v
      LEFT JOIN parties p ON p.id = v.party_id
      WHERE ${whereSql}
      ORDER BY v.voucher_date ASC, v.voucher_number ASC
      LIMIT ? OFFSET ?
      `
    )
    .all(...params, pageSize, offset) as Array<{
    id: string;
    date: string;
    voucherNumber: string;
    voucherType: string;
    partyName: string | null;
    partyGstin: string | null;
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    cessPaise: number;
    roundOffPaise: number;
    grandTotalPaise: number;
    status: string;
    metadataJson: string | null;
  }>;

  return {
    rows,
    totalCount,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

/** 7. GST Summary (GSTR-1 style, GSTR-3B style, HSN summary) — SQL aggregates */
export function getGstSummary(
  db: AppDb,
  businessId: string,
  fromDate: string,
  toDate: string
) {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const zeroTax = () => ({ taxable: 0, cgst: 0, sgst: 0, igst: 0, cess: 0, total: 0 });
  const b2b = zeroTax();
  const b2c = zeroTax();
  const creditNotes = zeroTax();
  const itc = zeroTax();

  const taxGroups = sqlite
    .prepare(
      `
      SELECT
        v.voucher_type AS voucherType,
        CASE WHEN COALESCE(TRIM(p.gstin), '') <> '' THEN 1 ELSE 0 END AS isB2b,
        COALESCE(SUM(v.taxable_total_paise), 0) AS taxable,
        COALESCE(SUM(v.cgst_total_paise), 0) AS cgst,
        COALESCE(SUM(v.sgst_total_paise), 0) AS sgst,
        COALESCE(SUM(v.igst_total_paise), 0) AS igst,
        COALESCE(SUM(v.cess_total_paise), 0) AS cess,
        COALESCE(SUM(v.grand_total_paise), 0) AS total
      FROM vouchers v
      LEFT JOIN parties p ON p.id = v.party_id
      WHERE v.business_id = ?
        AND v.status = 'posted'
        AND v.voucher_type IN ('sales', 'bill_of_supply', 'credit_note', 'purchase', 'debit_note')
        AND v.voucher_date >= ? AND v.voucher_date <= ?
      GROUP BY v.voucher_type, isB2b
      `
    )
    .all(businessId, fromDate, toDate) as Array<{
    voucherType: string;
    isB2b: number;
    taxable: number;
    cgst: number;
    sgst: number;
    igst: number;
    cess: number;
    total: number;
  }>;

  for (const r of taxGroups) {
    if (r.voucherType === "purchase" || r.voucherType === "debit_note") {
      const sign = r.voucherType === "debit_note" ? -1 : 1;
      itc.taxable += sign * Number(r.taxable);
      itc.cgst += sign * Number(r.cgst);
      itc.sgst += sign * Number(r.sgst);
      itc.igst += sign * Number(r.igst);
      itc.cess += sign * Number(r.cess);
      itc.total += sign * Number(r.total);
    } else {
      const target =
        r.voucherType === "credit_note" ? creditNotes : r.isB2b ? b2b : b2c;
      target.taxable += Number(r.taxable);
      target.cgst += Number(r.cgst);
      target.sgst += Number(r.sgst);
      target.igst += Number(r.igst);
      target.cess += Number(r.cess);
      target.total += Number(r.total);
    }
  }

  const outward = {
    taxable: b2b.taxable + b2c.taxable - creditNotes.taxable,
    cgst: b2b.cgst + b2c.cgst - creditNotes.cgst,
    sgst: b2b.sgst + b2c.sgst - creditNotes.sgst,
    igst: b2b.igst + b2c.igst - creditNotes.igst,
    cess: b2b.cess + b2c.cess - creditNotes.cess,
  };

  const netPayable = {
    cgst: outward.cgst - itc.cgst,
    sgst: outward.sgst - itc.sgst,
    igst: outward.igst - itc.igst,
    cess: outward.cess - itc.cess,
  };

  const hsnSummary = sqlite
    .prepare(
      `
      SELECT
        COALESCE(NULLIF(TRIM(vl.hsn_sac), ''), 'UNSPECIFIED') AS hsnSac,
        COALESCE(SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.qty_milli ELSE vl.qty_milli END), 0) AS qtyMilli,
        COALESCE(SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.taxable_value_paise ELSE vl.taxable_value_paise END), 0) AS taxablePaise,
        COALESCE(SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.cgst_paise ELSE vl.cgst_paise END), 0) AS cgstPaise,
        COALESCE(SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.sgst_paise ELSE vl.sgst_paise END), 0) AS sgstPaise,
        COALESCE(SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.igst_paise ELSE vl.igst_paise END), 0) AS igstPaise,
        COALESCE(SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.cess_paise ELSE vl.cess_paise END), 0) AS cessPaise
      FROM voucher_lines vl
      INNER JOIN vouchers v ON v.id = vl.voucher_id
      WHERE v.business_id = ?
        AND v.status = 'posted'
        AND v.voucher_type IN ('sales', 'bill_of_supply', 'credit_note')
        AND v.voucher_date >= ? AND v.voucher_date <= ?
      GROUP BY hsnSac
      ORDER BY hsnSac ASC
      `
    )
    .all(businessId, fromDate, toDate) as Array<{
    hsnSac: string;
    qtyMilli: number;
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    cessPaise: number;
  }>;

  void voucherLines;

  return {
    gstr1: { b2b, b2c, creditNotes },
    gstr3b: { outward, itc, netPayable },
    hsnSummary,
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function tallyVoucherType(vType: string): string {
  switch (vType) {
    case "sales":
    case "bill_of_supply":
      return "Sales";
    case "purchase":
      return "Purchase";
    case "credit_note":
      return "Credit Note";
    case "debit_note":
      return "Debit Note";
    case "receipt":
      return "Receipt";
    case "payment":
      return "Payment";
    case "contra":
      return "Contra";
    default:
      return "Journal";
  }
}

/**
 * Generates Tally Prime / Tally.ERP 9 importable XML for posted vouchers in range.
 */
export function buildTallyXmlExport(
  db: AppDb,
  businessId: string,
  fromDate: string,
  toDate: string
): string {
  const biz = db.select().from(businesses).where(eq(businesses.id, businessId)).get()!;
  const postedVouchers = db
    .select()
    .from(vouchers)
    .where(
      and(
        eq(vouchers.businessId, businessId),
        eq(vouchers.status, "posted"),
        gte(vouchers.voucherDate, fromDate),
        lte(vouchers.voucherDate, toDate)
      )
    )
    .orderBy(asc(vouchers.voucherDate), asc(vouchers.voucherNumber))
    .all();

  const voucherXmlParts: string[] = [];
  for (const v of postedVouchers) {
    const jl = db
      .select({
        debitPaise: journalLines.debitPaise,
        creditPaise: journalLines.creditPaise,
        accountName: accounts.name,
      })
      .from(journalLines)
      .innerJoin(accounts, eq(journalLines.accountId, accounts.id))
      .where(and(eq(journalLines.voucherId, v.id), eq(journalLines.isReversal, 0)))
      .all();

    if (jl.length === 0) continue;
    const tDate = v.voucherDate.replace(/-/g, "");
    const tType = tallyVoucherType(v.voucherType);

    const ledgerEntries = jl
      .map((l) => {
        const isDeemedPositive = l.debitPaise > 0;
        const amtRupees = ((isDeemedPositive ? -l.debitPaise : l.creditPaise) / 100).toFixed(2);
        return `          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${escapeXml(l.accountName)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isDeemedPositive ? "Yes" : "No"}</ISDEEMEDPOSITIVE>
            <AMOUNT>${amtRupees}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`;
      })
      .join("\n");

    voucherXmlParts.push(`      <TALLYMESSAGE xmlns:UDF="TallyUDF">
        <VOUCHER VCHTYPE="${escapeXml(tType)}" ACTION="Create">
          <DATE>${tDate}</DATE>
          <VOUCHERTYPENAME>${escapeXml(tType)}</VOUCHERTYPENAME>
          <VOUCHERNUMBER>${escapeXml(v.voucherNumber)}</VOUCHERNUMBER>
          <NARRATION>${escapeXml(v.narration ?? "")}</NARRATION>
${ledgerEntries}
        </VOUCHER>
      </TALLYMESSAGE>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${escapeXml(biz.name)}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
${voucherXmlParts.join("\n")}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
}

/**
 * Generates an Excel (.xlsx) workbook buffer via ExcelJS for any tabular report.
 */
export async function buildExcelBuffer(
  title: string,
  columns: ReadonlyArray<{ header: string; key: string; width?: number }>,
  rows: ReadonlyArray<Record<string, string | number | null>>
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  // A sheet name may not hold * ? : \ / [ ] (a field called "IMEI / Serial no." would), nor start or end with a quote.
  const sheetName = title.replace(/[*?:\\/[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 31).replace(/^'+|'+$/g, "").trim() || "Report";
  const sheet = wb.addWorksheet(sheetName);
  sheet.columns = columns.map((c) => ({
    header: c.header,
    key: c.key,
    width: c.width ?? 18,
  }));
  sheet.getRow(1).font = { bold: true };
  for (const r of rows) {
    sheet.addRow(r);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function getRecentUploadsForDashboard(db: AppDb, businessId: string, limit = 5) {
  return db
    .select({
      id: uploadBatches.id,
      confirmedType: uploadBatches.confirmedType,
      status: uploadBatches.status,
      totalRows: uploadBatches.totalRows,
      createdAt: uploadBatches.createdAt,
      fileName: attachments.originalName,
    })
    .from(uploadBatches)
    .innerJoin(attachments, eq(uploadBatches.attachmentId, attachments.id))
    .where(eq(uploadBatches.businessId, businessId))
    .orderBy(desc(uploadBatches.createdAt))
    .limit(limit)
    .all();
}

import { attachments } from "@/db/schema/core.ts";
import { uploadBatches } from "@/db/schema/imports.ts";

export { listItems, formatDateDDMMYYYY, formatINR };

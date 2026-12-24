import { sql } from "drizzle-orm";
import { hasAccountTotals, type AppDb } from "@/db/index.ts";

export interface DashboardSummary {
  moneyToCollectPaise: number;
  moneyToPayPaise: number;
  cashAndBankPaise: number;
  stockValuePaise: number;
  totalParties: number;
  customerCount: number;
  supplierCount: number;
  totalItems: number;
  lowStockCount: number;
}

/**
 * Pure SQL-aggregate dashboard summary — constant memory and sub-5ms even at 10,000+ vouchers.
 */
export function getDashboardSummary(db: AppDb, businessId: string): DashboardSummary {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;

  // B4: balances are added up from the kept month totals (a few rows for each ledger), not from every entry.
  const lines = hasAccountTotals(sqlite) ? "account_month_totals" : "journal_lines";

  const partyRow = sqlite
    .prepare(
      `
      WITH party_bal AS (
        SELECT
          p.id,
          p.type,
          (CASE WHEN a.opening_balance_side = 'dr' THEN a.opening_balance_paise ELSE -a.opening_balance_paise END)
            + COALESCE(SUM(j.debit_paise - j.credit_paise), 0) AS net_paise
        FROM parties p
        INNER JOIN accounts a ON a.id = p.account_id
        LEFT JOIN ${lines} j ON j.business_id = p.business_id AND j.account_id = p.account_id
        WHERE p.business_id = ? AND p.is_active = 1
        GROUP BY p.id
      )
      SELECT
        COUNT(*) AS total_parties,
        COALESCE(SUM(CASE WHEN type IN ('customer', 'both') THEN 1 ELSE 0 END), 0) AS customer_count,
        COALESCE(SUM(CASE WHEN type IN ('supplier', 'both') THEN 1 ELSE 0 END), 0) AS supplier_count,
        COALESCE(SUM(CASE WHEN net_paise > 0 THEN net_paise ELSE 0 END), 0) AS money_to_collect,
        COALESCE(SUM(CASE WHEN net_paise < 0 THEN -net_paise ELSE 0 END), 0) AS money_to_pay
      FROM party_bal
      `
    )
    .get(businessId) as {
    total_parties: number;
    customer_count: number;
    supplier_count: number;
    money_to_collect: number;
    money_to_pay: number;
  };

  const cbRow = sqlite
    .prepare(
      `
      SELECT
        COALESCE(SUM(
          (CASE WHEN a.opening_balance_side = 'dr' THEN a.opening_balance_paise ELSE -a.opening_balance_paise END)
          + COALESCE(j.net_paise, 0)
        ), 0) AS cash_and_bank
      FROM accounts a
      INNER JOIN account_groups g ON g.id = a.group_id
      LEFT JOIN (
        SELECT account_id, SUM(debit_paise - credit_paise) AS net_paise
        FROM ${lines}
        WHERE business_id = ?
        GROUP BY account_id
      ) j ON j.account_id = a.id
      WHERE a.business_id = ? AND g.code IN ('CASH_IN_HAND', 'BANK_ACCOUNTS')
      `
    )
    .get(businessId, businessId) as { cash_and_bank: number };

  const itemRow = sqlite
    .prepare(
      `
      SELECT
        COUNT(*) AS total_items,
        COALESCE(SUM(
          CASE WHEN item_type = 'goods' AND low_stock_milli > 0 AND current_qty_milli <= low_stock_milli
          THEN 1 ELSE 0 END
        ), 0) AS low_stock_count
      FROM items
      WHERE business_id = ? AND is_active = 1
      `
    )
    .get(businessId) as { total_items: number; low_stock_count: number };

  const stockRow = sqlite
    .prepare(
      `
      SELECT COALESCE(SUM(s.v), 0) AS stock_value
      FROM (
        SELECT sm.item_id AS item_id, SUM(CASE WHEN sm.qty_milli >= 0 THEN sm.value_paise ELSE -sm.value_paise END) AS v
        FROM stock_movements sm
        WHERE sm.business_id = ? AND sm.is_reversed = 0
        GROUP BY sm.item_id
      ) s
      INNER JOIN items i ON i.id = s.item_id
      WHERE i.is_active = 1 AND i.item_type = 'goods'
      `
    )
    .get(businessId) as { stock_value: number };

  void sql;

  return {
    moneyToCollectPaise: Number(partyRow?.money_to_collect ?? 0),
    moneyToPayPaise: Number(partyRow?.money_to_pay ?? 0),
    cashAndBankPaise: Number(cbRow?.cash_and_bank ?? 0),
    stockValuePaise: Number(stockRow?.stock_value ?? 0),
    totalParties: Number(partyRow?.total_parties ?? 0),
    customerCount: Number(partyRow?.customer_count ?? 0),
    supplierCount: Number(partyRow?.supplier_count ?? 0),
    totalItems: Number(itemRow?.total_items ?? 0),
    lowStockCount: Number(itemRow?.low_stock_count ?? 0),
  };
}

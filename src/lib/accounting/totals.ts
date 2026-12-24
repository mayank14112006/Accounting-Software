/**
 * Round 6 B4: sums over the books without reading every entry.
 *
 * The database keeps, for every ledger and month, the total debits and credits of that month
 * (the table `account_month_totals`, kept in step by the database itself on every insert, change
 * and delete of a journal line). A report over a period adds up whole months from that table and
 * reads individual entries only for the part-months at the two ends.
 */

const lastDayOfMonth = (month: string): string => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
};
const shiftMonth = (month: string, by: number): string => {
  const [y, m] = month.split("-").map(Number) as [number, number];
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

/**
 * A derived table `(account_id, debit_paise, credit_paise)` holding each ledger's totals for one
 * business between two dates (both included; null means "from the beginning" or "to the end").
 * Use it as `FROM ${t.sql} AS x` and put `...t.params` where it appears in the statement.
 */
export function accountTotalsSql(businessId: string, fromDate: string | null, toDate: string | null): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  const entries = (from: string, to: string) => {
    if (from > to) return;
    parts.push("SELECT account_id, debit_paise, credit_paise FROM journal_lines WHERE business_id = ? AND line_date >= ? AND line_date <= ?");
    params.push(businessId, from, to);
  };
  if (fromDate && toDate && fromDate > toDate) {
    return { sql: "(SELECT NULL AS account_id, 0 AS debit_paise, 0 AS credit_paise WHERE 0)", params: [] };
  }
  const fromMonth = fromDate ? fromDate.slice(0, 7) : null;
  const toMonth = toDate ? toDate.slice(0, 7) : null;
  const startsMonth = !fromDate || fromDate.slice(8, 10) === "01";
  const endsMonth = !toDate || toDate === lastDayOfMonth(toMonth!);
  const firstWhole = fromMonth ? (startsMonth ? fromMonth : shiftMonth(fromMonth, 1)) : "0000-00";
  const lastWhole = toMonth ? (endsMonth ? toMonth : shiftMonth(toMonth, -1)) : "9999-99";
  if (firstWhole <= lastWhole) {
    parts.push("SELECT account_id, debit_paise, credit_paise FROM account_month_totals WHERE business_id = ? AND month >= ? AND month <= ?");
    params.push(businessId, firstWhole, lastWhole);
  }
  // The part-month at the start, and the part-month at the end when it is a different month.
  if (fromDate && !startsMonth) {
    const end = lastDayOfMonth(fromMonth!);
    entries(fromDate, toDate && toDate < end ? toDate : end);
  }
  if (toDate && !endsMonth && (startsMonth || toMonth !== fromMonth)) {
    entries(`${toMonth}-01`, toDate);
  }
  if (parts.length === 0) return { sql: "(SELECT NULL AS account_id, 0 AS debit_paise, 0 AS credit_paise WHERE 0)", params: [] };
  return {
    sql: `(SELECT account_id, SUM(debit_paise) AS debit_paise, SUM(credit_paise) AS credit_paise FROM (${parts.join(" UNION ALL ")}) GROUP BY account_id)`,
    params,
  };
}

import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Download } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, getTrialBalance } from "@/lib/accounting/engine.ts";
import { formatDateDDMMYYYY, formatINR, formatQty, formatRate, splitDrCr } from "@/lib/accounting/money.ts";
import { listItemsPaged } from "@/lib/services/items.ts";
import {
  getBalanceSheet,
  getCashBankBookPaged,
  getDayBookPaged,
  getGstSummary,
  getOutstandingAgingPaged,
  getProfitAndLoss,
  getSalesPurchaseRegisterPaged,
} from "@/lib/services/reports.ts";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { PrintReportButton } from "@/components/reports/print-report-button";

export const dynamic = "force-dynamic";

const TITLES: Record<string, string> = {
  "day-book": "Day Book",
  "cash-bank": "Cash & Bank Book",
  "trial-balance": "Trial Balance",
  "profit-loss": "Profit & Loss",
  "balance-sheet": "Balance Sheet",
  "outstanding-receivable": "Receivables Aging",
  "outstanding-payable": "Payables Aging",
  "sales-register": "Sales Register",
  "purchase-register": "Purchase Register",
  "stock-summary": "Stock Summary & Valuation",
  "gst-summary": "GST Summary (GSTR-1 / 3B / HSN)",
};

export default async function ReportViewerPage({
  params,
  searchParams,
}: {
  params: Promise<{ key: string }>;
  searchParams: Promise<{ fromDate?: string; toDate?: string; page?: string; search?: string }>;
}) {
  const { key } = await params;
  const sp = await searchParams;
  const title = TITLES[key];
  if (!title) notFound();

  const fromDate = sp.fromDate || "2026-04-01";
  const toDate = sp.toDate || "2027-03-31";
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const search = sp.search?.trim() ?? "";
  const pageSize = 50;
  const pageBasePath = `/reports/${key}`;
  const pageQuery: Record<string, string> = {
    fromDate,
    toDate,
    ...(search ? { search } : {}),
  };
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);

  const exportUrl = `/api/reports/${key}/export?format=xlsx&fromDate=${encodeURIComponent(
    fromDate
  )}&toDate=${encodeURIComponent(toDate)}`;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Link href="/reports" className="no-print inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)]">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Reports</span>
          </Link>
          <h1 className="text-xl font-semibold tracking-tight mt-0.5">{title}</h1>
          <p className="text-xs text-[var(--color-subtle-foreground)]">
            {formatDateDDMMYYYY(fromDate)} – {formatDateDDMMYYYY(toDate)}
          </p>
        </div>

        <div className="no-print flex flex-wrap items-center gap-2">
          <a href={exportUrl}>
            <Button variant="outline" size="sm">
              <Download className="h-3.5 w-3.5" />
              <span>Excel</span>
            </Button>
          </a>
          <PrintReportButton />
        </div>
      </div>

      <form method="GET" className="no-print flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="fromDate">From</label>
          <Input id="fromDate" name="fromDate" type="date" defaultValue={fromDate} className="w-40" />
        </div>
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="toDate">To</label>
          <Input id="toDate" name="toDate" type="date" defaultValue={toDate} className="w-40" />
        </div>
        {(key === "day-book" ||
          key === "sales-register" ||
          key === "purchase-register" ||
          key === "outstanding-receivable" ||
          key === "outstanding-payable" ||
          key === "stock-summary") && (
          <div className="space-y-1">
            <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="search">Search</label>
            <Input id="search" name="search" defaultValue={search} placeholder="Search..." className="w-48" />
          </div>
        )}
        <Button type="submit" size="sm" variant="outline">Apply</Button>
      </form>

      {/* Dynamic Report Content */}
      {key === "trial-balance" && (() => {
        const tb = getTrialBalance(db, { businessId, asOfDate: toDate });
        return (
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <Badge variant={tb.isBalanced ? "success" : "danger"}>
                {tb.isBalanced ? "Balanced" : `Difference: ${formatINR(tb.differencePaise)}`}
              </Badge>
              <span className="text-xs text-[var(--color-muted-foreground)] tabular-nums">
                Dr: {formatINR(tb.totalDebitPaise)} · Cr: {formatINR(tb.totalCreditPaise)}
              </span>
            </div>
            <Card className="overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Group</TableHead>
                    <TableHead>Ledger (click to drill down)</TableHead>
                    <TableHead className="text-right">Debit (₹)</TableHead>
                    <TableHead className="text-right">Credit (₹)</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {tb.rows.map((r) => (
                    <TableRow key={r.accountId}>
                      <TableCell className="text-xs text-[var(--color-muted-foreground)]">{r.groupName}</TableCell>
                      <TableCell>
                        <Link href={`/reports/ledger/${r.accountId}?fromDate=${fromDate}&toDate=${toDate}`} className="font-medium hover:text-[var(--color-primary)]">
                          {r.accountName}
                        </Link>
                      </TableCell>
                      <TableCell className="tabular-nums-money">{r.debitPaise > 0 ? formatINR(r.debitPaise, { showSymbol: false }) : ""}</TableCell>
                      <TableCell className="tabular-nums-money">{r.creditPaise > 0 ? formatINR(r.creditPaise, { showSymbol: false }) : ""}</TableCell>
                    </TableRow>
                  ))}
                  <TableRow className="font-semibold bg-[var(--color-surface-muted)]/50">
                    <TableCell colSpan={2}>Total</TableCell>
                    <TableCell className="tabular-nums-money">{formatINR(tb.totalDebitPaise, { showSymbol: false })}</TableCell>
                    <TableCell className="tabular-nums-money">{formatINR(tb.totalCreditPaise, { showSymbol: false })}</TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </Card>
          </div>
        );
      })()}

      {key === "day-book" && (() => {
        const paged = getDayBookPaged(db, businessId, fromDate, toDate, { page, pageSize, search });
        return (
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Voucher No.</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Party / Narration</TableHead>
                  <TableHead className="text-right">Amount (₹)</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {paged.rows.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell>{formatDateDDMMYYYY(r.date)}</TableCell>
                    <TableCell className="font-mono text-xs">
                      <Link href={`/vouchers/${r.id}`} className="hover:text-[var(--color-primary)]">{r.voucherNumber}</Link>
                    </TableCell>
                    <TableCell className="capitalize text-xs">{r.voucherType.replace("_", " ")}</TableCell>
                    <TableCell className="max-w-xs truncate">{r.partyName ?? r.narration ?? "—"}</TableCell>
                    <TableCell className="tabular-nums-money font-medium">{formatINR(r.grandTotalPaise, { showSymbol: false })}</TableCell>
                    <TableCell><Badge variant={r.status === "posted" ? "success" : "danger"}>{r.status}</Badge></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <PaginationBar page={paged.page} pageSize={paged.pageSize} totalCount={paged.totalCount} totalPages={paged.totalPages} basePath={pageBasePath} query={pageQuery} />
          </Card>
        );
      })()}

      {key === "cash-bank" && (() => {
        const cb = getCashBankBookPaged(db, businessId, fromDate, toDate, { page, pageSize });
        const openSplit = splitDrCr(cb.openingPaise ?? 0);
        const closeSplit = splitDrCr(cb.closingPaise ?? 0);
        return (
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <Card className="p-3"><div>Opening</div><div className="font-semibold text-sm tabular-nums mt-0.5">{formatINR(openSplit.amountPaise, { side: openSplit.side })}</div></Card>
              <Card className="p-3"><div>Total In (Dr)</div><div className="font-semibold text-sm tabular-nums text-[var(--color-success)] mt-0.5">{formatINR(cb.totalInPaise ?? 0)}</div></Card>
              <Card className="p-3"><div>Total Out (Cr)</div><div className="font-semibold text-sm tabular-nums text-[var(--color-danger)] mt-0.5">{formatINR(cb.totalOutPaise ?? 0)}</div></Card>
              <Card className="p-3"><div>Closing</div><div className="font-semibold text-sm tabular-nums mt-0.5">{formatINR(closeSplit.amountPaise, { side: closeSplit.side })}</div></Card>
            </div>
            <Card className="overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Account</TableHead>
                    <TableHead>Voucher No.</TableHead>
                    <TableHead>Narration</TableHead>
                    <TableHead className="text-right">In (Dr)</TableHead>
                    <TableHead className="text-right">Out (Cr)</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {cb.entries.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell>{formatDateDDMMYYYY(r.date)}</TableCell>
                      <TableCell className="text-xs">{r.accountName}</TableCell>
                      <TableCell className="font-mono text-xs"><Link href={`/vouchers/${r.voucherId}`} className="hover:text-[var(--color-primary)]">{r.voucherNumber}</Link></TableCell>
                      <TableCell className="max-w-xs truncate text-xs">{r.narration ?? "—"}</TableCell>
                      <TableCell className="tabular-nums-money text-[var(--color-success)]">{r.debitPaise > 0 ? formatINR(r.debitPaise, { showSymbol: false }) : ""}</TableCell>
                      <TableCell className="tabular-nums-money text-[var(--color-danger)]">{r.creditPaise > 0 ? formatINR(r.creditPaise, { showSymbol: false }) : ""}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <PaginationBar page={cb.page} pageSize={cb.pageSize} totalCount={cb.totalCount} totalPages={cb.totalPages} basePath={pageBasePath} query={pageQuery} />
            </Card>
          </div>
        );
      })()}

      {key === "profit-loss" && (() => {
        const pnl = getProfitAndLoss(db, businessId, fromDate, toDate);
        return (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Card className="p-4"><div className="text-xs text-[var(--color-muted-foreground)]">Gross Profit</div><div className="text-lg font-semibold tabular-nums">{formatINR(pnl.grossProfitPaise)}</div></Card>
              <Card className="p-4"><div className="text-xs text-[var(--color-muted-foreground)]">Total Income / Expense</div><div className="text-xs tabular-nums mt-1">Inc: {formatINR(pnl.totalIncomePaise)} · Exp: {formatINR(pnl.totalExpensePaise)}</div></Card>
              <Card className="p-4"><div className="text-xs text-[var(--color-muted-foreground)]">Net Profit / (Loss)</div><div className={`text-lg font-semibold tabular-nums ${pnl.netProfitPaise >= 0 ? "text-[var(--color-success)]" : "text-[var(--color-danger)]"}`}>{formatINR(pnl.netProfitPaise)}</div></Card>
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <Card className="overflow-hidden">
                <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">Expenses</CardTitle></CardHeader>
                <Table>
                  <TableBody>
                    {[...pnl.directExpense, ...pnl.indirectExpense].map((r) => (
                      <TableRow key={r.accountId}>
                        <TableCell><Link href={`/reports/ledger/${r.accountId}?fromDate=${fromDate}&toDate=${toDate}`} className="hover:text-[var(--color-primary)]">{r.accountName}</Link></TableCell>
                        <TableCell className="text-xs text-[var(--color-subtle-foreground)]">{r.groupName}</TableCell>
                        <TableCell className="tabular-nums-money">{formatINR(r.amountPaise)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Card>
              <Card className="overflow-hidden">
                <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">Income</CardTitle></CardHeader>
                <Table>
                  <TableBody>
                    {[...pnl.directIncome, ...pnl.indirectIncome].map((r) => (
                      <TableRow key={r.accountId}>
                        <TableCell><Link href={`/reports/ledger/${r.accountId}?fromDate=${fromDate}&toDate=${toDate}`} className="hover:text-[var(--color-primary)]">{r.accountName}</Link></TableCell>
                        <TableCell className="text-xs text-[var(--color-subtle-foreground)]">{r.groupName}</TableCell>
                        <TableCell className="tabular-nums-money">{formatINR(r.amountPaise)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Card>
            </div>
          </div>
        );
      })()}

      {key === "balance-sheet" && (() => {
        const bs = getBalanceSheet(db, businessId, toDate);
        return (
          <div className="space-y-3">
            <Badge variant={bs.isBalanced ? "success" : "danger"}>
              {bs.isBalanced ? "Balanced" : `Mismatch: ${formatINR(bs.differencePaise)}`}
            </Badge>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <Card className="overflow-hidden">
                <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">Liabilities & Equity</CardTitle></CardHeader>
                <Table>
                  <TableBody>
                    {bs.liabilitiesAndEquity.map((r) => (
                      <TableRow key={r.accountId}>
                        <TableCell><Link href={`/reports/ledger/${r.accountId}`} className="hover:text-[var(--color-primary)]">{r.accountName}</Link></TableCell>
                        <TableCell className="tabular-nums-money">{formatINR(r.creditPaise - r.debitPaise)}</TableCell>
                      </TableRow>
                    ))}
                    <TableRow>
                      <TableCell className="font-medium">Current Period Profit / (Loss)</TableCell>
                      <TableCell className="tabular-nums-money font-medium">{formatINR(bs.currentProfitPaise)}</TableCell>
                    </TableRow>
                    <TableRow className="bg-[var(--color-surface-muted)]/50 font-semibold">
                      <TableCell>Total</TableCell>
                      <TableCell className="tabular-nums-money">{formatINR(bs.totalLiabilitiesAndEquityPaise)}</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </Card>
              <Card className="overflow-hidden">
                <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">Assets</CardTitle></CardHeader>
                <Table>
                  <TableBody>
                    {bs.assets.map((r) => (
                      <TableRow key={r.accountId}>
                        <TableCell><Link href={`/reports/ledger/${r.accountId}`} className="hover:text-[var(--color-primary)]">{r.accountName}</Link></TableCell>
                        <TableCell className="tabular-nums-money">{formatINR(r.debitPaise - r.creditPaise)}</TableCell>
                      </TableRow>
                    ))}
                    <TableRow className="bg-[var(--color-surface-muted)]/50 font-semibold">
                      <TableCell>Total</TableCell>
                      <TableCell className="tabular-nums-money">{formatINR(bs.totalAssetsPaise)}</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </Card>
            </div>
          </div>
        );
      })()}

      {(key === "outstanding-receivable" || key === "outstanding-payable") && (() => {
        const dir = key === "outstanding-receivable" ? "receivable" : "payable";
        const data = getOutstandingAgingPaged(db, businessId, dir, toDate, { page, pageSize, search });
        return (
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-xs">
              <Card className="p-2.5"><div>Not due</div><div className="font-semibold tabular-nums">{formatINR(data.buckets.not_due)}</div></Card>
              <Card className="p-2.5"><div>0–30 days</div><div className="font-semibold tabular-nums">{formatINR(data.buckets["0_30"])}</div></Card>
              <Card className="p-2.5"><div>31–60 days</div><div className="font-semibold tabular-nums">{formatINR(data.buckets["31_60"])}</div></Card>
              <Card className="p-2.5"><div>61–90 days</div><div className="font-semibold tabular-nums">{formatINR(data.buckets["61_90"])}</div></Card>
              <Card className="p-2.5"><div>90+ days</div><div className="font-semibold tabular-nums text-[var(--color-danger)]">{formatINR(data.buckets["90_plus"])}</div></Card>
              <Card className="p-2.5"><div>Total Pending</div><div className="font-semibold tabular-nums text-[var(--color-primary)]">{formatINR(data.totalPendingPaise)}</div></Card>
            </div>
            <Card className="overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Party</TableHead>
                    <TableHead>Bill Ref</TableHead>
                    <TableHead>Due Date</TableHead>
                    <TableHead>Overdue</TableHead>
                    <TableHead className="text-right">Pending (₹)</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell><Link href={`/parties/${r.partyId}`} className="font-medium hover:text-[var(--color-primary)]">{r.partyName}</Link></TableCell>
                      <TableCell className="font-mono text-xs">{r.voucherId ? <Link href={`/vouchers/${r.voucherId}`} className="hover:underline">{r.refNumber}</Link> : r.refNumber}</TableCell>
                      <TableCell>{formatDateDDMMYYYY(r.dueDate)}</TableCell>
                      <TableCell>{r.overdueDays > 0 ? <Badge variant="danger">{r.overdueDays}d</Badge> : <Badge variant="neutral">Not due</Badge>}</TableCell>
                      <TableCell className="tabular-nums-money font-medium">{formatINR(r.pendingAmountPaise, { showSymbol: false })}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <PaginationBar page={data.page} pageSize={data.pageSize} totalCount={data.totalCount} totalPages={data.totalPages} basePath={pageBasePath} query={pageQuery} />
            </Card>
          </div>
        );
      })()}

      {(key === "sales-register" || key === "purchase-register") && (() => {
        const paged = getSalesPurchaseRegisterPaged(db, businessId, key === "sales-register" ? "sales" : "purchase", fromDate, toDate, { page, pageSize, search });
        return (
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Voucher No.</TableHead>
                  <TableHead>Party</TableHead>
                  <TableHead className="text-right">Taxable</TableHead>
                  <TableHead className="text-right">CGST</TableHead>
                  <TableHead className="text-right">SGST</TableHead>
                  <TableHead className="text-right">IGST</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {paged.rows.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell>{formatDateDDMMYYYY(r.date)}</TableCell>
                    <TableCell className="font-mono text-xs"><Link href={`/vouchers/${r.id}`} className="hover:text-[var(--color-primary)]">{r.voucherNumber}</Link></TableCell>
                    <TableCell>{r.partyName ?? "—"}</TableCell>
                    <TableCell className="tabular-nums-money">{formatINR(r.taxablePaise, { showSymbol: false })}</TableCell>
                    <TableCell className="tabular-nums-money">{formatINR(r.cgstPaise, { showSymbol: false })}</TableCell>
                    <TableCell className="tabular-nums-money">{formatINR(r.sgstPaise, { showSymbol: false })}</TableCell>
                    <TableCell className="tabular-nums-money">{formatINR(r.igstPaise, { showSymbol: false })}</TableCell>
                    <TableCell className="tabular-nums-money font-medium">{formatINR(r.grandTotalPaise, { showSymbol: false })}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <PaginationBar page={paged.page} pageSize={paged.pageSize} totalCount={paged.totalCount} totalPages={paged.totalPages} basePath={pageBasePath} query={pageQuery} />
          </Card>
        );
      })()}

      {key === "stock-summary" && (() => {
        const paged = listItemsPaged(db, businessId, { itemType: "goods", search, page, pageSize, sort: "name_asc" });
        return (
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Item</TableHead>
                  <TableHead>HSN</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead className="text-right">Avg Cost</TableHead>
                  <TableHead className="text-right">Value (₹)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {paged.rows.map((i) => (
                  <TableRow key={i.id}>
                    <TableCell><Link href={`/items/${i.id}`} className="font-medium hover:text-[var(--color-primary)]">{i.name}</Link></TableCell>
                    <TableCell className="font-mono text-xs">{i.hsnSac ?? "—"}</TableCell>
                    <TableCell className="tabular-nums-money">{formatQty(i.currentQtyMilli)} {i.unitCode}</TableCell>
                    <TableCell className="tabular-nums-money">{formatRate(i.avgCostTenK)}</TableCell>
                    <TableCell className="tabular-nums-money font-medium">{formatINR(i.stockValuePaise, { showSymbol: false })}</TableCell>
                  </TableRow>
                ))}
                <TableRow className="bg-[var(--color-surface-muted)]/50 font-semibold">
                  <TableCell colSpan={4}>Total Inventory Valuation</TableCell>
                  <TableCell className="tabular-nums-money">{formatINR(paged.totalStockValuePaise)}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
            <PaginationBar page={paged.page} pageSize={paged.pageSize} totalCount={paged.totalCount} totalPages={paged.totalPages} basePath={pageBasePath} query={pageQuery} />
          </Card>
        );
      })()}

      {key === "gst-summary" && (() => {
        const gst = getGstSummary(db, businessId, fromDate, toDate);
        return (
          <div className="space-y-4">
            <Card className="overflow-hidden">
              <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">GSTR-1 Style Summary (Outward Supplies)</CardTitle></CardHeader>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Section</TableHead>
                    <TableHead className="text-right">Taxable</TableHead>
                    <TableHead className="text-right">CGST</TableHead>
                    <TableHead className="text-right">SGST</TableHead>
                    <TableHead className="text-right">IGST</TableHead>
                    <TableHead className="text-right">Cess</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {[
                    ["B2B (Registered)", gst.gstr1.b2b],
                    ["B2C (Unregistered)", gst.gstr1.b2c],
                    ["Credit Notes (Less)", gst.gstr1.creditNotes],
                  ].map(([label, val]) => {
                    const row = val as typeof gst.gstr1.b2b;
                    return (
                      <TableRow key={String(label)}>
                        <TableCell>{String(label)}</TableCell>
                        <TableCell className="tabular-nums-money">{formatINR(row.taxable)}</TableCell>
                        <TableCell className="tabular-nums-money">{formatINR(row.cgst)}</TableCell>
                        <TableCell className="tabular-nums-money">{formatINR(row.sgst)}</TableCell>
                        <TableCell className="tabular-nums-money">{formatINR(row.igst)}</TableCell>
                        <TableCell className="tabular-nums-money">{formatINR(row.cess)}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </Card>

            <Card className="overflow-hidden">
              <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">GSTR-3B Style Summary (Output vs ITC)</CardTitle></CardHeader>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Line</TableHead>
                    <TableHead className="text-right">CGST</TableHead>
                    <TableHead className="text-right">SGST</TableHead>
                    <TableHead className="text-right">IGST</TableHead>
                    <TableHead className="text-right">Cess</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow><TableCell>Outward Tax Liability</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.outward.cgst)}</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.outward.sgst)}</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.outward.igst)}</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.outward.cess)}</TableCell></TableRow>
                  <TableRow><TableCell>Input Tax Credit (ITC)</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.itc.cgst)}</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.itc.sgst)}</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.itc.igst)}</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.itc.cess)}</TableCell></TableRow>
                  <TableRow className="bg-[var(--color-surface-muted)]/50 font-semibold"><TableCell>Net Payable / (Credit)</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.netPayable.cgst)}</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.netPayable.sgst)}</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.netPayable.igst)}</TableCell><TableCell className="tabular-nums-money">{formatINR(gst.gstr3b.netPayable.cess)}</TableCell></TableRow>
                </TableBody>
              </Table>
            </Card>

            <Card className="overflow-hidden">
              <CardHeader><CardTitle className="font-semibold text-[var(--color-foreground)]">HSN / SAC Summary</CardTitle></CardHeader>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>HSN/SAC</TableHead>
                    <TableHead className="text-right">Qty</TableHead>
                    <TableHead className="text-right">Taxable</TableHead>
                    <TableHead className="text-right">CGST</TableHead>
                    <TableHead className="text-right">SGST</TableHead>
                    <TableHead className="text-right">IGST</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {gst.hsnSummary.map((h) => (
                    <TableRow key={h.hsnSac}>
                      <TableCell className="font-mono text-xs">{h.hsnSac}</TableCell>
                      <TableCell className="tabular-nums-money">{formatQty(h.qtyMilli)}</TableCell>
                      <TableCell className="tabular-nums-money">{formatINR(h.taxablePaise)}</TableCell>
                      <TableCell className="tabular-nums-money">{formatINR(h.cgstPaise)}</TableCell>
                      <TableCell className="tabular-nums-money">{formatINR(h.sgstPaise)}</TableCell>
                      <TableCell className="tabular-nums-money">{formatINR(h.igstPaise)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          </div>
        );
      })()}
    </div>
  );
}

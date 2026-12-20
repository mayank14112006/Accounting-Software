import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, getAccountLedger } from "@/lib/accounting/engine.ts";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money.ts";
import { Card } from "@/components/ui/card";
import { PaginationBar } from "@/components/ui/pagination-bar";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export const dynamic = "force-dynamic";

export default async function AccountLedgerDrilldownPage({
  params,
  searchParams,
}: {
  params: Promise<{ accountId: string }>;
  searchParams: Promise<{ fromDate?: string; toDate?: string; page?: string }>;
}) {
  const { accountId } = await params;
  const sp = await searchParams;
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const pageSize = 50;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);

  let ledger;
  try {
    ledger = getAccountLedger(db, {
      businessId,
      accountId,
      fromDate: sp.fromDate || undefined,
      toDate: sp.toDate || undefined,
      page,
      pageSize,
    });
  } catch {
    notFound();
  }
  const pageBasePath = `/reports/ledger/${accountId}`;
  const pageQuery: Record<string, string> = {
    ...(sp.fromDate ? { fromDate: sp.fromDate } : {}),
    ...(sp.toDate ? { toDate: sp.toDate } : {}),
  };

  return (
    <div className="space-y-4">
      <div>
        <Link href="/reports/trial-balance" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Trial Balance</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight mt-0.5">{ledger.accountName}</h1>
        <p className="text-xs text-[var(--color-subtle-foreground)]">
          Opening: {formatINR(ledger.openingBalancePaise, { side: ledger.openingBalanceSide })} · Closing:{" "}
          {formatINR(ledger.closingBalancePaise, { side: ledger.closingBalanceSide })}
        </p>
      </div>

      <Card className="overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Voucher No.</TableHead>
              <TableHead>Type</TableHead>
              <TableHead>Narration</TableHead>
              <TableHead className="text-right">Debit (₹)</TableHead>
              <TableHead className="text-right">Credit (₹)</TableHead>
              <TableHead className="text-right">Balance</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {ledger.entries.map((row) => (
              <TableRow key={row.id}>
                <TableCell>{formatDateDDMMYYYY(row.date)}</TableCell>
                <TableCell className="font-mono text-xs">
                  <Link href={`/vouchers/${row.voucherId}`} className="hover:text-[var(--color-primary)]">
                    {row.voucherNumber}
                  </Link>
                </TableCell>
                <TableCell className="capitalize text-xs">{row.voucherType.replace("_", " ")}</TableCell>
                <TableCell className="max-w-xs truncate text-xs">{row.narration || "—"}</TableCell>
                <TableCell className="tabular-nums-money">{row.debitPaise > 0 ? formatINR(row.debitPaise, { showSymbol: false }) : ""}</TableCell>
                <TableCell className="tabular-nums-money">{row.creditPaise > 0 ? formatINR(row.creditPaise, { showSymbol: false }) : ""}</TableCell>
                <TableCell className="tabular-nums-money font-medium">
                  {formatINR(row.runningBalancePaise, { side: row.runningBalanceSide })}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <PaginationBar
          page={ledger.page}
          pageSize={ledger.pageSize}
          totalCount={ledger.totalCount}
          totalPages={Math.max(1, Math.ceil(ledger.totalCount / Math.max(1, ledger.pageSize)))}
          basePath={pageBasePath}
          query={pageQuery}
        />
      </Card>
    </div>
  );
}

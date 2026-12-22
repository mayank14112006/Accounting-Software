import { pageActor } from "@/lib/request-context.ts";
import { can } from "@/lib/permissions.ts";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, MessageCircle } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { buildWhatsAppReminderUrl, getPartyLedger } from "@/lib/services/parties.ts";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money.ts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PaginationBar } from "@/components/ui/pagination-bar";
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
import { en } from "@/lib/i18n/en";
import { headers } from "next/headers";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getCustomerLinkToken } from "@/lib/services/collect.ts";
import { SharePdfButton } from "@/components/collect/share-pdf-button";
import { CustomerLinkControl } from "@/components/collect/customer-link-control";

export const dynamic = "force-dynamic";

export default async function PartyLedgerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ fromDate?: string; toDate?: string; page?: string }>;
}) {
  const { id } = await params;
  const sp = await searchParams;
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const pageSize = 50;
  const db = getDb();
  const { businessId, businessName } = ensureDefaultWorkspace(db);

  let data;
  try {
    data = getPartyLedger(db, businessId, id, {
      fromDate: sp.fromDate || undefined,
      toDate: sp.toDate || undefined,
      page,
      pageSize,
    });
  } catch {
    notFound();
  }
  const pageBasePath = `/parties/${id}`;
  const pageQuery: Record<string, string> = {
    ...(sp.fromDate ? { fromDate: sp.fromDate } : {}),
    ...(sp.toDate ? { toDate: sp.toDate } : {}),
  };

  const { party, ledger } = data;
  const reminderMsg = `Hello ${party.name}, this is a gentle reminder from ${businessName}. Your current balance is ${formatINR(
    ledger.closingBalancePaise,
    { side: ledger.closingBalanceSide }
  )}. Thank you.`;
  const waUrl = buildWhatsAppReminderUrl(party.phone, reminderMsg);
  // Stage 7: sharing a statement as a PDF and the view-only link, when "Getting paid" is on.
  const gettingPaid = getFeatureSwitches(db, businessId).gettingPaid && can(pageActor(), "collect");
  let customerLinkUrl: string | null = null;
  if (gettingPaid) {
    const token = getCustomerLinkToken(db, businessId, party.id);
    if (token) {
      const h = await headers();
      customerLinkUrl = `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host") ?? "localhost"}/p/${token}`;
    }
  }
  const statementQuery = new URLSearchParams(pageQuery).toString();

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <Link
            href="/parties"
            className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{en.parties.title}</span>
          </Link>
          <div className="flex items-center gap-2 flex-wrap">
            <h1 className="text-xl font-semibold tracking-tight">{party.name}</h1>
            <Badge variant={party.type === "customer" ? "primary" : "neutral"}>
              {en.parties.types[party.type]}
            </Badge>
          </div>
          <div className="text-xs text-[var(--color-subtle-foreground)] flex flex-wrap gap-3">
            {party.gstin && <span className="font-mono">GSTIN: {party.gstin}</span>}
            {party.phone && <span>{party.phone}</span>}
            {party.creditDays > 0 && (
              <span>
                {party.creditDays} {en.parties.daysSuffix}
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {gettingPaid && (
            <SharePdfButton
              pdfUrl={`/api/parties/${party.id}/statement-pdf${statementQuery ? `?${statementQuery}` : ""}`}
              fileName={`Statement_${party.name.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 40)}.pdf`}
              label="Share statement"
              message={reminderMsg}
              subject={`Statement of account from ${businessName}`}
              phone={party.phone}
              email={party.email}
            />
          )}
          {waUrl && (
            <a href={waUrl} target="_blank" rel="noopener noreferrer">
              <Button variant="outline" size="sm">
                <MessageCircle className="h-3.5 w-3.5 text-[var(--color-success)]" />
                <span>{en.parties.sendReminder}</span>
              </Button>
            </a>
          )}
        </div>
      </div>

      {gettingPaid && <CustomerLinkControl partyId={party.id} partyName={party.name} initialUrl={customerLinkUrl} />}

      {/* Balance Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card>
          <CardHeader>
            <CardTitle>{en.parties.openingBalanceLabel}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-base font-semibold tabular-nums-money text-left">
              {formatINR(ledger.openingBalancePaise, { side: ledger.openingBalanceSide })}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{en.parties.totalDebitLabel}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-base font-semibold tabular-nums-money text-left">
              {formatINR(ledger.totalDebitPaise)}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{en.parties.totalCreditLabel}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-base font-semibold tabular-nums-money text-left">
              {formatINR(ledger.totalCreditPaise)}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{en.parties.closingBalanceLabel}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-base font-semibold tabular-nums-money text-left text-[var(--color-primary)]">
              {formatINR(ledger.closingBalancePaise, { side: ledger.closingBalanceSide })}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Date Range Filter */}
      <form method="GET" className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="fromDate">
            {en.common.fromDate}
          </label>
          <Input id="fromDate" name="fromDate" type="date" defaultValue={sp.fromDate ?? ""} className="w-40" />
        </div>
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="toDate">
            {en.common.toDate}
          </label>
          <Input id="toDate" name="toDate" type="date" defaultValue={sp.toDate ?? ""} className="w-40" />
        </div>
        <Button type="submit" size="sm" variant="outline">
          {en.common.apply}
        </Button>
        {(sp.fromDate || sp.toDate) && (
          <Link href={`/parties/${party.id}`}>
            <Button type="button" size="sm" variant="ghost">
              {en.common.reset}
            </Button>
          </Link>
        )}
      </form>

      {/* Ledger Table */}
      <Card className="overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{en.parties.ledgerColumns.date}</TableHead>
              <TableHead>{en.parties.ledgerColumns.voucherNo}</TableHead>
              <TableHead>{en.parties.ledgerColumns.type}</TableHead>
              <TableHead>{en.parties.ledgerColumns.narration}</TableHead>
              <TableHead className="text-right">{en.parties.ledgerColumns.debit}</TableHead>
              <TableHead className="text-right">{en.parties.ledgerColumns.credit}</TableHead>
              <TableHead className="text-right">{en.parties.ledgerColumns.balance}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow className="bg-[var(--color-surface-muted)]/40 font-medium">
              <TableCell colSpan={6}>{en.parties.openingBalanceLabel}</TableCell>
              <TableCell className="tabular-nums-money">
                {formatINR(ledger.openingBalancePaise, { side: ledger.openingBalanceSide })}
              </TableCell>
            </TableRow>
            {ledger.entries.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center py-8 text-[var(--color-muted-foreground)]">
                  {en.parties.noTransactions}
                </TableCell>
              </TableRow>
            ) : (
              ledger.entries.map((row) => (
                <TableRow key={row.id} className={row.voucherStatus === "cancelled" ? "opacity-60" : undefined}>
                  <TableCell>{formatDateDDMMYYYY(row.date)}</TableCell>
                  <TableCell className="font-mono text-xs">{row.voucherNumber}</TableCell>
                  <TableCell className="capitalize text-xs">{row.voucherType.replace("_", " ")}</TableCell>
                  <TableCell className="max-w-xs truncate">{row.narration || "—"}</TableCell>
                  <TableCell className="tabular-nums-money">
                    {row.debitPaise > 0 ? formatINR(row.debitPaise, { showSymbol: false }) : ""}
                  </TableCell>
                  <TableCell className="tabular-nums-money">
                    {row.creditPaise > 0 ? formatINR(row.creditPaise, { showSymbol: false }) : ""}
                  </TableCell>
                  <TableCell className="tabular-nums-money font-medium">
                    {formatINR(row.runningBalancePaise, { side: row.runningBalanceSide })}
                  </TableCell>
                </TableRow>
              ))
            )}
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

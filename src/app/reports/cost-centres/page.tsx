import { SwitchedOff } from "@/components/ui/switched-off";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getCurrentFyDatesIST, getTodayIST, isValidIsoDate } from "@/lib/accounting/dates.ts";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money.ts";
import { getCostCentreSummary } from "@/lib/services/cost-centres.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PrintReportButton } from "@/components/reports/print-report-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

/** Income, expense and what is left, by cost centre. */
export default async function CostCentreReportPage({ searchParams }: { searchParams: Promise<{ fromDate?: string; toDate?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).costCentres) return <SwitchedOff feature="costCentres" />;
  const fy = getCurrentFyDatesIST();
  const today = getTodayIST();
  const fromDate = sp.fromDate && isValidIsoDate(sp.fromDate) ? sp.fromDate : fy.startDate;
  const toDate = sp.toDate && isValidIsoDate(sp.toDate) ? sp.toDate : today < fy.endDate ? today : fy.endDate;
  const { rows, total } = getCostCentreSummary(db, businessId, fromDate, toDate);
  const money = (p: number) => (p < 0 ? `-${formatINR(-p)}` : formatINR(p));

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3">
        <div>
          <Link href="/reports" className="no-print inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Reports</span>
          </Link>
          <h1 className="text-xl font-semibold tracking-tight">Cost Centres</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">
            {formatDateDDMMYYYY(fromDate)} – {formatDateDDMMYYYY(toDate)}. Income, expense and what is left for each cost centre. The total equals the net profit in Profit &amp; Loss for the same dates.
          </p>
        </div>
        <div className="no-print">
          <PrintReportButton />
        </div>
      </div>

      <form method="get" className="no-print flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor="cc-from">From</Label>
          <Input id="cc-from" type="date" name="fromDate" defaultValue={fromDate} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="cc-to">To</Label>
          <Input id="cc-to" type="date" name="toDate" defaultValue={toDate} />
        </div>
        <Button type="submit" variant="outline">Apply</Button>
      </form>

      <Card className="overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Cost centre</TableHead>
                <TableHead className="text-right">Income (₹)</TableHead>
                <TableHead className="text-right">Expense (₹)</TableHead>
                <TableHead className="text-right">Left over (₹)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={4} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">No income or expense in these dates.</TableCell>
                </TableRow>
              )}
              {rows.map((r) => (
                <TableRow key={r.id ?? "none"}>
                  <TableCell className="font-medium">{r.name}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(r.incomePaise)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(r.expensePaise)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(r.netPaise)}</TableCell>
                </TableRow>
              ))}
              {rows.length > 0 && (
                <TableRow className="font-semibold">
                  <TableCell>Total</TableCell>
                  <TableCell className="text-right tabular-nums">{money(total.incomePaise)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(total.expensePaise)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(total.netPaise)}</TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </Card>
    </div>
  );
}

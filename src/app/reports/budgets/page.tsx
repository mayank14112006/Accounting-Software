import { SwitchedOff } from "@/components/ui/switched-off";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getCurrentFyDatesIST, getTodayIST } from "@/lib/accounting/dates.ts";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money.ts";
import { getBudgetVsActual } from "@/lib/services/cost-centres.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { PrintReportButton } from "@/components/reports/print-report-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

/** Each budget of the current financial year against what has actually happened so far. */
export default function BudgetReportPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).costCentres) return <SwitchedOff feature="costCentres" />;
  const fy = getCurrentFyDatesIST();
  const today = getTodayIST();
  const rows = getBudgetVsActual(db, businessId, fy.startDate, today);
  const money = (p: number) => (p < 0 ? `-${formatINR(-p)}` : formatINR(p));

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3">
        <div>
          <Link href="/reports" className="no-print inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Reports</span>
          </Link>
          <h1 className="text-xl font-semibold tracking-tight">Budget against Actual</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">
            Financial year {fy.label}, actual figures from {formatDateDDMMYYYY(fy.startDate)} to {formatDateDDMMYYYY(today < fy.endDate ? today : fy.endDate)}. Budgets are set in Settings &gt; Cost Centres and Budgets.
          </p>
        </div>
        <div className="no-print">
          <PrintReportButton />
        </div>
      </div>

      <Card className="overflow-hidden">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Ledger</TableHead>
                <TableHead>Cost centre</TableHead>
                <TableHead className="text-right">Budget (₹)</TableHead>
                <TableHead className="text-right">Actual (₹)</TableHead>
                <TableHead className="text-right">Remaining (₹)</TableHead>
                <TableHead className="text-right">Used</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">No budgets are set for this year.</TableCell>
                </TableRow>
              )}
              {rows.map((r) => (
                <TableRow key={`${r.accountId}:${r.costCentreId ?? ""}`}>
                  <TableCell className="font-medium">
                    {r.accountName} <span className="font-normal text-xs text-[var(--color-muted-foreground)]">{r.nature === "income" ? "Income" : "Expense"}</span>
                  </TableCell>
                  <TableCell>{r.costCentreName ?? "All"}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(r.budgetPaise)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(r.actualPaise)}</TableCell>
                  <TableCell className="text-right tabular-nums">{money(r.remainingPaise)}</TableCell>
                  <TableCell className="text-right tabular-nums">{(r.usedBps / 100).toFixed(1)}%</TableCell>
                  <TableCell>
                    {r.nature === "expense" ? (
                      r.isOver ? <Badge variant="danger">Over budget</Badge> : <Badge variant="success">Within budget</Badge>
                    ) : r.actualPaise >= r.budgetPaise ? (
                      <Badge variant="success">Target reached</Badge>
                    ) : (
                      <Badge variant="neutral">Below target</Badge>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Card>
    </div>
  );
}

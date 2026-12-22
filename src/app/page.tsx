import Link from "next/link";
import { eq, and } from "drizzle-orm";
import {
  FileUp,
  PlusCircle,
  Receipt,
  Wallet,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { getDb } from "@/db/index.ts";
import { parties } from "@/db/schema/accounting.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getDashboardSummary } from "@/lib/services/dashboard.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getMonthSalesAndPurchases } from "@/lib/services/vouchers.ts";
import { getOutstandingAgingPaged, getRecentUploadsForDashboard } from "@/lib/services/reports.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { headers } from "next/headers";
import { ensureDailyReminderRun } from "@/lib/services/collect.ts";
import { formatDateDDMMYYYY, formatINR, splitDrCr } from "@/lib/accounting/money.ts";
import { DemoControls } from "@/components/dashboard/demo-controls";
import { en } from "@/lib/i18n/en";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  // Stage 7: the day's payment reminders are prepared the first time the app is opened that day,
  // and only when "Getting paid" and its reminder schedule are both switched on.
  if (getFeatureSwitches(db, businessId).gettingPaid) {
    const h = await headers();
    ensureDailyReminderRun(db, businessId, getTodayIST(), { baseUrl: `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host") ?? "localhost"}` });
  }
  const summary = getDashboardSummary(db, businessId);
  const currentYm = getTodayIST().slice(0, 7);
  const monthStats = getMonthSalesAndPurchases(db, businessId, currentYm);
  const receivables = getOutstandingAgingPaged(db, businessId, "receivable", getTodayIST(), {
    page: 1,
    pageSize: 5,
  });
  const topOverdue = receivables.rows.filter((r) => r.overdueDays > 0);
  const recentUploads = getRecentUploadsForDashboard(db, businessId, 5);
  const hasDemo = Boolean(
    db
      .select({ id: parties.id })
      .from(parties)
      .where(and(eq(parties.businessId, businessId), eq(parties.isDemo, 1)))
      .get()
  );

  const cashBankSplit = splitDrCr(summary.cashAndBankPaise);

  const liveTiles = [
    {
      label: en.home.tiles.toCollect,
      value: formatINR(summary.moneyToCollectPaise, { side: "dr" }),
      href: "/parties?type=customer",
    },
    {
      label: en.home.tiles.toPay,
      value: formatINR(summary.moneyToPayPaise, { side: "cr" }),
      href: "/parties?type=supplier",
    },
    {
      label: en.home.tiles.cashAndBank,
      value: formatINR(cashBankSplit.amountPaise, { side: cashBankSplit.side }),
      href: "/vouchers",
    },
    {
      label: en.home.tiles.stockValue,
      value: formatINR(summary.stockValuePaise),
      href: "/items",
    },
    {
      label: en.home.tiles.monthSales,
      value: formatINR(monthStats.monthSalesPaise),
      href: "/sales",
    },
    {
      label: en.home.tiles.monthPurchases,
      value: formatINR(monthStats.monthPurchasesPaise),
      href: "/purchases",
    },
    {
      label: en.home.tiles.overdueCustomers,
      value: String(monthStats.overdueCustomerCount),
      href: "/parties?type=customer",
      badge: monthStats.overdueCustomerCount > 0 ? ("danger" as const) : undefined,
    },
    {
      label: en.home.tiles.lowStock,
      value: String(summary.lowStockCount),
      href: "/items?lowStockOnly=true",
      badge: summary.lowStockCount > 0 ? ("warning" as const) : undefined,
    },
  ].filter(
    (t) =>
      getFeatureSwitches(db, businessId).stock ||
      (t.label !== en.home.tiles.stockValue && t.label !== en.home.tiles.lowStock)
  );

  return (
    <div className="space-y-6">
      {/* Header & Quick Actions */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{en.home.title}</h1>
          <p className="mt-1 text-sm text-[var(--color-muted-foreground)] max-w-2xl">
            {en.home.description}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link href="/vouchers/new?type=sales">
            <Button size="sm">
              <PlusCircle className="h-3.5 w-3.5" />
              <span>{en.quickActions.newInvoice}</span>
            </Button>
          </Link>
          <Link href="/uploads">
            <Button variant="outline" size="sm">
              <FileUp className="h-3.5 w-3.5" />
              <span>{en.quickActions.upload}</span>
            </Button>
          </Link>
          <Link href="/vouchers/new?type=receipt">
            <Button variant="outline" size="sm">
              <Receipt className="h-3.5 w-3.5" />
              <span>{en.quickActions.addReceipt}</span>
            </Button>
          </Link>
          <Link href="/vouchers/new?type=payment">
            <Button variant="outline" size="sm">
              <Wallet className="h-3.5 w-3.5" />
              <span>{en.quickActions.addExpense}</span>
            </Button>
          </Link>
        </div>
      </div>

      {/* Dashboard Tiles */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {liveTiles.map((tile) => (
          <Link key={tile.label} href={tile.href} className="block">
            <Card className="hover:border-[var(--color-primary)] transition-colors">
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle>{tile.label}</CardTitle>
                  {tile.badge === "danger" && (
                    <Badge variant="danger">{en.home.tiles.overdueCustomers}</Badge>
                  )}
                  {tile.badge === "warning" && (
                    <Badge variant="warning">{en.items.lowStockBadge}</Badge>
                  )}
                </div>
              </CardHeader>
              <CardContent>
                <div className="text-lg font-semibold tabular-nums-money text-left">
                  {tile.value}
                </div>
              </CardContent>
            </Card>
          </Link>
        ))}
      </div>

      {/* Top Overdue Customers & Recent Uploads */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle className="text-[var(--color-foreground)] font-semibold">
              Top Overdue Customers
            </CardTitle>
            <Link href="/reports/outstanding-receivable" className="text-xs text-[var(--color-primary)] hover:underline">
              View aging
            </Link>
          </CardHeader>
          <CardContent>
            {topOverdue.length === 0 ? (
              <p className="text-xs text-[var(--color-muted-foreground)]">No overdue customer bills.</p>
            ) : (
              <ul className="space-y-2 text-xs">
                {topOverdue.map((b) => (
                  <li key={b.id} className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] pb-1.5 last:border-0">
                    <div className="min-w-0">
                      <Link href={`/parties/${b.partyId}`} className="font-medium hover:text-[var(--color-primary)] truncate block">
                        {b.partyName}
                      </Link>
                      <span className="text-[var(--color-subtle-foreground)] font-mono">{b.refNumber}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Badge variant="danger">{b.overdueDays}d</Badge>
                      <span className="tabular-nums font-medium">{formatINR(b.pendingAmountPaise)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle className="text-[var(--color-foreground)] font-semibold">
              Recent Uploads
            </CardTitle>
            <Link href="/uploads" className="text-xs text-[var(--color-primary)] hover:underline">
              Upload more
            </Link>
          </CardHeader>
          <CardContent>
            {recentUploads.length === 0 ? (
              <p className="text-xs text-[var(--color-muted-foreground)]">No files uploaded yet.</p>
            ) : (
              <ul className="space-y-2 text-xs">
                {recentUploads.map((u) => (
                  <li key={u.id} className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] pb-1.5 last:border-0">
                    <div className="min-w-0">
                      <Link
                        href={u.confirmedType === "bill" ? `/uploads/bills/${u.id}` : `/uploads/${u.id}`}
                        className="font-medium hover:text-[var(--color-primary)] truncate block"
                      >
                        {u.fileName}
                      </Link>
                      <span className="text-[var(--color-subtle-foreground)]">
                        {formatDateDDMMYYYY(u.createdAt.slice(0, 10))}
                      </span>
                    </div>
                    <Badge variant={u.status === "posted" ? "success" : u.status === "failed_retry" ? "danger" : "warning"}>
                      {u.status.replace(/_/g, " ")}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Sample Data Controls */}
      <Card>
        <CardContent className="p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="text-xs text-[var(--color-muted-foreground)]">
            Need sample transactions to explore reports, registers, and stock valuation?
          </div>
          <DemoControls hasDemo={hasDemo} />
        </CardContent>
      </Card>
    </div>
  );
}

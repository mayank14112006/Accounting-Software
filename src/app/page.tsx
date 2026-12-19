import Link from "next/link";
import { eq, and } from "drizzle-orm";
import {
  CheckCircle2,
  Clock,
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
import { getMonthSalesAndPurchases } from "@/lib/services/vouchers.ts";
import { formatINR, splitDrCr } from "@/lib/accounting/money.ts";
import { DemoControls } from "@/components/dashboard/demo-controls";
import { en } from "@/lib/i18n/en";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const summary = getDashboardSummary(db, businessId);
  const currentYm = new Date().toISOString().slice(0, 7);
  const monthStats = getMonthSalesAndPurchases(db, businessId, currentYm);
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
  ];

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

      {/* Module Status & Demo Controls */}
      <Card>
        <CardHeader>
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <CardTitle className="text-[var(--color-foreground)] font-semibold">
              {en.home.phaseStatusTitle}
            </CardTitle>
            <DemoControls hasDemo={hasDemo} />
          </div>
        </CardHeader>
        <CardContent>
          <ul className="space-y-2">
            {en.home.phaseStatusItems.map((item) => (
              <li
                key={item.label}
                className="flex items-center gap-2.5 text-sm text-[var(--color-muted-foreground)]"
              >
                {item.active ? (
                  <CheckCircle2 className="h-4 w-4 text-[var(--color-success)] shrink-0" />
                ) : (
                  <Clock className="h-4 w-4 text-[var(--color-subtle-foreground)] shrink-0" />
                )}
                <span>{item.label}</span>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}

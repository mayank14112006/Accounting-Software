import Link from "next/link";
import {
  CheckCircle2,
  Clock,
  FileUp,
  Package,
  PlusCircle,
  Receipt,
  Users,
  Wallet,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getDashboardSummary } from "@/lib/services/dashboard.ts";
import { formatINR, splitDrCr } from "@/lib/accounting/money.ts";
import { en } from "@/lib/i18n/en";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const summary = getDashboardSummary(db, businessId);
  const cashBankSplit = splitDrCr(summary.cashAndBankPaise);

  const liveTiles = [
    {
      label: en.home.tiles.toCollect,
      value: formatINR(summary.moneyToCollectPaise, { side: "dr" }),
      href: "/parties?type=customer",
      tone: "neutral" as const,
      enabled: true,
    },
    {
      label: en.home.tiles.toPay,
      value: formatINR(summary.moneyToPayPaise, { side: "cr" }),
      href: "/parties?type=supplier",
      tone: "neutral" as const,
      enabled: true,
    },
    {
      label: en.home.tiles.cashAndBank,
      value: formatINR(cashBankSplit.amountPaise, { side: cashBankSplit.side }),
      href: "/",
      tone: "neutral" as const,
      enabled: true,
    },
    {
      label: en.home.tiles.stockValue,
      value: formatINR(summary.stockValuePaise),
      href: "/items",
      tone: "neutral" as const,
      enabled: true,
    },
    {
      label: en.home.tiles.monthSales,
      value: en.home.emptyValue,
      href: "#",
      tone: "neutral" as const,
      enabled: false,
    },
    {
      label: en.home.tiles.monthPurchases,
      value: en.home.emptyValue,
      href: "#",
      tone: "neutral" as const,
      enabled: false,
    },
    {
      label: en.home.tiles.totalParties,
      value: String(summary.totalParties),
      href: "/parties",
      tone: "primary" as const,
      enabled: true,
    },
    {
      label: en.home.tiles.lowStock,
      value: String(summary.lowStockCount),
      href: "/items?lowStockOnly=true",
      tone: summary.lowStockCount > 0 ? ("warning" as const) : ("success" as const),
      enabled: true,
    },
  ];

  return (
    <div className="space-y-6">
      {/* Header & Quick Actions */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{en.home.title}</h1>
          <p className="mt-1 text-sm text-[var(--color-muted-foreground)] max-w-2xl">
            {en.home.description}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link href="/parties">
            <Button size="sm">
              <Users className="h-3.5 w-3.5" />
              <span>{en.quickActions.addParty}</span>
            </Button>
          </Link>
          <Link href="/items">
            <Button variant="outline" size="sm">
              <Package className="h-3.5 w-3.5" />
              <span>{en.quickActions.addItem}</span>
            </Button>
          </Link>
          <Button variant="outline" size="sm" disabled title={en.quickActions.comingInPhase}>
            <PlusCircle className="h-3.5 w-3.5" />
            <span>{en.quickActions.newInvoice}</span>
          </Button>
          <Button variant="outline" size="sm" disabled title={en.quickActions.comingInPhase}>
            <FileUp className="h-3.5 w-3.5" />
            <span>{en.quickActions.upload}</span>
          </Button>
          <Button variant="outline" size="sm" disabled title={en.quickActions.comingInPhase}>
            <Receipt className="h-3.5 w-3.5" />
            <span>{en.quickActions.addReceipt}</span>
          </Button>
          <Button variant="outline" size="sm" disabled title={en.quickActions.comingInPhase}>
            <Wallet className="h-3.5 w-3.5" />
            <span>{en.quickActions.addExpense}</span>
          </Button>
        </div>
      </div>

      {/* Dashboard Tiles */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {liveTiles.map((tile) => {
          const content = (
            <Card className={tile.enabled ? "hover:border-[var(--color-primary)] transition-colors" : "opacity-75"}>
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle>{tile.label}</CardTitle>
                  {!tile.enabled && <Badge variant="neutral">{en.home.comingSoonLabel}</Badge>}
                  {tile.enabled && tile.label === en.home.tiles.lowStock && summary.lowStockCount > 0 && (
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
          );
          return tile.enabled ? (
            <Link key={tile.label} href={tile.href} className="block">
              {content}
            </Link>
          ) : (
            <div key={tile.label}>{content}</div>
          );
        })}
      </div>

      {/* Module Status */}
      <Card>
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">
            {en.home.phaseStatusTitle}
          </CardTitle>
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

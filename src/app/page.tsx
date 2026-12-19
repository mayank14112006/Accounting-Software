import { CheckCircle2, FileUp, PlusCircle, Receipt, Wallet } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { en } from "@/lib/i18n/en";

export default function HomePage() {
  const tiles = [
    { label: en.home.tiles.toCollect, value: en.home.emptyValueDr, tone: "neutral" as const },
    { label: en.home.tiles.toPay, value: en.home.emptyValueCr, tone: "neutral" as const },
    { label: en.home.tiles.cashAndBank, value: en.home.emptyValueDr, tone: "neutral" as const },
    { label: en.home.tiles.stockValue, value: en.home.emptyValue, tone: "neutral" as const },
    { label: en.home.tiles.monthSales, value: en.home.emptyValue, tone: "neutral" as const },
    { label: en.home.tiles.monthPurchases, value: en.home.emptyValue, tone: "neutral" as const },
    { label: en.home.tiles.overdueCustomers, value: en.home.emptyCount, tone: "warning" as const },
    { label: en.home.tiles.lowStock, value: en.home.emptyCount, tone: "warning" as const },
  ];

  const checklist = [
    en.home.setupItems.dbSchema,
    en.home.setupItems.coaSeed,
    en.home.setupItems.designSystem,
    en.home.setupItems.i18n,
    en.home.setupItems.docs,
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
          <Button size="sm" disabled title={en.quickActions.comingInPhase}>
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

      {/* Dashboard Shell Tiles */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {tiles.map((tile) => (
          <Card key={tile.label}>
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardTitle>{tile.label}</CardTitle>
                <Badge variant={tile.tone}>{en.home.comingSoonLabel}</Badge>
              </div>
            </CardHeader>
            <CardContent>
              <div className="text-lg font-semibold tabular-nums-money text-left">
                {tile.value}
              </div>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Setup Checklist */}
      <Card>
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">
            {en.home.setupChecklistTitle}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <ul className="space-y-2">
            {checklist.map((item) => (
              <li
                key={item}
                className="flex items-center gap-2.5 text-sm text-[var(--color-muted-foreground)]"
              >
                <CheckCircle2 className="h-4 w-4 text-[var(--color-success)] shrink-0" />
                <span>{item}</span>
              </li>
            ))}
          </ul>
          <Separator />
          <p className="text-xs text-[var(--color-subtle-foreground)]">
            {en.home.nextPhaseNote}
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

import { SwitchedOff } from "@/components/ui/switched-off";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { pageActor } from "@/lib/request-context.ts";
import { can, permissionForTradeSide } from "@/lib/permissions.ts";
import { ArrowLeft } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { formatINR, formatQty } from "@/lib/accounting/money.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getPendingOrders } from "@/lib/services/trade-docs.ts";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { PrintReportButton } from "@/components/reports/print-report-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

export default async function PendingOrdersPage({ searchParams }: { searchParams: Promise<{ side?: string; by?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).orders) return <SwitchedOff feature="orders" />;
  // Stage 8: each side of the report needs its own access.
  const actor = pageActor();
  const maySales = can(actor, permissionForTradeSide("sales"));
  const mayPurchase = can(actor, permissionForTradeSide("purchase"));
  const side = sp.side === "purchase" ? "purchase" : sp.side === "sales" || maySales ? "sales" : "purchase";
  if (side === "purchase" ? !mayPurchase : !maySales) redirect("/no-access");
  const by = sp.by === "item" ? "item" : "party";
  const data = getPendingOrders(db, businessId, side, by);

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Link href="/reports" className="no-print inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Reports</span>
          </Link>
          <h1 className="text-xl font-semibold tracking-tight">Pending orders</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">
            {side === "sales" ? "Sales orders not yet delivered or billed" : "Purchase orders not yet received or billed"}, by {by}.
          </p>
        </div>
        <div className="no-print">
          <PrintReportButton />
        </div>
      </div>

      <div className="no-print flex flex-wrap gap-1.5">
        {(
          [
            ["sales", "party", "To deliver, by customer"],
            ["sales", "item", "To deliver, by item"],
            ["purchase", "party", "To receive, by supplier"],
            ["purchase", "item", "To receive, by item"],
          ] as const
        ).filter(([s]) => (s === "purchase" ? mayPurchase : maySales)).map(([s, b, label]) => (
          <Link key={label} href={`/reports/pending-orders?side=${s}&by=${b}`}>
            <Button size="sm" variant={s === side && b === by ? "default" : "outline"}>{label}</Button>
          </Link>
        ))}
      </div>

      <Card className="overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{by === "party" ? (side === "sales" ? "Customer" : "Supplier") : "Item"}</TableHead>
              <TableHead className="text-right">Orders</TableHead>
              <TableHead className="text-right">Ordered qty</TableHead>
              <TableHead className="text-right">Pending qty</TableHead>
              <TableHead className="text-right">Pending value (₹)</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center py-8 text-[var(--color-muted-foreground)]">
                  Nothing is pending.
                </TableCell>
              </TableRow>
            ) : (
              <>
                {data.rows.map((r) => (
                  <TableRow key={r.key}>
                    <TableCell className="font-medium">{r.name}</TableCell>
                    <TableCell className="tabular-nums-money">{r.docCount}</TableCell>
                    <TableCell className="tabular-nums-money">{formatQty(r.orderedQtyMilli)}</TableCell>
                    <TableCell className="tabular-nums-money font-medium">{formatQty(r.pendingQtyMilli)}</TableCell>
                    <TableCell className="tabular-nums-money">{formatINR(r.pendingValuePaise, { showSymbol: false })}</TableCell>
                  </TableRow>
                ))}
                <TableRow>
                  <TableCell className="font-semibold" colSpan={4}>Total pending value (before tax)</TableCell>
                  <TableCell className="tabular-nums-money font-semibold">{formatINR(data.totalPendingValuePaise, { showSymbol: false })}</TableCell>
                </TableRow>
              </>
            )}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}

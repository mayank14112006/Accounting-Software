import { SwitchedOff } from "@/components/ui/switched-off";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { pageActor } from "@/lib/request-context.ts";
import { can, permissionForTradeSide } from "@/lib/permissions.ts";
import { Plus } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { formatDateDDMMYYYY, formatINR, formatQty } from "@/lib/accounting/money.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { TRADE_DOC_META, TRADE_DOC_TYPES, listTradeDocsPaged, type TradeDocType } from "@/lib/services/trade-docs.ts";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

const STATUS_LABEL = { open: "Open", partial: "Part done", closed: "Done", cancelled: "Cancelled" } as const;

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<{ type?: string; page?: string; search?: string; status?: string }>;
}) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).orders) return <SwitchedOff feature="orders" />;
  // Stage 8: only the kinds of document this person has access to.
  const actor = pageActor();
  const myTypes = TRADE_DOC_TYPES.filter((t) => can(actor, permissionForTradeSide(TRADE_DOC_META[t].side)));
  const asked: TradeDocType | null = (TRADE_DOC_TYPES as readonly string[]).includes(sp.type ?? "") ? (sp.type as TradeDocType) : null;
  if (asked ? !myTypes.includes(asked) : myTypes.length === 0) redirect("/no-access");
  const docType: TradeDocType = asked ?? (myTypes.includes("sales_order") ? "sales_order" : myTypes[0]!);
  const meta = TRADE_DOC_META[docType];
  const status = sp.status === "pending" ? "pending" : "all";
  const search = sp.search?.trim() ?? "";
  const paged = listTradeDocsPaged(db, businessId, {
    docType,
    page: Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1),
    pageSize: 50,
    search,
    status,
  });
  const query: Record<string, string> = { type: docType };
  if (search) query.search = search;
  if (status === "pending") query.status = "pending";

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Quotations &amp; Orders</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">
            Quotations, orders, challans and goods receipts. They do not change your accounts or stock until they are billed.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/reports/pending-orders">
            <Button variant="outline" size="sm">Pending orders</Button>
          </Link>
          <Link href={`/orders/new?type=${docType}`}>
            <Button size="sm">
              <Plus className="h-3.5 w-3.5" />
              <span>New {meta.label}</span>
            </Button>
          </Link>
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {myTypes.map((t) => (
          <Link key={t} href={`/orders?type=${t}`}>
            <Button size="sm" variant={t === docType ? "default" : "outline"}>
              {TRADE_DOC_META[t].plural}
            </Button>
          </Link>
        ))}
      </div>

      <form method="GET" className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="type" value={docType} />
        <div className="space-y-1">
          <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="ord-search">Search</label>
          <Input id="ord-search" name="search" defaultValue={search} placeholder="Number or party" className="w-56" />
        </div>
        <label className="inline-flex items-center gap-1.5 text-xs pb-2">
          <input type="checkbox" name="status" value="pending" defaultChecked={status === "pending"} />
          <span>Only those still open</span>
        </label>
        <Button type="submit" variant="outline" size="sm">Apply</Button>
      </form>

      <Card className="overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Number</TableHead>
              <TableHead>Party</TableHead>
              <TableHead>Made from</TableHead>
              <TableHead className="text-right">Pending qty</TableHead>
              <TableHead className="text-right">Amount (₹)</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {paged.rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center py-8 text-[var(--color-muted-foreground)]">
                  No {meta.plural.toLowerCase()} {search || status === "pending" ? "match this search" : "yet"}.
                </TableCell>
              </TableRow>
            ) : (
              paged.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>{formatDateDDMMYYYY(r.docDate)}</TableCell>
                  <TableCell className="font-mono text-xs">
                    <Link href={`/orders/${r.id}`} className="text-[var(--color-primary)] hover:underline">{r.docNumber}</Link>
                  </TableCell>
                  <TableCell>{r.partyName}</TableCell>
                  <TableCell className="font-mono text-xs">{r.sourceDocNumber ?? "—"}</TableCell>
                  <TableCell className="tabular-nums-money">{r.pendingQtyMilli > 0 ? formatQty(r.pendingQtyMilli) : "—"}</TableCell>
                  <TableCell className="tabular-nums-money font-medium">{formatINR(r.grandTotalPaise, { showSymbol: false })}</TableCell>
                  <TableCell>
                    <Badge variant={r.status === "closed" ? "success" : r.status === "cancelled" ? "neutral" : "warning"}>
                      {STATUS_LABEL[r.status]}
                    </Badge>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        <PaginationBar page={paged.page} pageSize={paged.pageSize} totalCount={paged.totalCount} totalPages={paged.totalPages} basePath="/orders" query={query} />
      </Card>
    </div>
  );
}

import { SwitchedOff } from "@/components/ui/switched-off";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { formatDateDDMMYYYY, formatINR, formatQty, formatRate } from "@/lib/accounting/money.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getNearExpiry, getReorderSuggestions, getSlowMoving, getStockGrouped, listSerials } from "@/lib/services/stock-depth.ts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { PrintReportButton } from "@/components/reports/print-report-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const dynamic = "force-dynamic";

const VIEWS = [
  { key: "batch", label: "Stock by batch", needs: "batches" },
  { key: "expiry", label: "Near expiry", needs: "batches" },
  { key: "godown", label: "Stock by godown", needs: "godowns" },
  { key: "reorder", label: "Reorder list", needs: null },
  { key: "slow", label: "Slow moving", needs: null },
  { key: "serials", label: "Serial numbers", needs: null },
] as const;
const PAGE_SIZE = 50;

export default async function StockDepthPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; days?: string; page?: string; search?: string }>;
}) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const features = getFeatureSwitches(db, businessId);
  if (!features.stock) return <SwitchedOff feature="stock" />;
  const views = VIEWS.filter((v) => !v.needs || features[v.needs]);
  const view = views.find((v) => v.key === sp.view) ?? views.find((v) => v.key === "reorder")!;
  const today = getTodayIST();
  const days = Math.min(3650, Math.max(1, Number.parseInt(sp.days ?? (view.key === "expiry" ? "60" : "90"), 10) || 90));
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const search = sp.search?.trim() ?? "";
  const pageOf = <T,>(rows: T[]) => ({
    rows: rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    totalCount: rows.length,
    totalPages: Math.max(1, Math.ceil(rows.length / PAGE_SIZE)),
  });
  const query: Record<string, string> = { view: view.key };
  if (sp.days) query.days = String(days);
  if (search) query.search = search;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <Link href="/reports" className="no-print inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Reports</span>
          </Link>
          <h1 className="text-xl font-semibold tracking-tight">Stock in detail</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">{view.label}, as on {formatDateDDMMYYYY(today)}.</p>
        </div>
        <div className="no-print flex flex-wrap gap-2">
          <Link href="/items/stock-count"><Button variant="outline" size="sm">Count stock</Button></Link>
          {features.godowns && <Link href="/items/transfers"><Button variant="outline" size="sm">Godown transfers</Button></Link>}
          <PrintReportButton />
        </div>
      </div>

      <div className="no-print flex flex-wrap gap-1.5">
        {views.map((v) => (
          <Link key={v.key} href={`/reports/stock-depth?view=${v.key}`}>
            <Button size="sm" variant={v.key === view.key ? "default" : "outline"}>{v.label}</Button>
          </Link>
        ))}
      </div>

      {(view.key === "expiry" || view.key === "slow" || view.key === "serials") && (
        <form method="GET" className="no-print flex flex-wrap items-end gap-2">
          <input type="hidden" name="view" value={view.key} />
          {view.key === "serials" ? (
            <div className="space-y-1">
              <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="sd-search">Search</label>
              <Input id="sd-search" name="search" defaultValue={search} placeholder="Serial number, item or customer" className="w-64" />
            </div>
          ) : (
            <div className="space-y-1">
              <label className="text-xs text-[var(--color-muted-foreground)]" htmlFor="sd-days">
                {view.key === "expiry" ? "Expiring within (days)" : "Not sold for (days)"}
              </label>
              <Input id="sd-days" name="days" inputMode="numeric" defaultValue={String(days)} className="w-32" />
            </div>
          )}
          <Button type="submit" variant="outline" size="sm">Apply</Button>
        </form>
      )}

      {(view.key === "batch" || view.key === "godown") && (() => {
        const data = getStockGrouped(db, businessId, view.key);
        const p = pageOf(data.rows);
        return (
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Item</TableHead>
                  <TableHead>{view.key === "batch" ? "Batch" : "Godown"}</TableHead>
                  {view.key === "batch" && <TableHead>Mfg. date</TableHead>}
                  {view.key === "batch" && <TableHead>Expiry</TableHead>}
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead className="text-right">Value (₹)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {p.rows.length === 0 ? (
                  <TableRow><TableCell colSpan={6} className="text-center py-8 text-[var(--color-muted-foreground)]">No stock to show.</TableCell></TableRow>
                ) : (
                  p.rows.map((r) => (
                    <TableRow key={r.key}>
                      <TableCell className="font-medium">{r.itemName}</TableCell>
                      <TableCell>{r.label}</TableCell>
                      {view.key === "batch" && <TableCell>{r.mfgDate ? formatDateDDMMYYYY(r.mfgDate) : "—"}</TableCell>}
                      {view.key === "batch" && (
                        <TableCell>
                          {r.expiryDate ? formatDateDDMMYYYY(r.expiryDate) : "—"}
                          {r.expiryDate && r.expiryDate < today && <Badge variant="danger" className="ml-2">Expired</Badge>}
                        </TableCell>
                      )}
                      <TableCell className="tabular-nums-money">{formatQty(r.qtyMilli)} {r.unitCode}</TableCell>
                      <TableCell className="tabular-nums-money">{formatINR(r.valuePaise, { showSymbol: false })}</TableCell>
                    </TableRow>
                  ))
                )}
                <TableRow>
                  <TableCell className="font-semibold" colSpan={view.key === "batch" ? 5 : 3}>Total stock value (equals the Stock Summary)</TableCell>
                  <TableCell className="tabular-nums-money font-semibold">{formatINR(data.totalValuePaise, { showSymbol: false })}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
            <PaginationBar page={page} pageSize={PAGE_SIZE} totalCount={p.totalCount} totalPages={p.totalPages} basePath="/reports/stock-depth" query={query} />
          </Card>
        );
      })()}

      {view.key === "expiry" && (() => {
        const p = pageOf(getNearExpiry(db, businessId, today, days));
        return (
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Item</TableHead>
                  <TableHead>Batch</TableHead>
                  <TableHead>Expiry</TableHead>
                  <TableHead className="text-right">Days left</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead className="text-right">Value (₹)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {p.rows.length === 0 ? (
                  <TableRow><TableCell colSpan={6} className="text-center py-8 text-[var(--color-muted-foreground)]">Nothing expires within {days} days.</TableCell></TableRow>
                ) : (
                  p.rows.map((r) => (
                    <TableRow key={r.key}>
                      <TableCell className="font-medium">{r.itemName}</TableCell>
                      <TableCell>{r.label}</TableCell>
                      <TableCell>{formatDateDDMMYYYY(r.expiryDate!)}</TableCell>
                      <TableCell className="tabular-nums-money">
                        {r.daysLeft < 0 ? <Badge variant="danger">Expired {-r.daysLeft} days ago</Badge> : r.daysLeft}
                      </TableCell>
                      <TableCell className="tabular-nums-money">{formatQty(r.qtyMilli)} {r.unitCode}</TableCell>
                      <TableCell className="tabular-nums-money">{formatINR(r.valuePaise, { showSymbol: false })}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            <PaginationBar page={page} pageSize={PAGE_SIZE} totalCount={p.totalCount} totalPages={p.totalPages} basePath="/reports/stock-depth" query={query} />
          </Card>
        );
      })()}

      {view.key === "reorder" && (() => {
        const all = getReorderSuggestions(db, businessId);
        const p = pageOf(all);
        const suppliers = [...new Map(all.filter((r) => r.lastSupplierId).map((r) => [r.lastSupplierId!, r.lastSupplierName!])).entries()];
        return (
          <>
            <p className="text-xs text-[var(--color-muted-foreground)]">
              Items at or below their reorder level, after counting what is already on purchase order and what is promised on sales orders. The suggested quantity brings stock up to twice the reorder level. Set an item&apos;s reorder level on the item form.
            </p>
            {features.orders && suppliers.length > 0 && (
              <div className="no-print flex flex-wrap items-center gap-2 text-xs">
                <span className="text-[var(--color-muted-foreground)]">Make a purchase order for:</span>
                {suppliers.map(([id, name]) => (
                  <Link key={id} href={`/orders/new?type=purchase_order&reorderFor=${id}`}>
                    <Button size="sm" variant="outline">{name}</Button>
                  </Link>
                ))}
              </div>
            )}
            <Card className="overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Item</TableHead>
                    <TableHead className="text-right">In stock</TableHead>
                    <TableHead className="text-right">On purchase order</TableHead>
                    <TableHead className="text-right">On sales order</TableHead>
                    <TableHead className="text-right">Reorder level</TableHead>
                    <TableHead className="text-right">Suggested to buy</TableHead>
                    <TableHead>Last bought from</TableHead>
                    <TableHead className="text-right">Last rate</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {p.rows.length === 0 ? (
                    <TableRow><TableCell colSpan={8} className="text-center py-8 text-[var(--color-muted-foreground)]">Nothing needs reordering.</TableCell></TableRow>
                  ) : (
                    p.rows.map((r) => (
                      <TableRow key={r.itemId}>
                        <TableCell className="font-medium">{r.itemName}</TableCell>
                        <TableCell className="tabular-nums-money">{formatQty(r.onHandMilli)} {r.unitCode}</TableCell>
                        <TableCell className="tabular-nums-money">{formatQty(r.onPurchaseOrderMilli)}</TableCell>
                        <TableCell className="tabular-nums-money">{formatQty(r.onSalesOrderMilli)}</TableCell>
                        <TableCell className="tabular-nums-money">{formatQty(r.reorderLevelMilli)}</TableCell>
                        <TableCell className="tabular-nums-money font-medium">{formatQty(r.suggestedQtyMilli)}</TableCell>
                        <TableCell>{r.lastSupplierName ?? "—"}</TableCell>
                        <TableCell className="tabular-nums-money">{formatRate(r.lastPurchaseRateTenK)}</TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
              <PaginationBar page={page} pageSize={PAGE_SIZE} totalCount={p.totalCount} totalPages={p.totalPages} basePath="/reports/stock-depth" query={query} />
            </Card>
          </>
        );
      })()}

      {view.key === "slow" && (() => {
        const p = pageOf(getSlowMoving(db, businessId, today, days));
        return (
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Item</TableHead>
                  <TableHead>Last sold</TableHead>
                  <TableHead className="text-right">Days since</TableHead>
                  <TableHead className="text-right">Qty in stock</TableHead>
                  <TableHead className="text-right">Value (₹)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {p.rows.length === 0 ? (
                  <TableRow><TableCell colSpan={5} className="text-center py-8 text-[var(--color-muted-foreground)]">Every item in stock was sold in the last {days} days.</TableCell></TableRow>
                ) : (
                  p.rows.map((r) => (
                    <TableRow key={r.itemId}>
                      <TableCell className="font-medium"><Link href={`/items/${r.itemId}`} className="hover:text-[var(--color-primary)]">{r.itemName}</Link></TableCell>
                      <TableCell>{r.lastSaleDate ? formatDateDDMMYYYY(r.lastSaleDate) : "Never sold"}</TableCell>
                      <TableCell className="tabular-nums-money">{r.daysSinceSale ?? "—"}</TableCell>
                      <TableCell className="tabular-nums-money">{formatQty(r.qtyMilli)} {r.unitCode}</TableCell>
                      <TableCell className="tabular-nums-money">{formatINR(r.valuePaise, { showSymbol: false })}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            <PaginationBar page={page} pageSize={PAGE_SIZE} totalCount={p.totalCount} totalPages={p.totalPages} basePath="/reports/stock-depth" query={query} />
          </Card>
        );
      })()}

      {view.key === "serials" && (() => {
        const p = listSerials(db, businessId, { search, page, pageSize: PAGE_SIZE });
        return (
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Serial No.</TableHead>
                  <TableHead>Item</TableHead>
                  <TableHead>Where it is</TableHead>
                  <TableHead>Bought on</TableHead>
                  <TableHead>Sold on</TableHead>
                  <TableHead>Sold to</TableHead>
                  <TableHead>Warranty till</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {p.rows.length === 0 ? (
                  <TableRow><TableCell colSpan={7} className="text-center py-8 text-[var(--color-muted-foreground)]">
                    {search ? "No serial number matches this search." : "No serial numbers yet. Show the Serial No. column on your bills under Settings > Customise to record them."}
                  </TableCell></TableRow>
                ) : (
                  p.rows.map((r) => (
                    <TableRow key={`${r.itemId}-${r.serialNo}`}>
                      <TableCell className="font-mono text-xs">{r.serialNo}</TableCell>
                      <TableCell>{r.itemName}</TableCell>
                      <TableCell><Badge variant={r.status === "in_stock" ? "success" : "neutral"}>{r.status === "in_stock" ? "In stock" : "Sold"}</Badge></TableCell>
                      <TableCell>{r.inVoucherId ? <Link href={`/vouchers/${r.inVoucherId}`} className="hover:text-[var(--color-primary)]">{formatDateDDMMYYYY(r.inDate!)}</Link> : "—"}</TableCell>
                      <TableCell>{r.outVoucherId ? <Link href={`/vouchers/${r.outVoucherId}`} className="hover:text-[var(--color-primary)]">{formatDateDDMMYYYY(r.outDate!)}</Link> : "—"}</TableCell>
                      <TableCell>{r.partyName ?? "—"}</TableCell>
                      <TableCell>
                        {r.warrantyUntil ? formatDateDDMMYYYY(r.warrantyUntil) : "—"}
                        {r.warrantyUntil && r.warrantyUntil < today && <Badge variant="neutral" className="ml-2">Over</Badge>}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            <PaginationBar page={p.page} pageSize={p.pageSize} totalCount={p.totalCount} totalPages={p.totalPages} basePath="/reports/stock-depth" query={query} />
          </Card>
        );
      })()}
    </div>
  );
}

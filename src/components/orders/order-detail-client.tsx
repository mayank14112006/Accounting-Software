"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Ban, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatBps, formatDateDDMMYYYY, formatINR, formatQty, formatRate } from "@/lib/accounting/money";
import type { TradeDocDTO } from "@/lib/services/trade-docs";

const LABELS: Record<TradeDocDTO["docType"], { label: string; next: { type: string; label: string } | null; bill: string }> = {
  quotation: { label: "Quotation", next: { type: "sales_order", label: "Make sales order" }, bill: "Make invoice" },
  sales_order: { label: "Sales Order", next: { type: "delivery_challan", label: "Make delivery challan" }, bill: "Make invoice" },
  delivery_challan: { label: "Delivery Challan", next: null, bill: "Make invoice" },
  purchase_order: { label: "Purchase Order", next: { type: "goods_receipt", label: "Make goods receipt" }, bill: "Enter supplier's bill" },
  goods_receipt: { label: "Goods Receipt", next: null, bill: "Enter supplier's bill" },
};
const STATUS_LABEL = { open: "Open", partial: "Part done", closed: "Done", cancelled: "Cancelled" } as const;

export function OrderDetailClient({ initialDoc, businessName }: { initialDoc: TradeDocDTO; businessName: string }) {
  const router = useRouter();
  const [doc, setDoc] = React.useState(initialDoc);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = React.useState(false);
  const meta = LABELS[doc.docType];
  const isSales = doc.docType === "quotation" || doc.docType === "sales_order" || doc.docType === "delivery_challan";
  const hasPending = doc.lines.some((l) => l.pendingQtyMilli > 0);
  const canAct = doc.status !== "cancelled" && doc.status !== "closed" && hasPending;

  const post = async (key: string, body: Record<string, unknown>) => {
    setBusy(key);
    setError(null);
    try {
      const res = await fetch("/api/trade-docs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "That could not be done. Please try again.");
        return;
      }
      setDoc(data.doc);
      router.refresh();
    } catch {
      setError("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1">
          <Link href={`/orders?type=${doc.docType}`} className="no-print inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Quotations &amp; Orders</span>
          </Link>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight font-mono">{doc.docNumber}</h1>
            <Badge variant="neutral">{meta.label}</Badge>
            <Badge variant={doc.status === "closed" ? "success" : doc.status === "cancelled" ? "neutral" : "warning"}>{STATUS_LABEL[doc.status]}</Badge>
          </div>
          <div className="text-xs text-[var(--color-subtle-foreground)] flex flex-wrap gap-3">
            <span className="hidden print:inline font-semibold text-black">{businessName}</span>
            <span>Date: {formatDateDDMMYYYY(doc.docDate)}</span>
            {doc.validUntil && <span>Valid until: {formatDateDDMMYYYY(doc.validUntil)}</span>}
            <Link href={`/parties/${doc.partyId}`} className="text-[var(--color-primary)] hover:underline">{doc.partyName}</Link>
            {doc.sourceDocId && (
              <span>
                Made from{" "}
                <Link href={`/orders/${doc.sourceDocId}`} className="font-mono text-[var(--color-primary)] hover:underline">{doc.sourceDocNumber}</Link>
              </span>
            )}
          </div>
        </div>

        <div className="no-print flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => window.print()}>
            <Printer className="h-3.5 w-3.5" />
            <span>Print</span>
          </Button>
          {canAct && meta.next && (
            <Link href={`/orders/new?type=${meta.next.type}&from=${doc.id}`}>
              <Button variant="outline" size="sm">{meta.next.label}</Button>
            </Link>
          )}
          {canAct && (
            <Link href={`/vouchers/new?type=${isSales ? "sales" : "purchase"}&fromDoc=${doc.id}`}>
              <Button size="sm">{meta.bill}</Button>
            </Link>
          )}
          {doc.status !== "cancelled" && (doc.status === "closed" ? !hasPending ? null : (
            <Button variant="outline" size="sm" disabled={busy === "close"} onClick={() => void post("close", { action: "setClosed", id: doc.id, closed: false })}>
              {busy === "close" ? "Saving..." : "Reopen"}
            </Button>
          ) : hasPending ? (
            <Button variant="outline" size="sm" disabled={busy === "close"} onClick={() => void post("close", { action: "setClosed", id: doc.id, closed: true })}>
              {busy === "close" ? "Saving..." : "Close with quantity pending"}
            </Button>
          ) : null)}
          {doc.status !== "cancelled" && (
            <Button variant="danger" size="sm" onClick={() => setConfirmCancel(true)}>
              <Ban className="h-3.5 w-3.5" />
              <span>Cancel</span>
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="no-print rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      <Card className="overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Item</TableHead>
              <TableHead className="text-right">Qty</TableHead>
              <TableHead className="text-right">{doc.docType === "delivery_challan" || doc.docType === "goods_receipt" ? "Billed" : "Done"}</TableHead>
              <TableHead className="text-right">Pending</TableHead>
              <TableHead className="text-right">Rate</TableHead>
              <TableHead className="text-right">GST %</TableHead>
              <TableHead className="text-right">Amount (₹)</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {doc.lines.map((l) => (
              <TableRow key={l.id}>
                <TableCell>
                  {l.itemName ?? l.description ?? "—"}
                  {l.unitCode && <span className="ml-1 text-[var(--color-subtle-foreground)]">({l.unitCode})</span>}
                </TableCell>
                <TableCell className="tabular-nums-money">{formatQty(l.qtyMilli)}</TableCell>
                <TableCell className="tabular-nums-money">{formatQty(l.fulfilledQtyMilli)}</TableCell>
                <TableCell className="tabular-nums-money font-medium">{formatQty(l.pendingQtyMilli)}</TableCell>
                <TableCell className="tabular-nums-money">{formatRate(l.rateTenK)}</TableCell>
                <TableCell className="tabular-nums-money">{formatBps(l.gstRateBps)}</TableCell>
                <TableCell className="tabular-nums-money">
                  {formatINR(Math.round((l.qtyMilli * l.rateTenK) / 100_000) - l.discountPaise, { showSymbol: false })}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <CardContent className="p-4 flex flex-col sm:flex-row justify-between gap-4 border-t border-[var(--color-border)]">
          <div className="text-xs text-[var(--color-muted-foreground)] max-w-md whitespace-pre-wrap">{doc.narration}</div>
          <div className="w-64 max-w-full space-y-1 text-sm">
            <div className="flex justify-between text-xs">
              <span>Before tax</span>
              <span className="tabular-nums-money">{formatINR(doc.taxableTotalPaise)}</span>
            </div>
            <div className="flex justify-between text-xs">
              <span>GST</span>
              <span className="tabular-nums-money">{formatINR(doc.taxTotalPaise)}</span>
            </div>
            <div className="flex justify-between font-semibold text-base pt-1 border-t border-[var(--color-border)]">
              <span>Total</span>
              <span className="tabular-nums-money">{formatINR(doc.grandTotalPaise)}</span>
            </div>
          </div>
        </CardContent>
      </Card>

      {doc.children.length > 0 && (
        <Card className="no-print overflow-hidden">
          <CardHeader>
            <CardTitle className="text-[var(--color-foreground)] font-semibold">Made from this {meta.label.toLowerCase()}</CardTitle>
          </CardHeader>
          <Table>
            <TableBody>
              {doc.children.map((c) => (
                <TableRow key={`${c.kind}-${c.id}`}>
                  <TableCell>{formatDateDDMMYYYY(c.date)}</TableCell>
                  <TableCell>{c.label}</TableCell>
                  <TableCell className="font-mono text-xs">
                    <Link href={c.kind === "doc" ? `/orders/${c.id}` : `/vouchers/${c.id}`} className="text-[var(--color-primary)] hover:underline">
                      {c.number}
                    </Link>
                  </TableCell>
                  <TableCell>{c.cancelled ? <Badge variant="neutral">Cancelled</Badge> : null}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      <p className="no-print text-xs text-[var(--color-subtle-foreground)]">
        This {meta.label.toLowerCase()} does not change your accounts or stock. {isSales ? "Stock goes out and the customer is charged when the invoice is saved." : "Stock comes in and the supplier is credited when the supplier's bill is saved."}
      </p>

      <ConfirmDialog
        open={confirmCancel}
        title={`Cancel ${doc.docNumber}?`}
        description="It will be kept in the list as cancelled. Nothing in your accounts or stock changes."
        confirmLabel={`Cancel ${meta.label.toLowerCase()}`}
        cancelLabel="Keep it"
        variant="danger"
        busy={busy === "cancel"}
        onConfirm={() => void post("cancel", { action: "cancel", id: doc.id }).then(() => setConfirmCancel(false))}
        onCancel={() => setConfirmCancel(false)}
      />
    </div>
  );
}

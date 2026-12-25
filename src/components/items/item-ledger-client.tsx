"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { en } from "@/lib/i18n/en";
import {
  formatDateDDMMYYYY,
  formatINR,
  formatQty,
  formatRate,
  parseQtyToMilli,
  parseRateToTenK,
} from "@/lib/accounting/money";
import type { ItemWithUnit } from "@/lib/services/items";
import { TrackedInputs, countNumbers, useTrackedFields } from "./tracked-inputs";
import { TrackedItemPanel } from "./tracked-item-panel";

interface MovementRow {
  id: string;
  date: string;
  movementType: string;
  qtyMilli: number;
  unitRateTenK: number;
  valuePaise: number;
  runningQtyMilli: number;
  runningValuePaise: number;
  runningAvgCostTenK: number;
  cogsPaise: number;
  isReversed: boolean;
  reason: string | null;
}

interface ItemLedgerClientProps {
  initialItem: ItemWithUnit;
  initialMovements: MovementRow[];
}

export function ItemLedgerClient({
  initialItem,
  initialMovements,
}: ItemLedgerClientProps) {
  const [item, setItem] = React.useState(initialItem);
  const [movements, setMovements] = React.useState(initialMovements);
  const [adjType, setAdjType] = React.useState<"increase" | "decrease">("increase");
  const [adjDate, setAdjDate] = React.useState(() => new Date().toISOString().slice(0, 10));
  const [adjQty, setAdjQty] = React.useState("");
  const [adjRate, setAdjRate] = React.useState(() =>
    String((initialItem.avgCostTenK || initialItem.purchaseRateTenK || 0) / 10000)
  );
  const [adjReason, setAdjReason] = React.useState("");
  // What this item is tracked by (lot, numbers, kind, place), and the values typed for this adjustment.
  const tracked = useTrackedFields(item.itemType === "goods" ? item.id : null);
  const [adjTracked, setAdjTracked] = React.useState<Record<string, string>>({});
  const [trackedTick, setTrackedTick] = React.useState(0);
  // A search for a number or lot lands here with it named in the address: its history is opened.
  const [initialLookup] = React.useState(() => {
    if (typeof window === "undefined") return null;
    const q = new URLSearchParams(window.location.search);
    return q.get("field") && q.get("value") ? { fieldKey: q.get("field")!, value: q.get("value")! } : null;
  });
  const pieceField = tracked.fields.find((f) => f.job === "piece" && !f.whenTyped) ?? tracked.fields.find((f) => f.job === "piece" && (adjTracked[f.key] ?? "").trim());
  const pieceCount = pieceField ? countNumbers(adjTracked[pieceField.key] ?? "") : 0;
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [negWarnMsg, setNegWarnMsg] = React.useState<string | null>(null);

  const submitAdjustment = async (confirmNegativeStock = false) => {
    setError(null);
    setSaving(true);
    try {
      const payload = {
        adjustmentDate: adjDate,
        adjustmentType: adjType,
        // With numbers typed, the quantity is their count.
        qtyMilli: pieceCount > 0 ? pieceCount * 1000 : parseQtyToMilli(adjQty || "0"),
        rateTenK: parseRateToTenK(adjRate || "0"),
        reason: adjReason,
        tracked: adjTracked,
        confirmNegativeStock,
        // One "Yes, go ahead" answers whichever question the server asked (stock below zero, an unusual date, no cost given).
        confirmUnusualDate: confirmNegativeStock,
        valueAtUsualCost: confirmNegativeStock,
      };
      const res = await fetch(`/api/items/${item.id}/adjust`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 && ["NEGATIVE_STOCK_WARN", "NEGATIVE_STOCK_CONFIRM", "ADJUSTMENT_RATE_CONFIRM", "DATE_CONFIRM_REQUIRED"].includes(data.code)) {
          setNegWarnMsg(data.error ?? "This adjustment will take this item into negative stock.");
          return;
        }
        setError(data.error ?? "Failed to record adjustment");
        return;
      }

      setNegWarnMsg(null);
      const ledgerRes = await fetch(`/api/items/${item.id}/ledger`, { cache: "no-store" });
      if (ledgerRes.ok) {
        const ledger = await ledgerRes.json();
        setItem(ledger.item);
        setMovements(ledger.movements);
      }
      setAdjQty("");
      setAdjReason("");
      setAdjTracked({});
      setTrackedTick((t) => t + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to record adjustment");
    } finally {
      setSaving(false);
    }
  };

  const handleAdjust = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitAdjustment(false);
  };

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <Link
          href="/items"
          className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>{en.items.title}</span>
        </Link>
        <div className="flex items-center gap-2 flex-wrap">
          <h1 className="text-xl font-semibold tracking-tight">{item.name}</h1>
          <Badge variant="neutral">{en.items.types[item.itemType]}</Badge>
          {item.isLowStock && <Badge variant="warning">{en.items.lowStockBadge}</Badge>}
        </div>
        {item.hsnSac && (
          <p className="text-xs font-mono text-[var(--color-subtle-foreground)]">
            HSN/SAC: {item.hsnSac}
          </p>
        )}
      </div>

      {/* Valuation Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card>
          <CardHeader>
            <CardTitle>{en.items.currentQtyLabel}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-base font-semibold tabular-nums-money text-left">
              {formatQty(item.currentQtyMilli)} {item.unitCode}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{en.items.avgCostLabel}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-base font-semibold tabular-nums-money text-left">
              {formatRate(item.avgCostTenK)}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{en.items.stockValueLabel}</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-base font-semibold tabular-nums-money text-left text-[var(--color-primary)]">
              {formatINR(item.stockValuePaise)}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Stock Adjustment Form (goods only) */}
      {item.itemType === "goods" && (
        <Card>
          <CardHeader>
            <CardTitle className="text-[var(--color-foreground)] font-semibold">
              {en.items.adjustStockTitle}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleAdjust} className="space-y-3">
              {error && (
                <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
                  {error}
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-5 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="adj-date">{en.items.adjustDate}</Label>
                  <Input
                    id="adj-date"
                    type="date"
                    required
                    value={adjDate}
                    onChange={(e) => setAdjDate(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="adj-type">{en.items.adjustTypeLabel}</Label>
                  <Select
                    id="adj-type"
                    value={adjType}
                    onChange={(e) => setAdjType(e.target.value as "increase" | "decrease")}
                  >
                    <option value="increase">{en.items.adjustTypeIncrease}</option>
                    <option value="decrease">{en.items.adjustTypeDecrease}</option>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="adj-qty">
                    {en.items.adjustQty} ({item.unitCode})
                  </Label>
                  <Input
                    id="adj-qty"
                    required={pieceCount === 0}
                    disabled={pieceCount > 0}
                    className="tabular-nums-money"
                    value={pieceCount > 0 ? String(pieceCount) : adjQty}
                    onChange={(e) => setAdjQty(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="adj-rate">{en.items.adjustRate}</Label>
                  <Input
                    id="adj-rate"
                    className="tabular-nums-money"
                    value={adjRate}
                    onChange={(e) => setAdjRate(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="adj-reason">{en.items.adjustReason}</Label>
                  <Input
                    id="adj-reason"
                    required
                    placeholder={en.items.adjustReasonPlaceholder}
                    value={adjReason}
                    onChange={(e) => setAdjReason(e.target.value)}
                  />
                </div>
              </div>
              <TrackedInputs fields={tracked.fields} values={adjTracked} onChange={setAdjTracked} itemId={item.id} incoming={adjType === "increase"} />
              <div className="flex justify-end">
                <Button type="submit" size="sm" disabled={saving}>
                  {saving ? en.common.saving : en.items.adjustStockButton}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {item.itemType === "goods" && (
        <TrackedItemPanel itemId={item.id} unitCode={item.unitCode} fields={tracked.fields} group={tracked.group} lotRule={tracked.lotRule} groups={tracked.groups} onSaved={tracked.reload} refreshKey={trackedTick} initialLookup={initialLookup} />
      )}

      {/* Stock Movement Ledger Table */}
      <Card className="overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{en.items.movementColumns.date}</TableHead>
              <TableHead>{en.items.movementColumns.type}</TableHead>
              <TableHead className="text-right">{en.items.movementColumns.qty}</TableHead>
              <TableHead className="text-right">{en.items.movementColumns.rate}</TableHead>
              <TableHead className="text-right">{en.items.movementColumns.value}</TableHead>
              <TableHead className="text-right">{en.items.movementColumns.runningQty}</TableHead>
              <TableHead className="text-right">{en.items.movementColumns.avgCost}</TableHead>
              <TableHead className="text-right">{en.items.movementColumns.runningValue}</TableHead>
              <TableHead>{en.items.movementColumns.reason}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {movements.length === 0 ? (
              <TableRow>
                <TableCell colSpan={9} className="text-center py-8 text-[var(--color-muted-foreground)]">
                  {en.items.noMovements}
                </TableCell>
              </TableRow>
            ) : (
              movements.map((m) => (
                <TableRow key={m.id} className={m.isReversed ? "opacity-50 line-through" : undefined}>
                  <TableCell>{formatDateDDMMYYYY(m.date)}</TableCell>
                  <TableCell className="capitalize text-xs">{m.movementType.replace("_", " ")}</TableCell>
                  <TableCell className="tabular-nums-money font-medium">
                    {m.qtyMilli > 0 ? `+${formatQty(m.qtyMilli)}` : formatQty(m.qtyMilli)}
                  </TableCell>
                  <TableCell className="tabular-nums-money">{formatRate(m.unitRateTenK)}</TableCell>
                  <TableCell className="tabular-nums-money">{formatINR(m.valuePaise)}</TableCell>
                  <TableCell className="tabular-nums-money font-medium">
                    {formatQty(m.runningQtyMilli)}
                  </TableCell>
                  <TableCell className="tabular-nums-money">{formatRate(m.runningAvgCostTenK)}</TableCell>
                  <TableCell className="tabular-nums-money font-medium">
                    {formatINR(m.runningValuePaise)}
                  </TableCell>
                  <TableCell className="text-xs text-[var(--color-muted-foreground)] max-w-xs truncate">
                    {m.reason ?? "—"}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <ConfirmDialog
        open={Boolean(negWarnMsg)}
        title="Negative stock warning"
        description={negWarnMsg ?? ""}
        confirmLabel="Post anyway"
        cancelLabel="Cancel"
        busy={saving}
        onConfirm={() => void submitAdjustment(true)}
        onCancel={() => setNegWarnMsg(null)}
      />
    </div>
  );
}

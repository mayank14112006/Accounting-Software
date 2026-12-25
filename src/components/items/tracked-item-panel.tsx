"use client";

import * as React from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateDDMMYYYY, formatQty } from "@/lib/accounting/money";
import { jobLabel } from "@/lib/customisation/field-jobs";
import type { TrackedFieldInfo } from "./tracked-inputs";

interface StockRow {
  key: string;
  qtyMilli: number;
  values: Record<string, string>;
  measures: Record<string, number>;
  firstIn: string | null;
}
interface HistoryRow {
  date: string;
  qtyMilli: number;
  voucherId: string | null;
  voucherNumber: string | null;
  partyName: string | null;
  movementType: string | null;
  rateTenK: number | null;
  transferId: string | null;
}

const MOVEMENT_WORDS: Record<string, string> = {
  opening: "Opening stock",
  purchase: "Bought",
  sale: "Sold",
  sales_return: "Returned by customer",
  purchase_return: "Returned to supplier",
  adjustment_in: "Added",
  adjustment_out: "Removed",
};

/**
 * On an item's page: what the item is tracked by, its group and lot rule, its stock under each
 * combination of tracked values, and the life of one number or lot.
 */
export function TrackedItemPanel({
  itemId,
  unitCode,
  fields,
  group,
  lotRule,
  groups,
  onSaved,
  refreshKey,
  initialLookup,
}: {
  initialLookup?: { fieldKey: string; value: string } | null;
  itemId: string;
  unitCode: string;
  fields: TrackedFieldInfo[];
  group: string;
  lotRule: string;
  groups: string[];
  onSaved: () => void;
  refreshKey: number;
}) {
  const stockFields = fields.filter((f) => f.job === "piece" || f.job === "lot" || f.job === "kind" || f.job === "place");
  const measureFields = fields.filter((f) => f.job === "measure");
  const [groupText, setGroupText] = React.useState(group);
  const [rule, setRule] = React.useState(lotRule);
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [rows, setRows] = React.useState<StockRow[] | null>(null);
  const [total, setTotal] = React.useState(0);
  const [page, setPage] = React.useState(1);
  const [lookup, setLookup] = React.useState<{ fieldKey: string; value: string } | null>(initialLookup ?? null);
  const [history, setHistory] = React.useState<HistoryRow[] | null>(null);

  React.useEffect(() => setGroupText(group), [group]);
  React.useEffect(() => setRule(lotRule), [lotRule]);

  React.useEffect(() => {
    if (stockFields.length === 0 && measureFields.length === 0) {
      setRows([]);
      return;
    }
    let live = true;
    setRows(null);
    void fetch(`/api/tracked?view=stock&itemId=${encodeURIComponent(itemId)}&page=${page}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (!live) return;
        setRows(j?.rows ?? []);
        setTotal(j?.totalCount ?? 0);
      })
      .catch(() => live && setRows([]));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [itemId, page, refreshKey, fields.length]);

  React.useEffect(() => {
    if (!lookup) {
      setHistory(null);
      return;
    }
    let live = true;
    setHistory(null);
    void fetch(`/api/tracked?view=history&itemId=${encodeURIComponent(itemId)}&fieldKey=${encodeURIComponent(lookup.fieldKey)}&value=${encodeURIComponent(lookup.value)}`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => live && setHistory(j?.rows ?? []))
      .catch(() => live && setHistory([]));
    return () => {
      live = false;
    };
  }, [lookup, itemId, refreshKey]);

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/tracked", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "setItem", itemId, group: groupText.trim() || null, lotRule: rule }) });
      const j = await res.json().catch(() => ({}));
      setMsg(res.ok ? "Saved." : (j.error ?? "That could not be saved."));
      if (res.ok) onSaved();
    } finally {
      setBusy(false);
    }
  };

  const hasLot = fields.some((f) => f.job === "lot");
  return (
    <Card>
      <CardHeader>
        <CardTitle>How this item&apos;s stock is kept</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <p>
          {fields.length > 0 ? (
            <>
              This item is tracked by: <span className="font-medium">{fields.map((f) => `${f.label} (${jobLabel(f.job).toLowerCase()})`).join(", ")}</span>.
            </>
          ) : (
            "This item is kept by plain quantity. To track it by a number, lot, size or place, give a bill-line field that job under Settings > Customise > Your fields."
          )}
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <Label htmlFor="trk-group">Item group</Label>
            <Input id="trk-group" list="trk-groups" placeholder="For example Mobiles" value={groupText} maxLength={60} onChange={(e) => setGroupText(e.target.value)} />
            <datalist id="trk-groups">{groups.map((g) => <option key={g} value={g} />)}</datalist>
          </div>
          {hasLot && (
            <div className="space-y-1">
              <Label htmlFor="trk-rule">When a sale does not name the lot</Label>
              <Select id="trk-rule" value={rule} onChange={(e) => setRule(e.target.value)}>
                <option value="ask">Leave it to me</option>
                <option value="fefo">Take the lot that expires first</option>
                <option value="oldest">Take the oldest lot</option>
              </Select>
            </div>
          )}
          <div className="flex items-end gap-2">
            <Button size="sm" variant="outline" onClick={() => void save()} disabled={busy || (groupText.trim() === group.trim() && rule === lotRule)}>
              {busy ? "Saving…" : "Save"}
            </Button>
            {msg && <span role="status" className="text-xs text-[var(--color-muted-foreground)]">{msg}</span>}
          </div>
        </div>

        {(stockFields.length > 0 || measureFields.length > 0) && (
          <div className="space-y-2">
            <div className="text-xs font-medium text-[var(--color-muted-foreground)]">Stock under each value</div>
            {rows === null ? (
              <div className="text-xs text-[var(--color-muted-foreground)]">Loading…</div>
            ) : rows.length === 0 ? (
              <div className="text-xs text-[var(--color-muted-foreground)]">Nothing in stock.</div>
            ) : (
              <div className="overflow-x-auto rounded-[6px] border border-[var(--color-border)]">
                <Table>
                  <TableHeader>
                    <TableRow>
                      {stockFields.map((f) => <TableHead key={f.key}>{f.label}</TableHead>)}
                      <TableHead className="text-right">Quantity ({unitCode})</TableHead>
                      {measureFields.map((f) => <TableHead key={f.key} className="text-right">{f.label}</TableHead>)}
                      <TableHead>In stock since</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((r) => (
                      <TableRow key={r.key}>
                        {stockFields.map((f) => (
                          <TableCell key={f.key} className={f.job === "piece" || f.job === "lot" ? "font-mono text-xs" : ""}>
                            {r.values[f.key] ? (
                              f.job === "piece" || f.job === "lot" ? (
                                <button type="button" className="text-[var(--color-primary)] hover:underline" onClick={() => setLookup({ fieldKey: f.key, value: r.values[f.key]! })}>
                                  {r.values[f.key]}
                                </button>
                              ) : (
                                r.values[f.key]
                              )
                            ) : (
                              <span className="text-[var(--color-muted-foreground)]">Not sorted</span>
                            )}
                          </TableCell>
                        ))}
                        <TableCell className="text-right tabular-nums-money">{formatQty(r.qtyMilli)}</TableCell>
                        {measureFields.map((f) => <TableCell key={f.key} className="text-right tabular-nums-money">{formatQty(r.measures[f.key] ?? 0)}</TableCell>)}
                        <TableCell>{r.firstIn ? formatDateDDMMYYYY(r.firstIn) : ""}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            {total > 100 && (
              <div className="flex items-center gap-2 text-xs">
                <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</Button>
                <span>Page {page} of {Math.ceil(total / 100)}</span>
                <Button size="sm" variant="outline" disabled={page >= Math.ceil(total / 100)} onClick={() => setPage((p) => p + 1)}>Next</Button>
              </div>
            )}
          </div>
        )}

        {lookup && (
          <div className="space-y-2 rounded-[6px] border border-[var(--color-border)] p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-medium">
                The life of {fields.find((f) => f.key === lookup.fieldKey)?.label} <span className="font-mono">{lookup.value}</span>
              </div>
              <Button size="sm" variant="ghost" onClick={() => setLookup(null)}>Close</Button>
            </div>
            {history === null ? (
              <div className="text-xs text-[var(--color-muted-foreground)]">Loading…</div>
            ) : history.length === 0 ? (
              <div className="text-xs text-[var(--color-muted-foreground)]">Nothing is recorded for it.</div>
            ) : (
              <ul className="space-y-1 text-xs">
                {history.map((h, i) => (
                  <li key={i} className="flex flex-wrap items-baseline gap-x-2">
                    <span className="tabular-nums">{formatDateDDMMYYYY(h.date)}</span>
                    <span>{h.transferId ? (h.qtyMilli > 0 ? "Moved in" : "Moved out") : (MOVEMENT_WORDS[h.movementType ?? ""] ?? "Stock entry")}</span>
                    <span className="tabular-nums">{formatQty(Math.abs(h.qtyMilli))} {unitCode}</span>
                    {h.partyName && <span>{h.qtyMilli > 0 ? "from" : "to"} {h.partyName}</span>}
                    {h.voucherId && h.voucherNumber && (
                      <Link className="text-[var(--color-primary)] hover:underline" href={`/vouchers/${h.voucherId}`}>
                        {h.voucherNumber}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

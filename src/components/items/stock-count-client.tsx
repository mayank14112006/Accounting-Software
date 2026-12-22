"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { formatDateDDMMYYYY, formatINR, formatQty, parseQtyToMilli } from "@/lib/accounting/money";

interface ItemHit {
  id: string;
  name: string;
  unitCode: string;
  itemType: string;
  currentQtyMilli: number;
  avgCostTenK: number;
}

interface CountRow extends ItemHit {
  counted: string;
}

interface RecentCount {
  id: string;
  countDate: string;
  note: string | null;
  adjustedCount: number;
  lines: Array<{ itemName: string; systemQtyMilli: number; countedQtyMilli: number; differenceMilli: number }>;
}

export function StockCountClient({ today, recent }: { today: string; recent: RecentCount[] }) {
  const router = useRouter();
  const [date, setDate] = React.useState(today);
  const [note, setNote] = React.useState("");
  const [rows, setRows] = React.useState<CountRow[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [done, setDone] = React.useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = React.useState(false);
  const cache = React.useRef(new Map<string, ItemHit>());

  const searchItems = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/items?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { items: ItemHit[] };
    const goods = data.items.filter((i) => i.itemType === "goods");
    for (const it of goods) cache.current.set(it.id, it);
    return goods.map((it) => ({ value: it.id, label: `${it.name} (${it.unitCode})`, sublabel: `In books: ${formatQty(it.currentQtyMilli)}` }));
  }, []);

  const parsed = rows.map((r) => {
    try {
      return r.counted.trim() === "" ? null : parseQtyToMilli(r.counted);
    } catch {
      return NaN;
    }
  });
  const diffs = rows.map((r, i) => (typeof parsed[i] === "number" && !Number.isNaN(parsed[i]) ? (parsed[i] as number) - r.currentQtyMilli : null));
  const changed = diffs.filter((d) => d !== null && d !== 0).length;
  const valueChange = rows.reduce((s, r, i) => s + (diffs[i] ? Math.round((diffs[i]! * r.avgCostTenK) / 100_000) : 0), 0);

  const submit = async () => {
    setError(null);
    setDone(null);
    const counts: Array<{ itemId: string; countedQtyMilli: number }> = [];
    for (const [i, r] of rows.entries()) {
      const v = parsed[i];
      if (v === null) continue;
      if (Number.isNaN(v) || (v as number) < 0) {
        setConfirmOpen(false);
        setError(`${r.name}: enter the counted quantity as a number.`);
        return;
      }
      counts.push({ itemId: r.id, countedQtyMilli: v as number });
    }
    if (counts.length === 0) {
      setConfirmOpen(false);
      setError("Enter the counted quantity for at least one item.");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/stock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "stockCount", countDate: date, note: note.trim() || null, counts }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "The count could not be saved. Please try again.");
        return;
      }
      setDone(`Count saved. ${data.result.adjusted.length} item(s) adjusted, ${data.result.unchanged} already matched.`);
      setRows([]);
      setNote("");
      router.refresh();
    } catch {
      setError("The count could not be saved. Check that the app is running and try again.");
    } finally {
      setBusy(false);
      setConfirmOpen(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <Link href="/items" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Items &amp; Stock</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Count stock</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Enter what is really on the shelf. Where it differs from the books, the stock is adjusted by the difference at the item&apos;s average cost.
        </p>
      </div>

      {error && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]">{error}</div>}
      {done && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-sm text-[var(--color-success)]">{done}</div>}

      <Card>
        <CardContent className="p-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-[160px_minmax(0,1fr)_minmax(0,1fr)] gap-3">
            <div className="space-y-1">
              <Label htmlFor="sc-date">Count date</Label>
              <Input id="sc-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sc-add">Add an item to count</Label>
              <SearchCombobox
                id="sc-add"
                value=""
                placeholder="Type to search items"
                onSearch={searchItems}
                onSelect={(val) => {
                  const it = cache.current.get(val);
                  if (it && !rows.some((r) => r.id === it.id)) setRows((p) => [...p, { ...it, counted: "" }]);
                }}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sc-note">Note (optional)</Label>
              <Input id="sc-note" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
            </div>
          </div>

          <div className="overflow-x-auto border border-[var(--color-border)] rounded-[6px]">
            <table className="w-full text-xs border-collapse">
              <thead className="bg-[var(--color-surface-muted)] border-b border-[var(--color-border)]">
                <tr>
                  <th className="p-2 text-left">Item</th>
                  <th className="p-2 text-right w-28">In books</th>
                  <th className="p-2 text-right w-32">Counted</th>
                  <th className="p-2 text-right w-28">Difference</th>
                  <th className="p-2 w-10"></th>
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="p-6 text-center text-[var(--color-muted-foreground)]">Add the items you have counted.</td>
                  </tr>
                ) : (
                  rows.map((r, i) => (
                    <tr key={r.id} className="border-b border-[var(--color-border)] last:border-0">
                      <td className="p-2">{r.name} <span className="text-[var(--color-subtle-foreground)]">({r.unitCode})</span></td>
                      <td className="p-2 tabular-nums-money">{formatQty(r.currentQtyMilli)}</td>
                      <td className="p-1.5">
                        <Input className="h-8 text-xs tabular-nums-money" aria-label={`Counted quantity of ${r.name}`} inputMode="decimal" value={r.counted} onChange={(e) => setRows((p) => p.map((x) => (x.id === r.id ? { ...x, counted: e.target.value } : x)))} />
                      </td>
                      <td className={`p-2 tabular-nums-money font-medium ${diffs[i] && diffs[i]! < 0 ? "text-[var(--color-danger)]" : diffs[i] ? "text-[var(--color-success)]" : ""}`}>
                        {diffs[i] === null ? "—" : diffs[i] === 0 ? "Matches" : `${diffs[i]! > 0 ? "+" : "-"}${formatQty(Math.abs(diffs[i]!))}`}
                      </td>
                      <td className="p-1.5 text-center">
                        <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Remove ${r.name}`} onClick={() => setRows((p) => p.filter((x) => x.id !== r.id))}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-3 text-xs">
            {changed > 0 && (
              <span className="text-[var(--color-muted-foreground)]">
                {changed} item(s) differ · stock value will change by {valueChange < 0 ? "-" : "+"}{formatINR(Math.abs(valueChange))}
              </span>
            )}
            <Button disabled={busy || rows.length === 0} onClick={() => setConfirmOpen(true)}>
              {busy ? "Saving..." : "Save count"}
            </Button>
          </div>
        </CardContent>
      </Card>

      {recent.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-[var(--color-foreground)] font-semibold">Earlier counts</CardTitle>
          </CardHeader>
          <CardContent className="p-4 pt-0 space-y-2 text-xs">
            {recent.map((c) => (
              <details key={c.id} className="border-b border-[var(--color-border)] pb-2 last:border-0">
                <summary className="cursor-pointer">
                  {formatDateDDMMYYYY(c.countDate)} · {c.adjustedCount} item(s) adjusted{c.note ? ` · ${c.note}` : ""}
                </summary>
                <ul className="mt-1 space-y-0.5 pl-4 list-disc">
                  {c.lines.map((l, i) => (
                    <li key={i}>
                      {l.itemName}: books {formatQty(l.systemQtyMilli)}, counted {formatQty(l.countedQtyMilli)} ({l.differenceMilli > 0 ? "+" : "-"}{formatQty(Math.abs(l.differenceMilli))})
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </CardContent>
        </Card>
      )}

      <ConfirmDialog
        open={confirmOpen}
        title="Save this stock count?"
        description={changed > 0 ? `${changed} item(s) will be adjusted to the counted quantity. This changes your stock and your Stock-in-Hand ledger.` : "Every counted item matches the books; nothing will be adjusted."}
        confirmLabel="Save count"
        busy={busy}
        onConfirm={() => void submit()}
        onCancel={() => setConfirmOpen(false)}
      />
    </div>
  );
}

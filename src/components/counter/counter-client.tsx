"use client";

import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import * as React from "react";
import Link from "next/link";
import { Pause, Printer, Settings2, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatINR, parseQtyToMilli, parseRateToTenK, parseRupeesToPaise } from "@/lib/accounting/money";
import { computeInvoiceTotals, computeLineGst } from "@/lib/accounting/gst";
import type { CounterDayRow, CounterSettings, HeldBill } from "@/lib/services/counter";

interface ItemHit {
  id: string;
  name: string;
  sku: string | null;
  unitCode: string;
  gstRateBps: number;
  saleRateTenK: number;
  isTaxInclusiveSale: boolean;
}

interface CounterLine {
  key: string;
  itemId: string;
  name: string;
  unitCode: string;
  qty: string;
  rate: string;
  gstRateBps: number;
  isTaxInclusive: boolean;
}

interface HeldPayload {
  partyId?: string;
  partyName?: string;
  lines?: CounterLine[];
}

const newKey = () => Math.random().toString(36).slice(2, 10);

export function CounterClient({
  today,
  initialSettings,
  initialHeld,
  initialSummary,
  moneyAccounts,
  noGst,
}: {
  /** The business has no GSTIN or is under composition, so counter bills carry no GST. */
  noGst?: boolean;
  today: string;
  initialSettings: CounterSettings;
  initialHeld: HeldBill[];
  initialSummary: { rows: CounterDayRow[]; total: CounterDayRow };
  moneyAccounts: Array<{ id: string; name: string }>;
}) {
  const [settings, setSettings] = React.useState(initialSettings);
  const [held, setHeld] = React.useState(initialHeld);
  const [summary, setSummary] = React.useState(initialSummary);
  const [counter, setCounter] = React.useState(initialSettings.counters[0] ?? "Counter 1");
  const [party, setParty] = React.useState({ id: "", name: "" });
  const [lines, setLines] = React.useState<CounterLine[]>([]);
  const [scan, setScan] = React.useState("");
  const [choices, setChoices] = React.useState<ItemHit[]>([]);
  const [cash, setCash] = React.useState("");
  const [card, setCard] = React.useState("");
  const [upi, setUpi] = React.useState("");
  const [busy, setBusy] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [lastSale, setLastSale] = React.useState<{ voucherId: string; voucherNumber: string; change: number } | null>(null);
  const [showSettings, setShowSettings] = React.useState(false);
  const [countersText, setCountersText] = React.useState(initialSettings.counters.join(", "));
  const [saleKey, setSaleKey] = React.useState(() => `${Date.now()}_${newKey()}`);
  const scanRef = React.useRef<HTMLInputElement>(null);

  const paise = (t: string) => {
    try {
      return t.trim() ? parseRupeesToPaise(t) : 0;
    } catch {
      return 0;
    }
  };

  const computed = lines.map((l) => {
    try {
      return computeLineGst({
        qtyMilli: Math.max(0, parseQtyToMilli(l.qty || "0")),
        rateTenK: Math.max(0, parseRateToTenK(l.rate || "0")),
        gstRateBps: noGst ? 0 : l.gstRateBps,
        isTaxInclusive: l.isTaxInclusive,
        isInterstate: false,
      });
    } catch {
      return null;
    }
  });
  const totals = computeInvoiceTotals(computed.filter((c): c is NonNullable<typeof c> => c !== null), true);
  const total = totals.grandTotalPaise;
  const paid = paise(cash) + paise(card) + paise(upi);
  const due = total - paise(card) - paise(upi);
  const change = Math.max(0, paise(cash) - Math.max(0, due));
  const balance = Math.max(0, total - paid);

  const addItem = (it: ItemHit) => {
    setLines((prev) => {
      const existing = prev.find((l) => l.itemId === it.id);
      if (existing) {
        return prev.map((l) => (l.itemId === it.id ? { ...l, qty: String((Number(l.qty) || 0) + 1) } : l));
      }
      return [
        ...prev,
        { key: newKey(), itemId: it.id, name: it.name, unitCode: it.unitCode, qty: "1", rate: String(it.saleRateTenK / 10000), gstRateBps: it.gstRateBps, isTaxInclusive: it.isTaxInclusiveSale },
      ];
    });
    setScan("");
    setChoices([]);
    setLastSale(null);
    scanRef.current?.focus();
  };

  const lookUp = async () => {
    const q = scan.trim();
    if (!q) return;
    setError(null);
    setBusy("scan");
    try {
      const res = await fetch(`/api/items?limit=8&search=${encodeURIComponent(q)}`);
      const data = res.ok ? ((await res.json()) as { items: ItemHit[] }) : { items: [] };
      const exact = data.items.filter((i) => (i.sku ?? "").toLowerCase() === q.toLowerCase() || i.name.toLowerCase() === q.toLowerCase());
      if (exact.length === 1) addItem(exact[0]!);
      else if (data.items.length === 1) addItem(data.items[0]!);
      else if (data.items.length === 0) setError(`No item found for "${q}".`);
      else setChoices(data.items);
    } catch {
      setError("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const refresh = async () => {
    const res = await fetch(`/api/counter?date=${today}`, { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    setHeld(data.held);
    setSummary(data.summary);
    setSettings(data.settings);
  };

  const clearBill = () => {
    setLines([]);
    setParty({ id: "", name: "" });
    setCash("");
    setCard("");
    setUpi("");
    setChoices([]);
    setSaleKey(`${Date.now()}_${newKey()}`);
    scanRef.current?.focus();
  };

  // Stock would go below zero and the business only warns: the cashier is asked once, in the app's own dialog.
  const [stockAsk, setStockAsk] = React.useState<{ message: string; thenPrint: boolean } | null>(null);
  const save = async (thenPrint: boolean, sellAnyway = false) => {
    setError(null);
    if (lines.length === 0) {
      setError("Add at least one item.");
      return;
    }
    setBusy(thenPrint ? "print" : "save");
    try {
      // Cash handed over beyond what is due is change, not part of the bill.
      const cashPaise = Math.min(paise(cash), Math.max(0, due));
      const res = await fetch("/api/counter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sale",
          counterName: counter,
          saleDate: today,
          partyId: party.id || null,
          cashPaise,
          cardPaise: paise(card),
          upiPaise: paise(upi),
          idempotencyKey: saleKey,
          ...(sellAnyway ? { confirmNegativeStock: true } : {}),
          lines: lines.map((l) => ({
            itemId: l.itemId,
            qtyMilli: parseQtyToMilli(l.qty || "0"),
            rateTenK: parseRateToTenK(l.rate || "0"),
            gstRateBps: l.gstRateBps,
            isTaxInclusive: l.isTaxInclusive,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 && data.code === "NEGATIVE_STOCK_CONFIRM") {
          setStockAsk({ message: data.error ?? "There is not enough stock for this bill.", thenPrint });
          return;
        }
        setError(data.error ?? "The bill could not be saved. Please try again.");
        return;
      }
      setStockAsk(null);
      setLastSale({ voucherId: data.sale.voucherId, voucherNumber: data.sale.voucherNumber ?? "", change });
      clearBill();
      await refresh();
      if (thenPrint) window.open(`/vouchers/${data.sale.voucherId}/print`, "_blank", "noopener");
    } catch (e) {
      setError(e instanceof Error ? e.message : "The bill could not be saved. Please try again.");
    } finally {
      setBusy(null);
    }
  };

  const hold = async () => {
    if (lines.length === 0) return;
    setBusy("hold");
    setError(null);
    try {
      const res = await fetch("/api/counter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "hold", counterName: counter, label: party.name || undefined, payload: { partyId: party.id, partyName: party.name, lines } satisfies HeldPayload }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "The bill could not be put on hold.");
        return;
      }
      setHeld(data.held);
      clearBill();
    } catch {
      setError("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const recall = async (h: HeldBill) => {
    const p = (h.payload ?? {}) as HeldPayload;
    setBusy(`recall-${h.id}`);
    try {
      const res = await fetch("/api/counter", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "removeHeld", id: h.id }) });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "That bill could not be recalled.");
        return;
      }
      setHeld(data.held);
      setLines(Array.isArray(p.lines) ? p.lines.map((l) => ({ ...l, key: newKey() })) : []);
      setParty({ id: p.partyId ?? "", name: p.partyName ?? "" });
      setCounter(h.counterName);
      setLastSale(null);
    } catch {
      setError("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const saveSettings = async (patch: Record<string, unknown>) => {
    setBusy("settings");
    setError(null);
    try {
      const res = await fetch("/api/counter", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "saveSettings", ...patch }) });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "The settings could not be saved.");
        return;
      }
      setSettings(data.settings);
      setCountersText(data.settings.counters.join(", "));
      if (!data.settings.counters.includes(counter)) setCounter(data.settings.counters[0]);
    } catch {
      setError("That could not be done. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { parties: Array<{ id: string; name: string; type: string }> };
    return data.parties.map((p) => ({ value: p.id, label: p.name, sublabel: p.type }));
  }, []);

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Counter billing</h1>
          <p className="text-xs text-[var(--color-subtle-foreground)]">Scan or type an item code or name and press Enter. Each bill is saved as a sales invoice with its receipts.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select aria-label="Counter" className="w-40" value={counter} onChange={(e) => setCounter(e.target.value)}>
            {settings.counters.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </Select>
          <Button variant="outline" size="sm" aria-expanded={showSettings} onClick={() => setShowSettings((v) => !v)}>
            <Settings2 className="h-3.5 w-3.5" />
            <span>Counter settings</span>
          </Button>
        </div>
      </div>

      {error && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]">{error}</div>}
      {lastSale && (
        <div role="status" className="flex flex-wrap items-center gap-3 rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-sm text-[var(--color-success)]">
          <span>
            Saved {lastSale.voucherNumber}.{lastSale.change > 0 ? ` Change to give: ${formatINR(lastSale.change)}.` : ""}
          </span>
          <Link href={`/vouchers/${lastSale.voucherId}/print`} target="_blank" className="underline">
            Print
          </Link>
        </div>
      )}

      {showSettings && (
        <Card>
          <CardContent className="p-4 grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
            <div className="space-y-1">
              <Label htmlFor="cs-card">Card money goes into</Label>
              <Select id="cs-card" value={settings.cardAccountId ?? ""} disabled={busy === "settings"} onChange={(e) => void saveSettings({ cardAccountId: e.target.value || null })}>
                <option value="">Cash in hand</option>
                {moneyAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="cs-upi">UPI money goes into</Label>
              <Select id="cs-upi" value={settings.upiAccountId ?? ""} disabled={busy === "settings"} onChange={(e) => void saveSettings({ upiAccountId: e.target.value || null })}>
                <option value="">Cash in hand</option>
                {moneyAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="cs-counters">Counters, separated by commas</Label>
              <div className="flex gap-2">
                <Input id="cs-counters" value={countersText} onChange={(e) => setCountersText(e.target.value)} />
                <Button size="sm" variant="outline" disabled={busy === "settings"} onClick={() => void saveSettings({ counters: countersText.split(",").map((c) => c.trim()).filter(Boolean) })}>
                  {busy === "settings" ? "Saving..." : "Save"}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_320px] gap-4 items-start">
        <Card>
          <CardContent className="p-4 space-y-3">
            <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,260px)] gap-3">
              <div className="space-y-1">
                <Label htmlFor="ct-scan">Item code or name</Label>
                <Input
                  id="ct-scan"
                  ref={scanRef}
                  autoFocus
                  autoComplete="off"
                  placeholder="Scan or type, then Enter"
                  value={scan}
                  onChange={(e) => {
                    setScan(e.target.value);
                    setChoices([]);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void lookUp();
                    }
                  }}
                />
                {busy === "scan" && <p className="text-xs text-[var(--color-muted-foreground)]">Looking up...</p>}
                {choices.length > 0 && (
                  <div className="border border-[var(--color-border)] rounded-[6px] divide-y divide-[var(--color-border)]">
                    {choices.map((c) => (
                      <button key={c.id} type="button" className="block w-full text-left px-3 py-1.5 text-xs hover:bg-[var(--color-surface-muted)]" onClick={() => addItem(c)}>
                        {c.name} <span className="text-[var(--color-subtle-foreground)]">{c.sku ? `· ${c.sku} ` : ""}· {formatINR(Math.round(c.saleRateTenK / 100))}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="space-y-1">
                <Label htmlFor="ct-party">Customer (optional)</Label>
                <SearchCombobox
                  id="ct-party"
                  value={party.id}
                  selectedLabel={party.name}
                  placeholder="Walk-in customer"
                  onSearch={searchParties}
                  onSelect={(val, opt) => setParty({ id: val, name: opt?.label ?? "" })}
                />
              </div>
            </div>

            <div className="overflow-x-auto border border-[var(--color-border)] rounded-[6px]">
              <table className="w-full text-xs border-collapse">
                <thead className="bg-[var(--color-surface-muted)] border-b border-[var(--color-border)]">
                  <tr>
                    <th className="p-2 text-left">Item</th>
                    <th className="p-2 text-right w-24">Qty</th>
                    <th className="p-2 text-right w-28">Rate</th>
                    <th className="p-2 text-right w-28">Amount</th>
                    <th className="p-2 w-10"></th>
                  </tr>
                </thead>
                <tbody>
                  {lines.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="p-6 text-center text-[var(--color-muted-foreground)]">
                        No items on this bill yet.
                      </td>
                    </tr>
                  ) : (
                    lines.map((l, idx) => (
                      <tr key={l.key} className="border-b border-[var(--color-border)] last:border-0">
                        <td className="p-2">
                          {l.name} <span className="text-[var(--color-subtle-foreground)]">({l.unitCode})</span>
                        </td>
                        <td className="p-1.5">
                          <Input className="h-8 text-xs tabular-nums-money" aria-label={`${l.name} quantity`} inputMode="decimal" value={l.qty} onChange={(e) => setLines((p) => p.map((x) => (x.key === l.key ? { ...x, qty: e.target.value } : x)))} />
                        </td>
                        <td className="p-1.5">
                          <Input className="h-8 text-xs tabular-nums-money" aria-label={`${l.name} rate`} inputMode="decimal" value={l.rate} onChange={(e) => setLines((p) => p.map((x) => (x.key === l.key ? { ...x, rate: e.target.value } : x)))} />
                        </td>
                        <td className="p-2 tabular-nums-money font-medium">{computed[idx] ? formatINR(computed[idx]!.lineTotalPaise, { showSymbol: false }) : "—"}</td>
                        <td className="p-1.5 text-center">
                          <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Remove ${l.name}`} onClick={() => setLines((p) => p.filter((x) => x.key !== l.key))}>
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4 space-y-3">
            <div className="flex justify-between items-baseline">
              <span className="text-sm text-[var(--color-muted-foreground)]">Total</span>
              <span className="text-2xl font-semibold tabular-nums-money text-[var(--color-primary)]">{formatINR(total)}</span>
            </div>
            {(
              [
                ["Cash", cash, setCash, "ct-cash"],
                ["Card", card, setCard, "ct-card"],
                ["UPI", upi, setUpi, "ct-upi"],
              ] as const
            ).map(([label, value, setter, id]) => (
              <div key={id} className="grid grid-cols-[70px_minmax(0,1fr)_auto] gap-2 items-center">
                <Label htmlFor={id}>{label}</Label>
                <Input id={id} className="h-8 tabular-nums-money" inputMode="decimal" placeholder="0.00" value={value} onChange={(e) => setter(e.target.value)} />
                <Button
                  size="sm"
                  variant="outline"
                  className="h-8"
                  title={`Take the rest in ${label.toLowerCase()}`}
                  onClick={() => {
                    const others = paid - paise(value);
                    setter(String(Math.max(0, total - others) / 100));
                  }}
                >
                  Rest
                </Button>
              </div>
            ))}
            <div className="text-xs space-y-0.5">
              {change > 0 && <div className="flex justify-between"><span>Change to give</span><span className="tabular-nums-money font-medium">{formatINR(change)}</span></div>}
              {balance > 0 && lines.length > 0 && (
                <div className="flex justify-between text-[var(--color-warning)]">
                  <span>{party.id ? "Left on credit" : "Still to pay"}</span>
                  <span className="tabular-nums-money font-medium">{formatINR(balance)}</span>
                </div>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2 pt-1">
              <Button disabled={busy === "print" || busy === "save" || lines.length === 0} onClick={() => void save(true)}>
                <Printer className="h-3.5 w-3.5" />
                <span>{busy === "print" ? "Saving..." : "Save & print"}</span>
              </Button>
              <Button variant="outline" disabled={busy === "print" || busy === "save" || lines.length === 0} onClick={() => void save(false)}>
                {busy === "save" ? "Saving..." : "Save"}
              </Button>
              <Button variant="outline" disabled={busy === "hold" || lines.length === 0} onClick={() => void hold()}>
                <Pause className="h-3.5 w-3.5" />
                <span>{busy === "hold" ? "Holding..." : "Hold"}</span>
              </Button>
              <Button variant="outline" disabled={lines.length === 0} onClick={clearBill}>
                Clear
              </Button>
            </div>

            {held.length > 0 && (
              <div className="pt-2 border-t border-[var(--color-border)] space-y-1.5">
                <div className="text-xs font-medium">Bills on hold</div>
                {held.map((h) => (
                  <div key={h.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate">
                      {h.label} <Badge variant="neutral" className="ml-1">{h.counterName}</Badge>
                    </span>
                    <Button size="sm" variant="outline" className="h-7" disabled={busy === `recall-${h.id}` || lines.length > 0} title={lines.length > 0 ? "Save, hold or clear the current bill first" : undefined} onClick={() => void recall(h)}>
                      {busy === `recall-${h.id}` ? "Opening..." : "Recall"}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Today by counter</CardTitle>
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Counter</TableHead>
              <TableHead className="text-right">Bills</TableHead>
              <TableHead className="text-right">Sales (₹)</TableHead>
              <TableHead className="text-right">Cash</TableHead>
              <TableHead className="text-right">Card</TableHead>
              <TableHead className="text-right">UPI</TableHead>
              <TableHead className="text-right">On credit</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {summary.rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="text-center py-6 text-[var(--color-muted-foreground)]">
                  No counter bills today.
                </TableCell>
              </TableRow>
            ) : (
              [...summary.rows, summary.total].map((r, i) => (
                <TableRow key={r.counterName} className={i === summary.rows.length ? "font-semibold" : undefined}>
                  <TableCell>{r.counterName}</TableCell>
                  <TableCell className="tabular-nums-money">{r.billCount}</TableCell>
                  {[r.salesPaise, r.cashPaise, r.cardPaise, r.upiPaise, r.creditPaise].map((v, k) => (
                    <TableCell key={k} className="tabular-nums-money">
                      {formatINR(v, { showSymbol: false })}
                    </TableCell>
                  ))}
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>
      <ConfirmDialog
        open={Boolean(stockAsk)}
        title="Not enough stock"
        description={stockAsk?.message ?? ""}
        confirmLabel="Sell anyway"
        busy={busy !== null}
        onCancel={() => setStockAsk(null)}
        onConfirm={() => {
          const ask = stockAsk;
          setStockAsk(null);
          if (ask) void save(ask.thenPrint, true);
        }}
      />
    </div>
  );
}

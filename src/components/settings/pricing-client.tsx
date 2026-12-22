"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatBps, formatDateDDMMYYYY, formatINR, formatQty, formatRate, parseQtyToMilli, parseRateToTenK, parseRupeesToPaise } from "@/lib/accounting/money";
import type { PriceListDTO, SchemeDTO, SchemeKind } from "@/lib/services/pricing";

const KIND_LABEL: Record<SchemeKind, string> = {
  free_qty: "Free quantity (buy some, get some free)",
  percent_off: "Percentage off an item",
  bill_discount: "Discount on the whole bill",
};

function todayIST(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

export function PricingClient({ initialPriceLists, initialSchemes }: { initialPriceLists: PriceListDTO[]; initialSchemes: SchemeDTO[] }) {
  const [lists, setLists] = React.useState(initialPriceLists);
  const [schemes, setSchemes] = React.useState(initialSchemes);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [newListName, setNewListName] = React.useState("");
  const [openListId, setOpenListId] = React.useState<string | null>(initialPriceLists[0]?.id ?? null);
  const [rate, setRate] = React.useState({ itemId: "", itemName: "", minQty: "", rate: "" });
  const [partyPick, setPartyPick] = React.useState({ id: "", name: "" });
  const [confirm, setConfirm] = React.useState<{ title: string; description: string; body: Record<string, unknown> } | null>(null);
  const [scheme, setScheme] = React.useState({
    name: "", kind: "free_qty" as SchemeKind, itemId: "", itemName: "", buyQty: "", freeQty: "", percent: "", minBill: "",
    startDate: todayIST(), endDate: todayIST(),
  });

  const post = async (key: string, body: Record<string, unknown>, ok = "Saved.") => {
    setBusy(key);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/pricing", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error ?? "Could not save. Please try again.");
        return false;
      }
      setLists(data.priceLists);
      setSchemes(data.schemes);
      setMsg(ok);
      return true;
    } catch {
      setErr("Could not save. Check that the app is running and try again.");
      return false;
    } finally {
      setBusy(null);
    }
  };

  const searchItems = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/items?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { items: Array<{ id: string; name: string; unitCode: string }> };
    return data.items.map((it) => ({ value: it.id, label: `${it.name} (${it.unitCode})` }));
  }, []);
  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { parties: Array<{ id: string; name: string; type: string }> };
    return data.parties.map((p) => ({ value: p.id, label: p.name, sublabel: p.type }));
  }, []);

  const num = (text: string, parse: (t: string) => number): number | null => {
    try {
      return text.trim() ? parse(text) : 0;
    } catch {
      return null;
    }
  };

  const addRate = async (listId: string) => {
    const minQtyMilli = num(rate.minQty, parseQtyToMilli);
    const rateTenK = num(rate.rate, parseRateToTenK);
    if (minQtyMilli === null || rateTenK === null) {
      setErr("Enter the quantity and the rate as numbers.");
      return;
    }
    if (await post("rate", { action: "setRate", priceListId: listId, itemId: rate.itemId, minQtyMilli, rateTenK })) {
      setRate({ itemId: "", itemName: "", minQty: "", rate: "" });
    }
  };

  const addScheme = async () => {
    const buyQtyMilli = num(scheme.buyQty, parseQtyToMilli);
    const freeQtyMilli = num(scheme.freeQty, parseQtyToMilli);
    const minBillPaise = num(scheme.minBill, parseRupeesToPaise);
    const pct = Number(scheme.percent || "0");
    if (buyQtyMilli === null || freeQtyMilli === null || minBillPaise === null || !Number.isFinite(pct)) {
      setErr("Enter the quantities, the percentage and the amount as numbers.");
      return;
    }
    const ok = await post(
      "scheme",
      {
        action: "createScheme", name: scheme.name, kind: scheme.kind, itemId: scheme.itemId || null, buyQtyMilli, freeQtyMilli,
        percentBps: Math.round(pct * 100), minBillPaise, startDate: scheme.startDate, endDate: scheme.endDate,
      },
      "Scheme added."
    );
    if (ok) setScheme((s) => ({ ...s, name: "", itemId: "", itemName: "", buyQty: "", freeQty: "", percent: "", minBill: "" }));
  };

  const describe = (s: SchemeDTO) =>
    s.kind === "free_qty"
      ? `Buy ${formatQty(s.buyQtyMilli)} of ${s.itemName}, get ${formatQty(s.freeQtyMilli)} free`
      : s.kind === "percent_off"
        ? `${formatBps(s.percentBps)} off ${s.itemName}${s.buyQtyMilli > 0 ? ` from ${formatQty(s.buyQtyMilli)} upwards` : ""}`
        : `${formatBps(s.percentBps)} off the bill${s.minBillPaise > 0 ? ` from ${formatINR(s.minBillPaise)} upwards` : ""}`;

  return (
    <div className="space-y-4">
      <div>
        <Link href="/settings" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Settings</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Price lists and schemes</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Special rates for chosen parties, rates by quantity, and dated schemes. They fill in the rate, discount and free quantity on a sales bill; you can always change what was filled in.
        </p>
      </div>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      {/* ------------------------------- Price lists ------------------------------- */}
      <Card>
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Price lists</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-2 space-y-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor="pl-name">New price list</Label>
              <Input id="pl-name" className="w-56" placeholder="Wholesale" maxLength={60} value={newListName} onChange={(e) => setNewListName(e.target.value)} />
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={busy === "newList"}
              onClick={async () => {
                if (await post("newList", { action: "createPriceList", name: newListName }, "Price list added.")) setNewListName("");
              }}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{busy === "newList" ? "Adding..." : "Add"}</span>
            </Button>
          </div>

          {lists.length === 0 && <p className="text-xs text-[var(--color-subtle-foreground)]">No price lists yet. Every party is charged the item&apos;s own sale rate.</p>}

          {lists.map((l) => (
            <div key={l.id} className="border border-[var(--color-border)] rounded-[6px]">
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-[var(--color-surface-muted)]">
                <button type="button" className="text-sm font-medium text-left" aria-expanded={openListId === l.id} onClick={() => {
                  // Each list starts with empty boxes, so an item picked under one list is never added to another by mistake.
                  setRate({ itemId: "", itemName: "", minQty: "", rate: "" });
                  setPartyPick({ id: "", name: "" });
                  setOpenListId(openListId === l.id ? null : l.id);
                }}>
                  {l.name}
                  <span className="ml-2 text-xs font-normal text-[var(--color-muted-foreground)]">
                    {l.items.length} rates · {l.parties.length} parties
                  </span>
                </button>
                <div className="flex items-center gap-2 text-xs">
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={l.isActive}
                      disabled={busy === `la-${l.id}`}
                      onChange={(e) => void post(`la-${l.id}`, { action: "setPriceListActive", id: l.id, isActive: e.target.checked })}
                    />
                    <span>In use</span>
                  </label>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    aria-label={`Delete ${l.name}`}
                    onClick={() => setConfirm({ title: "Delete this price list?", description: `"${l.name}" and its rates will be removed. Bills already saved are not changed.`, body: { action: "deletePriceList", id: l.id } })}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              {openListId === l.id && (
                <div className="p-3 space-y-3">
                  <div className="overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Item</TableHead>
                          <TableHead className="text-right">From quantity</TableHead>
                          <TableHead className="text-right">Rate</TableHead>
                          <TableHead className="text-right w-12"></TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {l.items.map((r) => (
                          <TableRow key={r.id}>
                            <TableCell>{r.itemName}</TableCell>
                            <TableCell className="tabular-nums-money">{r.minQtyMilli > 0 ? formatQty(r.minQtyMilli) : "Any"}</TableCell>
                            <TableCell className="tabular-nums-money">{formatRate(r.rateTenK)}</TableCell>
                            <TableCell className="text-right">
                              <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Remove rate for ${r.itemName}`} disabled={busy !== null} onClick={() => setConfirm({ title: `Remove the rate for ${r.itemName}?`, description: "The item goes back to its usual rate for parties on this list. Bills already entered are not changed.", body: { action: "deleteRate", id: r.id } })}>
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_120px_120px_auto] gap-2 items-end">
                    <div className="space-y-1">
                      <Label htmlFor={`rate-item-${l.id}`}>Item</Label>
                      <SearchCombobox
                        id={`rate-item-${l.id}`}
                        value={rate.itemId}
                        selectedLabel={rate.itemName}
                        placeholder="Type to search items"
                        onSearch={searchItems}
                        onSelect={(val, opt) => setRate((r) => ({ ...r, itemId: val, itemName: opt?.label ?? "" }))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`rate-qty-${l.id}`}>From quantity</Label>
                      <Input id={`rate-qty-${l.id}`} inputMode="decimal" placeholder="Any" className="tabular-nums-money" value={rate.minQty} onChange={(e) => setRate((r) => ({ ...r, minQty: e.target.value }))} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`rate-rate-${l.id}`}>Rate (₹)</Label>
                      <Input id={`rate-rate-${l.id}`} inputMode="decimal" className="tabular-nums-money" value={rate.rate} onChange={(e) => setRate((r) => ({ ...r, rate: e.target.value }))} />
                    </div>
                    <Button size="sm" disabled={busy === "rate"} onClick={() => void addRate(l.id)}>
                      {busy === "rate" ? "Saving..." : "Set rate"}
                    </Button>
                  </div>

                  <div className="space-y-2 pt-2 border-t border-[var(--color-border)]">
                    <div className="text-xs font-medium">Parties on this list</div>
                    <div className="flex flex-wrap gap-1.5">
                      {l.parties.length === 0 && <span className="text-xs text-[var(--color-subtle-foreground)]">None yet.</span>}
                      {l.parties.map((p) => (
                        <Badge key={p.id} variant="neutral">
                          {p.name}
                          <button type="button" className="ml-1.5" aria-label={`Take ${p.name} off this list`} disabled={busy !== null} onClick={() => setConfirm({ title: `Take ${p.name} off this list?`, description: "New bills for this party will use the usual rates. Bills already entered are not changed.", body: { action: "setPartyPriceList", partyId: p.id, priceListId: null } })}>
                            ×
                          </button>
                        </Badge>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-end gap-2">
                      <div className="space-y-1 w-72 max-w-full">
                        <Label htmlFor={`pl-party-${l.id}`}>Add a party</Label>
                        <SearchCombobox
                          id={`pl-party-${l.id}`}
                          value={partyPick.id}
                          selectedLabel={partyPick.name}
                          placeholder="Type to search parties"
                          onSearch={searchParties}
                          onSelect={(val, opt) => setPartyPick({ id: val, name: opt?.label ?? "" })}
                        />
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!partyPick.id || busy === "party"}
                        onClick={async () => {
                          if (await post("party", { action: "setPartyPriceList", partyId: partyPick.id, priceListId: l.id }, "Party added to the list.")) setPartyPick({ id: "", name: "" });
                        }}
                      >
                        {busy === "party" ? "Saving..." : "Add party"}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          ))}
        </CardContent>
      </Card>

      {/* --------------------------------- Schemes -------------------------------- */}
      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Schemes</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-2 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
            <div className="space-y-1">
              <Label htmlFor="sc-name">Scheme name</Label>
              <Input id="sc-name" maxLength={60} placeholder="Diwali offer" value={scheme.name} onChange={(e) => setScheme({ ...scheme, name: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sc-kind">Kind</Label>
              <Select id="sc-kind" value={scheme.kind} onChange={(e) => setScheme({ ...scheme, kind: e.target.value as SchemeKind })}>
                {(Object.keys(KIND_LABEL) as SchemeKind[]).map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="sc-start">Starts</Label>
              <Input id="sc-start" type="date" value={scheme.startDate} onChange={(e) => setScheme({ ...scheme, startDate: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sc-end">Ends</Label>
              <Input id="sc-end" type="date" value={scheme.endDate} onChange={(e) => setScheme({ ...scheme, endDate: e.target.value })} />
            </div>
            {scheme.kind !== "bill_discount" && (
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="sc-item">Item</Label>
                <SearchCombobox
                  id="sc-item"
                  value={scheme.itemId}
                  selectedLabel={scheme.itemName}
                  placeholder="Type to search items"
                  onSearch={searchItems}
                  onSelect={(val, opt) => setScheme((s) => ({ ...s, itemId: val, itemName: opt?.label ?? "" }))}
                />
              </div>
            )}
            {scheme.kind !== "bill_discount" && (
              <div className="space-y-1">
                <Label htmlFor="sc-buy">{scheme.kind === "free_qty" ? "Quantity to buy" : "From quantity (optional)"}</Label>
                <Input id="sc-buy" inputMode="decimal" className="tabular-nums-money" value={scheme.buyQty} onChange={(e) => setScheme({ ...scheme, buyQty: e.target.value })} />
              </div>
            )}
            {scheme.kind === "free_qty" && (
              <div className="space-y-1">
                <Label htmlFor="sc-free">Free quantity</Label>
                <Input id="sc-free" inputMode="decimal" className="tabular-nums-money" value={scheme.freeQty} onChange={(e) => setScheme({ ...scheme, freeQty: e.target.value })} />
              </div>
            )}
            {scheme.kind !== "free_qty" && (
              <div className="space-y-1">
                <Label htmlFor="sc-pct">Percentage off</Label>
                <Input id="sc-pct" inputMode="decimal" className="tabular-nums-money" value={scheme.percent} onChange={(e) => setScheme({ ...scheme, percent: e.target.value })} />
              </div>
            )}
            {scheme.kind === "bill_discount" && (
              <div className="space-y-1">
                <Label htmlFor="sc-min">Bill of at least (₹, optional)</Label>
                <Input id="sc-min" inputMode="decimal" className="tabular-nums-money" value={scheme.minBill} onChange={(e) => setScheme({ ...scheme, minBill: e.target.value })} />
              </div>
            )}
            <Button size="sm" disabled={busy === "scheme"} onClick={() => void addScheme()}>
              {busy === "scheme" ? "Adding..." : "Add scheme"}
            </Button>
          </div>
        </CardContent>
        {schemes.length > 0 && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>What it gives</TableHead>
                <TableHead>Runs</TableHead>
                <TableHead>In use</TableHead>
                <TableHead className="text-right w-12"></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {schemes.map((s) => (
                <TableRow key={s.id}>
                  <TableCell className="font-medium">{s.name}</TableCell>
                  <TableCell>{describe(s)}</TableCell>
                  <TableCell className="whitespace-nowrap">
                    {formatDateDDMMYYYY(s.startDate)} to {formatDateDDMMYYYY(s.endDate)}
                  </TableCell>
                  <TableCell>
                    <input
                      type="checkbox"
                      aria-label={`${s.name} in use`}
                      checked={s.isActive}
                      disabled={busy === `sa-${s.id}`}
                      onChange={(e) => void post(`sa-${s.id}`, { action: "setSchemeActive", id: s.id, isActive: e.target.checked })}
                    />
                  </TableCell>
                  <TableCell className="text-right">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Delete ${s.name}`}
                      onClick={() => setConfirm({ title: "Delete this scheme?", description: `"${s.name}" will no longer be offered. Bills already saved are not changed.`, body: { action: "deleteScheme", id: s.id } })}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      <ConfirmDialog
        open={Boolean(confirm)}
        title={confirm?.title ?? ""}
        description={confirm?.description ?? ""}
        confirmLabel="Remove"
        variant="danger"
        busy={busy === "confirm"}
        onConfirm={() => {
          if (!confirm) return;
          void post("confirm", confirm.body, "Removed.").then(() => setConfirm(null));
        }}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}

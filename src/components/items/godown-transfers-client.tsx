"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateDDMMYYYY, formatQty, parseQtyToMilli } from "@/lib/accounting/money";
import type { GodownTransferDTO } from "@/lib/services/stock-depth";

interface Godown {
  id: string | null;
  name: string;
  isActive: boolean;
}

export function GodownTransfersClient({
  today,
  initialGodowns,
  initialTransfers,
}: {
  today: string;
  initialGodowns: Godown[];
  initialTransfers: GodownTransferDTO[];
}) {
  const [godowns, setGodowns] = React.useState(initialGodowns);
  const [transfers, setTransfers] = React.useState(initialTransfers);
  const [newName, setNewName] = React.useState("");
  const [form, setForm] = React.useState({ date: today, itemId: "", itemName: "", batchNo: "", from: "Main", to: "", qty: "", note: "" });
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [undo, setUndo] = React.useState<GodownTransferDTO | null>(null);
  const active = godowns.filter((g) => g.isActive);

  const post = async (key: string, body: Record<string, unknown>, ok: string) => {
    setBusy(key);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/stock", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) {
        setErr(data.error ?? "That could not be saved. Please try again.");
        return false;
      }
      setGodowns(data.godowns);
      setTransfers(data.transfers.rows);
      setMsg(ok);
      return true;
    } catch {
      setErr("That could not be saved. Check that the app is running and try again.");
      return false;
    } finally {
      setBusy(null);
    }
  };

  const searchItems = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/items?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { items: Array<{ id: string; name: string; unitCode: string; itemType: string }> };
    return data.items.filter((i) => i.itemType === "goods").map((it) => ({ value: it.id, label: `${it.name} (${it.unitCode})` }));
  }, []);

  const move = async () => {
    let qtyMilli = 0;
    try {
      qtyMilli = parseQtyToMilli(form.qty || "0");
    } catch {
      qtyMilli = 0;
    }
    if (!form.itemId || !form.to || qtyMilli <= 0) {
      setErr("Choose the item, the godown to move to, and a quantity greater than zero.");
      return;
    }
    const ok = await post(
      "move",
      { action: "transfer", transferDate: form.date, itemId: form.itemId, batchNo: form.batchNo.trim() || null, fromGodown: form.from, toGodown: form.to, qtyMilli, note: form.note.trim() || null },
      "Stock moved."
    );
    if (ok) setForm((f) => ({ ...f, itemId: "", itemName: "", batchNo: "", qty: "", note: "" }));
  };

  return (
    <div className="space-y-4">
      <div>
        <Link href="/items" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Items &amp; Stock</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Godowns and transfers</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Move stock from one godown to another. A transfer changes where the stock is kept, not how much you have or what it is worth.
        </p>
      </div>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      <Card>
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Godowns</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-2 space-y-3">
          <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
            {godowns.map((g) => (
              <label key={g.name} className="inline-flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={g.isActive}
                  disabled={!g.id || busy === `g-${g.id}`}
                  onChange={(e) => g.id && void post(`g-${g.id}`, { action: "setGodownActive", id: g.id, isActive: e.target.checked }, "Saved.")}
                />
                <span>{g.name}{!g.id ? " (always there)" : ""}</span>
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <div className="space-y-1">
              <Label htmlFor="gd-new">New godown</Label>
              <Input id="gd-new" className="w-56" maxLength={60} placeholder="Shop floor" value={newName} onChange={(e) => setNewName(e.target.value)} />
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={busy === "new"}
              onClick={async () => {
                if (await post("new", { action: "createGodown", name: newName }, "Godown added.")) setNewName("");
              }}
            >
              {busy === "new" ? "Adding..." : "Add godown"}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Move stock</CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-2 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
          <div className="space-y-1">
            <Label htmlFor="tr-date">Date</Label>
            <Input id="tr-date" type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          </div>
          <div className="space-y-1 lg:col-span-2">
            <Label htmlFor="tr-item">Item</Label>
            <SearchCombobox id="tr-item" value={form.itemId} selectedLabel={form.itemName} placeholder="Type to search items" onSearch={searchItems} onSelect={(val, opt) => setForm((f) => ({ ...f, itemId: val, itemName: opt?.label ?? "" }))} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="tr-batch">Batch (if any)</Label>
            <Input id="tr-batch" maxLength={60} value={form.batchNo} onChange={(e) => setForm({ ...form, batchNo: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="tr-from">From</Label>
            <Select id="tr-from" value={form.from} onChange={(e) => setForm({ ...form, from: e.target.value })}>
              {active.map((g) => (
                <option key={g.name} value={g.name}>{g.name}</option>
              ))}
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="tr-to">To</Label>
            <Select id="tr-to" value={form.to} onChange={(e) => setForm({ ...form, to: e.target.value })}>
              <option value="">Choose...</option>
              {active.filter((g) => g.name !== form.from).map((g) => (
                <option key={g.name} value={g.name}>{g.name}</option>
              ))}
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="tr-qty">Quantity</Label>
            <Input id="tr-qty" inputMode="decimal" className="tabular-nums-money" value={form.qty} onChange={(e) => setForm({ ...form, qty: e.target.value })} />
          </div>
          <Button disabled={busy === "move"} onClick={() => void move()}>
            {busy === "move" ? "Moving..." : "Move stock"}
          </Button>
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader>
          <CardTitle className="text-[var(--color-foreground)] font-semibold">Recent transfers</CardTitle>
        </CardHeader>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Date</TableHead>
              <TableHead>Item</TableHead>
              <TableHead>Batch</TableHead>
              <TableHead>From</TableHead>
              <TableHead>To</TableHead>
              <TableHead className="text-right">Qty</TableHead>
              <TableHead className="text-right w-16"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {transfers.length === 0 ? (
              <TableRow><TableCell colSpan={7} className="text-center py-6 text-[var(--color-muted-foreground)]">No transfers yet.</TableCell></TableRow>
            ) : (
              transfers.map((t) => (
                <TableRow key={t.id}>
                  <TableCell>{formatDateDDMMYYYY(t.transferDate)}</TableCell>
                  <TableCell className="font-medium">{t.itemName}</TableCell>
                  <TableCell>{t.batchNo || "—"}</TableCell>
                  <TableCell>{t.fromGodown}</TableCell>
                  <TableCell>{t.toGodown}</TableCell>
                  <TableCell className="tabular-nums-money">{formatQty(t.qtyMilli)}</TableCell>
                  <TableCell className="text-right">
                    <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Take back the transfer of ${t.itemName}`} onClick={() => setUndo(t)}>
                      <Undo2 className="h-3.5 w-3.5" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <ConfirmDialog
        open={Boolean(undo)}
        title="Take this transfer back?"
        description={undo ? `${formatQty(undo.qtyMilli)} of ${undo.itemName} will be shown in ${undo.fromGodown} again.` : ""}
        confirmLabel="Take it back"
        variant="danger"
        busy={busy === "undo"}
        onConfirm={() => {
          if (!undo) return;
          void post("undo", { action: "deleteTransfer", id: undo.id }, "Transfer taken back.").then(() => setUndo(null));
        }}
        onCancel={() => setUndo(null)}
      />
    </div>
  );
}

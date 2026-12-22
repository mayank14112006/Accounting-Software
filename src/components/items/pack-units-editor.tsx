"use client";

import * as React from "react";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { formatQty, parseQtyToMilli } from "@/lib/accounting/money";
import type { AltUnitDTO } from "@/lib/services/pricing";

/** Pack units of one item (for example 1 BOX = 12 PCS). Bills can then be entered in packs. */
export function PackUnitsEditor({
  itemId,
  baseUnitId,
  units,
}: {
  itemId: string;
  baseUnitId: string;
  units: Array<{ id: string; code: string }>;
}) {
  const [rows, setRows] = React.useState<AltUnitDTO[] | null>(null);
  const [unitId, setUnitId] = React.useState("");
  const [qty, setQty] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const baseCode = units.find((u) => u.id === baseUnitId)?.code ?? "";

  React.useEffect(() => {
    let active = true;
    setRows(null);
    fetch(`/api/pricing?view=altUnits&itemId=${encodeURIComponent(itemId)}`)
      .then((r) => (r.ok ? r.json() : { altUnits: [] }))
      .then((d) => {
        if (active) setRows(d.altUnits ?? []);
      })
      .catch(() => {
        if (active) setRows([]);
      });
    return () => {
      active = false;
    };
  }, [itemId]);

  const post = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/pricing", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Could not save. Please try again.");
        return false;
      }
      setRows(data.altUnits ?? []);
      return true;
    } catch {
      setError("Could not save. Check that the app is running and try again.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const add = async () => {
    let baseQtyMilli = 0;
    try {
      baseQtyMilli = parseQtyToMilli(qty || "0");
    } catch {
      baseQtyMilli = 0;
    }
    if (!unitId || baseQtyMilli <= 0) {
      setError(`Choose the pack unit and enter how many ${baseCode || "units"} it holds.`);
      return;
    }
    if (await post({ action: "setAltUnit", itemId, unitId, baseQtyMilli })) {
      setUnitId("");
      setQty("");
    }
  };

  return (
    <div className="space-y-2 border-t border-[var(--color-border)] pt-3">
      <div className="text-xs font-medium">Pack units</div>
      {rows === null ? (
        <p className="text-xs text-[var(--color-muted-foreground)]">Loading...</p>
      ) : rows.length === 0 ? (
        <p className="text-xs text-[var(--color-subtle-foreground)]">None. Add one to bill this item by the box, dozen or case.</p>
      ) : (
        <div className="space-y-1">
          {rows.map((r) => (
            <div key={r.id} className="flex items-center justify-between gap-2 text-xs">
              <span>
                1 {r.unitCode} = {formatQty(r.baseQtyMilli)} {baseCode}
              </span>
              <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Remove ${r.unitCode}`} disabled={busy} onClick={() => void post({ action: "deleteAltUnit", id: r.id, itemId })}>
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span>1</span>
        <Select className="h-8 w-28 text-xs" aria-label="Pack unit" value={unitId} onChange={(e) => setUnitId(e.target.value)}>
          <option value="">Unit...</option>
          {units
            .filter((u) => u.id !== baseUnitId)
            .map((u) => (
              <option key={u.id} value={u.id}>
                {u.code}
              </option>
            ))}
        </Select>
        <span>=</span>
        <Input className="h-8 w-24 text-xs tabular-nums-money" aria-label={`Number of ${baseCode} in one pack`} inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} />
        <span>{baseCode}</span>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void add()}>
          {busy ? "Saving..." : "Add pack unit"}
        </Button>
      </div>
      {error && <p role="alert" className="text-xs text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}

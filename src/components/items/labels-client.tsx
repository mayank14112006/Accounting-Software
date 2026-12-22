"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Printer, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { formatINR } from "@/lib/accounting/money";
import { canEncodeCode128, code128Bars } from "@/lib/print/code128";

interface ItemHit {
  id: string;
  name: string;
  sku: string | null;
  unitCode: string;
  saleRateTenK: number;
}

interface LabelRow extends ItemHit {
  copies: string;
}

const SIZES = {
  small: { label: "Small (38 x 25 mm)", w: 38, h: 25 },
  medium: { label: "Medium (50 x 30 mm)", w: 50, h: 30 },
  large: { label: "Large (70 x 40 mm)", w: 70, h: 40 },
} as const;

function Barcode({ code }: { code: string }) {
  if (!canEncodeCode128(code)) return null;
  const { bars, width } = code128Bars(code);
  return (
    <svg viewBox={`0 0 ${width} 30`} preserveAspectRatio="none" style={{ width: "100%", height: "9mm" }} role="img" aria-label={`Barcode ${code}`}>
      {bars.map(([x, w], i) => (
        <rect key={i} x={x} y={0} width={w} height={30} fill="#000" />
      ))}
    </svg>
  );
}

export function LabelsClient() {
  const [rows, setRows] = React.useState<LabelRow[]>([]);
  const [size, setSize] = React.useState<keyof typeof SIZES>("medium");
  const [showPrice, setShowPrice] = React.useState(true);
  const cache = React.useRef(new Map<string, ItemHit>());

  const searchItems = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/items?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { items: ItemHit[] };
    for (const it of data.items) cache.current.set(it.id, it);
    return data.items.map((it) => ({ value: it.id, label: `${it.name} (${it.unitCode})`, sublabel: it.sku ?? undefined }));
  }, []);

  const labels = rows.flatMap((r) => Array.from({ length: Math.min(200, Math.max(0, Number.parseInt(r.copies, 10) || 0)) }, (_, i) => ({ ...r, k: `${r.id}-${i}` })));
  const dims = SIZES[size];

  return (
    <div className="space-y-4">
      <div className="no-print">
        <Link href="/items" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Items &amp; Stock</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Print item labels</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Each label carries the item name, its code as a barcode and, if you want, the sale price. Give the item a code on the item form to get a barcode.
        </p>
      </div>

      <Card className="no-print">
        <CardContent className="p-4 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_200px_auto] gap-3 items-end">
            <div className="space-y-1">
              <Label htmlFor="lb-item">Add an item</Label>
              <SearchCombobox
                id="lb-item"
                value=""
                placeholder="Type to search items"
                onSearch={searchItems}
                onSelect={(val) => {
                  const it = cache.current.get(val);
                  if (it && !rows.some((r) => r.id === it.id)) setRows((p) => [...p, { ...it, copies: "1" }]);
                }}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="lb-size">Label size</Label>
              <Select id="lb-size" value={size} onChange={(e) => setSize(e.target.value as keyof typeof SIZES)}>
                {(Object.keys(SIZES) as Array<keyof typeof SIZES>).map((k) => (
                  <option key={k} value={k}>
                    {SIZES[k].label}
                  </option>
                ))}
              </Select>
            </div>
            <label className="inline-flex items-center gap-1.5 text-xs pb-2">
              <input type="checkbox" checked={showPrice} onChange={(e) => setShowPrice(e.target.checked)} />
              <span>Print the price</span>
            </label>
          </div>

          {rows.length > 0 && (
            <div className="space-y-1.5">
              {rows.map((r) => (
                <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 text-xs border-b border-[var(--color-border)] pb-1.5 last:border-0">
                  <span className="min-w-0 truncate">
                    {r.name}{" "}
                    <span className="text-[var(--color-subtle-foreground)]">{r.sku ? `· ${r.sku}` : "· no code, so no barcode"}</span>
                  </span>
                  <span className="flex items-center gap-2">
                    <Input className="h-8 w-20 text-xs tabular-nums-money" aria-label={`Number of labels for ${r.name}`} inputMode="numeric" value={r.copies} onChange={(e) => setRows((p) => p.map((x) => (x.id === r.id ? { ...x, copies: e.target.value } : x)))} />
                    <span>labels</span>
                    <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Remove ${r.name}`} onClick={() => setRows((p) => p.filter((x) => x.id !== r.id))}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </span>
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-end gap-3">
            <span className="text-xs text-[var(--color-muted-foreground)]">{labels.length} labels</span>
            <Button disabled={labels.length === 0} onClick={() => window.print()}>
              <Printer className="h-3.5 w-3.5" />
              <span>Print labels</span>
            </Button>
          </div>
        </CardContent>
      </Card>

      <div className="flex flex-wrap gap-[2mm] bg-white text-black p-2">
        {labels.map((l) => (
          <div
            key={l.k}
            style={{ width: `${dims.w}mm`, height: `${dims.h}mm`, border: "1px dashed #94a3b8", padding: "1.5mm", boxSizing: "border-box", overflow: "hidden", breakInside: "avoid", display: "flex", flexDirection: "column", justifyContent: "space-between" }}
          >
            <div style={{ fontSize: size === "small" ? 8 : 10, fontWeight: 600, lineHeight: 1.15, maxHeight: "2.4em", overflow: "hidden" }}>{l.name}</div>
            {l.sku && <Barcode code={l.sku} />}
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: size === "small" ? 7 : 9 }}>
              <span style={{ fontFamily: "monospace" }}>{l.sku ?? ""}</span>
              {showPrice && <span style={{ fontWeight: 700 }}>{formatINR(Math.round(l.saleRateTenK / 100))}</span>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

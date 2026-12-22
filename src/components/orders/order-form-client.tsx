"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { formatBps, formatINR, parseQtyToMilli, parseRateToTenK, parseRupeesToPaise } from "@/lib/accounting/money";
import { computeLineGst } from "@/lib/accounting/gst";
import { DEFAULT_ACTIVE_GST_RATE_BPS, LEGACY_GST_RATE_BPS } from "@/lib/constants/gst";

type DocType = "quotation" | "sales_order" | "delivery_challan" | "purchase_order" | "goods_receipt";
const LABELS: Record<DocType, { label: string; side: "sales" | "purchase" }> = {
  quotation: { label: "Quotation", side: "sales" },
  sales_order: { label: "Sales Order", side: "sales" },
  delivery_challan: { label: "Delivery Challan", side: "sales" },
  purchase_order: { label: "Purchase Order", side: "purchase" },
  goods_receipt: { label: "Goods Receipt", side: "purchase" },
};

interface SourceLine {
  itemId: string | null;
  itemName: string | null;
  description: string | null;
  qtyMilli: number;
  rateTenK: number;
  discountPaise: number;
  gstRateBps: number;
}

interface LineDraft {
  key: string;
  itemId: string;
  itemLabel: string;
  description: string;
  qty: string;
  rate: string;
  discount: string;
  gstRateBps: string;
}

interface ItemHit {
  id: string;
  name: string;
  unitCode: string;
  gstRateBps: number;
  saleRateTenK: number;
  purchaseRateTenK: number;
}

const newKey = () => Math.random().toString(36).slice(2, 10);
const emptyLine = (): LineDraft => ({ key: newKey(), itemId: "", itemLabel: "", description: "", qty: "1", rate: "0", discount: "0", gstRateBps: "1800" });

export function OrderFormClient({
  docType,
  source,
  preset = null,
  gstRateConfig,
}: {
  docType: DocType;
  source: { id: string; docNumber: string; partyId: string; partyName: string; lines: SourceLine[] } | null;
  /** Lines filled in from somewhere other than an earlier document (for example the reorder list). */
  preset?: { partyId: string; partyName: string; lines: SourceLine[]; note: string } | null;
  gstRateConfig?: { activeRatesBps: number[]; legacyRatesBps: number[] };
}) {
  const router = useRouter();
  const meta = LABELS[docType];
  const activeRates = gstRateConfig?.activeRatesBps ?? [...DEFAULT_ACTIVE_GST_RATE_BPS];
  const legacyRates = gstRateConfig?.legacyRatesBps ?? [...LEGACY_GST_RATE_BPS];
  const [docDate, setDocDate] = React.useState(() =>
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
  );
  const [validUntil, setValidUntil] = React.useState("");
  const start = source ?? preset;
  const [partyId, setPartyId] = React.useState(start?.partyId ?? "");
  const [partyName, setPartyName] = React.useState(start?.partyName ?? "");
  const [narration, setNarration] = React.useState("");
  const [lines, setLines] = React.useState<LineDraft[]>(() =>
    start && start.lines.length > 0
      ? start.lines.map((l) => ({
          key: newKey(),
          itemId: l.itemId ?? "",
          itemLabel: l.itemName ?? "",
          description: l.description ?? "",
          qty: String(l.qtyMilli / 1000),
          rate: String(l.rateTenK / 10000),
          discount: String(l.discountPaise / 100),
          gstRateBps: String(l.gstRateBps),
        }))
      : [emptyLine()]
  );
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const itemCache = React.useRef(new Map<string, ItemHit>());

  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { parties: Array<{ id: string; name: string; type: string }> };
    return data.parties.map((p) => ({ value: p.id, label: p.name, sublabel: p.type }));
  }, []);
  const searchItems = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/items?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { items: ItemHit[] };
    for (const it of data.items) itemCache.current.set(it.id, it);
    return data.items.map((it) => ({ value: it.id, label: `${it.name} (${it.unitCode})` }));
  }, []);

  const patch = (key: string, p: Partial<LineDraft>) => setLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...p } : l)));

  const computed = lines.map((l) => {
    try {
      return computeLineGst({
        qtyMilli: Math.max(0, parseQtyToMilli(l.qty || "0")),
        rateTenK: Math.max(0, parseRateToTenK(l.rate || "0")),
        discountPaise: Math.max(0, parseRupeesToPaise(l.discount || "0")),
        gstRateBps: Number.parseInt(l.gstRateBps || "0", 10) || 0,
        isInterstate: false,
      });
    } catch {
      return null;
    }
  });
  const taxable = computed.reduce((s, c) => s + (c?.taxableValuePaise ?? 0), 0);
  const tax = computed.reduce((s, c) => s + (c?.totalTaxPaise ?? 0), 0);

  const save = async () => {
    setError(null);
    if (!partyId) {
      setError("Choose a party.");
      return;
    }
    setSaving(true);
    try {
      const body = {
        action: "create",
        docType,
        docDate,
        partyId,
        sourceDocId: source?.id ?? null,
        validUntil: docType === "quotation" && validUntil ? validUntil : null,
        narration: narration.trim() || null,
        lines: lines.map((l) => ({
          itemId: l.itemId || null,
          description: l.description.trim() || l.itemLabel || null,
          qtyMilli: parseQtyToMilli(l.qty || "0"),
          rateTenK: parseRateToTenK(l.rate || "0"),
          discountPaise: parseRupeesToPaise(l.discount || "0"),
          gstRateBps: Number.parseInt(l.gstRateBps || "0", 10) || 0,
        })),
      };
      const res = await fetch("/api/trade-docs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Could not save. Please check the lines and try again.");
        return;
      }
      router.push(`/orders/${data.doc.id}`);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <Link href={`/orders?type=${docType}`} className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Quotations &amp; Orders</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">New {meta.label}</h1>
        {preset && !source && <p className="text-sm text-[var(--color-muted-foreground)]">{preset.note}</p>}
        {source && (
          <p className="text-sm text-[var(--color-muted-foreground)]">
            Made from {source.docNumber}. The lines show what is still pending; change the quantities if only part is being {docType === "goods_receipt" ? "received" : docType === "delivery_challan" ? "sent" : "ordered"}.
          </p>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]">
          {error}
        </div>
      )}

      <Card>
        <CardContent className="p-4 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div className="space-y-1">
              <Label htmlFor="od-date">Date</Label>
              <Input id="od-date" type="date" value={docDate} onChange={(e) => setDocDate(e.target.value)} />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="od-party">{meta.side === "sales" ? "Customer" : "Supplier"}</Label>
              <SearchCombobox
                id="od-party"
                value={partyId}
                selectedLabel={partyName}
                placeholder="Type to search parties"
                disabled={Boolean(source)}
                onSearch={searchParties}
                onSelect={(val, opt) => {
                  setPartyId(val);
                  setPartyName(opt?.label ?? "");
                }}
              />
            </div>
            {docType === "quotation" && (
              <div className="space-y-1">
                <Label htmlFor="od-valid">Valid until</Label>
                <Input id="od-valid" type="date" value={validUntil} onChange={(e) => setValidUntil(e.target.value)} />
              </div>
            )}
          </div>

          <div className="overflow-x-auto border border-[var(--color-border)] rounded-[6px]">
            <table className="w-full text-xs border-collapse">
              <thead className="bg-[var(--color-surface-muted)] border-b border-[var(--color-border)]">
                <tr>
                  <th className="p-2 text-left">Item</th>
                  <th className="p-2 text-right w-24">Qty</th>
                  <th className="p-2 text-right w-28">Rate</th>
                  <th className="p-2 text-right w-24">Discount</th>
                  <th className="p-2 text-left w-24">GST %</th>
                  <th className="p-2 text-right w-28">Total</th>
                  <th className="p-2 w-10"></th>
                </tr>
              </thead>
              <tbody>
                {lines.map((l, idx) => (
                  <tr key={l.key} className="border-b border-[var(--color-border)] last:border-0">
                    <td className="p-1.5 min-w-[220px]">
                      <SearchCombobox
                        value={l.itemId}
                        selectedLabel={l.itemLabel}
                        placeholder="Type to search items"
                        inputClassName="h-8 text-xs"
                        onSearch={searchItems}
                        onSelect={(val) => {
                          const it = itemCache.current.get(val);
                          if (!it) {
                            patch(l.key, { itemId: "", itemLabel: "" });
                            return;
                          }
                          patch(l.key, {
                            itemId: it.id,
                            itemLabel: `${it.name} (${it.unitCode})`,
                            description: it.name,
                            rate: String((meta.side === "sales" ? it.saleRateTenK : it.purchaseRateTenK) / 10000),
                            gstRateBps: String(it.gstRateBps),
                          });
                        }}
                      />
                    </td>
                    <td className="p-1.5">
                      <Input className="h-8 text-xs tabular-nums-money" aria-label={`Line ${idx + 1} quantity`} inputMode="decimal" value={l.qty} onChange={(e) => patch(l.key, { qty: e.target.value })} />
                    </td>
                    <td className="p-1.5">
                      <Input className="h-8 text-xs tabular-nums-money" aria-label={`Line ${idx + 1} rate`} inputMode="decimal" value={l.rate} onChange={(e) => patch(l.key, { rate: e.target.value })} />
                    </td>
                    <td className="p-1.5">
                      <Input className="h-8 text-xs tabular-nums-money" aria-label={`Line ${idx + 1} discount`} inputMode="decimal" value={l.discount} onChange={(e) => patch(l.key, { discount: e.target.value })} />
                    </td>
                    <td className="p-1.5">
                      <Select className="h-8 text-xs" aria-label={`Line ${idx + 1} GST`} value={l.gstRateBps} onChange={(e) => patch(l.key, { gstRateBps: e.target.value })}>
                        {[...activeRates, ...legacyRates.filter((b) => !activeRates.includes(b))].map((bps) => (
                          <option key={bps} value={String(bps)}>
                            {formatBps(bps)}
                          </option>
                        ))}
                        {![...activeRates, ...legacyRates].includes(Number(l.gstRateBps)) && <option value={l.gstRateBps}>{formatBps(Number(l.gstRateBps) || 0)}</option>}
                      </Select>
                    </td>
                    <td className="p-1.5 tabular-nums-money font-medium whitespace-nowrap">
                      {computed[idx] ? formatINR(computed[idx]!.lineTotalPaise, { showSymbol: false }) : "—"}
                    </td>
                    <td className="p-1.5 text-center">
                      <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Delete line ${idx + 1}`} disabled={lines.length <= 1} onClick={() => setLines((p) => p.filter((x) => x.key !== l.key))}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
            <Button variant="outline" size="sm" onClick={() => setLines((p) => [...p, emptyLine()])}>
              <Plus className="h-3.5 w-3.5" />
              <span>Add line</span>
            </Button>
            <div className="w-full sm:w-72 space-y-1 text-sm border border-[var(--color-border)] rounded-[6px] p-3">
              <div className="flex justify-between">
                <span className="text-[var(--color-muted-foreground)]">Before tax</span>
                <span className="tabular-nums-money">{formatINR(taxable)}</span>
              </div>
              <div className="flex justify-between text-xs">
                <span className="text-[var(--color-muted-foreground)]">GST</span>
                <span className="tabular-nums-money">{formatINR(tax)}</span>
              </div>
              <div className="flex justify-between font-semibold border-t border-[var(--color-border)] pt-1.5">
                <span>Total</span>
                <span className="tabular-nums-money text-[var(--color-primary)]">{formatINR(taxable + tax)}</span>
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="od-narr">Notes</Label>
            <Textarea id="od-narr" rows={2} maxLength={500} value={narration} onChange={(e) => setNarration(e.target.value)} />
          </div>

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--color-border)]">
            <Link href={`/orders?type=${docType}`}>
              <Button variant="outline">Cancel</Button>
            </Link>
            <Button onClick={() => void save()} disabled={saving}>
              {saving ? "Saving..." : `Save ${meta.label}`}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeft, Plus, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { en } from "@/lib/i18n/en";
import { GST_RATE_BPS_OPTIONS } from "@/lib/constants/gst";
import {
  formatBps,
  formatINR,
  parseQtyToMilli,
  parseRateToTenK,
  parseRupeesToPaise,
} from "@/lib/accounting/money";
import { computeInvoiceTotals, computeLineGst, isInterstateSupply } from "@/lib/accounting/gst";

interface PartyOption {
  id: string;
  name: string;
  stateCode: string;
}

interface ItemOption {
  id: string;
  name: string;
  hsnSac: string | null;
  gstRateBps: number;
  baseUnitId: string;
}

interface UnitOption {
  id: string;
  code: string;
}

interface EditableLine {
  itemId: string;
  name: string;
  hsnSac: string;
  qty: string;
  rate: string;
  discount: string;
  gstRateBps: string;
  confidence: number;
}

interface BillReviewClientProps {
  initialBatch: {
    id: string;
    fileName: string;
    mimeType: string;
    status: string;
    errorMessage: string | null;
  };
  initialDoc: {
    id: string;
    documentKind: string;
    aiTotalPaise: number | null;
    computedTotalPaise: number | null;
    hasTotalMismatch: boolean;
    duplicateOfVoucherId: string | null;
    matchedPartyId: string | null;
    reviewStatus: string;
    postedVoucherId: string | null;
    parsedBill: {
      partyName?: string | null;
      partyGstin?: string | null;
      billNumber?: string | null;
      billDate?: string | null;
      placeOfSupplyStateCode?: string | null;
      lines: Array<{
        name: string;
        hsnSac?: string | null;
        qty: number;
        rate: number;
        discount?: number;
        gstRatePercent?: number;
        confidence?: number;
      }>;
      confidence?: {
        partyName?: number;
        partyGstin?: number;
        billNumber?: number;
        billDate?: number;
        extractedTotal?: number;
      };
    } | null;
    lineMatches: Array<{ itemId: string | null; score: number }>;
  };
  businessStateCode: string;
  initialParties: PartyOption[];
  initialItems: ItemOption[];
  units: UnitOption[];
}

export function BillReviewClient({
  initialBatch,
  initialDoc,
  businessStateCode,
  initialParties,
  initialItems,
  units,
}: BillReviewClientProps) {
  const router = useRouter();
  const [batch, setBatch] = React.useState(initialBatch);
  const [doc, setDoc] = React.useState(initialDoc);
  const [parties, setParties] = React.useState(initialParties);
  const [items, setItems] = React.useState(initialItems);

  const [voucherType, setVoucherType] = React.useState<"purchase" | "sales">(
    initialDoc.documentKind === "sales_bill" ? "sales" : "purchase"
  );
  const [partyId, setPartyId] = React.useState(initialDoc.matchedPartyId ?? "");
  const [billNumber, setBillNumber] = React.useState(initialDoc.parsedBill?.billNumber ?? "");
  const [billDate, setBillDate] = React.useState(
    initialDoc.parsedBill?.billDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDoc.parsedBill.billDate)
      ? initialDoc.parsedBill.billDate
      : new Date().toISOString().slice(0, 10)
  );
  const [lines, setLines] = React.useState<EditableLine[]>(() => {
    if (!initialDoc.parsedBill?.lines?.length) {
      return [{ itemId: "", name: "", hsnSac: "", qty: "1", rate: "0", discount: "0", gstRateBps: "1800", confidence: 1 }];
    }
    return initialDoc.parsedBill.lines.map((l, idx) => ({
      itemId: initialDoc.lineMatches[idx]?.itemId ?? "",
      name: l.name,
      hsnSac: l.hsnSac ?? "",
      qty: String(l.qty),
      rate: String(l.rate),
      discount: String(l.discount ?? 0),
      gstRateBps: String(Math.round((l.gstRatePercent ?? 0) * 100)),
      confidence: l.confidence ?? 0.7,
    }));
  });

  const [pdfPassword, setPdfPassword] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Poll while background extraction job runs
  React.useEffect(() => {
    if (batch.status !== "uploaded" && batch.status !== "reading") return;
    const timer = setInterval(async () => {
      const res = await fetch(`/api/uploads/bills/${batch.id}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setBatch(data.batch);
      setDoc(data.doc);
      if (data.batch.status === "ready_to_review" && data.doc.parsedBill) {
        setPartyId(data.doc.matchedPartyId ?? "");
        setBillNumber(data.doc.parsedBill.billNumber ?? "");
        if (data.doc.parsedBill.billDate && /^\d{4}-\d{2}-\d{2}$/.test(data.doc.parsedBill.billDate)) {
          setBillDate(data.doc.parsedBill.billDate);
        }
        setLines(
          data.doc.parsedBill.lines.map((l: { name: string; hsnSac?: string | null; qty: number; rate: number; discount?: number; gstRatePercent?: number; confidence?: number }, i: number) => ({
            itemId: data.doc.lineMatches[i]?.itemId ?? "",
            name: l.name,
            hsnSac: l.hsnSac ?? "",
            qty: String(l.qty),
            rate: String(l.rate),
            discount: String(l.discount ?? 0),
            gstRateBps: String(Math.round((l.gstRatePercent ?? 0) * 100)),
            confidence: l.confidence ?? 0.7,
          }))
        );
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [batch.status, batch.id]);

  const selectedParty = parties.find((p) => p.id === partyId);
  const isInterstate = isInterstateSupply(
    businessStateCode,
    selectedParty?.stateCode ?? doc.parsedBill?.placeOfSupplyStateCode ?? businessStateCode
  );

  const computedTotals = React.useMemo(() => {
    const res = lines.map((l) => {
      try {
        return computeLineGst({
          qtyMilli: Math.max(0, parseQtyToMilli(l.qty || "0")),
          rateTenK: Math.max(0, parseRateToTenK(l.rate || "0")),
          discountPaise: Math.max(0, parseRupeesToPaise(l.discount || "0")),
          gstRateBps: Number.parseInt(l.gstRateBps || "0", 10) || 0,
          isInterstate,
        });
      } catch {
        return {
          grossAmountPaise: 0,
          discountPaise: 0,
          taxableValuePaise: 0,
          cgstPaise: 0,
          sgstPaise: 0,
          igstPaise: 0,
          cessPaise: 0,
          totalTaxPaise: 0,
          lineTotalPaise: 0,
        };
      }
    });
    return computeInvoiceTotals(res, true);
  }, [lines, isInterstate]);

  const handleRetry = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/uploads/bills/${batch.id}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pdfPassword || undefined }),
      });
      setPdfPassword("");
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Retry failed");
        return;
      }
      setBatch(data.batch);
      setDoc(data.doc);
    } finally {
      setBusy(false);
    }
  };

  const quickCreateParty = async () => {
    const name = doc.parsedBill?.partyName?.trim();
    if (!name) return;
    setError(null);
    const res = await fetch("/api/parties", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: voucherType === "purchase" ? "supplier" : "customer",
        name,
        gstin: null,
        pan: null,
        gstRegistrationType: "unregistered",
        stateCode: doc.parsedBill?.placeOfSupplyStateCode || businessStateCode,
        creditLimitPaise: 0,
        creditDays: 30,
        openingBalancePaise: 0,
        openingBalanceSide: voucherType === "purchase" ? "cr" : "dr",
        isActive: true,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error ?? "Could not create party");
      return;
    }
    setParties((prev) => [...prev, data.party]);
    setPartyId(data.party.id);
  };

  const quickCreateItem = async (idx: number) => {
    const line = lines[idx]!;
    const unitId = units.find((u) => u.code === "PCS")?.id ?? units[0]?.id;
    if (!unitId || !line.name.trim()) return;
    const res = await fetch("/api/items", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: line.name.trim(),
        hsnSac: /^\d{4}(\d{2}(\d{2})?)?$/.test(line.hsnSac) ? line.hsnSac : null,
        itemType: "goods",
        taxability: "taxable",
        gstRateBps: Number.parseInt(line.gstRateBps || "1800", 10) || 1800,
        cessRateBps: 0,
        baseUnitId: unitId,
        saleRateTenK: parseRateToTenK(line.rate || "0"),
        purchaseRateTenK: parseRateToTenK(line.rate || "0"),
        isTaxInclusiveSale: false,
        isTaxInclusivePurchase: false,
        openingQtyMilli: 0,
        openingRateTenK: 0,
        lowStockMilli: 0,
        isActive: true,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      setError(data.error ?? "Could not create item");
      return;
    }
    setItems((prev) => [...prev, data.item]);
    setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, itemId: data.item.id } : x)));
  };

  const handlePost = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/uploads/bills/${batch.id}/post`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          voucherType,
          partyId,
          voucherDate: billDate,
          partyBillNo: billNumber || null,
          lines: lines.map((l) => ({
            itemId: l.itemId || null,
            description: l.name || null,
            hsnSac: l.hsnSac || null,
            qtyMilli: parseQtyToMilli(l.qty || "1"),
            rateTenK: parseRateToTenK(l.rate || "0"),
            discountPaise: parseRupeesToPaise(l.discount || "0"),
            gstRateBps: Number.parseInt(l.gstRateBps || "0", 10) || 0,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to post bill");
        return;
      }
      router.push(`/vouchers/${data.voucher.id}`);
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  const isPdf = batch.mimeType === "application/pdf" || batch.fileName.toLowerCase().endsWith(".pdf");
  const needsPassword = batch.errorMessage?.includes("PASSWORD_");

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <Link href="/uploads" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)]">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{en.uploads.title}</span>
          </Link>
          <div className="flex items-center gap-2 mt-1">
            <h1 className="text-lg font-semibold tracking-tight">{batch.fileName}</h1>
            <Badge
              variant={
                batch.status === "posted"
                  ? "success"
                  : batch.status === "failed_retry"
                    ? "danger"
                    : "warning"
              }
            >
              {en.uploads.statuses[batch.status as keyof typeof en.uploads.statuses] ?? batch.status}
            </Badge>
          </div>
        </div>

        <Button variant="outline" size="sm" onClick={() => void handleRetry()} disabled={busy}>
          <RefreshCw className="h-3.5 w-3.5" />
          <span>Retry AI reading</span>
        </Button>
      </div>

      {batch.errorMessage && (
        <div className="rounded-[6px] border border-[#fde68a] bg-[var(--color-warning-soft)] px-3 py-2 text-xs text-[var(--color-warning)] flex flex-wrap items-center justify-between gap-2">
          <span>{batch.errorMessage}</span>
          {needsPassword && (
            <div className="flex items-center gap-2">
              <Input
                type="password"
                autoComplete="off"
                placeholder="PDF password"
                className="h-7 w-40 bg-white text-xs"
                value={pdfPassword}
                onChange={(e) => setPdfPassword(e.target.value)}
              />
              <Button size="sm" className="h-7" onClick={() => void handleRetry()}>
                Unlock & Retry
              </Button>
            </div>
          )}
        </div>
      )}

      {doc.hasTotalMismatch && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)] flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            AI extracted total ({doc.aiTotalPaise !== null ? formatINR(doc.aiTotalPaise) : "—"}) differs from code-recomputed total ({doc.computedTotalPaise !== null ? formatINR(doc.computedTotalPaise) : "—"}). Please verify every line before posting.
          </span>
        </div>
      )}

      {doc.duplicateOfVoucherId && (
        <div className="rounded-[6px] border border-[#fde68a] bg-[var(--color-warning-soft)] px-3 py-2 text-xs text-[var(--color-warning)]">
          Possible duplicate bill: same party and bill number already exist.{" "}
          <Link href={`/vouchers/${doc.duplicateOfVoucherId}`} className="underline font-medium">
            View existing voucher
          </Link>
        </div>
      )}

      {error && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {error}
        </div>
      )}

      {/* Side-by-side Document Preview + Editable Extracted Data */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Left: Original Document */}
        <Card className="overflow-hidden min-h-[480px] flex flex-col">
          <CardHeader className="border-b border-[var(--color-border)] py-2.5">
            <CardTitle className="text-xs font-semibold text-[var(--color-foreground)]">
              Original Document
            </CardTitle>
          </CardHeader>
          <div className="flex-1 bg-[var(--color-surface-muted)] flex items-center justify-center p-2">
            {isPdf ? (
              <iframe
                src={`/api/uploads/bills/${batch.id}/file`}
                className="w-full h-[520px] bg-white rounded"
                title={batch.fileName}
              />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={`/api/uploads/bills/${batch.id}/file`}
                alt={batch.fileName}
                className="max-h-[560px] w-auto object-contain rounded"
              />
            )}
          </div>
        </Card>

        {/* Right: Review & Post Form */}
        <Card>
          <CardHeader className="border-b border-[var(--color-border)] py-2.5">
            <CardTitle className="text-xs font-semibold text-[var(--color-foreground)]">
              Extracted Data (Review & Confirm)
            </CardTitle>
          </CardHeader>
          <CardContent className="p-4 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <Label>Voucher type</Label>
                <Select value={voucherType} onChange={(e) => setVoucherType(e.target.value as "purchase" | "sales")}>
                  <option value="purchase">Purchase Invoice</option>
                  <option value="sales">Sales Invoice</option>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>Bill date</Label>
                <Input type="date" value={billDate} onChange={(e) => setBillDate(e.target.value)} />
              </div>
              <div className="space-y-1 sm:col-span-2">
                <div className="flex items-center justify-between">
                  <Label>
                    Party{" "}
                    {doc.parsedBill?.partyName && (
                      <span className="text-[11px] text-[var(--color-subtle-foreground)]">
                        (AI read: {doc.parsedBill.partyName})
                      </span>
                    )}
                  </Label>
                  {!partyId && doc.parsedBill?.partyName && (
                    <Button variant="ghost" size="sm" className="h-6 text-[11px]" onClick={() => void quickCreateParty()}>
                      <Plus className="h-3 w-3" />
                      <span>Create party</span>
                    </Button>
                  )}
                </div>
                <Select value={partyId} onChange={(e) => setPartyId(e.target.value)}>
                  <option value="">Select party...</option>
                  {parties.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </Select>
              </div>
              <div className="space-y-1">
                <Label>Bill number</Label>
                <Input value={billNumber} onChange={(e) => setBillNumber(e.target.value)} />
              </div>
              <div className="space-y-1">
                <Label>AI GSTIN</Label>
                <Input readOnly value={doc.parsedBill?.partyGstin ?? "—"} className="font-mono text-xs bg-[var(--color-surface-muted)]" />
              </div>
            </div>

            {/* Editable Lines */}
            <div className="space-y-2">
              {lines.map((line, idx) => {
                const lowConf = line.confidence < 0.8;
                return (
                  <div
                    key={idx}
                    className={`rounded-[6px] border p-2.5 space-y-2 ${
                      lowConf
                        ? "border-[#f59e0b] bg-[var(--color-warning-soft)]/30"
                        : "border-[var(--color-border)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <Select
                        className="h-7 text-xs flex-1"
                        value={line.itemId}
                        onChange={(e) =>
                          setLines((p) => p.map((x, i) => (i === idx ? { ...x, itemId: e.target.value } : x)))
                        }
                      >
                        <option value="">Match item (optional)...</option>
                        {items.map((it) => (
                          <option key={it.id} value={it.id}>{it.name}</option>
                        ))}
                      </Select>
                      {!line.itemId && line.name && (
                        <Button variant="ghost" size="sm" className="h-7 text-[11px]" onClick={() => void quickCreateItem(idx)}>
                          <Plus className="h-3 w-3" />
                          <span>Create item</span>
                        </Button>
                      )}
                    </div>
                    <div className="grid grid-cols-5 gap-2">
                      <Input className="col-span-2 h-7 text-xs" placeholder="Item name" value={line.name} onChange={(e) => setLines((p) => p.map((x, i) => (i === idx ? { ...x, name: e.target.value } : x)))} />
                      <Input className="h-7 text-xs tabular-nums-money" placeholder="Qty" value={line.qty} onChange={(e) => setLines((p) => p.map((x, i) => (i === idx ? { ...x, qty: e.target.value } : x)))} />
                      <Input className="h-7 text-xs tabular-nums-money" placeholder="Rate" value={line.rate} onChange={(e) => setLines((p) => p.map((x, i) => (i === idx ? { ...x, rate: e.target.value } : x)))} />
                      <Select className="h-7 text-xs" value={line.gstRateBps} onChange={(e) => setLines((p) => p.map((x, i) => (i === idx ? { ...x, gstRateBps: e.target.value } : x)))}>
                        {GST_RATE_BPS_OPTIONS.map((bps) => (
                          <option key={bps} value={String(bps)}>{formatBps(bps)}</option>
                        ))}
                      </Select>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Code-recomputed summary */}
            <div className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)]/30 p-3 text-xs space-y-1">
              <div className="flex justify-between">
                <span>Taxable Value (recomputed)</span>
                <span className="tabular-nums">{formatINR(computedTotals.taxableTotalPaise)}</span>
              </div>
              {computedTotals.cgstTotalPaise > 0 && (
                <div className="flex justify-between">
                  <span>CGST + SGST</span>
                  <span className="tabular-nums">
                    {formatINR(computedTotals.cgstTotalPaise + computedTotals.sgstTotalPaise)}
                  </span>
                </div>
              )}
              {computedTotals.igstTotalPaise > 0 && (
                <div className="flex justify-between">
                  <span>IGST</span>
                  <span className="tabular-nums">{formatINR(computedTotals.igstTotalPaise)}</span>
                </div>
              )}
              <div className="flex justify-between font-semibold text-sm pt-1 border-t border-[var(--color-border)]">
                <span>Grand Total (code)</span>
                <span className="tabular-nums text-[var(--color-primary)]">
                  {formatINR(computedTotals.grandTotalPaise)}
                </span>
              </div>
            </div>

            <div className="flex justify-end gap-2">
              {doc.reviewStatus === "posted" && doc.postedVoucherId ? (
                <Link href={`/vouchers/${doc.postedVoucherId}`}>
                  <Button size="sm">View posted voucher</Button>
                </Link>
              ) : (
                <Button onClick={() => void handlePost()} disabled={busy || !partyId}>
                  {busy ? en.common.saving : "Confirm & Post Bill"}
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Plus,
  RefreshCw,
  RotateCw,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { CustomFieldInput, customValuesForSave, initialCustomValues, type CustomFieldDef } from "@/components/ui/custom-field-input";
import { Select } from "@/components/ui/select";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { en } from "@/lib/i18n/en";
import { DEFAULT_ACTIVE_GST_RATE_BPS, INDIAN_STATES, LEGACY_GST_RATE_BPS } from "@/lib/constants/gst";
import {
  formatBps,
  formatINR,
  parseQtyToMilli,
  parseRateToTenK,
  parseRupeesToPaise,
} from "@/lib/accounting/money";
import { getTodayIST } from "@/lib/accounting/dates";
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
  purchaseRateTenK?: number;
  saleRateTenK?: number;
}

interface AccountOption {
  id: string;
  name: string;
  groupName: string;
}

interface UnitOption {
  id: string;
  code: string;
  name?: string;
}

interface QueueBatch {
  id: string;
  fileName: string;
  status: string;
}

interface BBox {
  x: number; // 0..100 %
  y: number;
  w: number;
  h: number;
}

interface EditableLine {
  key: string;
  itemId: string;
  accountId: string;
  name: string;
  hsnSac: string;
  qty: string;
  rate: string;
  discount: string;
  gstRateBps: string;
  confidence: number;
  bbox?: BBox;
  /** Which read line this row started from (absent for rows added by hand). */
  sourceIndex?: number;
  /** The business's own line fields, as typed. */
  custom?: Record<string, string>;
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
        bbox?: BBox;
      }>;
      confidence?: {
        partyName?: number;
        partyGstin?: number;
        billNumber?: number;
        billDate?: number;
        extractedTotal?: number;
      };
      fieldBoxes?: Record<string, BBox>;
    } | null;
    lineMatches: Array<{ itemId: string | null; score: number; accountId?: string | null; learned?: boolean }>;
    learnedLineCount?: number;
    refs?: { parties: PartyOption[]; items: ItemOption[]; accounts: AccountOption[] };
  };
  businessStateCode: string;
  initialParties: PartyOption[];
  initialItems: ItemOption[];
  initialPurchaseAccounts?: AccountOption[];
  initialSalesAccounts?: AccountOption[];
  gstRateConfig?: { activeRatesBps: number[]; legacyRatesBps: number[] };
  units: UnitOption[];
  queueBatches?: QueueBatch[];
  /** The kinds of bill this person may post from here. */
  canPostTypes?: Array<"purchase" | "sales">;
  /** The business's own fields from Settings > Customise, for each kind of bill this screen can post. */
  ownFields?: Record<"purchase" | "sales", { header: CustomFieldDef[]; line: CustomFieldDef[] }>;
}

function makeEmptyLine(): EditableLine {
  return {
    key: Math.random().toString(36).slice(2, 10),
    itemId: "",
    accountId: "",
    name: "",
    hsnSac: "",
    qty: "1",
    rate: "0",
    discount: "0",
    gstRateBps: "1800",
    confidence: 1,
  };
}

export function BillReviewClient({
  initialBatch,
  initialDoc,
  businessStateCode,
  initialParties,
  initialItems,
  initialPurchaseAccounts = [],
  initialSalesAccounts = [],
  gstRateConfig,
  units,
  queueBatches = [],
  ownFields,
  canPostTypes = ["purchase", "sales"],
}: BillReviewClientProps) {
  const router = useRouter();
  const [headerValues, setHeaderValues] = React.useState<Record<string, string>>({});
  const [batch, setBatch] = React.useState(initialBatch);
  const [doc, setDoc] = React.useState(initialDoc);

  const partyCacheRef = React.useRef<Map<string, PartyOption>>(
    new Map([...initialParties, ...(initialDoc.refs?.parties ?? [])].map((p) => [p.id, p]))
  );
  const itemCacheRef = React.useRef<Map<string, ItemOption>>(
    new Map([...initialItems, ...(initialDoc.refs?.items ?? [])].map((i) => [i.id, i]))
  );
  const accountCacheRef = React.useRef<Map<string, AccountOption>>(
    new Map(
      [...initialPurchaseAccounts, ...initialSalesAccounts, ...(initialDoc.refs?.accounts ?? [])].map((a) => [a.id, a])
    )
  );

  const [partyList, setPartyList] = React.useState<PartyOption[]>(initialParties);
  const [itemList, setItemList] = React.useState<ItemOption[]>(initialItems);

  const [voucherType, setVoucherType] = React.useState<"purchase" | "sales">(
    initialDoc.documentKind === "sales_bill" ? "sales" : "purchase"
  );
  const headerDefs = ownFields?.[voucherType]?.header ?? [];
  const lineDefs = ownFields?.[voucherType]?.line ?? [];
  const [partyId, setPartyId] = React.useState(initialDoc.matchedPartyId ?? "");
  const [placeOfSupply, setPlaceOfSupply] = React.useState(
    initialDoc.parsedBill?.placeOfSupplyStateCode || businessStateCode
  );
  const [billNumber, setBillNumber] = React.useState(initialDoc.parsedBill?.billNumber ?? "");
  const [billDate, setBillDate] = React.useState(
    initialDoc.parsedBill?.billDate && /^\d{4}-\d{2}-\d{2}$/.test(initialDoc.parsedBill.billDate)
      ? initialDoc.parsedBill.billDate
      : getTodayIST()
  );
  const [lines, setLines] = React.useState<EditableLine[]>(() => {
    if (!initialDoc.parsedBill?.lines?.length) {
      return [makeEmptyLine()];
    }
    return initialDoc.parsedBill.lines.map((l, idx) => ({
      key: `ln_${idx}_${Math.random().toString(36).slice(2, 7)}`,
      itemId: initialDoc.lineMatches[idx]?.itemId ?? "",
      accountId: initialDoc.lineMatches[idx]?.accountId ?? "",
      sourceIndex: idx,
      name: l.name,
      hsnSac: l.hsnSac ?? "",
      qty: String(l.qty),
      rate: String(l.rate),
      discount: String(l.discount ?? 0),
      gstRateBps: String(Math.round((l.gstRatePercent ?? 0) * 100)),
      confidence: l.confidence ?? 0.7,
      bbox: l.bbox,
    }));
  });

  // Image viewer state (zoom, rotate, pan, active field highlight)
  const [zoom, setZoom] = React.useState(1);
  const [rotation, setRotation] = React.useState(0);
  const [pan, setPan] = React.useState({ x: 0, y: 0 });
  const dragStartRef = React.useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const [activeField, setActiveField] = React.useState<string | null>(null);
  const [highlightBox, setHighlightBox] = React.useState<BBox | null>(null);

  // Inline create dialogs (stay on screen without losing form data)
  const [createPartyOpen, setCreatePartyOpen] = React.useState(false);
  const [newPartyName, setNewPartyName] = React.useState(initialDoc.parsedBill?.partyName ?? "");
  const [newPartyGstin, setNewPartyGstin] = React.useState(initialDoc.parsedBill?.partyGstin ?? "");
  const [newPartyState, setNewPartyState] = React.useState(
    initialDoc.parsedBill?.placeOfSupplyStateCode || businessStateCode
  );
  const [newPartyPhone, setNewPartyPhone] = React.useState("");
  const [modalSaving, setModalSaving] = React.useState(false);
  const [modalError, setModalError] = React.useState<string | null>(null);

  const [createItemLineKey, setCreateItemLineKey] = React.useState<string | null>(null);
  const [newItemName, setNewItemName] = React.useState("");
  const [newItemHsn, setNewItemHsn] = React.useState("");
  const [newItemGst, setNewItemGst] = React.useState("1800");
  const [newItemUnitId, setNewItemUnitId] = React.useState(
    units.find((u) => u.code === "PCS")?.id ?? units[0]?.id ?? ""
  );
  const [newItemRate, setNewItemRate] = React.useState("0");

  const [pdfPassword, setPdfPassword] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [confirmDateMsg, setConfirmDateMsg] = React.useState<string | null>(null);

  const activeRates = gstRateConfig?.activeRatesBps ?? [...DEFAULT_ACTIVE_GST_RATE_BPS];
  const legacyRates = gstRateConfig?.legacyRatesBps ?? [...LEGACY_GST_RATE_BPS];

  // Queue navigation
  const queueIdx = queueBatches.findIndex((b) => b.id === batch.id);
  const prevBatch = queueIdx > 0 ? queueBatches[queueIdx - 1] : null;
  const nextBatch = queueIdx >= 0 && queueIdx < queueBatches.length - 1 ? queueBatches[queueIdx + 1] : null;

  // Poll while background extraction job runs
  React.useEffect(() => {
    if (batch.status !== "uploaded" && batch.status !== "reading") return;
    const timer = setInterval(async () => {
      const res = await fetch(`/api/uploads/bills/${batch.id}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setBatch(data.batch);
      setDoc(data.doc);
      for (const p of data.doc.refs?.parties ?? []) partyCacheRef.current.set(p.id, p);
      for (const it of data.doc.refs?.items ?? []) itemCacheRef.current.set(it.id, it);
      for (const a of data.doc.refs?.accounts ?? []) accountCacheRef.current.set(a.id, a);
      if (data.batch.status === "ready_to_review" && data.doc.parsedBill) {
        setPartyId(data.doc.matchedPartyId ?? "");
        setBillNumber(data.doc.parsedBill.billNumber ?? "");
        if (data.doc.parsedBill.billDate && /^\d{4}-\d{2}-\d{2}$/.test(data.doc.parsedBill.billDate)) {
          setBillDate(data.doc.parsedBill.billDate);
        }
        setLines(
          data.doc.parsedBill.lines.map(
            (
              l: {
                name: string;
                hsnSac?: string | null;
                qty: number;
                rate: number;
                discount?: number;
                gstRatePercent?: number;
                confidence?: number;
                bbox?: BBox;
              },
              i: number
            ) => ({
              key: `ln_${i}_${Math.random().toString(36).slice(2, 7)}`,
              itemId: data.doc.lineMatches[i]?.itemId ?? "",
              accountId: data.doc.lineMatches[i]?.accountId ?? "",
              sourceIndex: i,
              name: l.name,
              hsnSac: l.hsnSac ?? "",
              qty: String(l.qty),
              rate: String(l.rate),
              discount: String(l.discount ?? 0),
              gstRateBps: String(Math.round((l.gstRatePercent ?? 0) * 100)),
              confidence: l.confidence ?? 0.7,
              bbox: l.bbox,
            })
          )
        );
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [batch.status, batch.id]);

  // Search handlers (same server-backed comboboxes as VoucherEntryClient)
  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { parties: PartyOption[] };
    for (const p of data.parties) partyCacheRef.current.set(p.id, p);
    return data.parties.map((p) => ({ value: p.id, label: p.name, sublabel: `State ${p.stateCode}` }));
  }, []);

  const searchItems = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/items?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { items: ItemOption[] };
    for (const i of data.items) itemCacheRef.current.set(i.id, i);
    return data.items.map((i) => ({
      value: i.id,
      label: i.name,
      sublabel: i.hsnSac ? `HSN ${i.hsnSac}` : undefined,
    }));
  }, []);

  const searchAccounts = React.useCallback(
    async (q: string): Promise<ComboboxOption[]> => {
      const ctx = voucherType === "sales" ? "sales_line" : "purchase_line";
      const res = await fetch(
        `/api/accounts?onlyNonParty=true&context=${ctx}&limit=20&search=${encodeURIComponent(q)}`
      );
      if (!res.ok) return [];
      const data = (await res.json()) as { accounts: AccountOption[] };
      for (const a of data.accounts) accountCacheRef.current.set(a.id, a);
      return data.accounts.map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName }));
    },
    [voucherType]
  );

  const initialPartyOptions = React.useMemo(
    () => partyList.map((p) => ({ value: p.id, label: p.name, sublabel: `State ${p.stateCode}` })),
    [partyList]
  );
  const initialItemOptions = React.useMemo(
    () =>
      itemList.map((i) => ({
        value: i.id,
        label: i.name,
        sublabel: i.hsnSac ? `HSN ${i.hsnSac}` : undefined,
      })),
    [itemList]
  );
  const initialAccountOptions = React.useMemo(() => {
    const src = voucherType === "sales" ? initialSalesAccounts : initialPurchaseAccounts;
    return src.map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName }));
  }, [voucherType, initialSalesAccounts, initialPurchaseAccounts]);

  const selectedParty = partyCacheRef.current.get(partyId) ?? partyList.find((p) => p.id === partyId);
  const isInterstate = isInterstateSupply(
    businessStateCode,
    placeOfSupply || selectedParty?.stateCode || businessStateCode
  );

  const lineComputations = React.useMemo(() => {
    return lines.map((l) => {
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
  }, [lines, isInterstate]);

  const computedTotals = React.useMemo(
    () => computeInvoiceTotals(lineComputations, true),
    [lineComputations]
  );

  const focusField = (fieldName: string, explicitBox?: BBox) => {
    setActiveField(fieldName);
    const box = explicitBox ?? doc.parsedBill?.fieldBoxes?.[fieldName] ?? null;
    setHighlightBox(box);
  };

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

  const openCreatePartyModal = () => {
    setNewPartyName(doc.parsedBill?.partyName?.trim() ?? "");
    setNewPartyGstin(doc.parsedBill?.partyGstin?.trim() ?? "");
    setNewPartyState(placeOfSupply || businessStateCode);
    setNewPartyPhone("");
    setModalError(null);
    setCreatePartyOpen(true);
  };

  const submitNewParty = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPartyName.trim()) {
      setModalError("Enter a party name.");
      return;
    }
    setModalSaving(true);
    setModalError(null);
    try {
      const res = await fetch("/api/parties", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: voucherType === "purchase" ? "supplier" : "customer",
          name: newPartyName.trim(),
          gstin: newPartyGstin.trim() || null,
          pan: null,
          gstRegistrationType: newPartyGstin.trim() ? "regular" : "unregistered",
          stateCode: newPartyState,
          phone: newPartyPhone.trim() || null,
          creditLimitPaise: 0,
          creditDays: 30,
          openingBalancePaise: 0,
          openingBalanceSide: voucherType === "purchase" ? "cr" : "dr",
          isActive: true,
          allowDuplicateName: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setModalError(data.error ?? "Could not create party.");
        return;
      }
      const created: PartyOption = {
        id: data.party.id,
        name: data.party.name,
        stateCode: data.party.stateCode,
      };
      partyCacheRef.current.set(created.id, created);
      setPartyList((prev) => [created, ...prev]);
      setPartyId(created.id);
      setPlaceOfSupply(created.stateCode);
      setCreatePartyOpen(false);
    } finally {
      setModalSaving(false);
    }
  };

  const openCreateItemModal = (line: EditableLine) => {
    setCreateItemLineKey(line.key);
    setNewItemName(line.name);
    setNewItemHsn(line.hsnSac);
    setNewItemGst(line.gstRateBps || "1800");
    setNewItemRate(line.rate || "0");
    setModalError(null);
  };

  const submitNewItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newItemName.trim() || !newItemUnitId) {
      setModalError("Item name and unit are required.");
      return;
    }
    setModalSaving(true);
    setModalError(null);
    try {
      const rateTenK = parseRateToTenK(newItemRate || "0");
      const res = await fetch("/api/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newItemName.trim(),
          hsnSac: /^\d{4}(\d{2}(\d{2})?)?$/.test(newItemHsn.trim()) ? newItemHsn.trim() : null,
          itemType: "goods",
          taxability: "taxable",
          gstRateBps: Number.parseInt(newItemGst || "1800", 10) || 1800,
          cessRateBps: 0,
          baseUnitId: newItemUnitId,
          saleRateTenK: rateTenK,
          purchaseRateTenK: rateTenK,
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
        setModalError(data.error ?? "Could not create item.");
        return;
      }
      const created: ItemOption = {
        id: data.item.id,
        name: data.item.name,
        hsnSac: data.item.hsnSac,
        gstRateBps: data.item.gstRateBps,
        baseUnitId: data.item.baseUnitId,
      };
      itemCacheRef.current.set(created.id, created);
      setItemList((prev) => [created, ...prev]);
      if (createItemLineKey) {
        setLines((prev) =>
          prev.map((l) =>
            l.key === createItemLineKey
              ? { ...l, itemId: created.id, name: created.name, hsnSac: created.hsnSac ?? l.hsnSac }
              : l
          )
        );
      }
      setCreateItemLineKey(null);
    } finally {
      setModalSaving(false);
    }
  };

  const handleSelectItemOnLine = (lineKey: string, itemId: string) => {
    const it = itemCacheRef.current.get(itemId) ?? itemList.find((x) => x.id === itemId);
    setLines((prev) =>
      prev.map((l) => {
        if (l.key !== lineKey) return l;
        if (!it) return { ...l, itemId: "" };
        const suggestedRate =
          voucherType === "sales" ? it.saleRateTenK : it.purchaseRateTenK;
        return {
          ...l,
          itemId: it.id,
          name: l.name.trim() || it.name,
          hsnSac: l.hsnSac.trim() || (it.hsnSac ?? ""),
          gstRateBps: String(it.gstRateBps),
          rate: l.rate && l.rate !== "0" ? l.rate : suggestedRate ? String(suggestedRate / 10000) : "0",
        };
      })
    );
  };

  const handlePost = async (confirmUnusualDate = false) => {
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
          partyBillNo: billNumber.trim() || null,
          placeOfSupplyStateCode: placeOfSupply,
          ...(confirmUnusualDate ? { confirmUnusualDate: true } : {}),
          customValues: customValuesForSave(headerDefs, { ...initialCustomValues(headerDefs), ...headerValues }),
          lines: lines.map((l) => ({
            customValues: customValuesForSave(lineDefs, l.custom ?? {}),
            itemId: l.itemId || null,
            accountId: l.accountId || null,
            description: l.name.trim() || null,
            hsnSac: l.hsnSac.trim() || null,
            qtyMilli: parseQtyToMilli(l.qty || "1"),
            rateTenK: parseRateToTenK(l.rate || "0"),
            discountPaise: parseRupeesToPaise(l.discount || "0"),
            gstRateBps: Number.parseInt(l.gstRateBps || "0", 10) || 0,
            ...(typeof l.sourceIndex === "number" ? { sourceLineIndex: l.sourceIndex } : {}),
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 && data.code === "DATE_CONFIRM_REQUIRED") {
          setConfirmDateMsg(data.error ?? "Confirm to save with this date.");
          return;
        }
        setError(data.error ?? "Failed to post bill");
        return;
      }
      setConfirmDateMsg(null);
      router.push(`/vouchers/${data.voucher.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to post bill");
    } finally {
      setBusy(false);
    }
  };

  const conf = doc.parsedBill?.confidence;
  const isLowPartyConf = (conf?.partyName ?? 1) < 0.8;
  const isLowBillNoConf = (conf?.billNumber ?? 1) < 0.8;
  const isLowDateConf = (conf?.billDate ?? 1) < 0.8;
  const isPdf = batch.mimeType === "application/pdf" || batch.fileName.toLowerCase().endsWith(".pdf");
  const needsPassword = batch.errorMessage?.includes("PASSWORD_");

  return (
    <div className="space-y-4">
      {/* Header + Multi-bill Queue Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <Link href="/uploads" className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{en.uploads.title}</span>
          </Link>
          <div className="flex items-center gap-2 mt-1 flex-wrap">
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

        <div className="flex flex-wrap items-center gap-2">
          {queueBatches.length > 1 && queueIdx >= 0 && (
            <div className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-1 py-0.5 text-xs">
              <Link href={prevBatch ? `/uploads/bills/${prevBatch.id}` : "#"} aria-disabled={!prevBatch}>
                <Button variant="ghost" size="sm" className="h-7 px-2" disabled={!prevBatch}>
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>Previous</span>
                </Button>
              </Link>
              <span className="px-1 tabular-nums text-[var(--color-muted-foreground)]">
                {queueIdx + 1} / {queueBatches.length}
              </span>
              <Link href={nextBatch ? `/uploads/bills/${nextBatch.id}` : "#"} aria-disabled={!nextBatch}>
                <Button variant="ghost" size="sm" className="h-7 px-2" disabled={!nextBatch}>
                  <span>Next</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </Link>
            </div>
          )}

          <Button variant="outline" size="sm" onClick={() => void handleRetry()} disabled={busy}>
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Retry AI reading</span>
          </Button>
        </div>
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
                Unlock &amp; Retry
              </Button>
            </div>
          )}
        </div>
      )}

      {doc.hasTotalMismatch && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)] flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>
            Bill total ({doc.aiTotalPaise !== null ? formatINR(doc.aiTotalPaise) : "—"}) differs from calculated total ({doc.computedTotalPaise !== null ? formatINR(doc.computedTotalPaise) : "—"}). Please verify every line before posting.
          </span>
        </div>
      )}

      {doc.duplicateOfVoucherId && (
        <div className="rounded-[6px] border border-[#fde68a] bg-[var(--color-warning-soft)] px-3 py-2 text-xs text-[var(--color-warning)]">
          Duplicate bill detected: same supplier and bill number already exist.{" "}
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

      {/* Side-by-side Document Viewer + Full Manual/Reviewed Bill Form */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* Left: Zoom / Rotate / Pan Viewer */}
        <Card className="xl:col-span-5 overflow-hidden flex flex-col min-h-[520px]">
          <CardHeader className="border-b border-[var(--color-border)] py-2 px-3 flex flex-row items-center justify-between gap-2">
            <CardTitle className="text-xs font-semibold text-[var(--color-foreground)]">
              Original Document
              {activeField && (
                <span className="ml-2 font-normal text-[var(--color-primary)]">
                  · Reviewing {activeField}
                </span>
              )}
            </CardTitle>
            {!isPdf && (
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-1.5"
                  aria-label="Zoom out"
                  onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </Button>
                <span className="text-[11px] tabular-nums w-10 text-center">
                  {Math.round(zoom * 100)}%
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-1.5"
                  aria-label="Zoom in"
                  onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-1.5"
                  aria-label="Rotate 90 degrees"
                  onClick={() => setRotation((r) => (r + 90) % 360)}
                >
                  <RotateCw className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-[11px]"
                  onClick={() => {
                    setZoom(1);
                    setRotation(0);
                    setPan({ x: 0, y: 0 });
                  }}
                >
                  Reset
                </Button>
              </div>
            )}
          </CardHeader>
          <div
            className={`flex-1 bg-[var(--color-surface-muted)] overflow-hidden relative flex items-center justify-center p-2 select-none ${
              !isPdf && zoom > 1 ? "cursor-grab active:cursor-grabbing" : ""
            }`}
            onMouseDown={(e) => {
              if (isPdf) return;
              dragStartRef.current = { x: e.clientX, y: e.clientY, ox: pan.x, oy: pan.y };
            }}
            onMouseMove={(e) => {
              if (!dragStartRef.current) return;
              setPan({
                x: dragStartRef.current.ox + (e.clientX - dragStartRef.current.x),
                y: dragStartRef.current.oy + (e.clientY - dragStartRef.current.y),
              });
            }}
            onMouseUp={() => {
              dragStartRef.current = null;
            }}
            onMouseLeave={() => {
              dragStartRef.current = null;
            }}
          >
            {isPdf ? (
              <iframe
                src={`/api/uploads/bills/${batch.id}/file`}
                className="w-full h-[540px] bg-white rounded"
                title={batch.fileName}
              />
            ) : (
              <div
                className="relative inline-block transition-transform duration-75"
                style={{
                  transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) rotate(${rotation}deg)`,
                }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={`/api/uploads/bills/${batch.id}/file`}
                  alt={batch.fileName}
                  draggable={false}
                  className="max-h-[540px] w-auto object-contain rounded"
                />
                {highlightBox && (
                  <div
                    className="pointer-events-none absolute border-2 border-[var(--color-primary)] bg-[var(--color-primary)]/15 rounded-sm"
                    style={{
                      left: `${highlightBox.x}%`,
                      top: `${highlightBox.y}%`,
                      width: `${highlightBox.w}%`,
                      height: `${highlightBox.h}%`,
                    }}
                  />
                )}
              </div>
            )}
          </div>
        </Card>

        {/* Right: Review & Full Manual Entry Form */}
        <Card className="xl:col-span-7 flex flex-col">
          <CardHeader className="border-b border-[var(--color-border)] py-2.5 px-4 flex flex-row items-center justify-between">
            <CardTitle className="text-xs font-semibold text-[var(--color-foreground)]">
              Bill Details &amp; Line Items
            </CardTitle>
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              onClick={openCreatePartyModal}
            >
              <Plus className="h-3 w-3" />
              <span>New {voucherType === "purchase" ? "supplier" : "customer"}</span>
            </Button>
          </CardHeader>

          <CardContent className="p-4 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <Label>Voucher type</Label>
                <Select
                  value={voucherType}
                  onChange={(e) => setVoucherType(e.target.value as "purchase" | "sales")}
                >
                  <option value="purchase">Purchase Invoice</option>
                  <option value="sales">Sales Invoice</option>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>Bill date</Label>
                <Input
                  type="date"
                  className={isLowDateConf ? "border-[#f59e0b]" : undefined}
                  value={billDate}
                  onFocus={() => focusField("Bill date")}
                  onChange={(e) => setBillDate(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <Label>Bill number</Label>
                <Input
                  className={isLowBillNoConf ? "border-[#f59e0b]" : undefined}
                  placeholder="e.g. SUP/001"
                  value={billNumber}
                  onFocus={() => focusField("Bill number")}
                  onChange={(e) => setBillNumber(e.target.value)}
                />
              </div>
              {headerDefs.map((d) => (
                <div key={d.fieldKey} className="space-y-1">
                  <Label htmlFor={`bill-own-${d.fieldKey}`}>
                    {d.label}
                    {d.isRequired ? " *" : ""}
                  </Label>
                  <CustomFieldInput
                    id={`bill-own-${d.fieldKey}`}
                    def={d}
                    value={headerValues[d.fieldKey] ?? d.defaultValue ?? ""}
                    onChange={(v) => setHeaderValues((p) => ({ ...p, [d.fieldKey]: v }))}
                  />
                </div>
              ))}

              <div className="space-y-1 sm:col-span-2">
                <Label>
                  {voucherType === "purchase" ? "Supplier" : "Customer"}{" "}
                  {doc.parsedBill?.partyName && (
                    <span className="text-[11px] font-normal text-[var(--color-subtle-foreground)]">
                      (Read: {doc.parsedBill.partyName})
                    </span>
                  )}
                </Label>
                <div
                  className={isLowPartyConf && !partyId ? "rounded-[6px] ring-1 ring-[#f59e0b]" : undefined}
                  onFocus={() => focusField("Party")}
                >
                  <SearchCombobox
                    value={partyId}
                    selectedLabel={selectedParty?.name}
                    placeholder={`Search ${voucherType === "purchase" ? "supplier" : "customer"}...`}
                    initialOptions={initialPartyOptions}
                    onSearch={searchParties}
                    onSelect={(val) => {
                      setPartyId(val);
                      const p = partyCacheRef.current.get(val) ?? partyList.find((x) => x.id === val);
                      if (p) setPlaceOfSupply(p.stateCode);
                    }}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <Label>Place of supply</Label>
                <Select value={placeOfSupply} onChange={(e) => setPlaceOfSupply(e.target.value)}>
                  {INDIAN_STATES.map((s) => (
                    <option key={s.code} value={s.code}>
                      {s.code} - {s.name}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            {doc.parsedBill?.partyGstin && (
              <div className="text-xs text-[var(--color-muted-foreground)]">
                GSTIN on bill: <span className="font-mono text-[var(--color-foreground)]">{doc.parsedBill.partyGstin}</span>
              </div>
            )}

            {/* Headed Line Table */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[var(--color-foreground)]">
                  Line items ({lines.length})
                  {(doc.learnedLineCount ?? 0) > 0 && (
                    <span className="ml-2 font-normal text-[var(--color-success)]">
                      {doc.learnedLineCount} filled in from this supplier&apos;s earlier bills
                    </span>
                  )}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => setLines((prev) => [...prev, makeEmptyLine()])}
                >
                  <Plus className="h-3 w-3" />
                  <span>Add line</span>
                </Button>
              </div>

              <div className="overflow-x-auto rounded-[6px] border border-[var(--color-border)]">
                <table className="w-full min-w-[780px] text-xs border-collapse">
                  <thead className="bg-[var(--color-surface-muted)] border-b border-[var(--color-border)] text-left text-[var(--color-muted-foreground)]">
                    <tr>
                      <th className="py-1.5 px-2 w-7">#</th>
                      <th className="py-1.5 px-2 min-w-[160px]">Item</th>
                      <th className="py-1.5 px-2 min-w-[120px]">Description</th>
                      <th className="py-1.5 px-2 w-20">HSN/SAC</th>
                      <th className="py-1.5 px-2 w-16 text-right">Qty</th>
                      <th className="py-1.5 px-2 w-20 text-right">Rate</th>
                      <th className="py-1.5 px-2 w-16 text-right">Disc</th>
                      <th className="py-1.5 px-2 w-20">GST %</th>
                      <th className="py-1.5 px-2 min-w-[130px]">Ledger</th>
                      {lineDefs.map((d) => (
                        <th key={d.fieldKey} className="py-1.5 px-2 min-w-[90px]">{d.label}</th>
                      ))}
                      <th className="py-1.5 px-2 w-20 text-right">Total</th>
                      <th className="py-1.5 px-2 w-8" />
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line, idx) => {
                      const lowConf = line.confidence < 0.8;
                      const calc = lineComputations[idx]!;
                      return (
                        <tr
                          key={line.key}
                          onFocus={() => focusField(`Line ${idx + 1}`, line.bbox)}
                          className={`border-b border-[var(--color-border)] last:border-0 align-top ${
                            lowConf ? "bg-[var(--color-warning-soft)]/30" : ""
                          }`}
                        >
                          <td className="py-1.5 px-2 tabular-nums text-[var(--color-subtle-foreground)]">
                            {idx + 1}
                          </td>
                          <td className="py-1.5 px-1 space-y-1">
                            <SearchCombobox
                              value={line.itemId}
                              selectedLabel={itemCacheRef.current.get(line.itemId)?.name}
                              placeholder="Search item..."
                              initialOptions={initialItemOptions}
                              onSearch={searchItems}
                              onSelect={(val) => handleSelectItemOnLine(line.key, val)}
                            />
                            {!line.itemId && line.name.trim() && (
                              <button
                                type="button"
                                className="inline-flex items-center gap-0.5 text-[10px] text-[var(--color-primary)] hover:underline"
                                onClick={() => openCreateItemModal(line)}
                              >
                                <Plus className="h-2.5 w-2.5" />
                                <span>Create item</span>
                              </button>
                            )}
                          </td>
                          <td className="py-1.5 px-1">
                            <Input
                              className={`h-8 text-xs ${lowConf ? "border-[#f59e0b]" : ""}`}
                              placeholder="Description"
                              value={line.name}
                              onChange={(e) =>
                                setLines((p) =>
                                  p.map((x) => (x.key === line.key ? { ...x, name: e.target.value } : x))
                                )
                              }
                            />
                          </td>
                          <td className="py-1.5 px-1">
                            <Input
                              className="h-8 text-xs font-mono"
                              placeholder="HSN"
                              value={line.hsnSac}
                              onChange={(e) =>
                                setLines((p) =>
                                  p.map((x) => (x.key === line.key ? { ...x, hsnSac: e.target.value } : x))
                                )
                              }
                            />
                          </td>
                          <td className="py-1.5 px-1">
                            <Input
                              className="h-8 text-xs tabular-nums-money"
                              value={line.qty}
                              onChange={(e) =>
                                setLines((p) =>
                                  p.map((x) => (x.key === line.key ? { ...x, qty: e.target.value } : x))
                                )
                              }
                            />
                          </td>
                          <td className="py-1.5 px-1">
                            <Input
                              className="h-8 text-xs tabular-nums-money"
                              value={line.rate}
                              onChange={(e) =>
                                setLines((p) =>
                                  p.map((x) => (x.key === line.key ? { ...x, rate: e.target.value } : x))
                                )
                              }
                            />
                          </td>
                          <td className="py-1.5 px-1">
                            <Input
                              className="h-8 text-xs tabular-nums-money"
                              value={line.discount}
                              onChange={(e) =>
                                setLines((p) =>
                                  p.map((x) => (x.key === line.key ? { ...x, discount: e.target.value } : x))
                                )
                              }
                            />
                          </td>
                          <td className="py-1.5 px-1">
                            <Select
                              className="h-8 text-xs"
                              value={line.gstRateBps}
                              onChange={(e) =>
                                setLines((p) =>
                                  p.map((x) => (x.key === line.key ? { ...x, gstRateBps: e.target.value } : x))
                                )
                              }
                            >
                              {activeRates.map((bps) => (
                                <option key={bps} value={String(bps)}>
                                  {formatBps(bps)}
                                </option>
                              ))}
                              {legacyRates
                                .filter((b) => !activeRates.includes(b))
                                .map((bps) => (
                                  <option key={`leg-${bps}`} value={String(bps)}>
                                    {formatBps(bps)} (legacy)
                                  </option>
                                ))}
                            </Select>
                          </td>
                          <td className="py-1.5 px-1">
                            <SearchCombobox
                              value={line.accountId}
                              selectedLabel={accountCacheRef.current.get(line.accountId)?.name}
                              placeholder="Optional..."
                              initialOptions={initialAccountOptions}
                              onSearch={searchAccounts}
                              onSelect={(val) =>
                                setLines((p) =>
                                  p.map((x) => (x.key === line.key ? { ...x, accountId: val } : x))
                                )
                              }
                            />
                          </td>
                          {lineDefs.map((d) => (
                            <td key={d.fieldKey} className="py-1.5 px-1">
                              <CustomFieldInput
                                compact
                                def={d}
                                value={line.custom?.[d.fieldKey] ?? ""}
                                onChange={(v) => setLines((p) => p.map((x) => (x.key === line.key ? { ...x, custom: { ...(x.custom ?? {}), [d.fieldKey]: v } } : x)))}
                              />
                            </td>
                          ))}
                          <td className="py-1.5 px-2 text-right tabular-nums font-medium pt-3">
                            {formatINR(calc.lineTotalPaise, { showSymbol: false })}
                          </td>
                          <td className="py-1.5 px-1 text-center pt-2">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              disabled={lines.length <= 1}
                              aria-label="Delete line"
                              onClick={() =>
                                setLines((p) => (p.length <= 1 ? p : p.filter((x) => x.key !== line.key)))
                              }
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Summary */}
            <div className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)]/30 p-3 text-xs space-y-1 sm:w-80 sm:ml-auto">
              <div className="flex justify-between">
                <span>Taxable Value</span>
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
              {computedTotals.roundOffPaise !== 0 && (
                <div className="flex justify-between">
                  <span>Round-off</span>
                  <span className="tabular-nums">{formatINR(computedTotals.roundOffPaise)}</span>
                </div>
              )}
              <div className="flex justify-between font-semibold text-sm pt-1 border-t border-[var(--color-border)]">
                <span>Grand Total</span>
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
                canPostTypes.includes(voucherType) ? (
                  <Button onClick={() => void handlePost(false)} disabled={busy || !partyId}>
                    {busy ? en.common.saving : "Confirm & Post Bill"}
                  </Button>
                ) : (
                  <span className="text-xs text-[var(--color-muted-foreground)]">
                    Posting this needs access to {voucherType === "purchase" ? "purchase" : "sales"} bills.
                  </span>
                )
              )}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Inline Create Party Modal */}
      {createPartyOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-md rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">
                Create {voucherType === "purchase" ? "supplier" : "customer"}
              </h2>
              <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setCreatePartyOpen(false)}>
                <X className="h-4 w-4" />
              </Button>
            </div>
            {modalError && (
              <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
                {modalError}
              </div>
            )}
            <form onSubmit={submitNewParty} className="space-y-3">
              <div className="space-y-1">
                <Label>Name</Label>
                <Input required value={newPartyName} onChange={(e) => setNewPartyName(e.target.value)} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label>GSTIN (optional)</Label>
                  <Input
                    maxLength={15}
                    value={newPartyGstin}
                    onChange={(e) => setNewPartyGstin(e.target.value.toUpperCase())}
                  />
                </div>
                <div className="space-y-1">
                  <Label>Phone (optional)</Label>
                  <Input value={newPartyPhone} onChange={(e) => setNewPartyPhone(e.target.value)} />
                </div>
              </div>
              <div className="space-y-1">
                <Label>State</Label>
                <Select value={newPartyState} onChange={(e) => setNewPartyState(e.target.value)}>
                  {INDIAN_STATES.map((s) => (
                    <option key={s.code} value={s.code}>
                      {s.code} - {s.name}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setCreatePartyOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={modalSaving}>
                  {modalSaving ? "Saving..." : "Create & Select"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Inline Create Item Modal */}
      {createItemLineKey && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-md rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold">Create item</h2>
              <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setCreateItemLineKey(null)}>
                <X className="h-4 w-4" />
              </Button>
            </div>
            {modalError && (
              <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
                {modalError}
              </div>
            )}
            <form onSubmit={submitNewItem} className="space-y-3">
              <div className="space-y-1">
                <Label>Item name</Label>
                <Input required value={newItemName} onChange={(e) => setNewItemName(e.target.value)} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label>HSN/SAC</Label>
                  <Input value={newItemHsn} onChange={(e) => setNewItemHsn(e.target.value)} />
                </div>
                <div className="space-y-1">
                  <Label>Unit</Label>
                  <Select value={newItemUnitId} onChange={(e) => setNewItemUnitId(e.target.value)}>
                    {units.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.code}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>GST %</Label>
                  <Select value={newItemGst} onChange={(e) => setNewItemGst(e.target.value)}>
                    {activeRates.map((bps) => (
                      <option key={bps} value={String(bps)}>
                        {formatBps(bps)}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>Rate (₹)</Label>
                  <Input
                    className="tabular-nums-money"
                    value={newItemRate}
                    onChange={(e) => setNewItemRate(e.target.value)}
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setCreateItemLineKey(null)}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={modalSaving}>
                  {modalSaving ? "Saving..." : "Create & Select"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(confirmDateMsg)}
        title="Confirm unusual date"
        description={confirmDateMsg ?? ""}
        confirmLabel="Save with this date"
        cancelLabel="Change date"
        busy={busy}
        onConfirm={() => void handlePost(true)}
        onCancel={() => setConfirmDateMsg(null)}
      />
    </div>
  );
}

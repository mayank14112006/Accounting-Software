"use client";

import { TrackedLineInputs, loadItemTrackedFields } from "@/components/items/tracked-inputs";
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
  numberProblem,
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

type LineKind = "goods" | "expense" | "equipment";

interface NewPartyDraft {
  name: string;
  type: "supplier" | "customer";
  gstin: string | null;
  stateCode: string;
  billingAddress: string | null;
  city: string | null;
  pincode: string | null;
  phone: string | null;
  email: string | null;
  pan: string | null;
  notes: string | null;
}

interface NewItemDraft {
  name: string;
  hsnSac?: string | null;
  unitId?: string | null;
  unitCode: string;
  gstRateBps: number;
}

/** What the app worked out from the bill, so the user only answers plain questions. */
interface Understood {
  kind: "purchase" | "sales" | "not_ours";
  madeOutTo: string | null;
  role: "supplier" | "customer";
  party: { partyId: string | null; partyName: string | null; how: "gstin" | "remembered" | "name" | null; ask: { partyId: string; name: string; why: "close_name" | "other_gstin" | "other_role" } | null };
  newParty: NewPartyDraft | null;
  paymentMode: string;
  amountPaidPaise: number;
  doubtful?: string[];
  printedTotalPaise?: number | null;
  dueDate?: string | null;
  partyDetailsToAdd?: Record<string, string> | null;
  onAccount?: Array<{ allocationId: string; amountPaise: number; date: string; voucherNumber: string }>;
  billsInFile?: number;
  billIndex?: number | null;
  isReverseCharge?: boolean;
  lines: Array<{ kind: LineKind; categoryKey: string | null; categoryLabel: string | null; itemId: string | null; accountId: string | null; suggestedItemId: string | null; newItem: NewItemDraft | null; learned: boolean }>;
}

const EXPENSE_CHOICES: Array<{ key: string; label: string }> = [
  { key: "electricity", label: "Electricity" },
  { key: "rent", label: "Rent" },
  { key: "phone", label: "Phone and internet" },
  { key: "freight", label: "Freight and courier" },
  { key: "repairs", label: "Repairs" },
  { key: "fuel", label: "Fuel" },
  { key: "travel", label: "Travel" },
  { key: "food", label: "Food and refreshments" },
  { key: "office", label: "Office costs" },
  { key: "insurance", label: "Insurance" },
  { key: "professional", label: "Professional fees" },
  { key: "advertising", label: "Advertising" },
  { key: "salary", label: "Salary and wages" },
  { key: "other_expense", label: "Other business expense" },
];

interface EditableLine {
  key: string;
  /** Something I sell, something I use up, or equipment I keep. */
  kind: LineKind;
  categoryKey: string;
  /** The item this line will add when the bill is posted (when no existing item is chosen). */
  newItem: NewItemDraft | null;
  /** An item with a similar name, offered as "same as ...?". */
  suggestedItemId: string;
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
    understood?: Understood | null;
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
        batchNo?: string | null;
        expiryDate?: string | null;
        mfgDate?: string | null;
        serialNumbers?: string[] | null;
        details?: Record<string, string> | null;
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
  /** For each kind of bill, why this person cannot post it from here (null when they can). */
  postNotes?: { purchase: string | null; sales: string | null };
  /** The business's own fields from Settings > Customise, for each kind of bill this screen can post. */
  ownFields?: Record<"purchase" | "sales", { header: CustomFieldDef[]; line: CustomFieldDef[] }>;
}

function makeEmptyLine(): EditableLine {
  return {
    kind: "goods",
    categoryKey: "",
    newItem: null,
    suggestedItemId: "",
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
  postNotes = { purchase: null, sales: null },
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

  const understood = initialDoc.understood ?? null;
  const [voucherType, setVoucherType] = React.useState<"purchase" | "sales">(
    understood ? (understood.kind === "sales" ? "sales" : "purchase") : initialDoc.documentKind === "sales_bill" ? "sales" : "purchase"
  );
  // The pickers an accountant would use stay out of the way until asked for.
  const [showAccounting, setShowAccounting] = React.useState(false);
  // The other party: one already in the books, or a new one that is added when the bill is posted.
  const [newParty, setNewParty] = React.useState<NewPartyDraft | null>(understood?.newParty ?? null);
  const [partyChoice, setPartyChoice] = React.useState<"existing" | "new">(understood && !understood.party.partyId && understood.newParty ? "new" : "existing");
  const [askAnswered, setAskAnswered] = React.useState(false);
  const [confirmNotOurs, setConfirmNotOurs] = React.useState(false);
  const doubtful = understood?.doubtful ?? [];
  const [checkedDoubtful, setCheckedDoubtful] = React.useState(false);
  // D1: the total printed on the bill against the total about to be posted.
  const printedTotal = understood?.printedTotalPaise ?? null;
  const [confirmTotalDiffers, setConfirmTotalDiffers] = React.useState(false);
  const [confirmCashMsg, setConfirmCashMsg] = React.useState<string | null>(null);
  // Tracked values read from the bill (batch, dates, serial numbers), as corrected by the user, for each line.
  const [readTracked, setReadTracked] = React.useState<Record<string, { batchNo: string; expiryDate: string; serialNo: string }>>({});
  const trackedOf = (line: { key: string; sourceIndex?: number }) => {
    const typed = readTracked[line.key];
    if (typed) return typed;
    const src = typeof line.sourceIndex === "number" ? doc.parsedBill?.lines[line.sourceIndex] : undefined;
    return { batchNo: src?.batchNo ?? "", expiryDate: /^\d{4}-\d{2}-\d{2}$/.test(src?.expiryDate ?? "") ? src!.expiryDate! : "", serialNo: (src?.serialNumbers ?? []).join("\n") };
  };
  /** Other particulars printed on the line (size, colour...), matched to the business's own fields by name. */
  const detailsOf = (line: { sourceIndex?: number; custom?: Record<string, string> }): Record<string, string> => {
    const src = typeof line.sourceIndex === "number" ? doc.parsedBill?.lines[line.sourceIndex] : undefined;
    const out: Record<string, string> = {};
    for (const [label, value] of Object.entries(src?.details ?? {})) {
      const def = lineDefs.find((d) => d.label.trim().toLowerCase() === label.trim().toLowerCase());
      if (def && value) out[def.fieldKey] = String(value);
    }
    return { ...out, ...(line.custom ?? {}) };
  };
  const cashOkRef = React.useRef(false);
  const dateOkRef = React.useRef(false);
  // D4: when the bill is due, from its own terms or the party's usual credit days.
  const [dueDate, setDueDate] = React.useState(understood?.dueDate ?? "");
  // D5 and D6: offered ticked, so the usual case needs no extra step.
  const detailsToAdd = understood?.partyDetailsToAdd ?? null;
  const [addPartyDetails, setAddPartyDetails] = React.useState(true);
  const onAccount = understood?.onAccount ?? [];
  const [applyOnAccount, setApplyOnAccount] = React.useState(true);
  const [reverseCharge, setReverseCharge] = React.useState(understood?.isReverseCharge ?? false);
  const [addNewItems, setAddNewItems] = React.useState(true);
  // D7: what new items will be sold for: a margin for all of them, or a price typed on a line.
  const [newItemMargin, setNewItemMargin] = React.useState("");
  const [sellAt, setSellAt] = React.useState<Record<string, string>>({});
  // "Did you pay this bill already?"
  const [payMode, setPayMode] = React.useState<"credit" | "cash" | "bank">(understood?.paymentMode === "cash" ? "cash" : "credit");
  const [payAmount, setPayAmount] = React.useState(understood && understood.amountPaidPaise > 0 ? String(understood.amountPaidPaise / 100) : "");
  const [payBanks, setPayBanks] = React.useState<Array<{ accountId: string; bankName: string }> | null>(null);
  const [payBankId, setPayBankId] = React.useState("");
  React.useEffect(() => {
    if (payMode !== "bank" || payBanks) return;
    let current = true;
    void fetch("/api/bank-accounts")
      .then((r) => (r.ok ? r.json() : { bankAccounts: [] }))
      .then((d: { bankAccounts: Array<{ accountId: string; bankName: string }> }) => {
        if (!current) return;
        setPayBanks(d.bankAccounts);
        if (d.bankAccounts[0]) setPayBankId(d.bankAccounts[0].accountId);
      })
      .catch(() => current && setPayBanks([]));
    return () => {
      current = false;
    };
  }, [payMode, payBanks]);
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
      kind: initialDoc.understood?.lines[idx]?.kind ?? "goods",
      categoryKey: initialDoc.understood?.lines[idx]?.categoryKey ?? "",
      newItem: initialDoc.understood?.lines[idx]?.newItem ?? null,
      suggestedItemId: initialDoc.understood?.lines[idx]?.suggestedItemId ?? "",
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
  // For each item on the bill: the field (if any) under which its pieces are numbered, so numbers read from the bill go there.
  const [pieceKeyByItem, setPieceKeyByItem] = React.useState<Record<string, string>>({});
  const itemIdsKey = lines.map((l) => l.itemId).filter(Boolean).join(",");
  React.useEffect(() => {
    let live = true;
    for (const id of new Set(itemIdsKey.split(",").filter(Boolean))) {
      void loadItemTrackedFields(id).then((f) => {
        const piece = f.find((x) => x.job === "piece" && !x.builtin);
        if (live && piece) setPieceKeyByItem((p) => (p[id] === piece.key ? p : { ...p, [id]: piece.key }));
      });
    }
    return () => {
      live = false;
    };
  }, [itemIdsKey]);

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

  // D3: a bill that is still unread after a minute is said so; the app keeps trying by itself.
  const stillReading = batch.status === "uploaded" || batch.status === "reading";
  const [waitedLong, setWaitedLong] = React.useState(false);
  React.useEffect(() => {
    setWaitedLong(false);
    if (!stillReading) return;
    const t = setTimeout(() => setWaitedLong(true), 60_000);
    return () => clearTimeout(t);
  }, [stillReading, batch.id]);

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
    // The same state the bill will be saved with, so the tax shown here (IGST for another state) is what is posted.
    (partyChoice === "new" && newParty && !showAccounting ? newParty.stateCode : placeOfSupply) || selectedParty?.stateCode || businessStateCode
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
          // D1: a line read from the bill keeps the tax and rate printed on the bill. Only a line
          // added by hand takes them from the item.
          gstRateBps: typeof l.sourceIndex === "number" ? l.gstRateBps : String(it.gstRateBps),
          rate: l.rate && l.rate !== "0" ? l.rate : typeof l.sourceIndex === "number" ? l.rate : suggestedRate ? String(suggestedRate / 10000) : "0",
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
          ...(partyChoice === "new" && newParty ? { newParty: { ...newParty, type: voucherType === "sales" ? "customer" : "supplier" } } : { partyId }),
          ...(confirmNotOurs ? { confirmNotOurs: true } : {}),
          ...(checkedDoubtful ? { checkedDoubtful: true } : {}),
          ...(confirmTotalDiffers ? { confirmTotalDiffers: true } : {}),
          ...(cashOkRef.current ? { confirmCashBelowZero: true } : {}),
          ...(voucherType === "purchase" && addNewItems && Number(newItemMargin) > 0 ? { newItemMarginBps: Math.min(100_000, Math.round(Number(newItemMargin) * 100)) } : {}),
          ...(dueDate && dueDate >= billDate ? { dueDate } : {}),
          ...(partyChoice === "existing" && detailsToAdd && addPartyDetails && partyId === understood?.party.partyId ? { addPartyDetails: true } : {}),
          ...(partyChoice === "existing" && onAccount.length > 0 && applyOnAccount && partyId === understood?.party.partyId ? { applyOnAccount: true } : {}),
          isReverseCharge: reverseCharge,
          payment:
            payMode === "credit"
              ? { mode: "credit" }
              : { mode: payMode, bankAccountId: payMode === "bank" ? payBankId || null : null, amountPaise: payAmount.trim() ? parseRupeesToPaise(payAmount) : null },
          voucherDate: billDate,
          partyBillNo: billNumber.trim() || null,
          // A new party's own state decides (IGST for another state) unless it was set by hand under accounting details.
          placeOfSupplyStateCode: partyChoice === "new" && newParty && !showAccounting ? newParty.stateCode : placeOfSupply,
          ...(confirmUnusualDate ? { confirmUnusualDate: true } : {}),
          customValues: customValuesForSave(headerDefs, { ...initialCustomValues(headerDefs), ...headerValues }),
          lines: lines.map((l) => ({
            customValues: { ...customValuesForSave(lineDefs, detailsOf(l)), ...Object.fromEntries(Object.entries(l.custom ?? {}).filter(([k, v]) => /_(expiry|mfg)$/.test(k) && v.trim())) },
            ...(() => {
              // Batch, expiry and serial numbers go with a line that is goods, whichever field of the business they belong to.
              const t = trackedOf(l);
              if (l.kind !== "goods" || (!t.batchNo.trim() && !t.serialNo.trim())) return {};
              const piece = pieceKeyByItem[l.itemId];
              if (piece && t.serialNo.trim() && !(l.custom ?? {})[piece]) return { customValues: { ...customValuesForSave(lineDefs, detailsOf(l)), [piece]: t.serialNo.trim() }, ...(t.batchNo.trim() ? { extras: { batchNo: t.batchNo.trim(), ...(t.expiryDate ? { expiryDate: t.expiryDate } : {}) } } : {}) };
              return { extras: { ...(t.batchNo.trim() ? { batchNo: t.batchNo.trim() } : {}), ...(t.batchNo.trim() && t.expiryDate ? { expiryDate: t.expiryDate } : {}), ...(t.serialNo.trim() ? { serialNo: t.serialNo.trim() } : {}) } };
            })(),
            itemId: l.kind === "goods" ? l.itemId || null : null,
            // A line with no item is a new item (when "Add all new items" is on), or an expense or equipment in plain words.
            ...(l.kind === "goods" && !l.itemId && !l.accountId && addNewItems && l.name.trim()
              ? { newItem: { ...(l.newItem ?? { unitCode: "PCS", hsnSac: null, gstRateBps: 0 }), name: l.name.trim(), hsnSac: l.hsnSac.trim() || null, gstRateBps: Number.parseInt(l.gstRateBps || "0", 10) || 0, ...(voucherType === "purchase" && (sellAt[l.key] ?? "").trim() && !numberProblem(sellAt[l.key]!) ? { saleRateTenK: parseRateToTenK(sellAt[l.key]!) } : {}) } }
              : {}),
            ...(l.kind !== "goods" && !l.accountId ? { kind: l.kind, categoryKey: l.kind === "equipment" ? "equipment" : l.categoryKey || "other_expense" } : {}),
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
        if (res.status === 409 && data.code === "CASH_BELOW_ZERO_CONFIRM") {
          setConfirmCashMsg(data.error ?? "This would take Cash below zero.");
          return;
        }
        setError(data.error ?? "The bill could not be saved.");
        return;
      }
      setConfirmDateMsg(null);
      router.push(`/vouchers/${data.voucher.id}`);
      router.refresh();
    } catch (err) {
      setError("The bill could not be saved. Check that the app is running and try again.");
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

      {stillReading && !batch.errorMessage && (
        <div role="status" className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-3 py-2 text-xs">
          {waitedLong
            ? "This bill is taking longer than usual to read. The app is still trying and will show it here by itself. You can also press Retry AI reading, or enter the bill by hand below."
            : "This bill is being read. It will appear here by itself in a few seconds."}
        </div>
      )}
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
            <label className="inline-flex items-center gap-1.5 text-xs text-[var(--color-muted-foreground)]">
              <input type="checkbox" checked={showAccounting} onChange={(e) => setShowAccounting(e.target.checked)} />
              <span>Show accounting details</span>
            </label>
          </CardHeader>

          <CardContent className="p-4 space-y-4">
            {/* What this bill is, in plain words */}
            <div className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)]/40 px-3 py-2 text-xs">
              <span className="font-medium text-[var(--color-foreground)]">
                {voucherType === "purchase" ? "A bill you received from a supplier." : "A bill you gave to a customer."}
              </span>{" "}
              <button type="button" className="text-[var(--color-primary)] hover:underline" onClick={() => setVoucherType(voucherType === "purchase" ? "sales" : "purchase")}>
                {voucherType === "purchase" ? "No, this is my own sales bill" : "No, this is a bill I received"}
              </button>
            </div>
            {understood?.kind === "not_ours" && (
              <div role="alert" className="rounded-[6px] border border-[#fde68a] bg-[var(--color-warning-soft)] px-3 py-2 text-xs space-y-1.5">
                <div className="font-medium text-[var(--color-foreground)]">This bill is made out to {understood.madeOutTo}, not to you. Still enter it?</div>
                <label className="inline-flex items-center gap-1.5">
                  <input type="checkbox" checked={confirmNotOurs} onChange={(e) => setConfirmNotOurs(e.target.checked)} />
                  <span>Yes, enter it in my books</span>
                </label>
              </div>
            )}

            {(understood?.billsInFile ?? 1) > 1 && (
              <div className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-3 py-2 text-xs">
                {understood!.billIndex
                  ? `This file holds ${understood!.billsInFile} bills. This is bill ${understood!.billIndex} of ${understood!.billsInFile}. Each of the others has its own review in the queue; use Next to go to it.`
                  : `This file holds ${understood!.billsInFile} bills and only the first is shown here. Press "Retry AI reading" to give each bill its own review.`}
              </div>
            )}
            {(understood?.isReverseCharge || showAccounting) && voucherType === "purchase" && (
              <label className="flex items-start gap-1.5 text-xs">
                <input type="checkbox" className="mt-0.5" checked={reverseCharge} onChange={(e) => setReverseCharge(e.target.checked)} />
                <span>The GST on this bill is paid by me to the government, not to the supplier (reverse charge).</span>
              </label>
            )}

            {/* The supplier or customer */}
            <div className="rounded-[6px] border border-[var(--color-border)] p-3 space-y-2">
              <div className="text-xs font-semibold text-[var(--color-foreground)]">{voucherType === "purchase" ? "Supplier" : "Customer"}</div>
              {understood?.party.ask && !askAnswered && !partyId && (
                <div className="rounded-[6px] bg-[var(--color-warning-soft)] px-3 py-2 text-xs space-y-1.5">
                  <div>
                    {understood.party.ask.why === "other_gstin"
                      ? `"${understood.party.ask.name}" in your books has the same name but a different GSTIN, so it is a different business (often a branch in another state). Is this bill from that same party?`
                      : understood.party.ask.why === "other_role"
                        ? `"${understood.party.ask.name}" is in your books as a ${voucherType === "purchase" ? "customer" : "supplier"}. Is this the same business?`
                        : `Is this the same as "${understood.party.ask.name}" in your books?`}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => {
                        setPartyId(understood.party.ask!.partyId);
                        setPartyChoice("existing");
                        setAskAnswered(true);
                      }}
                    >
                      Yes, the same
                    </Button>
                    <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => { setPartyChoice("new"); setAskAnswered(true); }}>
                      No, new {voucherType === "purchase" ? "supplier" : "customer"}
                    </Button>
                  </div>
                </div>
              )}
              {partyChoice === "new" && newParty ? (
                <div className="space-y-2">
                  <div className="text-xs text-[var(--color-muted-foreground)]">
                    <span className="font-medium text-[var(--color-foreground)]">New {voucherType === "purchase" ? "supplier" : "customer"}: {newParty.name || "(name needed)"}</span>
                    {newParty.city ? `, ${newParty.city}` : ""}
                    {newParty.gstin ? `, GSTIN ${newParty.gstin}` : ""}. It will be added when you post this bill.
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor="np-name">Name</Label>
                      <Input id="np-name" className={isLowPartyConf ? "border-[#f59e0b]" : undefined} value={newParty.name} onFocus={() => focusField("Party")} onChange={(e) => setNewParty({ ...newParty, name: e.target.value })} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="np-gstin">GSTIN</Label>
                      <Input
                        id="np-gstin"
                        className="font-mono"
                        value={newParty.gstin ?? ""}
                        onChange={(e) => {
                          const g = e.target.value.toUpperCase().trim();
                          // The state follows the first two digits of the GSTIN.
                          setNewParty({ ...newParty, gstin: g || null, stateCode: /^\d{2}/.test(g) && g.length === 15 ? g.slice(0, 2) : newParty.stateCode });
                          if (/^\d{2}/.test(g) && g.length === 15) setPlaceOfSupply(voucherType === "sales" ? g.slice(0, 2) : placeOfSupply);
                        }}
                      />
                    </div>
                    <div className="space-y-1 sm:col-span-2">
                      <Label htmlFor="np-addr">Address</Label>
                      <Input id="np-addr" value={newParty.billingAddress ?? ""} onChange={(e) => setNewParty({ ...newParty, billingAddress: e.target.value || null })} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="np-city">City</Label>
                      <Input id="np-city" value={newParty.city ?? ""} onChange={(e) => setNewParty({ ...newParty, city: e.target.value || null })} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="np-state">State</Label>
                      <Select id="np-state" value={newParty.stateCode} onChange={(e) => setNewParty({ ...newParty, stateCode: e.target.value })}>
                        {INDIAN_STATES.map((st) => (
                          <option key={st.code} value={st.code}>{st.name}</option>
                        ))}
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="np-pin">PIN code</Label>
                      <Input id="np-pin" inputMode="numeric" value={newParty.pincode ?? ""} onChange={(e) => setNewParty({ ...newParty, pincode: e.target.value.replace(/\D/g, "").slice(0, 6) || null })} />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="np-phone">Phone</Label>
                      <Input id="np-phone" value={newParty.phone ?? ""} onChange={(e) => setNewParty({ ...newParty, phone: e.target.value || null })} />
                    </div>
                  </div>
                  {newParty.notes && <div className="text-[11px] text-[var(--color-muted-foreground)]">{newParty.notes}</div>}
                  <button type="button" className="text-xs text-[var(--color-primary)] hover:underline" onClick={() => setPartyChoice("existing")}>
                    This {voucherType === "purchase" ? "supplier" : "customer"} is already in my books
                  </button>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {partyId && understood?.party.partyId === partyId && (
                    <div className="text-[11px] text-[var(--color-success)]">
                      {understood.party.how === "gstin" ? "Matched by GSTIN." : understood.party.how === "remembered" ? "Same as on an earlier bill." : "Matched by name. Please check it is the right one."}
                    </div>
                  )}
                  <div className={isLowPartyConf && !partyId ? "rounded-[6px] ring-1 ring-[#f59e0b]" : undefined} onFocus={() => focusField("Party")}>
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
                  <button
                    type="button"
                    className="text-xs text-[var(--color-primary)] hover:underline"
                    onClick={() => {
                      setNewParty(
                        newParty ?? { name: doc.parsedBill?.partyName ?? "", type: voucherType === "sales" ? "customer" : "supplier", gstin: null, stateCode: businessStateCode, billingAddress: null, city: null, pincode: null, phone: null, email: null, pan: null, notes: null }
                      );
                      setPartyId("");
                      setPartyChoice("new");
                    }}
                  >
                    Not in my books: add as a new {voucherType === "purchase" ? "supplier" : "customer"}
                  </button>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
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
                <Label htmlFor="bill-due">{voucherType === "purchase" ? "Pay by" : "Due on"}</Label>
                <Input id="bill-due" type="date" min={billDate} value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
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

              {showAccounting && (
                <div className="space-y-1">
                  <Label>Place of supply</Label>
                  <Select value={placeOfSupply} onChange={(e) => setPlaceOfSupply(e.target.value)}>
                    {INDIAN_STATES.map((st) => (
                      <option key={st.code} value={st.code}>
                        {st.code} - {st.name}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
            </div>

            {/* Headed Line Table */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[var(--color-foreground)]">
What is on the bill ({lines.length})
                  {(doc.learnedLineCount ?? 0) > 0 && (
                    <span className="ml-2 font-normal text-[var(--color-success)]">
                      {doc.learnedLineCount} filled in from this supplier&apos;s earlier bills
                    </span>
                  )}
                </span>
                {lines.some((l) => l.kind === "goods" && !l.itemId && !l.accountId) && (
                  <label className="inline-flex items-center gap-1.5 text-xs">
                    <input type="checkbox" checked={addNewItems} onChange={(e) => setAddNewItems(e.target.checked)} />
                    <span>Add all new items</span>
                  </label>
                )}
                {voucherType === "purchase" && addNewItems && lines.some((l) => l.kind === "goods" && !l.itemId && !l.accountId) && (
                  <label className="inline-flex items-center gap-1.5 text-xs">
                    <span>Sell new items at buying price +</span>
                    <Input aria-label="Margin on new items, per cent" className="h-7 w-14 text-xs" inputMode="decimal" placeholder="0" value={newItemMargin} onChange={(e) => setNewItemMargin(e.target.value)} />
                    <span>%</span>
                  </label>
                )}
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
                      <th className="py-1.5 px-2 min-w-[150px]">What is it?</th>
                      <th className="py-1.5 px-2 min-w-[170px]">Item in my books</th>
                      <th className="py-1.5 px-2 min-w-[120px]">As written on the bill</th>
                      <th className="py-1.5 px-2 w-20">HSN/SAC</th>
                      <th className="py-1.5 px-2 min-w-[72px] text-right">Qty</th>
                      <th className="py-1.5 px-2 min-w-[96px] text-right">Rate</th>
                      <th className="py-1.5 px-2 w-16 text-right">Disc</th>
                      <th className="py-1.5 px-2 w-20">GST %</th>
                      {showAccounting && <th className="py-1.5 px-2 min-w-[130px]">Ledger</th>}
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
                            <Select
                              className="h-8 text-xs"
                              aria-label={`Line ${idx + 1}: is this something you sell, something you use up, or equipment you keep?`}
                              value={line.kind}
                              onChange={(e) =>
                                setLines((p) => p.map((x) => (x.key === line.key ? { ...x, kind: e.target.value as LineKind, accountId: "", itemId: e.target.value === "goods" ? x.itemId : "" } : x)))
                              }
                            >
                              <option value="goods">{voucherType === "sales" ? "Something I sold" : "Something I sell"}</option>
                              <option value="expense">Something I use up</option>
                              <option value="equipment">Equipment I keep</option>
                            </Select>
                            {line.kind === "expense" && !line.accountId && (
                              <Select
                                className="h-8 text-xs"
                                aria-label={`Line ${idx + 1}: what kind of expense`}
                                value={line.categoryKey || "other_expense"}
                                onChange={(e) => setLines((p) => p.map((x) => (x.key === line.key ? { ...x, categoryKey: e.target.value } : x)))}
                              >
                                {EXPENSE_CHOICES.map((ch) => (
                                  <option key={ch.key} value={ch.key}>{ch.label}</option>
                                ))}
                              </Select>
                            )}
                          </td>
                          <td className="py-1.5 px-1 space-y-1">
                            {line.kind !== "goods" ? (
                              <div className="pt-2 text-[11px] text-[var(--color-muted-foreground)]">
                                {line.kind === "equipment" ? "Kept as equipment. No stock is added." : "Recorded as an expense. No stock is added."}
                              </div>
                            ) : (
                              <>
                                <SearchCombobox
                                  value={line.itemId}
                                  selectedLabel={itemCacheRef.current.get(line.itemId)?.name}
                                  placeholder={addNewItems && line.name.trim() ? "New item (or search)..." : "Search item..."}
                                  initialOptions={initialItemOptions}
                                  onSearch={searchItems}
                                  onSelect={(val) => handleSelectItemOnLine(line.key, val)}
                                />
                                {!line.itemId && line.name.trim() && (
                                  <div className="text-[11px] text-[var(--color-muted-foreground)]">
                                    {addNewItems ? (
                                      <span>
                                        <span className="font-medium text-[var(--color-foreground)]">New item:</span> {line.name.trim()}
                                        {line.hsnSac ? `, HSN ${line.hsnSac}` : ""}
                                        {line.newItem?.unitCode ? `, ${line.newItem.unitCode}` : ""}, GST {formatBps(Number.parseInt(line.gstRateBps || "0", 10) || 0)}. Added when you post.
                                        {voucherType === "purchase" && (
                                          <span className="ml-1 inline-flex items-center gap-1">
                                            <span>Sell at ₹</span>
                                            <input
                                              aria-label={`Selling price of ${line.name.trim()}`}
                                              className="h-6 w-20 rounded-[4px] border border-[var(--color-border)] bg-[var(--color-surface)] px-1 text-[11px] tabular-nums"
                                              inputMode="decimal"
                                              placeholder={Number(newItemMargin) > 0 && Number(line.rate) > 0 ? (Number(line.rate) * (1 + Number(newItemMargin) / 100)).toFixed(2) : "later"}
                                              value={sellAt[line.key] ?? ""}
                                              onChange={(e) => setSellAt((p) => ({ ...p, [line.key]: e.target.value }))}
                                            />
                                          </span>
                                        )}
                                      </span>
                                    ) : (
                                      <span className="text-[var(--color-danger)]">Choose an item, or tick &quot;Add all new items&quot;.</span>
                                    )}
                                    {line.suggestedItemId && itemCacheRef.current.get(line.suggestedItemId) && (
                                      <button
                                        type="button"
                                        className="ml-1 text-[var(--color-primary)] hover:underline"
                                        onClick={() => handleSelectItemOnLine(line.key, line.suggestedItemId)}
                                      >
                                        Same as &quot;{itemCacheRef.current.get(line.suggestedItemId)!.name}&quot;?
                                      </button>
                                    )}
                                  </div>
                                )}
                              </>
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
                          {showAccounting && (
                            <td className="py-1.5 px-1">
                              <SearchCombobox
                                value={line.accountId}
                                selectedLabel={accountCacheRef.current.get(line.accountId)?.name}
                                placeholder="Chosen for you"
                                initialOptions={initialAccountOptions}
                                onSearch={searchAccounts}
                                onSelect={(val) =>
                                  setLines((p) =>
                                    p.map((x) => (x.key === line.key ? { ...x, accountId: val } : x))
                                  )
                                }
                              />
                            </td>
                          )}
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
                    }).flatMap((row, idx) => {
                      const line = lines[idx]!;
                      const t = trackedOf(line);
                      const read = Boolean(t.batchNo || t.serialNo);
                      if (line.kind !== "goods" || (!read && !line.itemId)) return [row];
                      const setT = (patch: Partial<typeof t>) => setReadTracked((p) => ({ ...p, [line.key]: { ...t, ...patch } }));
                      return [
                        row,
                        <tr key={`${line.key}-tracked`} className="border-b border-[var(--color-border)] bg-[var(--color-surface-muted)]/40">
                          <td colSpan={14} className="px-3 py-2">
                            <div className="flex flex-wrap items-start gap-3">
                              {read && (
                                <>
                                  <div className="w-32 space-y-0.5">
                                    <label className="block text-[11px] text-[var(--color-muted-foreground)]" htmlFor={`${line.key}-batch`}>Batch (read from the bill)</label>
                                    <Input id={`${line.key}-batch`} className="h-8 text-xs" value={t.batchNo} onChange={(e) => setT({ batchNo: e.target.value })} />
                                  </div>
                                  {t.batchNo.trim() && (
                                    <div className="w-36 space-y-0.5">
                                      <label className="block text-[11px] text-[var(--color-muted-foreground)]" htmlFor={`${line.key}-exp`}>Expiry date</label>
                                      <Input id={`${line.key}-exp`} type="date" className="h-8 text-xs" value={t.expiryDate} onChange={(e) => setT({ expiryDate: e.target.value })} />
                                    </div>
                                  )}
                                  {(t.serialNo.trim() || (readTracked[line.key]?.serialNo ?? null) !== null) && (
                                    <div className="w-64 space-y-0.5">
                                      <label className="block text-[11px] text-[var(--color-muted-foreground)]" htmlFor={`${line.key}-serial`}>
                                        Numbers read from the bill ({t.serialNo.split(/[,;\n]+/).filter((x) => x.trim()).length})
                                      </label>
                                      <textarea id={`${line.key}-serial`} rows={2} className="w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 font-mono text-xs" value={t.serialNo} onChange={(e) => setT({ serialNo: e.target.value })} />
                                    </div>
                                  )}
                                </>
                              )}
                              {line.itemId && (
                                <TrackedLineInputs
                                  itemId={line.itemId}
                                  outward={voucherType === "sales"}
                                  values={detailsOf(line)}
                                  onChange={(k, v) => setLines((prev) => prev.map((l) => (l.key === line.key ? { ...l, custom: { ...detailsOf(l), [k]: v } } : l)))}
                                  onCount={() => undefined}
                                />
                              )}
                            </div>
                          </td>
                        </tr>,
                      ];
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

            {doc.reviewStatus !== "posted" && printedTotal !== null && Math.abs(computedTotals.grandTotalPaise - printedTotal) > 100 && (
              <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs space-y-1.5">
                <div>
                  The bill says <strong className="tabular-nums">{formatINR(printedTotal)}</strong>, but the lines above come to{" "}
                  <strong className="tabular-nums">{formatINR(computedTotals.grandTotalPaise)}</strong>, a difference of{" "}
                  <strong className="tabular-nums">{formatINR(Math.abs(computedTotals.grandTotalPaise - printedTotal))}</strong>. Check the rate and GST % on each line against the bill.
                </div>
                <label className="inline-flex items-center gap-1.5 font-medium">
                  <input type="checkbox" checked={confirmTotalDiffers} onChange={(e) => setConfirmTotalDiffers(e.target.checked)} />
                  <span>I have checked; post it at {formatINR(computedTotals.grandTotalPaise)}</span>
                </label>
              </div>
            )}
            {doc.reviewStatus !== "posted" && partyChoice === "existing" && partyId === understood?.party.partyId && detailsToAdd && (
              <label className="flex items-start gap-1.5 text-xs">
                <input type="checkbox" className="mt-0.5" checked={addPartyDetails} onChange={(e) => setAddPartyDetails(e.target.checked)} />
                <span>
                  Add these details from the bill to {selectedParty?.name ?? "this party"}:{" "}
                  {[detailsToAdd.gstin ? `GSTIN ${detailsToAdd.gstin}` : "", detailsToAdd.billingAddress, detailsToAdd.city, detailsToAdd.pincode, detailsToAdd.phone, detailsToAdd.email].filter(Boolean).join(", ") || "state"}
                </span>
              </label>
            )}
            {doc.reviewStatus !== "posted" && partyChoice === "existing" && partyId === understood?.party.partyId && onAccount.length > 0 && (
              <label className="flex items-start gap-1.5 text-xs">
                <input type="checkbox" className="mt-0.5" checked={applyOnAccount} onChange={(e) => setApplyOnAccount(e.target.checked)} />
                <span>
                  {voucherType === "purchase" ? "You already paid" : "You already received"}{" "}
                  {onAccount.map((a) => `${formatINR(a.amountPaise)} on ${a.date.slice(8, 10)}/${a.date.slice(5, 7)}/${a.date.slice(0, 4)}`).join(" and ")} that is not set against any bill. Set it against this bill?
                </span>
              </label>
            )}
            {doc.reviewStatus !== "posted" && (
              <fieldset className="rounded-[6px] border border-[var(--color-border)] p-3 text-xs space-y-2">
                <legend className="px-1 font-semibold text-[var(--color-foreground)]">
                  {voucherType === "purchase" ? "Did you pay this bill already?" : "Did the customer pay this bill already?"}
                </legend>
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {([
                    ["credit", voucherType === "purchase" ? "No, on credit" : "No, they will pay later"],
                    ["cash", "Yes, in cash"],
                    ["bank", voucherType === "purchase" ? "Yes, from bank" : "Yes, into bank"],
                  ] as const).map(([mode, label]) => (
                    <label key={mode} className="inline-flex items-center gap-1.5">
                      <input type="radio" name="bill-paid" checked={payMode === mode} onChange={() => setPayMode(mode)} />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
                {payMode !== "credit" && (
                  <div className="flex flex-wrap items-end gap-3">
                    {payMode === "bank" && (
                      <div className="space-y-1">
                        <Label htmlFor="pay-bank">Which bank account</Label>
                        {payBanks === null ? (
                          <div className="h-8 pt-2 text-[var(--color-muted-foreground)]">Loading…</div>
                        ) : payBanks.length === 0 ? (
                          <div className="pt-2 text-[var(--color-danger)]">No bank account is set up yet. Add one under Upload &amp; Review, or choose cash.</div>
                        ) : (
                          <Select id="pay-bank" className="h-8 text-xs" value={payBankId} onChange={(e) => setPayBankId(e.target.value)}>
                            {payBanks.map((bk) => (
                              <option key={bk.accountId} value={bk.accountId}>{bk.bankName}</option>
                            ))}
                          </Select>
                        )}
                      </div>
                    )}
                    <div className="space-y-1">
                      <Label htmlFor="pay-amount">Amount paid (leave empty for the full bill)</Label>
                      <Input id="pay-amount" className="h-8 w-40 text-xs tabular-nums-money" inputMode="decimal" placeholder={formatINR(computedTotals.grandTotalPaise, { showSymbol: false })} value={payAmount} onChange={(e) => setPayAmount(e.target.value)} />
                    </div>
                    <div className="pb-2 text-[var(--color-muted-foreground)]">The payment is saved against this bill in the same step.</div>
                  </div>
                )}
              </fieldset>
            )}

            <div className="flex justify-end gap-2">
              {doc.reviewStatus === "posted" && doc.postedVoucherId ? (
                <Link href={`/vouchers/${doc.postedVoucherId}`}>
                  <Button size="sm">Open the saved bill</Button>
                </Link>
              ) : (
                !postNotes[voucherType] ? (
                  <Button
                    onClick={() => void handlePost(false)}
                    disabled={
                      busy ||
                      (partyChoice === "new" ? !newParty?.name.trim() : !partyId) ||
                      (understood?.kind === "not_ours" && !confirmNotOurs) ||
                      (doubtful.length > 0 && !checkedDoubtful) ||
                      (printedTotal !== null && Math.abs(computedTotals.grandTotalPaise - printedTotal) > 100 && !confirmTotalDiffers) ||
                      (payMode === "bank" && !payBankId)
                    }
                  >
                    {busy ? en.common.saving : "Confirm & Post Bill"}
                  </Button>
                ) : (
                  <span className="text-xs text-[var(--color-muted-foreground)]">{postNotes[voucherType]}</span>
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
        onConfirm={() => {
          dateOkRef.current = true;
          void handlePost(true);
        }}
        onCancel={() => setConfirmDateMsg(null)}
      />
      <ConfirmDialog
        open={Boolean(confirmCashMsg)}
        title="Not enough cash"
        description={confirmCashMsg ?? ""}
        confirmLabel="Save anyway"
        cancelLabel="Go back"
        variant="danger"
        busy={busy}
        onConfirm={() => {
          cashOkRef.current = true;
          setConfirmCashMsg(null);
          void handlePost(dateOkRef.current);
        }}
        onCancel={() => setConfirmCashMsg(null)}
      />
    </div>
  );
}

"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { en } from "@/lib/i18n/en";
import { DEFAULT_ACTIVE_GST_RATE_BPS, INDIAN_STATES, LEGACY_GST_RATE_BPS } from "@/lib/constants/gst";
import {
  formatBps,
  formatDateDDMMYYYY,
  formatINR,
  parseQtyToMilli,
  parseRateToTenK,
  parseRupeesToPaise,
} from "@/lib/accounting/money";
import {
  computeInvoiceTotals,
  computeLineGst,
  isInterstateSupply,
} from "@/lib/accounting/gst";
import type { VoucherType } from "@/lib/accounting/engine";

interface PartyOption {
  id: string;
  name: string;
  type: string;
  stateCode: string;
  accountId: string;
}

interface ItemOption {
  id: string;
  name: string;
  hsnSac: string | null;
  gstRateBps: number;
  cessRateBps: number;
  saleRateTenK: number;
  purchaseRateTenK: number;
  isTaxInclusiveSale: boolean;
  isTaxInclusivePurchase: boolean;
  baseUnitId: string;
  unitCode: string;
  avgCostTenK: number;
  currentQtyMilli: number;
}

interface AccountOption {
  id: string;
  code: string;
  name: string;
  groupCode: string;
  groupName: string;
  isPartyLedger: number;
  isBankAccount: number;
}

interface OpenBill {
  id: string;
  voucherId?: string | null;
  refNumber: string;
  refDate: string;
  dueDate: string;
  direction?: "receivable" | "payable";
  pendingAmountPaise: number;
  overdueDays: number;
}

interface LineDraft {
  key: string;
  itemId: string;
  accountId: string;
  taxability: "taxable" | "exempt" | "nil_rated" | "non_gst";
  description: string;
  hsnSac: string;
  qty: string;
  rate: string;
  discount: string;
  gstRateBps: string;
  isTaxInclusive: boolean;
}

interface JournalDraft {
  key: string;
  accountId: string;
  partyId: string;
  debit: string;
  credit: string;
}

interface EditVoucherSeed {
  id: string;
  voucherNumber: string;
  voucherDate: string;
  partyId: string | null;
  placeOfSupplyStateCode: string | null;
  partyBillNo: string | null;
  referenceVoucherId: string | null;
  isReverseCharge: boolean;
  narration: string | null;
  grandTotalPaise: number;
  lines: Array<{
    itemId: string | null;
    accountId: string | null;
    description: string | null;
    hsnSac: string | null;
    qtyMilli: number;
    rateTenK: number;
    discountPaise: number;
    taxability: string;
    gstRateBps: number;
    isTaxInclusive: boolean;
  }>;
  journalLines: Array<{
    accountId: string;
    partyId: string | null;
    debitPaise: number;
    creditPaise: number;
  }>;
}

interface VoucherEntryClientProps {
  initialType: VoucherType;
  businessStateCode: string;
  parties: PartyOption[];
  items: ItemOption[];
  accounts: AccountOption[];
  gstRateConfig?: { activeRatesBps: number[]; legacyRatesBps: number[] };
  editVoucher?: EditVoucherSeed;
}

function makeLine(): LineDraft {
  return {
    key: Math.random().toString(36).slice(2, 10),
    itemId: "",
    accountId: "",
    taxability: "taxable",
    description: "",
    hsnSac: "",
    qty: "1",
    rate: "0",
    discount: "0",
    gstRateBps: "1800",
    isTaxInclusive: false,
  };
}

function makeJournalLine(): JournalDraft {
  return {
    key: Math.random().toString(36).slice(2, 10),
    accountId: "",
    partyId: "",
    debit: "",
    credit: "",
  };
}

export function VoucherEntryClient({
  initialType,
  businessStateCode,
  parties,
  items,
  accounts,
  gstRateConfig,
  editVoucher,
}: VoucherEntryClientProps) {
  const router = useRouter();
  const isEditing = Boolean(editVoucher);
  const activeRates = gstRateConfig?.activeRatesBps ?? [...DEFAULT_ACTIVE_GST_RATE_BPS];
  const legacyRates = gstRateConfig?.legacyRatesBps ?? [...LEGACY_GST_RATE_BPS];
  const [voucherType, setVoucherType] = React.useState<VoucherType>(initialType);
  const [voucherDate, setVoucherDate] = React.useState(() =>
    editVoucher?.voucherDate ??
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date())
  );
  const [voucherNumber, setVoucherNumber] = React.useState(editVoucher?.voucherNumber ?? "");
  const [confirmDateMsg, setConfirmDateMsg] = React.useState<string | null>(null);
  const [partyId, setPartyId] = React.useState(editVoucher?.partyId ?? "");
  const [placeOfSupply, setPlaceOfSupply] = React.useState(
    editVoucher?.placeOfSupplyStateCode ?? businessStateCode
  );
  const [partyBillNo, setPartyBillNo] = React.useState(editVoucher?.partyBillNo ?? "");
  const [referenceVoucherId, setReferenceVoucherId] = React.useState(
    editVoucher?.referenceVoucherId ?? ""
  );
  const [isReverseCharge, setIsReverseCharge] = React.useState(
    Boolean(editVoucher?.isReverseCharge)
  );
  const [narration, setNarration] = React.useState(editVoucher?.narration ?? "");
  const [idempotencyKey] = React.useState(
    () => `vch_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  );

  // Item mode lines
  const [lines, setLines] = React.useState<LineDraft[]>(() =>
    editVoucher && editVoucher.lines.length > 0
      ? editVoucher.lines.map((l) => ({
          key: Math.random().toString(36).slice(2, 10),
          itemId: l.itemId ?? "",
          accountId: l.accountId ?? "",
          taxability: (l.taxability as LineDraft["taxability"]) || "taxable",
          description: l.description ?? "",
          hsnSac: l.hsnSac ?? "",
          qty: String(l.qtyMilli / 1000),
          rate: String(l.rateTenK / 10000),
          discount: String(l.discountPaise / 100),
          gstRateBps: String(l.gstRateBps),
          isTaxInclusive: l.isTaxInclusive,
        }))
      : [makeLine()]
  );

  // Receipt / Payment state
  const cashBankAccounts = React.useMemo(
    () => accounts.filter((a) => a.groupCode === "CASH_IN_HAND" || a.groupCode === "BANK_ACCOUNTS"),
    [accounts]
  );
  const [cashBankAccountId, setCashBankAccountId] = React.useState(() => {
    if (editVoucher && (initialType === "receipt" || initialType === "payment")) {
      const cb = editVoucher.journalLines.find((j) =>
        cashBankAccounts.some((c) => c.id === j.accountId)
      );
      if (cb) return cb.accountId;
    }
    return cashBankAccounts[0]?.id ?? "";
  });
  const [settlementMode, setSettlementMode] = React.useState<"party" | "ledger">(
    editVoucher && !editVoucher.partyId && (initialType === "receipt" || initialType === "payment")
      ? "ledger"
      : "party"
  );
  const [counterAccountId, setCounterAccountId] = React.useState(() => {
    if (editVoucher && !editVoucher.partyId && (initialType === "receipt" || initialType === "payment")) {
      const other = editVoucher.journalLines.find(
        (j) => !cashBankAccounts.some((c) => c.id === j.accountId)
      );
      return other?.accountId ?? "";
    }
    return "";
  });
  const [amount, setAmount] = React.useState(
    editVoucher && (initialType === "receipt" || initialType === "payment")
      ? String(editVoucher.grandTotalPaise / 100)
      : ""
  );
  const [openBills, setOpenBills] = React.useState<OpenBill[]>([]);
  const [billAllocAmounts, setBillAllocAmounts] = React.useState<Record<string, string>>({});
  const [remainderMode, setRemainderMode] = React.useState<"advance" | "on_account">("on_account");

  // Journal / Contra lines
  const [journalDrafts, setJournalDrafts] = React.useState<JournalDraft[]>(() =>
    editVoucher && editVoucher.journalLines.length >= 2 && (initialType === "journal" || initialType === "contra")
      ? editVoucher.journalLines.map((j) => ({
          key: Math.random().toString(36).slice(2, 10),
          accountId: j.accountId,
          partyId: j.partyId ?? "",
          debit: j.debitPaise > 0 ? String(j.debitPaise / 100) : "",
          credit: j.creditPaise > 0 ? String(j.creditPaise / 100) : "",
        }))
      : [makeJournalLine(), makeJournalLine()]
  );

  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [warnings, setWarnings] = React.useState<Array<{ code: string; message: string }>>([]);
  const [confirmWarningsOpen, setConfirmWarningsOpen] = React.useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = React.useState(false);
  const [loadingBills, setLoadingBills] = React.useState(false);

  // Server-backed caches so type-to-search picks keep labels & defaults even outside initial 25 rows
  const partyCacheRef = React.useRef<Map<string, PartyOption>>(
    new Map(parties.map((p) => [p.id, p]))
  );
  const itemCacheRef = React.useRef<Map<string, ItemOption>>(
    new Map(items.map((i) => [i.id, i]))
  );
  const accountCacheRef = React.useRef<Map<string, AccountOption>>(
    new Map(accounts.map((a) => [a.id, a]))
  );

  const initialPartyOptions = React.useMemo<ComboboxOption[]>(
    () => parties.slice(0, 25).map((p) => ({ value: p.id, label: p.name, sublabel: p.type })),
    [parties]
  );
  const initialItemOptions = React.useMemo<ComboboxOption[]>(
    () =>
      items.slice(0, 25).map((it) => ({
        value: it.id,
        label: `${it.name} (${it.unitCode})`,
        sublabel: it.hsnSac ? `HSN ${it.hsnSac}` : undefined,
      })),
    [items]
  );
  const initialNonPartyAccountOptions = React.useMemo<ComboboxOption[]>(
    () =>
      accounts
        .filter((a) => a.isPartyLedger === 0)
        .slice(0, 25)
        .map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName })),
    [accounts]
  );
  const initialAccountOptions = React.useMemo<ComboboxOption[]>(
    () =>
      accounts
        .slice(0, 25)
        .map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName })),
    [accounts]
  );

  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { parties: PartyOption[] };
    for (const p of data.parties) partyCacheRef.current.set(p.id, p);
    return data.parties.map((p) => ({ value: p.id, label: p.name, sublabel: p.type }));
  }, []);

  const searchItems = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/items?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { items: ItemOption[] };
    for (const it of data.items) itemCacheRef.current.set(it.id, it);
    return data.items.map((it) => ({
      value: it.id,
      label: `${it.name} (${it.unitCode})`,
      sublabel: it.hsnSac ? `HSN ${it.hsnSac}` : undefined,
    }));
  }, []);

  const searchNonPartyAccounts = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const ctx =
      voucherType === "sales" || voucherType === "bill_of_supply" || voucherType === "credit_note"
        ? "sales_line"
        : voucherType === "purchase" || voucherType === "debit_note"
          ? "purchase_line"
          : "all";
    const res = await fetch(
      `/api/accounts?onlyNonParty=true&context=${ctx}&limit=20&search=${encodeURIComponent(q)}`
    );
    if (!res.ok) return [];
    const data = (await res.json()) as { accounts: AccountOption[] };
    for (const a of data.accounts) accountCacheRef.current.set(a.id, a);
    return data.accounts.map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName }));
  }, [voucherType]);

  const searchAllAccounts = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/accounts?limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const data = (await res.json()) as { accounts: AccountOption[] };
    for (const a of data.accounts) accountCacheRef.current.set(a.id, a);
    return data.accounts.map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName }));
  }, []);

  const isItemMode =
    voucherType === "sales" ||
    voucherType === "bill_of_supply" ||
    voucherType === "purchase" ||
    voucherType === "credit_note" ||
    voucherType === "debit_note";
  const isMoneyMode = voucherType === "receipt" || voucherType === "payment";
  const isNoteMode = voucherType === "credit_note" || voucherType === "debit_note";
  const isJournalMode = voucherType === "journal" || voucherType === "contra";

  // Auto-set place of supply when party changes + fetch open bills for Receipt/Payment or Credit/Debit Note
  React.useEffect(() => {
    const p = partyCacheRef.current.get(partyId) ?? parties.find((x) => x.id === partyId);
    if (p) {
      setPlaceOfSupply(p.stateCode);
    }
    const needBills = (isMoneyMode && settlementMode === "party") || isNoteMode;
    if (needBills && partyId) {
      let active = true;
      setLoadingBills(true);
      const dir =
        voucherType === "receipt" || voucherType === "credit_note"
          ? "receivable"
          : voucherType === "payment" || voucherType === "debit_note"
            ? "payable"
            : "";
      const qs = new URLSearchParams({ asOfDate: voucherDate });
      if (dir) qs.set("direction", dir);
      if (isMoneyMode) qs.set("excludeCredits", "true");
      fetch(`/api/parties/${partyId}/open-bills?${qs.toString()}`)
        .then((r) => r.json())
        .then((data) => {
          if (!active) return;
          setOpenBills(data.bills ?? []);
          setBillAllocAmounts({});
          setReferenceVoucherId("");
        })
        .catch(() => {
          if (active) setOpenBills([]);
        })
        .finally(() => {
          if (active) setLoadingBills(false);
        });
      return () => {
        active = false;
      };
    } else {
      setLoadingBills(false);
      setOpenBills([]);
      setBillAllocAmounts({});
      setReferenceVoucherId("");
    }
  }, [partyId, voucherType, isMoneyMode, isNoteMode, settlementMode, voucherDate, parties]);

  // Live GST computation for item vouchers
  const isInterstate = isInterstateSupply(businessStateCode, placeOfSupply);
  const isTaxExemptDoc = voucherType === "bill_of_supply";

  const computedLineResults = React.useMemo(() => {
    return lines.map((l) => {
      try {
        const qtyMilli = parseQtyToMilli(l.qty || "0");
        const rateTenK = parseRateToTenK(l.rate || "0");
        const discountPaise = parseRupeesToPaise(l.discount || "0");
        const gstRateBps = Number.parseInt(l.gstRateBps || "0", 10) || 0;
        return computeLineGst({
          qtyMilli: Math.max(0, qtyMilli),
          rateTenK: Math.max(0, rateTenK),
          discountPaise: Math.max(0, discountPaise),
          taxability: l.taxability,
          gstRateBps,
          isTaxInclusive: l.isTaxInclusive,
          isInterstate,
          isTaxExemptDocument: isTaxExemptDoc,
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
  }, [lines, isInterstate, isTaxExemptDoc]);

  const invoiceTotals = React.useMemo(
    () => computeInvoiceTotals(computedLineResults, true),
    [computedLineResults]
  );

  // Live balance check for Journal/Contra
  const journalSums = React.useMemo(() => {
    let dr = 0;
    let cr = 0;
    for (const j of journalDrafts) {
      try {
        dr += parseRupeesToPaise(j.debit || "0");
        cr += parseRupeesToPaise(j.credit || "0");
      } catch {
        // ignore invalid mid-typing
      }
    }
    return { dr, cr, balanced: dr > 0 && dr === cr };
  }, [journalDrafts]);

  const handleItemSelect = (lineKey: string, itemId: string) => {
    const it = itemCacheRef.current.get(itemId) ?? items.find((i) => i.id === itemId);
    setLines((prev) =>
      prev.map((l) => {
        if (l.key !== lineKey) return l;
        if (!it) return { ...l, itemId: "" };
        const isPurchaseSide = voucherType === "purchase" || voucherType === "debit_note";
        const rate = isPurchaseSide ? it.purchaseRateTenK : it.saleRateTenK;
        const incl = isPurchaseSide ? it.isTaxInclusivePurchase : it.isTaxInclusiveSale;
        return {
          ...l,
          itemId: it.id,
          description: it.name,
          hsnSac: it.hsnSac ?? "",
          rate: String(rate / 10000),
          gstRateBps: String(it.gstRateBps),
          isTaxInclusive: incl,
        };
      })
    );
  };

  const addLine = React.useCallback(() => {
    if (isItemMode) setLines((p) => [...p, makeLine()]);
    if (isJournalMode) setJournalDrafts((p) => [...p, makeJournalLine()]);
  }, [isItemMode, isJournalMode]);

  const removeLastOrLine = React.useCallback(
    (key?: string) => {
      if (isItemMode) {
        setLines((p) => (p.length <= 1 ? p : key ? p.filter((x) => x.key !== key) : p.slice(0, -1)));
      }
      if (isJournalMode) {
        setJournalDrafts((p) =>
          p.length <= 2 ? p : key ? p.filter((x) => x.key !== key) : p.slice(0, -1)
        );
      }
    },
    [isItemMode, isJournalMode]
  );

  const submitVoucher = React.useCallback(async (forcePost = false, confirmUnusualDate = false) => {
    setError(null);
    if (!forcePost) setWarnings([]);
    setSaving(true);
    try {
      let payload: Record<string, unknown> = {
        voucherType,
        voucherDate,
        voucherNumber: voucherNumber.trim() || undefined,
        narration: narration.trim() || null,
        idempotencyKey,
        ...(confirmUnusualDate ? { confirmUnusualDate: true } : {}),
      };

      if (isItemMode) {
        payload = {
          ...payload,
          partyId,
          placeOfSupplyStateCode: placeOfSupply,
          partyBillNo: partyBillNo.trim() || null,
          referenceVoucherId: isNoteMode ? (referenceVoucherId || null) : null,
          isReverseCharge,
          lines: lines.map((l) => ({
            itemId: l.itemId || null,
            accountId: l.accountId || null,
            taxability: l.taxability,
            description: l.description.trim() || null,
            hsnSac: l.hsnSac.trim() || null,
            qtyMilli: parseQtyToMilli(l.qty || "0"),
            rateTenK: parseRateToTenK(l.rate || "0"),
            discountPaise: parseRupeesToPaise(l.discount || "0"),
            gstRateBps: Number.parseInt(l.gstRateBps || "0", 10) || 0,
            isTaxInclusive: l.isTaxInclusive,
          })),
        };
      } else if (isMoneyMode) {
        const totalPaise = parseRupeesToPaise(amount || "0");
        const allocations: Array<Record<string, unknown>> = [];
        if (settlementMode === "party" && partyId) {
          let allocatedSum = 0;
          for (const b of openBills) {
            const rawVal = billAllocAmounts[b.id];
            if (!rawVal || rawVal.trim() === "") continue;
            const allocPaise = parseRupeesToPaise(rawVal);
            if (allocPaise > 0) {
              allocations.push({
                allocationType: "against_ref",
                billReferenceId: b.id,
                amountPaise: allocPaise,
              });
              allocatedSum += allocPaise;
            }
          }
          const remainder = totalPaise - allocatedSum;
          if (remainder > 0) {
            allocations.push({
              allocationType: remainderMode,
              amountPaise: remainder,
            });
          }
        }

        payload = {
          ...payload,
          cashBankAccountId,
          partyId: settlementMode === "party" ? partyId : null,
          counterAccountId: settlementMode === "ledger" ? counterAccountId : null,
          amountPaise: totalPaise,
          allocations,
        };
      } else {
        payload = {
          ...payload,
          journalLines: journalDrafts
            .filter((j) => j.accountId && (j.debit || j.credit))
            .map((j) => ({
              accountId: j.accountId,
              partyId: j.partyId || null,
              debitPaise: parseRupeesToPaise(j.debit || "0"),
              creditPaise: parseRupeesToPaise(j.credit || "0"),
            })),
        };
      }

      // Check non-blocking warnings BEFORE posting so user can review & confirm
      if (
        !isEditing &&
        !forcePost &&
        (voucherType === "sales" || voucherType === "bill_of_supply") &&
        partyId
      ) {
        const warnRes = await fetch("/api/vouchers", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...payload, previewWarnings: true }),
        });
        if (warnRes.ok) {
          const warnData = await warnRes.json();
          if (Array.isArray(warnData.warnings) && warnData.warnings.length > 0) {
            setWarnings(warnData.warnings);
            setConfirmWarningsOpen(true);
            return;
          }
        }
      }

      const res = await fetch(isEditing ? `/api/vouchers/${editVoucher!.id}` : "/api/vouchers", {
        method: isEditing ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 && data.code === "DATE_CONFIRM_REQUIRED") {
          setConfirmDateMsg(data.error ?? "Confirm to save with this date.");
          return;
        }
        setError(data.error ?? "Failed to save voucher");
        return;
      }

      setConfirmWarningsOpen(false);
      setConfirmDateMsg(null);
      router.push(`/vouchers/${data.voucher.id}`);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save voucher");
    } finally {
      setSaving(false);
    }
  }, [
    isEditing,
    editVoucher,
    voucherType,
    voucherDate,
    voucherNumber,
    narration,
    idempotencyKey,
    isItemMode,
    isMoneyMode,
    partyId,
    placeOfSupply,
    partyBillNo,
    referenceVoucherId,
    isNoteMode,
    isReverseCharge,
    lines,
    amount,
    settlementMode,
    openBills,
    billAllocAmounts,
    remainderMode,
    cashBankAccountId,
    counterAccountId,
    journalDrafts,
    router,
  ]);

  // Track whether the user has typed or changed anything so Esc/Cancel asks before discarding
  const hasUnsavedChanges = React.useMemo(() => {
    if (narration.trim() || partyBillNo.trim()) return true;
    if (!isEditing) {
      if (partyId || voucherNumber.trim() || amount.trim()) return true;
      if (lines.some((l) => l.itemId || l.description.trim() || (l.rate !== "0" && l.rate !== ""))) return true;
      if (journalDrafts.some((j) => j.accountId || j.debit || j.credit)) return true;
      return false;
    }
    return true;
  }, [isEditing, narration, partyBillNo, partyId, voucherNumber, amount, lines, journalDrafts]);

  const handleLeave = React.useCallback(() => {
    if (hasUnsavedChanges) {
      setConfirmDiscardOpen(true);
      return;
    }
    router.back();
  }, [hasUnsavedChanges, router]);

  // Keyboard-first shortcuts: Ctrl+S save, Alt+N add line, Ctrl+D delete line, Esc cancel
  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void submitVoucher();
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        addLine();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
        e.preventDefault();
        removeLastOrLine();
      } else if (e.key === "Escape") {
        if (confirmWarningsOpen) {
          setConfirmWarningsOpen(false);
          return;
        }
        handleLeave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [submitVoucher, addLine, removeLastOrLine, confirmWarningsOpen, handleLeave]);

  const pickerAccounts =
    voucherType === "contra"
      ? cashBankAccounts
      : accounts;

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {en.vouchers.types[voucherType]}
          </h1>
          <p className="text-xs text-[var(--color-subtle-foreground)]">
            {en.vouchers.form.shortcutHint}
          </p>
        </div>

        {!isEditing && (
          <Select
            value={voucherType}
            onChange={(e) => setVoucherType(e.target.value as VoucherType)}
            className="w-48"
          >
            {(Object.keys(en.vouchers.types) as VoucherType[]).map((t) => (
              <option key={t} value={t}>
                {en.vouchers.types[t]}
              </option>
            ))}
          </Select>
        )}
      </div>

      {error && (
        <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-sm text-[var(--color-danger)]">
          {error}
        </div>
      )}

      {warnings.length > 0 && (
        <div className="rounded-[6px] border border-[#fde68a] bg-[var(--color-warning-soft)] px-3 py-2 text-xs text-[var(--color-warning)] space-y-1">
          <div className="font-semibold flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5" />
            <span>{en.vouchers.form.warningsTitle}</span>
          </div>
          {warnings.map((w, i) => (
            <div key={i}>{w.message}</div>
          ))}
        </div>
      )}

      <Card>
        <CardContent className="p-4 space-y-4">
          {/* Common Header */}
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div className="space-y-1">
              <Label htmlFor="vch-date">{en.vouchers.form.voucherDate}</Label>
              <Input
                id="vch-date"
                type="date"
                value={voucherDate}
                onChange={(e) => setVoucherDate(e.target.value)}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="vch-no">{en.vouchers.form.voucherNumber}</Label>
              <Input
                id="vch-no"
                value={voucherNumber}
                onChange={(e) => setVoucherNumber(e.target.value)}
              />
            </div>

            {isItemMode && (
              <>
                <div className="space-y-1">
                  <Label htmlFor="vch-party">{en.vouchers.form.party}</Label>
                  <SearchCombobox
                    id="vch-party"
                    value={partyId}
                    selectedLabel={partyCacheRef.current.get(partyId)?.name}
                    placeholder={en.vouchers.form.selectParty}
                    initialOptions={initialPartyOptions}
                    onSearch={searchParties}
                    onSelect={(val) => setPartyId(val)}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="vch-pos">{en.vouchers.form.placeOfSupply}</Label>
                  <Select
                    id="vch-pos"
                    value={placeOfSupply}
                    onChange={(e) => setPlaceOfSupply(e.target.value)}
                  >
                    {INDIAN_STATES.map((s) => (
                      <option key={s.code} value={s.code}>
                        {s.code} - {s.name}
                      </option>
                    ))}
                  </Select>
                </div>
              </>
            )}

            {isMoneyMode && (
              <>
                <div className="space-y-1">
                  <Label htmlFor="vch-cash-bank">{en.vouchers.form.cashBankAccount}</Label>
                  <Select
                    id="vch-cash-bank"
                    value={cashBankAccountId}
                    onChange={(e) => setCashBankAccountId(e.target.value)}
                  >
                    {cashBankAccounts.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="vch-amt">{en.vouchers.form.amount}</Label>
                  <Input
                    id="vch-amt"
                    className="tabular-nums-money font-semibold"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="0.00"
                  />
                </div>
              </>
            )}
          </div>

          {/* Note invoice reference selector (credit_note / debit_note) */}
          {isNoteMode && (
            <div className="max-w-md space-y-1">
              <Label htmlFor="vch-ref-inv">
                {voucherType === "credit_note"
                  ? "Against Sales Invoice (optional)"
                  : "Against Purchase Bill (optional)"}
              </Label>
              <Select
                id="vch-ref-inv"
                value={referenceVoucherId}
                onChange={(e) => setReferenceVoucherId(e.target.value)}
              >
                <option value="">On Account (do not adjust a specific bill)</option>
                {openBills
                  .filter((b) => {
                    if (!b.voucherId) return false;
                    const wantDir = voucherType === "credit_note" ? "receivable" : "payable";
                    return !b.direction || b.direction === wantDir;
                  })
                  .map((b) => (
                    <option key={b.id} value={b.voucherId!}>
                      {b.refNumber} · {formatDateDDMMYYYY(b.refDate)} · Pending {formatINR(b.pendingAmountPaise)}
                    </option>
                  ))}
              </Select>
            </div>
          )}

          {/* Item mode options */}
          {isItemMode && (voucherType === "purchase" || voucherType === "debit_note") && (
            <div className="flex flex-wrap items-center gap-4">
              <div className="space-y-1 w-56">
                <Label htmlFor="vch-party-bill">{en.vouchers.form.partyBillNo}</Label>
                <Input
                  id="vch-party-bill"
                  value={partyBillNo}
                  onChange={(e) => setPartyBillNo(e.target.value)}
                />
              </div>
              <label className="inline-flex items-center gap-2 text-xs text-[var(--color-muted-foreground)] mt-5">
                <input
                  type="checkbox"
                  checked={isReverseCharge}
                  onChange={(e) => setIsReverseCharge(e.target.checked)}
                />
                <span>{en.vouchers.form.reverseCharge}</span>
              </label>
            </div>
          )}

          {/* ITEM LINES GRID */}
          {isItemMode && (
            <div className="space-y-2">
              <div className="overflow-x-auto border border-[var(--color-border)] rounded-[6px]">
                <table className="w-full text-xs border-collapse">
                  <thead className="bg-[var(--color-surface-muted)] border-b border-[var(--color-border)]">
                    <tr>
                      <th className="p-2 text-left">{en.vouchers.form.item}</th>
                      <th className="p-2 text-left w-24">{en.vouchers.form.hsn}</th>
                      <th className="p-2 text-right w-20">{en.vouchers.form.qty}</th>
                      <th className="p-2 text-right w-28">{en.vouchers.form.rate}</th>
                      <th className="p-2 text-right w-24">{en.vouchers.form.discount}</th>
                      {!isTaxExemptDoc && (
                        <>
                          <th className="p-2 text-left w-24">{en.vouchers.form.gst}</th>
                          <th className="p-2 text-center w-12">{en.vouchers.form.inclusive}</th>
                        </>
                      )}
                      <th className="p-2 text-right w-28">{en.vouchers.form.taxable}</th>
                      <th className="p-2 text-right w-28">{en.vouchers.form.lineTotal}</th>
                      <th className="p-2 w-10"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line, idx) => {
                      const res = computedLineResults[idx]!;
                      return (
                        <tr key={line.key} className="border-b border-[var(--color-border)] last:border-0">
                          <td className="p-1.5 min-w-[220px]">
                            <SearchCombobox
                              value={line.itemId}
                              selectedLabel={
                                line.itemId
                                  ? itemCacheRef.current.get(line.itemId)
                                    ? `${itemCacheRef.current.get(line.itemId)!.name} (${itemCacheRef.current.get(line.itemId)!.unitCode})`
                                    : line.description
                                  : ""
                              }
                              placeholder={en.vouchers.form.description + "..."}
                              inputClassName="h-8 text-xs"
                              initialOptions={initialItemOptions}
                              onSearch={searchItems}
                              onSelect={(val) => handleItemSelect(line.key, val)}
                            />
                            {!line.itemId && (
                              <div className="space-y-1 mt-1">
                                <Input
                                  className="h-7 text-xs"
                                  placeholder={en.vouchers.form.description}
                                  value={line.description}
                                  onChange={(e) =>
                                    setLines((p) =>
                                      p.map((x) =>
                                        x.key === line.key ? { ...x, description: e.target.value } : x
                                      )
                                    )
                                  }
                                />
                                <div className="flex gap-1">
                                  <div className="flex-1 min-w-0">
                                    <SearchCombobox
                                      value={line.accountId}
                                      selectedLabel={accountCacheRef.current.get(line.accountId)?.name}
                                      placeholder="Default ledger"
                                      inputClassName="h-7 text-[11px]"
                                      initialOptions={initialNonPartyAccountOptions}
                                      onSearch={searchNonPartyAccounts}
                                      onSelect={(val) =>
                                        setLines((p) =>
                                          p.map((x) =>
                                            x.key === line.key ? { ...x, accountId: val } : x
                                          )
                                        )
                                      }
                                    />
                                  </div>
                                  <Select
                                    className="h-7 text-[11px] w-24"
                                    value={line.taxability}
                                    onChange={(e) =>
                                      setLines((p) =>
                                        p.map((x) =>
                                          x.key === line.key
                                            ? { ...x, taxability: e.target.value as LineDraft["taxability"] }
                                            : x
                                        )
                                      )
                                    }
                                  >
                                    <option value="taxable">Taxable</option>
                                    <option value="exempt">Exempt</option>
                                    <option value="nil_rated">Nil-rated</option>
                                    <option value="non_gst">Non-GST</option>
                                  </Select>
                                </div>
                              </div>
                            )}
                          </td>
                          <td className="p-1.5">
                            <Input
                              className="h-8 text-xs font-mono"
                              value={line.hsnSac}
                              onChange={(e) =>
                                setLines((p) =>
                                  p.map((x) =>
                                    x.key === line.key ? { ...x, hsnSac: e.target.value } : x
                                  )
                                )
                              }
                            />
                          </td>
                          <td className="p-1.5">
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
                          <td className="p-1.5">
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
                          <td className="p-1.5">
                            <Input
                              className="h-8 text-xs tabular-nums-money"
                              value={line.discount}
                              onChange={(e) =>
                                setLines((p) =>
                                  p.map((x) =>
                                    x.key === line.key ? { ...x, discount: e.target.value } : x
                                  )
                                )
                              }
                            />
                          </td>
                          {!isTaxExemptDoc && (
                            <>
                              <td className="p-1.5">
                                <Select
                                  className="h-8 text-xs"
                                  value={line.gstRateBps}
                                  onChange={(e) =>
                                    setLines((p) =>
                                      p.map((x) =>
                                        x.key === line.key
                                          ? { ...x, gstRateBps: e.target.value }
                                          : x
                                      )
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
                              <td className="p-1.5 text-center">
                                <input
                                  type="checkbox"
                                  checked={line.isTaxInclusive}
                                  onChange={(e) =>
                                    setLines((p) =>
                                      p.map((x) =>
                                        x.key === line.key
                                          ? { ...x, isTaxInclusive: e.target.checked }
                                          : x
                                      )
                                    )
                                  }
                                />
                              </td>
                            </>
                          )}
                          <td className="p-1.5 tabular-nums-money">
                            {formatINR(res.taxableValuePaise, { showSymbol: false })}
                          </td>
                          <td className="p-1.5 tabular-nums-money font-medium">
                            {formatINR(res.lineTotalPaise, { showSymbol: false })}
                          </td>
                          <td className="p-1.5 text-center">
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              onClick={() => removeLastOrLine(line.key)}
                              aria-label="Delete line"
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

              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
                <Button variant="outline" size="sm" onClick={addLine}>
                  <Plus className="h-3.5 w-3.5" />
                  <span>{en.vouchers.form.addLine}</span>
                </Button>

                <div className="w-full sm:w-80 space-y-1.5 text-sm border border-[var(--color-border)] rounded-[6px] p-3 bg-[var(--color-surface-muted)]/30">
                  <div className="flex justify-between">
                    <span className="text-[var(--color-muted-foreground)]">{en.vouchers.form.taxableTotal}</span>
                    <span className="tabular-nums-money">{formatINR(invoiceTotals.taxableTotalPaise)}</span>
                  </div>
                  {invoiceTotals.cgstTotalPaise > 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-[var(--color-muted-foreground)]">{en.vouchers.form.cgst}</span>
                      <span className="tabular-nums-money">{formatINR(invoiceTotals.cgstTotalPaise)}</span>
                    </div>
                  )}
                  {invoiceTotals.sgstTotalPaise > 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-[var(--color-muted-foreground)]">{en.vouchers.form.sgst}</span>
                      <span className="tabular-nums-money">{formatINR(invoiceTotals.sgstTotalPaise)}</span>
                    </div>
                  )}
                  {invoiceTotals.igstTotalPaise > 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-[var(--color-muted-foreground)]">{en.vouchers.form.igst}</span>
                      <span className="tabular-nums-money">{formatINR(invoiceTotals.igstTotalPaise)}</span>
                    </div>
                  )}
                  {invoiceTotals.roundOffPaise !== 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-[var(--color-muted-foreground)]">{en.vouchers.form.roundOff}</span>
                      <span className="tabular-nums-money">{formatINR(invoiceTotals.roundOffPaise)}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-semibold text-base border-t border-[var(--color-border)] pt-2">
                    <span>{en.vouchers.form.grandTotal}</span>
                    <span className="tabular-nums-money text-[var(--color-primary)]">
                      {formatINR(invoiceTotals.grandTotalPaise)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* RECEIPT / PAYMENT BILL-WISE MODE */}
          {isMoneyMode && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  size="sm"
                  variant={settlementMode === "party" ? "default" : "outline"}
                  onClick={() => setSettlementMode("party")}
                >
                  {en.vouchers.form.modeParty}
                </Button>
                <Button
                  size="sm"
                  variant={settlementMode === "ledger" ? "default" : "outline"}
                  onClick={() => setSettlementMode("ledger")}
                >
                  {en.vouchers.form.modeLedger}
                </Button>
              </div>

              {settlementMode === "party" ? (
                <div className="space-y-3">
                  <div className="w-full sm:w-80 space-y-1">
                    <Label htmlFor="rp-party">{en.vouchers.form.party}</Label>
                    <SearchCombobox
                      id="rp-party"
                      value={partyId}
                      selectedLabel={partyCacheRef.current.get(partyId)?.name}
                      placeholder={en.vouchers.form.selectParty}
                      initialOptions={initialPartyOptions}
                      onSearch={searchParties}
                      onSelect={(val) => setPartyId(val)}
                    />
                  </div>

                  {partyId && (
                    <Card className="p-3 space-y-2">
                      <div className="flex items-center justify-between">
                        <CardTitle className="text-xs font-semibold text-[var(--color-foreground)]">
                          {en.vouchers.form.billWiseTitle}
                        </CardTitle>
                        <Select
                          className="w-40 h-7 text-xs"
                          value={remainderMode}
                          onChange={(e) =>
                            setRemainderMode(e.target.value as "advance" | "on_account")
                          }
                        >
                          <option value="on_account">{en.vouchers.form.allocOnAccount}</option>
                          <option value="advance">{en.vouchers.form.allocAdvance}</option>
                        </Select>
                      </div>
                      {loadingBills ? (
                        <p className="text-xs text-[var(--color-muted-foreground)]">
                          Loading bills...
                        </p>
                      ) : openBills.length === 0 ? (
                        <p className="text-xs text-[var(--color-muted-foreground)]">
                          {en.vouchers.form.noOpenBills}
                        </p>
                      ) : (
                        <div className="space-y-1.5">
                          {openBills.map((bill) => (
                            <div
                              key={bill.id}
                              className="flex items-center justify-between gap-3 text-xs border-b border-[var(--color-border)] pb-1.5 last:border-0"
                            >
                              <div>
                                <span className="font-mono font-medium">{bill.refNumber}</span>
                                <span className="ml-2 text-[var(--color-subtle-foreground)]">
                                  Due {formatDateDDMMYYYY(bill.dueDate)}
                                </span>
                                {bill.overdueDays > 0 && (
                                  <Badge variant="danger" className="ml-2">
                                    {bill.overdueDays}d
                                  </Badge>
                                )}
                              </div>
                              <div className="flex items-center gap-2">
                                <span className="tabular-nums-money text-[var(--color-muted-foreground)]">
                                  {formatINR(bill.pendingAmountPaise)}
                                </span>
                                <Input
                                  className="h-7 w-28 text-xs tabular-nums-money"
                                  placeholder="0.00"
                                  value={billAllocAmounts[bill.id] ?? ""}
                                  onChange={(e) =>
                                    setBillAllocAmounts((prev) => ({
                                      ...prev,
                                      [bill.id]: e.target.value,
                                    }))
                                  }
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </Card>
                  )}
                </div>
              ) : (
                <div className="w-full sm:w-80 space-y-1">
                  <Label htmlFor="rp-ledger">{en.vouchers.form.selectLedger}</Label>
                  <SearchCombobox
                    id="rp-ledger"
                    value={counterAccountId}
                    selectedLabel={accountCacheRef.current.get(counterAccountId)?.name}
                    placeholder={en.vouchers.form.selectLedger}
                    initialOptions={initialAccountOptions}
                    onSearch={searchAllAccounts}
                    onSelect={(val) => setCounterAccountId(val)}
                  />
                </div>
              )}
            </div>
          )}

          {/* JOURNAL / CONTRA MODE */}
          {isJournalMode && (
            <div className="space-y-2">
              <div className="overflow-x-auto border border-[var(--color-border)] rounded-[6px]">
                <table className="w-full text-xs border-collapse">
                  <thead className="bg-[var(--color-surface-muted)] border-b border-[var(--color-border)]">
                    <tr>
                      <th className="p-2 text-left">{en.vouchers.form.account}</th>
                      {voucherType === "journal" && <th className="p-2 text-left w-48">Party (optional)</th>}
                      <th className="p-2 text-right w-36">{en.vouchers.form.debit}</th>
                      <th className="p-2 text-right w-36">{en.vouchers.form.credit}</th>
                      <th className="p-2 w-10"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {journalDrafts.map((j) => (
                      <tr key={j.key} className="border-b border-[var(--color-border)] last:border-0">
                        <td className="p-1.5 min-w-[220px]">
                          <SearchCombobox
                            value={j.accountId}
                            selectedLabel={accountCacheRef.current.get(j.accountId)?.name}
                            placeholder={en.vouchers.form.selectLedger}
                            inputClassName="h-8 text-xs"
                            initialOptions={
                              voucherType === "contra"
                                ? cashBankAccounts.map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName }))
                                : initialAccountOptions
                            }
                            onSearch={
                              voucherType === "contra"
                                ? async (q) =>
                                    cashBankAccounts
                                      .filter((a) => a.name.toLowerCase().includes(q.toLowerCase()))
                                      .map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName }))
                                : searchAllAccounts
                            }
                            onSelect={(val) =>
                              setJournalDrafts((p) =>
                                p.map((x) => (x.key === j.key ? { ...x, accountId: val } : x))
                              )
                            }
                          />
                        </td>
                        {voucherType === "journal" && (
                          <td className="p-1.5 min-w-[190px]">
                            <SearchCombobox
                              value={j.partyId}
                              selectedLabel={partyCacheRef.current.get(j.partyId)?.name}
                              placeholder="None"
                              inputClassName="h-8 text-xs"
                              initialOptions={initialPartyOptions}
                              onSearch={searchParties}
                              onSelect={(val) =>
                                setJournalDrafts((p) =>
                                  p.map((x) => (x.key === j.key ? { ...x, partyId: val } : x))
                                )
                              }
                            />
                          </td>
                        )}
                        <td className="p-1.5">
                          <Input
                            className="h-8 text-xs tabular-nums-money"
                            value={j.debit}
                            onChange={(e) =>
                              setJournalDrafts((p) =>
                                p.map((x) =>
                                  x.key === j.key ? { ...x, debit: e.target.value, credit: "" } : x
                                )
                              )
                            }
                          />
                        </td>
                        <td className="p-1.5">
                          <Input
                            className="h-8 text-xs tabular-nums-money"
                            value={j.credit}
                            onChange={(e) =>
                              setJournalDrafts((p) =>
                                p.map((x) =>
                                  x.key === j.key ? { ...x, credit: e.target.value, debit: "" } : x
                                )
                              )
                            }
                          />
                        </td>
                        <td className="p-1.5 text-center">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={() => removeLastOrLine(j.key)}
                            aria-label="Delete line"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="flex items-center justify-between">
                <Button variant="outline" size="sm" onClick={addLine}>
                  <Plus className="h-3.5 w-3.5" />
                  <span>{en.vouchers.form.addLine}</span>
                </Button>
                <div className="flex items-center gap-3 text-xs">
                  <span className="tabular-nums-money">Dr: {formatINR(journalSums.dr)}</span>
                  <span className="tabular-nums-money">Cr: {formatINR(journalSums.cr)}</span>
                  <Badge variant={journalSums.balanced ? "success" : "danger"}>
                    {journalSums.balanced
                      ? en.vouchers.form.balancedLabel
                      : en.vouchers.form.unbalancedLabel}
                  </Badge>
                </div>
              </div>
            </div>
          )}

          {/* Narration & Submit */}
          <div className="space-y-1">
            <Label htmlFor="vch-narr">{en.vouchers.form.narration}</Label>
            <Textarea
              id="vch-narr"
              rows={2}
              value={narration}
              onChange={(e) => setNarration(e.target.value)}
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--color-border)]">
            <Button variant="outline" onClick={handleLeave}>
              {en.common.cancel}
            </Button>
            <Button onClick={() => void submitVoucher()} disabled={saving}>
              {saving ? en.common.saving : en.vouchers.form.savePost}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Pre-post warning confirmation dialog (S1) */}
      {confirmWarningsOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-4">
            <div className="flex items-center gap-2 text-[var(--color-warning)] font-semibold text-base">
              <AlertTriangle className="h-5 w-5" />
              <span>Review warnings before posting</span>
            </div>
            <ul className="space-y-1.5 text-xs text-[var(--color-foreground)] list-disc pl-5">
              {warnings.map((w, i) => (
                <li key={i}>{w.message}</li>
              ))}
            </ul>
            <div className="flex justify-end gap-2 pt-2 border-t border-[var(--color-border)]">
              <Button variant="outline" size="sm" onClick={() => setConfirmWarningsOpen(false)}>
                Review &amp; Fix
              </Button>
              <Button size="sm" disabled={saving} onClick={() => void submitVoucher(true)}>
                {saving ? en.common.saving : "Post Anyway"}
              </Button>
            </div>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={Boolean(confirmDateMsg)}
        title="Confirm unusual date"
        description={confirmDateMsg ?? ""}
        confirmLabel="Save with this date"
        cancelLabel="Change date"
        busy={saving}
        onConfirm={() => void submitVoucher(true, true)}
        onCancel={() => setConfirmDateMsg(null)}
      />
      <ConfirmDialog
        open={confirmDiscardOpen}
        title="Discard unsaved changes?"
        description="You have unsaved changes on this voucher. Leave without saving?"
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        variant="danger"
        onConfirm={() => {
          setConfirmDiscardOpen(false);
          router.back();
        }}
        onCancel={() => setConfirmDiscardOpen(false)}
      />
    </div>
  );
}

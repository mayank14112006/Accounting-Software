"use client";

import { TrackedLineInputs, loadItemTrackedFields } from "@/components/items/tracked-inputs";
import * as React from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, ChevronDown, ChevronRight, Plus, Trash2, X } from "lucide-react";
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
  formatQty,
  numberProblem,
  parseQtyToMilli,
  parseRateToTenK,
  parseRupeesToPaise,
  qtyTimesRateToPaise,
} from "@/lib/accounting/money";
import {
  computeInvoiceTotals,
  computeLineGst,
  isInterstateSupply,
} from "@/lib/accounting/gst";
import type { VoucherType } from "@/lib/accounting/engine";
import {
  CustomFieldInput,
  initialCustomValues,
  type CustomFieldDef,
} from "@/components/ui/custom-field-input";
import { BUILTIN_ENTRY_COLUMNS } from "@/lib/customisation/defaults";
import {
  applyChargesToTotals,
  computeAppliedCharges,
  type AppliedChargeInput,
} from "@/lib/customisation/charges";
import { evaluateQtyFormulaMilli, extractFormulaVariables } from "@/lib/customisation/formula";
import {
  LEGACY_ENTRY_COLUMNS,
  NUMERIC_COLUMN_KEYS,
  parseLineCustom,
  parseVoucherMeta,
  type ColumnSnapshot,
  type FieldSnapshot,
  type LineExtras,
} from "@/lib/customisation/meta";
import type { CustomisationBundle } from "@/lib/services/customisation";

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
  discountPct: string;
  gstRateBps: string;
  cess: string;
  isTaxInclusive: boolean;
  freeQty: string;
  mrp: string;
  batchNo: string;
  expiryDate: string;
  serialNo: string;
  godown: string;
  mfgDate: string;
  warrantyUntil: string;
  /** The batch picked because it expires first, shown under the item. */
  batchNote: string;
  /** Quantity typed in a pack unit (for example 2 BOX); it fills the quantity in the item's own unit. */
  altUnitCode: string;
  altQty: string;
  /** What a price list or scheme filled in, shown under the item. */
  pricingNote: string;
  /** Values of the business's own line fields, keyed by field. */
  custom: Record<string, string>;
  expanded: boolean;
}

interface ChargeDraft {
  key: string;
  chargeDefId: string | null;
  name: string;
  accountId: string;
  calcType: "percentage" | "fixed";
  /** Percentage or rupees, as typed. */
  value: string;
  effect: "add" | "deduct";
  timing: "before_tax" | "after_tax";
  applyGst: boolean;
  gstRateBps: number;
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
  /** What the bill remembers about how it was entered (layout, own fields, charges). */
  metadataJson: string | null;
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
    cessRateBps: number;
    isTaxInclusive: boolean;
    customValuesJson: string | null;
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
  /** The business has no GSTIN or is under composition, so its sales carry no GST. */
  noGstOnSales?: boolean;
  /** This person may approve entries, so may let a bill over a credit limit through. */
  mayApprove?: boolean;
  parties: PartyOption[];
  items: ItemOption[];
  accounts: AccountOption[];
  gstRateConfig?: { activeRatesBps: number[]; legacyRatesBps: number[] };
  customisation: CustomisationBundle;
  editVoucher?: EditVoucherSeed;
  /** Stage 4: lines carried over from a quotation, order, challan or goods receipt. */
  prefill?: {
    sourceDocId: string;
    sourceLabel: string;
    party: PartyOption;
    lines: EditVoucherSeed["lines"];
  };
  /** True when price lists, schemes or pack units exist, so the form asks for them as items are picked. */
  pricingEnabled?: boolean;
  /** Stage 5: godown names offered on bill lines. */
  godowns?: string[];
  /** Stage 8: the kinds of voucher this person may make. Left out, all kinds are offered. */
  allowedTypes?: VoucherType[];
  /** Stage 8: kinds that will be sent for approval when this person saves them. */
  approvalTypes?: VoucherType[];
  /** Stage 9: cost centres to choose from. Empty when the feature is off, and then nothing is shown. */
  costCentres?: Array<{ id: string; name: string }>;
  /** Stage 9: the cost centre already on the voucher being edited. */
  initialCostCentreId?: string | null;
}

interface AltUnitOption {
  unitCode: string;
  baseQtyMilli: number;
}

const newKey = () => Math.random().toString(36).slice(2, 10);

function makeLine(custom: Record<string, string> = {}): LineDraft {
  return {
    key: newKey(),
    itemId: "",
    accountId: "",
    taxability: "taxable",
    description: "",
    hsnSac: "",
    qty: "1",
    rate: "0",
    discount: "0",
    discountPct: "",
    gstRateBps: "1800",
    cess: "",
    isTaxInclusive: false,
    freeQty: "",
    mrp: "",
    batchNo: "",
    expiryDate: "",
    serialNo: "",
    godown: "",
    mfgDate: "",
    warrantyUntil: "",
    batchNote: "",
    altUnitCode: "",
    altQty: "",
    pricingNote: "",
    custom: { ...custom },
    expanded: false,
  };
}

function lineFromSeed(l: EditVoucherSeed["lines"][number], showDetails: boolean): LineDraft {
  const stored = parseLineCustom(l.customValuesJson);
  const x = stored.extras;
  const gross = qtyTimesRateToPaise(l.qtyMilli, l.rateTenK);
  const pctPart = x.discountBps ? Math.round((gross * x.discountBps) / 10000) : 0;
  const usePct = pctPart > 0 && pctPart <= l.discountPaise;
  return {
    key: newKey(),
    itemId: l.itemId ?? "",
    accountId: l.accountId ?? "",
    taxability: (l.taxability as LineDraft["taxability"]) || "taxable",
    description: l.description ?? "",
    hsnSac: l.hsnSac ?? "",
    qty: String(l.qtyMilli / 1000),
    rate: String(l.rateTenK / 10000),
    discount: String((l.discountPaise - (usePct ? pctPart : 0)) / 100),
    discountPct: usePct ? String((x.discountBps ?? 0) / 100) : "",
    gstRateBps: String(l.gstRateBps),
    cess: l.cessRateBps ? String(l.cessRateBps / 100) : "",
    isTaxInclusive: l.isTaxInclusive,
    freeQty: x.freeQtyMilli ? String(x.freeQtyMilli / 1000) : "",
    mrp: x.mrpPaise ? String(x.mrpPaise / 100) : "",
    batchNo: x.batchNo ?? "",
    expiryDate: x.expiryDate ?? "",
    serialNo: x.serialNo ?? "",
    godown: x.godown ?? "",
    mfgDate: x.mfgDate ?? "",
    warrantyUntil: x.warrantyUntil ?? "",
    batchNote: "",
    altUnitCode: x.altUnitCode ?? "",
    altQty: x.altQtyMilli ? String(x.altQtyMilli / 1000) : "",
    pricingNote: "",
    custom: initialCustomValues([], stored.fields),
    expanded: showDetails && !l.itemId,
  };
}

/** "2.5" typed as a percentage becomes 250; anything that is not a sensible percentage is 0. */
function pctToBps(input: string): number {
  const n = Number((input ?? "").trim());
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(10000, Math.round(n * 100));
}

function toHundredths(input: string): number {
  const n = Number((input ?? "").trim());
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

/**
 * The fields to show: today's fields for a new bill; for a saved bill also the fields it was
 * entered with, and nothing added later is forced or pre-filled.
 */
function mergeFieldDefs(
  current: readonly CustomFieldDef[],
  stored: readonly FieldSnapshot[] | null
): CustomFieldDef[] {
  if (!stored) return [...current];
  const currentKeys = new Set(current.map((d) => d.fieldKey));
  const storedKeys = new Set(stored.map((f) => f.key));
  return [
    ...current.map((d) => ({
      ...d,
      defaultValue: null,
      isRequired: d.isRequired && storedKeys.has(d.fieldKey),
    })),
    ...stored
      .filter((f) => !currentKeys.has(f.key))
      .map((f) => ({
        fieldKey: f.key,
        label: f.label,
        fieldType: (f.fieldType === "select" ? "text" : f.fieldType) as CustomFieldDef["fieldType"],
        isRequired: false,
        defaultValue: null,
        options: [] as string[],
      })),
  ];
}

function valuesForDefs(
  defs: readonly CustomFieldDef[],
  values: Record<string, string>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const d of defs) {
    const v = (values[d.fieldKey] ?? "").trim();
    if (!v) continue;
    if (d.fieldType === "number") {
      const n = Number(v);
      out[d.fieldKey] = Number.isFinite(n) ? n : v;
    } else if (d.fieldType === "boolean") {
      out[d.fieldKey] = v === "true";
    } else {
      out[d.fieldKey] = v;
    }
  }
  return out;
}

const GST_ONLY_COLUMN_KEYS = new Set(["gst_pct", "cess", "tax_inclusive", "tax_type"]);
const BUILTIN_COLUMN_LABELS = new Map(BUILTIN_ENTRY_COLUMNS.map((b) => [b.key, b.defaultLabel]));
const ZERO_LINE = {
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

function makeJournalLine(): JournalDraft {
  return {
    key: newKey(),
    accountId: "",
    partyId: "",
    debit: "",
    credit: "",
  };
}

export function VoucherEntryClient({
  initialType,
  businessStateCode,
  noGstOnSales,
  mayApprove,
  parties,
  items,
  accounts,
  gstRateConfig,
  customisation,
  editVoucher,
  prefill,
  pricingEnabled = false,
  godowns = [],
  allowedTypes,
  approvalTypes = [],
  costCentres = [],
  initialCostCentreId = null,
}: VoucherEntryClientProps) {
  const [costCentreId, setCostCentreId] = React.useState<string>(initialCostCentreId ?? "");
  const router = useRouter();
  const isEditing = Boolean(editVoucher);
  const activeRates = gstRateConfig?.activeRatesBps ?? [...DEFAULT_ACTIVE_GST_RATE_BPS];
  const legacyRates = gstRateConfig?.legacyRatesBps ?? [...LEGACY_GST_RATE_BPS];
  const [voucherType, setVoucherType] = React.useState<VoucherType>(initialType);
  const features = customisation.features;
  const typeConfig = customisation.byType[voucherType]!;
  const storedMeta = React.useMemo(
    () => (editVoucher ? parseVoucherMeta(editVoucher.metadataJson) : null),
    [editVoucher]
  );
  // A saved bill keeps everything it was entered with, whatever is switched off today.
  const gstOn = storedMeta ? true : features.gst;
  const discountsOn = storedMeta ? true : features.discounts;
  // B11: a business with no GSTIN (or under composition) charges no GST on what it sells.
  const noGstHere = Boolean(noGstOnSales) && !storedMeta && (voucherType === "sales" || voucherType === "credit_note");
  const isTaxExemptDoc = voucherType === "bill_of_supply" || noGstHere;
  const headerDefs = React.useMemo(
    () => mergeFieldDefs(typeConfig.headerFields, storedMeta ? storedMeta.headerFields : null),
    [typeConfig, storedMeta]
  );
  const lineDefs = React.useMemo(
    () => mergeFieldDefs(typeConfig.lineFields, storedMeta ? storedMeta.lineFields : null),
    [typeConfig, storedMeta]
  );
  const lineDefByKey = React.useMemo(() => new Map(lineDefs.map((d) => [d.fieldKey, d])), [lineDefs]);
  const lineDefaults = React.useMemo(() => initialCustomValues(lineDefs), [lineDefs]);
  // Tracked fields (a bill-line field with a job) are shown under each line whose item uses them,
  // not as columns for every line.
  const [trackedKeys, setTrackedKeys] = React.useState<ReadonlySet<string>>(new Set());
  React.useEffect(() => {
    let live = true;
    void fetch("/api/tracked?view=fields", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { fields: [] }))
      .then((j: { fields?: Array<{ fieldKey: string; job: string; builtin: boolean }> }) => {
        if (live) setTrackedKeys(new Set((j.fields ?? []).filter((f) => !f.builtin && f.job !== "info" && f.job !== "qty").map((f) => f.fieldKey)));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  const entryColumns = React.useMemo<ColumnSnapshot[]>(() => {
    let cols: ColumnSnapshot[];
    if (storedMeta) {
      cols = storedMeta.columns
        ? [...storedMeta.columns]
        : [...LEGACY_ENTRY_COLUMNS, { key: "tax_inclusive", label: "Incl. Tax" }];
    } else {
      cols = typeConfig.columns.filter((c) => c.visible).map((c) => ({ key: c.key, label: c.label }));
    }
    if (isTaxExemptDoc) cols = cols.filter((c) => !GST_ONLY_COLUMN_KEYS.has(c.key));
    return cols.filter((c) => !c.key.startsWith("cf:") || (lineDefByKey.has(c.key.slice(3)) && !trackedKeys.has(c.key.slice(3))));
  }, [storedMeta, typeConfig, isTaxExemptDoc, lineDefByKey, trackedKeys]);
  /** Inputs that are not columns sit behind the expand control on each row. */
  const detailKeys = React.useMemo(() => {
    const shown = new Set(entryColumns.map((c) => c.key));
    const keys: string[] = [];
    const add = (k: string, ok = true) => {
      if (ok && !shown.has(k)) keys.push(k);
    };
    add("description");
    add("hsn_sac", gstOn);
    add("discount_amt", discountsOn);
    add("ledger");
    add("tax_type", gstOn && !isTaxExemptDoc);
    add("tax_inclusive", gstOn && !isTaxExemptDoc);
    for (const d of lineDefs) add(`cf:${d.fieldKey}`, !trackedKeys.has(d.fieldKey));
    add("alt_qty", pricingEnabled && !storedMeta);
    return keys;
  }, [entryColumns, gstOn, discountsOn, isTaxExemptDoc, lineDefs, pricingEnabled, storedMeta, trackedKeys]);
  const qtyFormula = storedMeta ? storedMeta.qtyFormula : typeConfig.behaviour.qtyFormula;
  const formulaVars = React.useMemo(() => {
    if (!qtyFormula) return [] as string[];
    try {
      return extractFormulaVariables(qtyFormula);
    } catch {
      return [] as string[];
    }
  }, [qtyFormula]);
  const defaultNarration = isEditing ? "" : typeConfig.behaviour.defaultNarration ?? "";
  const screenTitle = storedMeta
    ? storedMeta.title ?? en.vouchers.types[voucherType]
    : typeConfig.behaviour.title || en.vouchers.types[voucherType];
  const [seriesId, setSeriesId] = React.useState("");
  const [headerValues, setHeaderValues] = React.useState<Record<string, string>>(() => {
    const cfg = customisation.byType[initialType]!;
    const meta = editVoucher ? parseVoucherMeta(editVoucher.metadataJson) : null;
    return initialCustomValues(
      mergeFieldDefs(cfg.headerFields, meta ? meta.headerFields : null),
      meta?.customValues
    );
  });
  const [chargeDrafts, setChargeDrafts] = React.useState<ChargeDraft[]>(() =>
    editVoucher
      ? parseVoucherMeta(editVoucher.metadataJson).charges.map((c) => ({
          key: newKey(),
          chargeDefId: c.chargeDefId,
          name: c.name,
          accountId: c.accountId,
          calcType: c.calcType,
          value: String(c.rateOrAmount / 100),
          effect: c.effect,
          timing: c.timing,
          applyGst: c.applyGst,
          gstRateBps: c.gstRateBps,
        }))
      : []
  );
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
  const [confirmExpiredMsg, setConfirmExpiredMsg] = React.useState<string | null>(null);
  const [confirmCashMsg, setConfirmCashMsg] = React.useState<string | null>(null);
  const cashOkRef = React.useRef(false);
  // A bill stopped by a limit: an approver may let a credit limit through; anyone else may send it for approval.
  const [limitMsg, setLimitMsg] = React.useState<{ text: string; credit: boolean } | null>(null);
  const limitChoiceRef = React.useRef<"approval" | "confirm" | null>(null);
  const dateOkRef = React.useRef(false);
  const allowExpiredRef = React.useRef(false);
  const [partyId, setPartyId] = React.useState(editVoucher?.partyId ?? prefill?.party.id ?? "");
  const [placeOfSupply, setPlaceOfSupply] = React.useState(
    editVoucher?.placeOfSupplyStateCode ?? prefill?.party.stateCode ?? businessStateCode
  );
  const [partyBillNo, setPartyBillNo] = React.useState(editVoucher?.partyBillNo ?? "");
  const [referenceVoucherId, setReferenceVoucherId] = React.useState(
    editVoucher?.referenceVoucherId ?? ""
  );
  const [isReverseCharge, setIsReverseCharge] = React.useState(
    Boolean(editVoucher?.isReverseCharge)
  );
  const [narration, setNarration] = React.useState(
    editVoucher
      ? editVoucher.narration ?? ""
      : customisation.byType[initialType]?.behaviour.defaultNarration ?? ""
  );
  const [idempotencyKey] = React.useState(
    () => `vch_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  );

  // Item mode lines
  const [lines, setLines] = React.useState<LineDraft[]>(() =>
    editVoucher && editVoucher.lines.length > 0
      ? editVoucher.lines.map((l) => lineFromSeed(l, true))
      : prefill && prefill.lines.length > 0
        ? prefill.lines.map((l) => ({
            ...lineFromSeed(l, false),
            custom: initialCustomValues(customisation.byType[initialType]?.lineFields ?? []),
          }))
        : [makeLine(initialCustomValues(customisation.byType[initialType]?.lineFields ?? []))]
  );
  const patchLine = React.useCallback((key: string, patch: Partial<LineDraft>) => {
    setLines((p) => p.map((x) => (x.key === key ? { ...x, ...patch } : x)));
  }, []);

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
          key: newKey(),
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
    new Map([...parties, ...(prefill ? [prefill.party] : [])].map((p) => [p.id, p]))
  );
  const altUnitsRef = React.useRef<Map<string, AltUnitOption[]>>(new Map());
  const [, bumpAltUnits] = React.useState(0);
  const [billScheme, setBillScheme] = React.useState<{ name: string; percentBps: number; accountId: string } | null>(null);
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
    const needBills = features.billWise && ((isMoneyMode && settlementMode === "party") || isNoteMode);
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
  }, [partyId, voucherType, isMoneyMode, isNoteMode, settlementMode, voucherDate, parties, features.billWise]);

  // Live GST computation for item vouchers
  const isInterstate = isInterstateSupply(businessStateCode, placeOfSupply);

  /** Reads one typed line into whole numbers. The quantity is worked out when the bill has a formula. */
  const parseLine = React.useCallback(
    (l: LineDraft) => {
      let qtyMilli = 0;
      let calculated = false;
      if (qtyFormula && formulaVars.length > 0) {
        const vals: Record<string, string> = {};
        for (const [k, v] of Object.entries(l.custom)) vals[k.toLowerCase()] = v;
        if (formulaVars.some((v) => (vals[v] ?? "").trim() !== "")) {
          const numeric: Record<string, number> = {};
          for (const v of formulaVars) {
            const n = Number(vals[v]);
            numeric[v] = Number.isFinite(n) ? n : 0;
          }
          qtyMilli = evaluateQtyFormulaMilli(qtyFormula, numeric);
          calculated = true;
        }
      }
      if (!calculated) qtyMilli = parseQtyToMilli(l.qty || "0");
      const rateTenK = parseRateToTenK(l.rate || "0");
      const gross = qtyTimesRateToPaise(Math.max(0, qtyMilli), Math.max(0, rateTenK));
      const discountBps = discountsOn ? pctToBps(l.discountPct) : 0;
      const discountPaise =
        (discountsOn ? parseRupeesToPaise(l.discount || "0") : 0) +
        Math.round((gross * discountBps) / 10000);
      return {
        qtyMilli,
        calculated,
        rateTenK,
        discountPaise,
        discountBps,
        gstRateBps: gstOn ? Number.parseInt(l.gstRateBps || "0", 10) || 0 : 0,
        cessRateBps: gstOn ? pctToBps(l.cess) : 0,
      };
    },
    [qtyFormula, formulaVars, discountsOn, gstOn]
  );

  const parsedLines = React.useMemo(
    () =>
      lines.map((l) => {
        try {
          return parseLine(l);
        } catch {
          return null;
        }
      }),
    [lines, parseLine]
  );

  const computedLineResults = React.useMemo(() => {
    return lines.map((l, idx) => {
      const p = parsedLines[idx];
      if (!p) return ZERO_LINE;
      try {
        return computeLineGst({
          qtyMilli: Math.max(0, p.qtyMilli),
          rateTenK: Math.max(0, p.rateTenK),
          discountPaise: Math.max(0, p.discountPaise),
          taxability: l.taxability,
          gstRateBps: p.gstRateBps,
          cessRateBps: p.cessRateBps,
          isTaxInclusive: l.isTaxInclusive,
          isInterstate,
          isTaxExemptDocument: isTaxExemptDoc,
        });
      } catch {
        return ZERO_LINE;
      }
    });
  }, [lines, parsedLines, isInterstate, isTaxExemptDoc]);

  const invoiceTotals = React.useMemo(
    () => computeInvoiceTotals(computedLineResults, true),
    [computedLineResults]
  );

  const appliedCharges = React.useMemo<AppliedChargeInput[]>(
    () =>
      chargeDrafts.map((c) => ({
        chargeDefId: c.chargeDefId,
        name: c.name,
        accountId: c.accountId,
        calcType: c.calcType,
        rateOrAmount: c.calcType === "percentage" ? pctToBps(c.value) : toHundredths(c.value),
        effect: c.effect,
        timing: c.timing,
        // While GST is switched off, a new bill carries no GST on its charges (the same rule the save applies).
        applyGst: gstOn ? c.applyGst : false,
        gstRateBps: gstOn ? c.gstRateBps : 0,
      })),
    [chargeDrafts, gstOn]
  );

  const bill = React.useMemo(() => {
    const calc = computeAppliedCharges(
      appliedCharges,
      {
        taxablePaise: invoiceTotals.taxableTotalPaise,
        taxPaise:
          invoiceTotals.cgstTotalPaise +
          invoiceTotals.sgstTotalPaise +
          invoiceTotals.igstTotalPaise +
          invoiceTotals.cessTotalPaise,
      },
      isInterstate,
      isTaxExemptDoc
    );
    return { calc, totals: applyChargesToTotals(invoiceTotals, calc, true).totals };
  }, [appliedCharges, invoiceTotals, isInterstate, isTaxExemptDoc]);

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
          // Cess is only charged when the business has chosen to show the cess column.
          cess:
            entryColumns.some((c) => c.key === "cess") && it.cessRateBps > 0
              ? String(it.cessRateBps / 100)
              : l.cess,
          isTaxInclusive: incl,
          altUnitCode: "",
          altQty: "",
          pricingNote: "",
        };
      })
    );
    if (it) void applyPricing(lineKey, it.id, lines.find((l) => l.key === lineKey)?.qty ?? "1");
    if (it) void pickBatch(lineKey, it.id);
  };

  const addLine = React.useCallback(() => {
    if (isItemMode) setLines((p) => [...p, makeLine(lineDefaults)]);
    if (isJournalMode) setJournalDrafts((p) => [...p, makeJournalLine()]);
  }, [isItemMode, isJournalMode, lineDefaults]);

  /**
   * Stage 4: asks what the party's price list and the running schemes offer for a line, and what
   * pack units the item has. Only sales bills take prices and schemes; pack units apply to all.
   */
  const applyPricing = React.useCallback(
    async (lineKey: string, itemId: string, qtyText: string) => {
      if (!pricingEnabled || isEditing || !itemId) return;
      let qtyMilli = 0;
      try {
        qtyMilli = parseQtyToMilli(qtyText || "0");
      } catch {
        return;
      }
      const qs = new URLSearchParams({ itemId, qtyMilli: String(Math.max(0, qtyMilli)), date: voucherDate });
      if (partyId) qs.set("partyId", partyId);
      try {
        const res = await fetch(`/api/pricing?${qs.toString()}`);
        if (!res.ok) return;
        const data = (await res.json()) as {
          pricing: { rateTenK: number | null; priceListName: string | null; discountBps: number; freeQtyMilli: number; schemeNames: string[] };
          altUnits: AltUnitOption[];
        };
        altUnitsRef.current.set(itemId, data.altUnits ?? []);
        bumpAltUnits((n) => n + 1);
        const isSale = voucherType === "sales" || voucherType === "bill_of_supply";
        if (!isSale) return;
        const p = data.pricing;
        const notes: string[] = [];
        if (p.rateTenK !== null && p.priceListName) notes.push(`Price list: ${p.priceListName}`);
        if (p.schemeNames.length > 0) notes.push(`Scheme: ${p.schemeNames.join(", ")}`);
        if (p.freeQtyMilli > 0) notes.push(`${formatQty(p.freeQtyMilli)} free`);
        if (p.discountBps > 0) notes.push(`${formatBps(p.discountBps)} off`);
        setLines((prev) =>
          prev.map((l) =>
            l.key === lineKey && l.itemId === itemId
              ? {
                  ...l,
                  ...(p.rateTenK !== null ? { rate: String(p.rateTenK / 10000) } : {}),
                  discountPct: p.discountBps > 0 ? String(p.discountBps / 100) : l.pricingNote ? "" : l.discountPct,
                  freeQty: p.freeQtyMilli > 0 ? String(p.freeQtyMilli / 1000) : l.pricingNote ? "" : l.freeQty,
                  pricingNote: notes.join(" · "),
                }
              : l
          )
        );
      } catch {
        // Prices and schemes are a help; a bill can always be typed by hand.
      }
    },
    [pricingEnabled, isEditing, voucherDate, partyId, voucherType]
  );

  /** Stage 5: on a sale, the batch that expires first is filled in (first expiry, first out). */
  const pickBatch = React.useCallback(
    async (lineKey: string, itemId: string) => {
      const isSale = voucherType === "sales" || voucherType === "bill_of_supply";
      if (!features.batches || isEditing || !isSale) return;
      try {
        const res = await fetch(`/api/stock?view=batches&itemId=${encodeURIComponent(itemId)}&date=${voucherDate}`);
        if (!res.ok) return;
        const data = (await res.json()) as {
          batches: Array<{ batchNo: string; godown: string; expiryDate: string | null; mfgDate: string | null; isExpired: boolean }>;
        };
        const first = data.batches[0];
        if (!first) return;
        setLines((prev) =>
          prev.map((l) =>
            l.key === lineKey && l.itemId === itemId
              ? {
                  ...l,
                  batchNo: first.batchNo,
                  expiryDate: first.expiryDate ?? "",
                  mfgDate: first.mfgDate ?? "",
                  godown: features.godowns && first.godown !== "Main" ? first.godown : l.godown,
                  batchNote: `Batch ${first.batchNo}${first.expiryDate ? ` · expires ${formatDateDDMMYYYY(first.expiryDate)}` : ""}${
                    first.isExpired ? " · already expired" : data.batches.length > 1 ? " · first to expire" : ""
                  }`,
                }
              : l
          )
        );
      } catch {
        // The batch can always be typed by hand.
      }
    },
    [features.batches, features.godowns, isEditing, voucherType, voucherDate]
  );

  /** Changing the voucher type brings in that type's own fields, numbering and usual narration. */
  const changeType = (t: VoucherType) => {
    const next = customisation.byType[t]!;
    if (narration.trim() === defaultNarration.trim()) {
      setNarration(next.behaviour.defaultNarration ?? "");
    }
    setSeriesId("");
    setHeaderValues(initialCustomValues(next.headerFields));
    const defaults = initialCustomValues(next.lineFields);
    setLines((p) => p.map((l) => ({ ...l, custom: { ...defaults, ...l.custom } })));
    setVoucherType(t);
  };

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

  const submitVoucher = React.useCallback(async (forcePost = false, confirmUnusualDate = false, allowExpiredBatch = false) => {
    if (allowExpiredBatch) allowExpiredRef.current = true;
    if (confirmUnusualDate) dateOkRef.current = true;
    setError(null);
    if (!forcePost) setWarnings([]);
    setSaving(true);
    try {
      let payload: Record<string, unknown> = {
        voucherType,
        voucherDate,
        voucherNumber: voucherNumber.trim() || undefined,
        ...(!isEditing && seriesId && !voucherNumber.trim() ? { seriesId } : {}),
        ...(!isEditing && prefill && isItemMode ? { sourceDocId: prefill.sourceDocId } : {}),
        narration: narration.trim() || null,
        ...(costCentres.length > 0 ? { costCentreId: costCentreId || null } : {}),
        idempotencyKey,
        ...(confirmUnusualDate || dateOkRef.current ? { confirmUnusualDate: true } : {}),
        ...(allowExpiredRef.current ? { allowExpiredBatch: true } : {}),
        ...(cashOkRef.current ? { confirmCashBelowZero: true } : {}),
        ...(limitChoiceRef.current === "approval" ? { sendForApproval: true } : {}),
        ...(limitChoiceRef.current === "confirm" ? { confirmCreditLimit: true } : {}),
      };

      if (isItemMode) {
        payload = {
          ...payload,
          partyId,
          placeOfSupplyStateCode: placeOfSupply,
          partyBillNo: partyBillNo.trim() || null,
          referenceVoucherId: isNoteMode ? (referenceVoucherId || null) : null,
          isReverseCharge,
          customValues: valuesForDefs(headerDefs, headerValues),
          charges: appliedCharges.filter((c) => c.rateOrAmount > 0),
          lines: lines.map((l) => {
            const p = parseLine(l);
            const extras: LineExtras = {};
            const freeQtyMilli = l.freeQty.trim() ? parseQtyToMilli(l.freeQty) : 0;
            if (freeQtyMilli > 0) extras.freeQtyMilli = freeQtyMilli;
            const mrpPaise = l.mrp.trim() ? parseRupeesToPaise(l.mrp) : 0;
            if (mrpPaise > 0) extras.mrpPaise = mrpPaise;
            if (p.discountBps > 0) extras.discountBps = p.discountBps;
            if (l.batchNo.trim()) extras.batchNo = l.batchNo.trim();
            if (l.expiryDate.trim()) extras.expiryDate = l.expiryDate.trim();
            if (l.serialNo.trim()) extras.serialNo = l.serialNo.trim();
            if (l.godown.trim()) extras.godown = l.godown.trim();
            if (l.mfgDate.trim()) extras.mfgDate = l.mfgDate.trim();
            if (l.warrantyUntil.trim()) extras.warrantyUntil = l.warrantyUntil.trim();
            const altQtyMilli = l.altUnitCode && l.altQty.trim() ? parseQtyToMilli(l.altQty) : 0;
            if (altQtyMilli > 0) {
              extras.altUnitCode = l.altUnitCode;
              extras.altQtyMilli = altQtyMilli;
            }
            return {
              itemId: l.itemId || null,
              // A line without an item goes to the ledger chosen on it, or the usual ledger from settings.
              accountId:
                l.accountId || (!l.itemId && !isEditing ? typeConfig.behaviour.defaultLedgerId : null) || null,
              taxability: l.taxability,
              description: l.description.trim() || null,
              hsnSac: l.hsnSac.trim() || null,
              qtyMilli: p.qtyMilli,
              rateTenK: p.rateTenK,
              discountPaise: p.discountPaise,
              gstRateBps: p.gstRateBps,
              cessRateBps: p.cessRateBps,
              isTaxInclusive: l.isTaxInclusive,
              // A lot's own expiry date travels beside the lot's value.
              customValues: { ...valuesForDefs(lineDefs, l.custom), ...Object.fromEntries(Object.entries(l.custom).filter(([k, v]) => /_(expiry|mfg)$/.test(k) && v.trim() && trackedKeys.has(k.replace(/_(expiry|mfg)$/, "")))) },
              extras,
            };
          }),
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
        // "Post Anyway" is the user's yes to stock going below zero (where the business only warns).
        body: JSON.stringify(forcePost ? { ...payload, confirmNegativeStock: true } : payload),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 && data.code === "NEGATIVE_STOCK_CONFIRM") {
          setWarnings([{ code: "NEGATIVE_STOCK", message: data.error ?? "This will take stock below zero." }]);
          setConfirmWarningsOpen(true);
          return;
        }
        if (res.status === 409 && data.code === "DATE_CONFIRM_REQUIRED") {
          setConfirmDateMsg(data.error ?? "Confirm to save with this date.");
          return;
        }
        // A choice made for an earlier try does not carry over to a changed bill.
        limitChoiceRef.current = null;
        if (res.status === 409 && data.canSendForApproval && !isEditing) {
          setConfirmWarningsOpen(false);
          setLimitMsg({ text: data.error ?? "This bill is beyond a limit.", credit: data.code === "CREDIT_LIMIT_BLOCK" });
          return;
        }
        if (res.status === 409 && data.code === "CASH_BELOW_ZERO_CONFIRM") {
          setConfirmCashMsg(data.error ?? "This would take Cash below zero.");
          return;
        }
        if (res.status === 409 && data.code === "EXPIRED_BATCH_CONFIRM") {
          setConfirmWarningsOpen(false);
          setConfirmExpiredMsg(data.error ?? "This batch has expired. Confirm to sell it anyway.");
          return;
        }
        setError(data.error ?? "Failed to save voucher");
        return;
      }

      setConfirmWarningsOpen(false);
      setConfirmDateMsg(null);
      setConfirmExpiredMsg(null);
      if (data.pendingApproval) {
        // Nothing was posted: the entry waits for an approver.
        router.push(`/approvals?sent=${encodeURIComponent(data.approvalId)}`);
        router.refresh();
        return;
      }
      const printNow = !isEditing && isItemMode && typeConfig.behaviour.printAfterSave;
      router.push(printNow ? `/vouchers/${data.voucher.id}/print` : `/vouchers/${data.voucher.id}`);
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
    seriesId,
    prefill,
    headerDefs,
    headerValues,
    appliedCharges,
    parseLine,
    lineDefs,
    typeConfig,
    costCentres,
    costCentreId,
  ]);

  // Track whether the user has typed or changed anything so Esc/Cancel asks before discarding
  const hasUnsavedChanges = React.useMemo(() => {
    if (narration.trim() !== defaultNarration.trim() || partyBillNo.trim()) return true;
    if (!isEditing) {
      if (chargeDrafts.length > 0) return true;
      if (partyId || voucherNumber.trim() || amount.trim()) return true;
      if (lines.some((l) => l.itemId || l.description.trim() || (l.rate !== "0" && l.rate !== ""))) return true;
      if (journalDrafts.some((j) => j.accountId || j.debit || j.credit)) return true;
      return false;
    }
    return true;
  }, [isEditing, narration, defaultNarration, partyBillNo, partyId, voucherNumber, amount, lines, journalDrafts, chargeDrafts]);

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

  // Stage 4: a bill-discount scheme running today is offered once the bill is large enough.
  const billTaxablePaise = invoiceTotals.taxableTotalPaise;
  const isSaleBill = voucherType === "sales" || voucherType === "bill_of_supply";
  React.useEffect(() => {
    if (!pricingEnabled || isEditing || !isSaleBill || billTaxablePaise <= 0) {
      setBillScheme(null);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      fetch(`/api/pricing?view=billDiscount&date=${voucherDate}&taxablePaise=${billTaxablePaise}`)
        .then((r) => (r.ok ? r.json() : { billDiscount: null }))
        .then((d) => {
          if (active) setBillScheme(d.billDiscount ?? null);
        })
        .catch(() => {
          if (active) setBillScheme(null);
        });
    }, 400);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [pricingEnabled, isEditing, isSaleBill, billTaxablePaise, voucherDate]);

  const availableCharges = customisation.charges.filter(
    (c) => c.isActive && !chargeDrafts.some((d) => d.chargeDefId === c.id)
  );

  const addCharge = (defId: string) => {
    const def = customisation.charges.find((c) => c.id === defId);
    if (!def) return;
    setChargeDrafts((p) => [
      ...p,
      {
        key: newKey(),
        chargeDefId: def.id,
        name: def.name,
        accountId: def.accountId,
        calcType: def.calcType,
        value: def.defaultValue > 0 ? String(def.defaultValue / 100) : "",
        effect: def.effect,
        timing: def.timing,
        applyGst: def.applyGst,
        gstRateBps: def.gstRateBps,
      },
    ]);
  };

  const renderChargeRow = (c: ChargeDraft) => {
    const computed = bill.calc.lines.find(
      (l) => (l.chargeDefId ?? l.name) === (c.chargeDefId ?? c.name)
    );
    const isPct = c.calcType === "percentage";
    return (
      <div key={c.key} className="flex items-center justify-between gap-2 text-xs">
        <span className="flex-1 min-w-0 truncate text-[var(--color-muted-foreground)]">
          {c.effect === "deduct" ? "Less: " : ""}
          {c.name}
          {c.applyGst && gstOn && !isTaxExemptDoc ? ` (+ GST ${formatBps(c.gstRateBps)})` : ""}
        </span>
        <Input
          className="h-7 w-20 text-xs tabular-nums-money"
          aria-label={`${c.name} ${isPct ? "percentage" : "amount in rupees"}`}
          inputMode="decimal"
          placeholder="0"
          value={c.value}
          onChange={(e) =>
            setChargeDrafts((p) => p.map((x) => (x.key === c.key ? { ...x, value: e.target.value } : x)))
          }
        />
        <span className="w-3 text-[var(--color-subtle-foreground)]">{isPct ? "%" : "₹"}</span>
        <span className="tabular-nums-money w-24 text-right">
          {c.effect === "deduct" && computed ? "-" : ""}
          {formatINR(computed?.amountPaise ?? 0)}
        </span>
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6"
          aria-label={`Remove ${c.name}`}
          onClick={() => setChargeDrafts((p) => p.filter((x) => x.key !== c.key))}
        >
          <X className="h-3 w-3" />
        </Button>
      </div>
    );
  };

  /** One input of a bill line, by column. Used for the table cells and for the expanded details. */
  const renderControl = (key: string, line: LineDraft, idx: number): React.ReactNode => {
    const res = computedLineResults[idx] ?? ZERO_LINE;
    const parsed = parsedLines[idx];
    const label = entryColumns.find((c) => c.key === key)?.label ?? BUILTIN_COLUMN_LABELS.get(key) ?? key;
    const text = (
      field: "description" | "hsnSac" | "qty" | "rate" | "discount" | "discountPct" | "cess" | "freeQty" | "mrp" | "batchNo" | "serialNo" | "godown",
      className: string,
      numeric = false
    ) => {
      // B3: a number that cannot be read is said so under its box, not silently taken as zero.
      const problem = numeric ? numberProblem(line[field]) : null;
      return (
        <>
          <Input
            className={`h-8 text-xs ${numeric ? "tabular-nums-money" : ""} ${className} ${problem ? "border-[var(--color-danger)]" : ""}`}
            aria-label={label}
            aria-invalid={problem ? true : undefined}
            inputMode={numeric ? "decimal" : undefined}
            value={line[field]}
            onChange={(e) => patchLine(line.key, { [field]: e.target.value })}
          />
          {problem && <div role="alert" className="mt-0.5 text-left text-[11px] leading-tight text-[var(--color-danger)]">{problem}</div>}
        </>
      );
    };
    switch (key) {
      case "item": {
        const cached = line.itemId ? itemCacheRef.current.get(line.itemId) : undefined;
        return (
          <>
            <SearchCombobox
              value={line.itemId}
              selectedLabel={line.itemId ? (cached ? `${cached.name} (${cached.unitCode})` : line.description) : ""}
              placeholder="Type to search items"
              inputClassName="h-8 text-xs"
              initialOptions={initialItemOptions}
              onSearch={searchItems}
              onSelect={(val) => handleItemSelect(line.key, val)}
            />
            {line.pricingNote && (
              <div className="mt-0.5 text-[11px] text-[var(--color-success)]">{line.pricingNote}</div>
            )}
            {line.batchNote && (
              <div className="mt-0.5 text-[11px] text-[var(--color-muted-foreground)]">{line.batchNote}</div>
            )}
          </>
        );
      }
      case "description":
        return text("description", "min-w-[160px]");
      case "hsn_sac":
        return text("hsnSac", "font-mono min-w-[84px]");
      case "qty":
        return parsed?.calculated ? (
          <div
            className="h-8 min-w-[72px] flex items-center justify-end rounded-[6px] bg-[var(--color-surface-muted)] px-2 tabular-nums-money"
            title="Worked out from the measurements on this line"
            aria-label={`${label}, worked out`}
          >
            {formatQty(parsed.qtyMilli)}
          </div>
        ) : (
          <>
            <Input
              className={`h-8 text-xs tabular-nums-money min-w-[72px] ${numberProblem(line.qty) ? "border-[var(--color-danger)]" : ""}`}
              aria-label={label}
              aria-invalid={numberProblem(line.qty) ? true : undefined}
              inputMode="decimal"
              value={line.qty}
              onChange={(e) => patchLine(line.key, { qty: e.target.value, altQty: "" })}
              onBlur={() => void applyPricing(line.key, line.itemId, line.qty)}
            />
            {numberProblem(line.qty) && <div role="alert" className="mt-0.5 text-left text-[11px] leading-tight text-[var(--color-danger)]">{numberProblem(line.qty)}</div>}
          </>
        );
      case "free_qty":
        return text("freeQty", "min-w-[72px]", true);
      case "unit":
        return (
          <span className="text-[var(--color-muted-foreground)]">
            {line.itemId ? itemCacheRef.current.get(line.itemId)?.unitCode ?? "" : ""}
          </span>
        );
      case "mrp":
        return text("mrp", "min-w-[84px]", true);
      case "rate":
        return text("rate", "min-w-[92px]", true);
      case "discount_pct":
        return text("discountPct", "min-w-[64px]", true);
      case "discount_amt":
        return text("discount", "min-w-[84px]", true);
      case "gst_pct":
        return (
          <Select
            className="h-8 text-xs min-w-[76px]"
            aria-label={label}
            value={line.gstRateBps}
            onChange={(e) => patchLine(line.key, { gstRateBps: e.target.value })}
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
                  {formatBps(bps)} (old rate)
                </option>
              ))}
            {![...activeRates, ...legacyRates].includes(Number(line.gstRateBps)) && (
              <option value={line.gstRateBps}>{formatBps(Number(line.gstRateBps) || 0)}</option>
            )}
          </Select>
        );
      case "cess":
        return text("cess", "min-w-[64px]", true);
      case "taxable_value":
        return (
          <div className="tabular-nums-money whitespace-nowrap">
            {formatINR(res.taxableValuePaise, { showSymbol: false })}
          </div>
        );
      case "line_total":
        return (
          <div className="tabular-nums-money font-medium whitespace-nowrap">
            {formatINR(res.lineTotalPaise, { showSymbol: false })}
          </div>
        );
      case "ledger":
        return (
          <SearchCombobox
            value={line.accountId}
            selectedLabel={accountCacheRef.current.get(line.accountId)?.name}
            placeholder="Usual ledger"
            className="min-w-[160px]"
            inputClassName="h-8 text-xs"
            initialOptions={initialNonPartyAccountOptions}
            onSearch={searchNonPartyAccounts}
            onSelect={(val) => patchLine(line.key, { accountId: val })}
          />
        );
      case "tax_type":
        return (
          <Select
            className="h-8 text-xs min-w-[96px]"
            aria-label={label}
            value={line.taxability}
            onChange={(e) => patchLine(line.key, { taxability: e.target.value as LineDraft["taxability"] })}
          >
            <option value="taxable">Taxable</option>
            <option value="exempt">Exempt</option>
            <option value="nil_rated">Nil-rated</option>
            <option value="non_gst">Non-GST</option>
          </Select>
        );
      case "tax_inclusive":
        return (
          <input
            type="checkbox"
            aria-label={label}
            checked={line.isTaxInclusive}
            onChange={(e) => patchLine(line.key, { isTaxInclusive: e.target.checked })}
          />
        );
      case "batch":
        return (
          <Input
            className="h-8 text-xs min-w-[90px]"
            aria-label={label}
            value={line.batchNo}
            onChange={(e) => {
              allowExpiredRef.current = false;
              // Dates filled in for the batch that was picked do not belong to a batch typed by hand.
              patchLine(line.key, {
                batchNo: e.target.value,
                batchNote: "",
                ...(line.batchNote ? { expiryDate: "", mfgDate: "" } : {}),
              });
            }}
          />
        );
      case "expiry":
        return (
          <Input
            type="date"
            className="h-8 text-xs min-w-[124px]"
            aria-label={label}
            value={line.expiryDate}
            onChange={(e) => patchLine(line.key, { expiryDate: e.target.value })}
          />
        );
      case "serial_no":
        return text("serialNo", "min-w-[110px]");
      case "alt_qty": {
        const packs = line.itemId ? altUnitsRef.current.get(line.itemId) ?? [] : [];
        if (packs.length === 0) return <span className="text-[var(--color-subtle-foreground)]">—</span>;
        const chosen = packs.find((u) => u.unitCode === line.altUnitCode) ?? packs[0]!;
        const fill = (altText: string, unit: AltUnitOption) => {
          let qty = line.qty;
          try {
            const altMilli = altText.trim() ? parseQtyToMilli(altText) : 0;
            if (altMilli > 0) qty = String(Math.round((altMilli * unit.baseQtyMilli) / 1000) / 1000);
          } catch {
            // keep the typed quantity while the pack figure is incomplete
          }
          patchLine(line.key, { altQty: altText, altUnitCode: unit.unitCode, qty });
        };
        return (
          <div className="flex items-center gap-1 min-w-[150px]">
            <Input
              className="h-8 text-xs tabular-nums-money w-16"
              aria-label={`${label} quantity`}
              inputMode="decimal"
              value={line.altQty}
              onChange={(e) => fill(e.target.value, chosen)}
              onBlur={() => void applyPricing(line.key, line.itemId, line.qty)}
            />
            <Select
              className="h-8 text-xs w-24"
              aria-label={`${label} unit`}
              value={chosen.unitCode}
              onChange={(e) => fill(line.altQty, packs.find((u) => u.unitCode === e.target.value) ?? chosen)}
            >
              {packs.map((u) => (
                <option key={u.unitCode} value={u.unitCode}>
                  {u.unitCode} = {formatQty(u.baseQtyMilli)}
                </option>
              ))}
            </Select>
          </div>
        );
      }
      case "godown":
        return (
          <>
            <Input
              className="h-8 text-xs min-w-[90px]"
              aria-label={label}
              list="voucher-godown-list"
              placeholder="Main"
              value={line.godown}
              onChange={(e) => patchLine(line.key, { godown: e.target.value })}
            />
            <datalist id="voucher-godown-list">
              {godowns.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          </>
        );
      case "mfg":
      case "warranty": {
        const field = key === "mfg" ? "mfgDate" : "warrantyUntil";
        return (
          <Input
            type="date"
            className="h-8 text-xs min-w-[124px]"
            aria-label={label}
            value={line[field]}
            onChange={(e) => patchLine(line.key, { [field]: e.target.value })}
          />
        );
      }
      default: {
        const def = key.startsWith("cf:") ? lineDefByKey.get(key.slice(3)) : undefined;
        if (!def) return null;
        return (
          <CustomFieldInput
            compact
            def={def}
            className={def.fieldType === "number" ? "min-w-[72px]" : "min-w-[96px]"}
            value={line.custom[def.fieldKey] ?? ""}
            onChange={(v) => patchLine(line.key, { custom: { ...line.custom, [def.fieldKey]: v } })}
          />
        );
      }
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {screenTitle}
          </h1>
          <p className="text-xs text-[var(--color-subtle-foreground)]">
            {en.vouchers.form.shortcutHint}
          </p>
        </div>

        {!isEditing && (
          <Select
            value={voucherType}
            onChange={(e) => changeType(e.target.value as VoucherType)}
            className="w-48"
            aria-label="Voucher type"
          >
            {(Object.keys(en.vouchers.types) as VoucherType[]).filter((t) => !allowedTypes || allowedTypes.includes(t)).map((t) => (
              <option key={t} value={t}>
                {customisation.byType[t]?.behaviour.title || en.vouchers.types[t]}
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

      {prefill && !isEditing && (
        <div className="rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-3 py-2 text-xs text-[var(--color-muted-foreground)]">
          Billing {prefill.sourceLabel}. The lines show what is still pending on it; change the quantities to bill only part.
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
                placeholder={isEditing ? undefined : "Automatic"}
                onChange={(e) => setVoucherNumber(e.target.value)}
              />
            </div>

            {!isEditing && typeConfig.series.length > 1 && (
              <div className="space-y-1">
                <Label htmlFor="vch-series">Series</Label>
                <Select
                  id="vch-series"
                  value={seriesId || typeConfig.series.find((x) => x.isDefault)?.id || ""}
                  disabled={Boolean(voucherNumber.trim())}
                  onChange={(e) => setSeriesId(e.target.value)}
                >
                  {typeConfig.series.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name} ({x.prefix}…{x.suffix})
                    </option>
                  ))}
                </Select>
              </div>
            )}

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
          {isNoteMode && features.billWise && (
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
          {isItemMode &&
            (voucherType === "purchase" ||
              voucherType === "debit_note" ||
              (!isEditing && typeConfig.behaviour.requiredHeaderFields.includes("partyBillNo"))) && (
            <div className="flex flex-wrap items-center gap-4">
              <div className="space-y-1 w-56">
                <Label htmlFor="vch-party-bill">{en.vouchers.form.partyBillNo}</Label>
                <Input
                  id="vch-party-bill"
                  value={partyBillNo}
                  onChange={(e) => setPartyBillNo(e.target.value)}
                />
              </div>
              {(voucherType === "purchase" || voucherType === "debit_note") && gstOn && (
                <label className="inline-flex items-center gap-2 text-xs text-[var(--color-muted-foreground)] mt-5">
                  <input
                    type="checkbox"
                    checked={isReverseCharge}
                    onChange={(e) => setIsReverseCharge(e.target.checked)}
                  />
                  <span>{en.vouchers.form.reverseCharge}</span>
                </label>
              )}
            </div>
          )}

          {/* The business's own fields for the top of the bill */}
          {isItemMode && headerDefs.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              {headerDefs.map((d) => (
                <div key={d.fieldKey} className="space-y-1">
                  <Label htmlFor={`hf-${d.fieldKey}`}>
                    {d.label}
                    {d.isRequired ? " *" : ""}
                  </Label>
                  <CustomFieldInput
                    id={`hf-${d.fieldKey}`}
                    def={d}
                    value={headerValues[d.fieldKey] ?? ""}
                    onChange={(v) => setHeaderValues((p) => ({ ...p, [d.fieldKey]: v }))}
                  />
                </div>
              ))}
            </div>
          )}

          {/* ITEM LINES GRID: columns come from Settings > Customise */}
          {isItemMode && (
            <div className="space-y-2">
              <div className="overflow-x-auto border border-[var(--color-border)] rounded-[6px]">
                <table className="w-full text-xs border-collapse">
                  <thead className="bg-[var(--color-surface-muted)] border-b border-[var(--color-border)]">
                    <tr>
                      {detailKeys.length > 0 && <th className="p-2 w-8"></th>}
                      {entryColumns.map((c) => (
                        <th
                          key={c.key}
                          className={`p-2 whitespace-nowrap ${
                            NUMERIC_COLUMN_KEYS.has(c.key) ||
                            lineDefByKey.get(c.key.slice(3))?.fieldType === "number"
                              ? "text-right"
                              : c.key === "tax_inclusive"
                                ? "text-center"
                                : "text-left"
                          }`}
                        >
                          {c.label}
                        </th>
                      ))}
                      <th className="p-2 w-10"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line, idx) => (
                      <React.Fragment key={line.key}>
                        <tr className="border-b border-[var(--color-border)] last:border-0">
                          {detailKeys.length > 0 && (
                            <td className="p-1 text-center align-middle">
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7"
                                aria-expanded={line.expanded}
                                aria-label={line.expanded ? "Hide more details" : "Show more details"}
                                title="More details for this line"
                                onClick={() => patchLine(line.key, { expanded: !line.expanded })}
                              >
                                {line.expanded ? (
                                  <ChevronDown className="h-3.5 w-3.5" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5" />
                                )}
                              </Button>
                            </td>
                          )}
                          {entryColumns.map((c) => (
                            <td
                              key={c.key}
                              className={`p-1.5 ${c.key === "item" ? "min-w-[220px]" : ""} ${
                                c.key === "tax_inclusive" ? "text-center" : ""
                              }`}
                            >
                              {renderControl(c.key, line, idx)}
                            </td>
                          ))}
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
                        {line.itemId && trackedKeys.size > 0 && (
                          <TrackedLineRow
                            colSpan={entryColumns.length + 2}
                            itemId={line.itemId}
                            outward={voucherType === "sales" || voucherType === "bill_of_supply" || voucherType === "debit_note"}
                            values={line.custom}
                            onChange={(k, v) => patchLine(line.key, { custom: { ...line.custom, [k]: v } })}
                            onCount={(n) => n > 0 && patchLine(line.key, { qty: String(n), altQty: "" })}
                          />
                        )}
                        {line.expanded && detailKeys.length > 0 && (
                          <tr className="border-b border-[var(--color-border)] last:border-0 bg-[var(--color-surface-muted)]/40">
                            <td colSpan={entryColumns.length + 2} className="px-3 py-2">
                              <div className="flex flex-wrap items-end gap-3">
                                {detailKeys.map((k) => (
                                  <div key={k} className="space-y-1">
                                    <div className="text-[11px] text-[var(--color-muted-foreground)]">
                                      {k.startsWith("cf:")
                                        ? lineDefByKey.get(k.slice(3))?.label
                                        : BUILTIN_COLUMN_LABELS.get(k)}
                                    </div>
                                    <div className={k === "description" || k === "ledger" ? "w-56" : "w-32"}>
                                      {renderControl(k, line, idx)}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
                <Button variant="outline" size="sm" onClick={addLine}>
                  <Plus className="h-3.5 w-3.5" />
                  <span>{en.vouchers.form.addLine}</span>
                </Button>

                <div className="w-full sm:w-96 space-y-1.5 text-sm border border-[var(--color-border)] rounded-[6px] p-3 bg-[var(--color-surface-muted)]/30">
                  <div className="flex justify-between">
                    <span className="text-[var(--color-muted-foreground)]">{en.vouchers.form.taxableTotal}</span>
                    <span className="tabular-nums-money">{formatINR(invoiceTotals.taxableTotalPaise)}</span>
                  </div>
                  {chargeDrafts.filter((c) => c.timing === "before_tax").map(renderChargeRow)}
                  {bill.totals.cgstTotalPaise !== 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-[var(--color-muted-foreground)]">{en.vouchers.form.cgst}</span>
                      <span className="tabular-nums-money">{formatINR(bill.totals.cgstTotalPaise)}</span>
                    </div>
                  )}
                  {bill.totals.sgstTotalPaise !== 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-[var(--color-muted-foreground)]">{en.vouchers.form.sgst}</span>
                      <span className="tabular-nums-money">{formatINR(bill.totals.sgstTotalPaise)}</span>
                    </div>
                  )}
                  {bill.totals.igstTotalPaise !== 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-[var(--color-muted-foreground)]">{en.vouchers.form.igst}</span>
                      <span className="tabular-nums-money">{formatINR(bill.totals.igstTotalPaise)}</span>
                    </div>
                  )}
                  {bill.totals.cessTotalPaise !== 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-[var(--color-muted-foreground)]">Cess</span>
                      <span className="tabular-nums-money">{formatINR(bill.totals.cessTotalPaise)}</span>
                    </div>
                  )}
                  {chargeDrafts.filter((c) => c.timing !== "before_tax").map(renderChargeRow)}
                  {bill.totals.roundOffPaise !== 0 && (
                    <div className="flex justify-between text-xs">
                      <span className="text-[var(--color-muted-foreground)]">{en.vouchers.form.roundOff}</span>
                      <span className="tabular-nums-money">{formatINR(bill.totals.roundOffPaise)}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-semibold text-base border-t border-[var(--color-border)] pt-2">
                    <span>{en.vouchers.form.grandTotal}</span>
                    <span className="tabular-nums-money text-[var(--color-primary)]">
                      {formatINR(bill.totals.grandTotalPaise)}
                    </span>
                  </div>
                  {bill.totals.grandTotalPaise < 0 && (
                    <p className="text-xs text-[var(--color-danger)]">
                      The deductions are more than the bill. Reduce the discount or other deductions.
                    </p>
                  )}
                  {billScheme && !chargeDrafts.some((c) => c.name === billScheme.name) && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full mt-1"
                      onClick={() =>
                        setChargeDrafts((p) => [
                          ...p,
                          {
                            key: newKey(),
                            chargeDefId: null,
                            name: billScheme.name,
                            accountId: billScheme.accountId,
                            calcType: "percentage",
                            value: String(billScheme.percentBps / 100),
                            effect: "deduct",
                            timing: "after_tax",
                            applyGst: false,
                            gstRateBps: 0,
                          },
                        ])
                      }
                    >
                      Apply scheme: {billScheme.name} ({formatBps(billScheme.percentBps)} off the bill)
                    </Button>
                  )}
                  {availableCharges.length > 0 && (
                    <Select
                      className="h-8 text-xs mt-1"
                      aria-label="Add a charge"
                      value=""
                      onChange={(e) => addCharge(e.target.value)}
                    >
                      <option value="">+ Add a charge (freight, discount...)</option>
                      {availableCharges.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </Select>
                  )}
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

                  {partyId && features.billWise && (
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

          {costCentres.length > 0 && (
            <div className="space-y-1 max-w-xs">
              <Label htmlFor="vch-cost-centre">Cost centre</Label>
              <select
                id="vch-cost-centre"
                value={costCentreId}
                onChange={(e) => setCostCentreId(e.target.value)}
                className="h-9 w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-sm"
              >
                <option value="">None</option>
                {costCentres.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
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
              {saving ? en.common.saving : !isEditing && approvalTypes.includes(voucherType) ? "Send for approval (Ctrl+S)" : en.vouchers.form.savePost}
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
        onCancel={() => {
          dateOkRef.current = false;
          setConfirmDateMsg(null);
        }}
      />
      <ConfirmDialog
        open={Boolean(limitMsg)}
        title={limitMsg?.credit ? "Over the credit limit" : "Beyond your limit"}
        description={limitMsg ? `${limitMsg.text} ${limitMsg.credit && mayApprove ? "You can approve entries, so you may save it anyway." : "You can send it to an approver, who can post it."}` : ""}
        confirmLabel={limitMsg?.credit && mayApprove ? "Save anyway" : "Send for approval"}
        cancelLabel="Go back"
        busy={saving}
        onConfirm={() => {
          limitChoiceRef.current = limitMsg?.credit && mayApprove ? "confirm" : "approval";
          setLimitMsg(null);
          void submitVoucher(true);
        }}
        onCancel={() => setLimitMsg(null)}
      />
      <ConfirmDialog
        open={Boolean(confirmCashMsg)}
        title="Not enough cash"
        description={confirmCashMsg ?? ""}
        confirmLabel="Save anyway"
        cancelLabel="Change the amount"
        variant="danger"
        busy={saving}
        onConfirm={() => {
          cashOkRef.current = true;
          setConfirmCashMsg(null);
          setConfirmDateMsg(null);
          void submitVoucher(true);
        }}
        onCancel={() => setConfirmCashMsg(null)}
      />
      <ConfirmDialog
        open={Boolean(confirmExpiredMsg)}
        title="Sell an expired batch?"
        description={confirmExpiredMsg ?? ""}
        confirmLabel="Sell it anyway"
        cancelLabel="Change the batch"
        variant="danger"
        busy={saving}
        onConfirm={() => void submitVoucher(true, false, true)}
        onCancel={() => setConfirmExpiredMsg(null)}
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

/** The row under a bill line that holds its item's tracked fields. Nothing is drawn for an item that has none. */
function TrackedLineRow(props: { colSpan: number; itemId: string; outward: boolean; values: Record<string, string>; onChange: (key: string, value: string) => void; onCount: (count: number) => void }) {
  const [has, setHas] = React.useState(false);
  React.useEffect(() => {
    let live = true;
    void loadItemTrackedFields(props.itemId).then((f) => live && setHas(f.some((x) => !x.builtin && x.job !== "info" && x.job !== "qty")));
    return () => {
      live = false;
    };
  }, [props.itemId]);
  if (!has) return null;
  return (
    <tr className="border-b border-[var(--color-border)] last:border-0 bg-[var(--color-surface-muted)]/40">
      <td colSpan={props.colSpan} className="px-3 py-2">
        <TrackedLineInputs itemId={props.itemId} outward={props.outward} values={props.values} onChange={props.onChange} onCount={props.onCount} />
      </td>
    </tr>
  );
}

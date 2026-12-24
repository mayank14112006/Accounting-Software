"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowDown, ArrowLeft, ArrowUp, Pencil, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { en } from "@/lib/i18n/en";
import { FIELD_JOBS, fieldTypeForJob, jobLabel, type FieldJobKey } from "@/lib/customisation/field-jobs";
import { formatBps, formatINR } from "@/lib/accounting/money";
import {
  BUILTIN_ENTRY_COLUMNS,
  DEFAULT_VISIBLE_COLUMN_KEYS,
  FEATURE_SWITCH_META,
  HEADER_FIELD_OPTIONS,
  type EntryColumnConfig,
  type FeatureSwitches,
} from "@/lib/customisation/defaults";
import type {
  ChargeDefDTO,
  CustomFieldDefDTO,
  VoucherBehaviourDTO,
  VoucherSeriesDTO,
} from "@/lib/services/customisation";

export interface CustomiseSettings {
  features: FeatureSwitches;
  fields: CustomFieldDefDTO[];
  charges: ChargeDefDTO[];
  columnsByType: Record<string, EntryColumnConfig[]>;
  behaviours: VoucherBehaviourDTO[];
  series: VoucherSeriesDTO[];
  /** What each bill-line field does, and the item groups in use. */
  fieldJobs?: Array<{
    fieldId: string; fieldKey: string; label: string; job: FieldJobKey; builtin: boolean; options: string[];
    applies: { mode: "all" | "groups" | "items"; groups?: string[]; itemIds?: string[] };
    uniqueAcrossItems: boolean; hasExpiry: boolean; formula: string | null; inUse: boolean; appliesItems: Array<{ id: string; name: string }>;
  }>;
  itemGroups?: string[];
}

type TabKey = "columns" | "fields" | "charges" | "vouchers" | "features";

const ITEM_TYPES = ["sales", "bill_of_supply", "purchase", "credit_note", "debit_note"] as const;
const ALL_TYPES = [...ITEM_TYPES, "receipt", "payment", "journal", "contra"] as const;
const typeName = (t: string) => en.vouchers.types[t as keyof typeof en.vouchers.types] ?? t;

const LEVELS: Array<{ key: CustomFieldDefDTO["level"]; label: string; hint: string }> = [
  { key: "party", label: "Party", hint: "Shown on the customer and supplier form." },
  { key: "item", label: "Item", hint: "Shown on the item form." },
  { key: "voucher_header", label: "Bill (top)", hint: "Once per bill, such as Vehicle No. or PO Number." },
  { key: "voucher_line", label: "Bill line", hint: "Once per line, such as Size, Colour or Pieces." },
];

const FIELD_TYPES: Array<{ key: CustomFieldDefDTO["fieldType"]; label: string }> = [
  { key: "text", label: "Text" },
  { key: "number", label: "Number" },
  { key: "date", label: "Date" },
  { key: "boolean", label: "Yes / No" },
  { key: "select", label: "Pick list" },
  { key: "phone", label: "Phone" },
  { key: "url", label: "Link" },
];

interface FieldForm {
  id: string | null;
  level: CustomFieldDefDTO["level"];
  label: string;
  fieldType: CustomFieldDefDTO["fieldType"];
  options: string;
  isRequired: boolean;
  defaultValue: string;
  showInPrint: boolean;
  voucherTypes: string[];
  min: string;
  max: string;
  pattern: string;
  /** What the field does (bill line fields only). */
  job: FieldJobKey;
  jobLocked: boolean;
  appliesMode: "all" | "groups" | "items";
  appliesGroups: string;
  appliesItems: Array<{ id: string; name: string }>;
  uniqueAcrossItems: boolean;
  hasExpiry: boolean;
  formula: string;
}

const emptyFieldForm = (level: CustomFieldDefDTO["level"]): FieldForm => ({
  id: null,
  level,
  label: "",
  fieldType: "text",
  options: "",
  isRequired: false,
  defaultValue: "",
  showInPrint: true,
  voucherTypes: [],
  min: "",
  max: "",
  pattern: "",
  job: "info",
  jobLocked: false,
  appliesMode: "all",
  appliesGroups: "",
  appliesItems: [],
  uniqueAcrossItems: false,
  hasExpiry: false,
  formula: "",
});

interface ChargeForm {
  id: string | null;
  name: string;
  accountId: string;
  accountName: string;
  calcType: "percentage" | "fixed";
  value: string;
  effect: "add" | "deduct";
  timing: "before_tax" | "after_tax";
  applyGst: boolean;
  gstRate: string;
}

const emptyChargeForm = (): ChargeForm => ({
  id: null,
  name: "",
  accountId: "",
  accountName: "",
  calcType: "fixed",
  value: "",
  effect: "add",
  timing: "before_tax",
  applyGst: false,
  gstRate: "18",
});

interface SeriesForm {
  id: string | null;
  name: string;
  prefix: string;
  suffix: string;
  padding: string;
  nextNumber: string;
  restartYearly: boolean;
}

const emptySeriesForm = (): SeriesForm => ({
  id: null,
  name: "",
  prefix: "",
  suffix: "",
  padding: "4",
  nextNumber: "1",
  restartYearly: true,
});

function toScaled(input: string, scale: number): number | null {
  const n = Number(input.trim());
  if (!input.trim() || !Number.isFinite(n) || n < 0) return null;
  return Math.round(n * scale);
}

export function CustomiseClient({ initial, initialTab }: { initial: CustomiseSettings; initialTab?: TabKey }) {
  const [data, setData] = React.useState(initial);
  const [tab, setTab] = React.useState<TabKey>(initialTab ?? "columns");
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState<string | null>(null);

  const [colType, setColType] = React.useState<string>("sales");
  const [cols, setCols] = React.useState<EntryColumnConfig[]>(initial.columnsByType.sales ?? []);
  const [colsDirty, setColsDirty] = React.useState(false);

  const [fieldForm, setFieldForm] = React.useState<FieldForm | null>(null);
  const [deleteField, setDeleteField] = React.useState<CustomFieldDefDTO | null>(null);

  const [chargeForm, setChargeForm] = React.useState<ChargeForm | null>(null);
  const [deleteCharge, setDeleteCharge] = React.useState<ChargeDefDTO | null>(null);

  const [vType, setVType] = React.useState<string>("sales");
  const [behaviour, setBehaviour] = React.useState<VoucherBehaviourDTO>(
    () => initial.behaviours.find((b) => b.voucherType === "sales")!
  );
  const [ledgerLabel, setLedgerLabel] = React.useState("");
  const [seriesForm, setSeriesForm] = React.useState<SeriesForm | null>(null);

  const post = React.useCallback(
    async (busyKey: string, body: Record<string, unknown>, okMsg = "Saved."): Promise<CustomiseSettings | null> => {
      setBusy(busyKey);
      setErr(null);
      setMsg(null);
      try {
        const res = await fetch("/api/customise", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const json = await res.json();
        if (!res.ok) {
          setErr(json.error ?? "Could not save. Please try again.");
          return null;
        }
        setData(json as CustomiseSettings);
        setMsg(okMsg);
        return json as CustomiseSettings;
      } catch {
        setErr("Could not save. Check that the app is running and try again.");
        return null;
      } finally {
        setBusy(null);
      }
    },
    []
  );

  /* ------------------------------ Bill columns ------------------------------ */

  const builtinMeta = React.useMemo(() => new Map(BUILTIN_ENTRY_COLUMNS.map((b) => [b.key, b])), []);
  const columnAvailable = React.useCallback(
    (key: string) => {
      const meta = builtinMeta.get(key);
      return !meta?.requiresFeature || data.features[meta.requiresFeature];
    },
    [builtinMeta, data.features]
  );

  const loadCols = (type: string, source: CustomiseSettings = data) => {
    setColType(type);
    setCols(source.columnsByType[type] ?? []);
    setColsDirty(false);
  };

  const shownCols = cols.filter((c) => columnAvailable(c.key));
  const chosenCount = shownCols.filter((c) => c.visible).length;

  const moveCol = (key: string, dir: -1 | 1) => {
    setCols((prev) => {
      const list = prev.filter((c) => columnAvailable(c.key));
      const hidden = prev.filter((c) => !columnAvailable(c.key));
      const i = list.findIndex((c) => c.key === key);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= list.length) return prev;
      const next = [...list];
      [next[i], next[j]] = [next[j]!, next[i]!];
      return [...next, ...hidden];
    });
    setColsDirty(true);
  };

  const resetCols = () => {
    setCols((prev) =>
      [...prev]
        .map((c) => ({
          ...c,
          visible: DEFAULT_VISIBLE_COLUMN_KEYS.has(c.key),
          label: builtinMeta.get(c.key)?.defaultLabel ?? c.label,
        }))
        .sort((a, b) => {
          const ia = BUILTIN_ENTRY_COLUMNS.findIndex((x) => x.key === a.key);
          const ib = BUILTIN_ENTRY_COLUMNS.findIndex((x) => x.key === b.key);
          return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
        })
    );
    setColsDirty(true);
  };

  const saveCols = async () => {
    const saved = await post("cols", { action: "saveColumns", voucherType: colType, columns: cols });
    if (saved) loadCols(colType, saved);
  };

  /* ------------------------------- Your fields ------------------------------ */

  const editField = (f: CustomFieldDefDTO) => {
    const j = (data.fieldJobs ?? []).find((x) => x.fieldId === f.id);
    setFieldForm({
      job: j?.job ?? "info",
      jobLocked: Boolean(j?.inUse),
      appliesMode: j?.applies.mode ?? "all",
      appliesGroups: (j?.applies.groups ?? []).join(", "),
      appliesItems: j?.appliesItems ?? [],
      uniqueAcrossItems: Boolean(j?.uniqueAcrossItems),
      hasExpiry: Boolean(j?.hasExpiry),
      formula: j?.formula ?? "",
      id: f.id,
      level: f.level,
      label: f.label,
      fieldType: f.fieldType,
      options: f.options.join(", "),
      isRequired: f.isRequired,
      defaultValue: f.defaultValue ?? "",
      showInPrint: f.showInPrint,
      voucherTypes: f.voucherTypes ?? [],
      min: f.validation?.min !== undefined ? String(f.validation.min) : "",
      max: f.validation?.max !== undefined ? String(f.validation.max) : "",
      pattern: f.validation?.pattern ?? "",
    });
  };

  const searchItems = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/items?pageSize=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const json = (await res.json()) as { items?: Array<{ id: string; name: string }>; rows?: Array<{ id: string; name: string }> };
    return (json.items ?? json.rows ?? []).map((i) => ({ value: i.id, label: i.name }));
  }, []);

  const saveField = async () => {
    if (!fieldForm) return;
    const options = fieldForm.options
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    if (fieldForm.fieldType === "select" && options.length === 0) {
      setErr("Type the choices for the pick list, separated by commas.");
      return;
    }
    const validation: { min?: number; max?: number; pattern?: string } = {};
    if (fieldForm.fieldType === "number") {
      if (fieldForm.min.trim() && Number.isFinite(Number(fieldForm.min))) validation.min = Number(fieldForm.min);
      if (fieldForm.max.trim() && Number.isFinite(Number(fieldForm.max))) validation.max = Number(fieldForm.max);
    } else if (fieldForm.fieldType === "text" && fieldForm.pattern.trim()) {
      validation.pattern = fieldForm.pattern.trim();
    }
    const isVoucherLevel = fieldForm.level === "voucher_header" || fieldForm.level === "voucher_line";
    const field = {
      label: fieldForm.label,
      isRequired: fieldForm.isRequired,
      defaultValue: fieldForm.defaultValue.trim() || null,
      options,
      voucherTypes: isVoucherLevel && fieldForm.voucherTypes.length > 0 ? fieldForm.voucherTypes : null,
      showInPrint: fieldForm.showInPrint,
      validation: Object.keys(validation).length > 0 ? validation : null,
    };
    // What the field does, for a bill line field.
    let job: Record<string, unknown> | undefined;
    if (fieldForm.level === "voucher_line") {
      const tracked = fieldForm.job !== "info" && fieldForm.job !== "qty";
      if ((fieldForm.job === "kind" || fieldForm.job === "place") && options.length === 0) {
        setErr(fieldForm.job === "kind" ? "Type the values of this kind, separated by commas, for example S, M, L." : "Type the places, separated by commas, for example Shop, Godown.");
        return;
      }
      const groups = fieldForm.appliesGroups.split(",").map((g) => g.trim()).filter(Boolean);
      if (tracked && fieldForm.appliesMode === "groups" && groups.length === 0) return setErr("Type at least one item group, or choose all items.");
      if (tracked && fieldForm.appliesMode === "items" && fieldForm.appliesItems.length === 0) return setErr("Choose at least one item, or choose all items.");
      job = {
        job: fieldForm.job,
        options,
        applies: !tracked || fieldForm.appliesMode === "all" ? { mode: "all" } : fieldForm.appliesMode === "groups" ? { mode: "groups", groups } : { mode: "items", itemIds: fieldForm.appliesItems.map((i) => i.id) },
        uniqueAcrossItems: fieldForm.uniqueAcrossItems,
        hasExpiry: fieldForm.hasExpiry,
        formula: fieldForm.formula.trim() || null,
      };
    }
    const saved = fieldForm.id
      ? await post("field", { action: "updateField", id: fieldForm.id, field, ...(job ? { job } : {}) })
      : await post("field", {
          action: "createField",
          level: fieldForm.level,
          fieldType: fieldForm.fieldType,
          field,
          ...(job ? { job } : {}),
        });
    if (saved) {
      setFieldForm(null);
      loadCols(colType, saved);
    }
  };

  /* --------------------------------- Charges -------------------------------- */

  const searchChargeLedgers = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/accounts?context=charge&limit=20&search=${encodeURIComponent(q)}`);
    if (!res.ok) return [];
    const json = (await res.json()) as { accounts: Array<{ id: string; name: string; groupName: string }> };
    return json.accounts.map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName }));
  }, []);

  // Only ledgers a bill line may post to: income ledgers for sales, expense and fixed asset ledgers for purchases.
  const lineLedgerContext = vType === "purchase" || vType === "debit_note" ? "purchase_line" : "sales_line";
  const searchLineLedgers = React.useCallback(
    async (q: string): Promise<ComboboxOption[]> => {
      const res = await fetch(`/api/accounts?context=${lineLedgerContext}&limit=20&search=${encodeURIComponent(q)}`);
      if (!res.ok) return [];
      const json = (await res.json()) as { accounts: Array<{ id: string; name: string; groupName: string }> };
      return json.accounts.map((a) => ({ value: a.id, label: a.name, sublabel: a.groupName }));
    },
    [lineLedgerContext]
  );
  // The saved ledger is shown by its name.
  const savedLedgerId = behaviour?.defaultLedgerId ?? null;
  React.useEffect(() => {
    if (!savedLedgerId || ledgerLabel) return;
    let current = true;
    void fetch(`/api/accounts?context=${lineLedgerContext}&limit=200`)
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { accounts?: Array<{ id: string; name: string }> } | null) => {
        const found = json?.accounts?.find((a) => a.id === savedLedgerId);
        if (current && found) setLedgerLabel(found.name);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [savedLedgerId, ledgerLabel, lineLedgerContext]);

  const editCharge = (c: ChargeDefDTO) =>
    setChargeForm({
      id: c.id,
      name: c.name,
      accountId: c.accountId,
      accountName: c.accountName,
      calcType: c.calcType,
      value: String(c.defaultValue / 100),
      effect: c.effect,
      timing: c.timing,
      applyGst: c.applyGst,
      gstRate: String(c.gstRateBps / 100),
    });

  const saveCharge = async () => {
    if (!chargeForm) return;
    const value = toScaled(chargeForm.value || "0", 100);
    if (value === null) {
      setErr(chargeForm.calcType === "percentage" ? "Enter the percentage as a number." : "Enter the amount in rupees.");
      return;
    }
    if (chargeForm.calcType === "percentage" && value > 10000) {
      setErr("A percentage cannot be more than 100.");
      return;
    }
    if (!chargeForm.accountId) {
      setErr("Choose a ledger for the charge.");
      return;
    }
    const withGst = chargeForm.timing === "before_tax" && chargeForm.applyGst;
    const gstRateBps = withGst ? toScaled(chargeForm.gstRate || "0", 100) : 0;
    if (gstRateBps === null || gstRateBps > 10000) {
      setErr("Enter the GST rate as a number between 0 and 100.");
      return;
    }
    const charge = {
      name: chargeForm.name,
      accountId: chargeForm.accountId,
      calcType: chargeForm.calcType,
      defaultValue: value,
      effect: chargeForm.effect,
      timing: chargeForm.timing,
      applyGst: withGst,
      gstRateBps,
    };
    const saved = chargeForm.id
      ? await post("charge", { action: "updateCharge", id: chargeForm.id, charge })
      : await post("charge", { action: "createCharge", charge });
    if (saved) setChargeForm(null);
  };

  /* ----------------------------- Voucher settings --------------------------- */

  const loadBehaviour = (type: string, source: CustomiseSettings = data) => {
    setVType(type);
    setBehaviour(source.behaviours.find((b) => b.voucherType === type)!);
    setLedgerLabel("");
    setSeriesForm(null);
  };
  const isItemType = (ITEM_TYPES as readonly string[]).includes(vType);
  const formulaFields = data.fields.filter(
    (f) =>
      f.level === "voucher_line" &&
      f.fieldType === "number" &&
      f.isActive &&
      (!f.voucherTypes || f.voucherTypes.length === 0 || f.voucherTypes.includes(vType))
  );

  const saveBehaviour = async () => {
    const saved = await post("behaviour", {
      action: "saveBehaviour",
      voucherType: vType,
      behaviour: {
        title: behaviour.title,
        defaultNarration: behaviour.defaultNarration,
        defaultLedgerId: isItemType ? behaviour.defaultLedgerId : null,
        printAfterSave: isItemType ? behaviour.printAfterSave : false,
        requiredHeaderFields: isItemType ? behaviour.requiredHeaderFields : [],
        qtyFormula: isItemType ? behaviour.qtyFormula : null,
      },
    });
    if (saved) loadBehaviour(vType, saved);
  };

  const saveSeries = async () => {
    if (!seriesForm) return;
    const padding = Number.parseInt(seriesForm.padding, 10);
    const nextNumber = Number.parseInt(seriesForm.nextNumber, 10);
    if (!Number.isFinite(padding) || padding < 1 || padding > 8) {
      setErr("Digits must be a whole number from 1 to 8.");
      return;
    }
    if (!Number.isFinite(nextNumber) || nextNumber < 1) {
      setErr("The starting number must be 1 or more.");
      return;
    }
    const series = {
      name: seriesForm.name,
      prefix: seriesForm.prefix,
      suffix: seriesForm.suffix,
      padding,
      nextNumber,
      resetPolicy: seriesForm.restartYearly ? "fy" : "never",
    };
    const saved = seriesForm.id
      ? await post("series", { action: "updateSeries", id: seriesForm.id, series })
      : await post("series", { action: "createSeries", voucherType: vType, series });
    if (saved) setSeriesForm(null);
  };

  const tabs: Array<[TabKey, string]> = [
    ["columns", "Bill columns"],
    ["fields", "Your fields"],
    ["charges", "Charges"],
    ["vouchers", "Voucher settings"],
    ["features", "Features"],
  ];

  const currentSeries = data.series.filter((s) => s.voucherType === vType);

  return (
    <div className="space-y-4">
      <div>
        <Link
          href="/settings"
          className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Settings</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Customise</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Decide what your bills look like. Bills already saved keep the layout they were entered with.
        </p>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {tabs.map(([k, label]) => (
          <Button
            key={k}
            size="sm"
            variant={tab === k ? "default" : "outline"}
            onClick={() => {
              setTab(k);
              setMsg(null);
              setErr(null);
            }}
          >
            {label}
          </Button>
        ))}
      </div>

      {msg && (
        <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">
          {msg}
        </div>
      )}
      {err && (
        <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
          {err}
        </div>
      )}

      {/* ------------------------------ BILL COLUMNS ------------------------------ */}
      {tab === "columns" && (
        <Card>
          <CardHeader>
            <CardTitle className="text-[var(--color-foreground)] font-semibold">Columns of the line table</CardTitle>
            <p className="text-xs text-[var(--color-muted-foreground)]">
              Tick the columns you want, rename them and put them in order. Choose 3 to 15.
            </p>
          </CardHeader>
          <CardContent className="p-4 pt-2 space-y-3">
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1 w-56">
                <Label htmlFor="col-type">Voucher type</Label>
                <Select id="col-type" value={colType} onChange={(e) => loadCols(e.target.value)}>
                  {ITEM_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {typeName(t)}
                    </option>
                  ))}
                </Select>
              </div>
              <Badge variant={chosenCount >= 3 && chosenCount <= 15 ? "success" : "danger"}>
                {chosenCount} chosen
              </Badge>
            </div>

            <div className="overflow-x-auto border border-[var(--color-border)] rounded-[6px]">
              <table className="w-full text-xs border-collapse">
                <thead className="bg-[var(--color-surface-muted)] border-b border-[var(--color-border)]">
                  <tr>
                    <th className="p-2 text-left w-14">Show</th>
                    <th className="p-2 text-left">Column</th>
                    <th className="p-2 text-left">Heading on the bill</th>
                    <th className="p-2 text-right w-24">Order</th>
                  </tr>
                </thead>
                <tbody>
                  {shownCols.map((c, idx) => {
                    const meta = builtinMeta.get(c.key);
                    const locked = c.key === "item" || c.key === "qty" || c.key === "rate";
                    return (
                      <tr key={c.key} className="border-b border-[var(--color-border)] last:border-0">
                        <td className="p-2">
                          <input
                            type="checkbox"
                            aria-label={`Show ${c.label}`}
                            checked={c.visible}
                            disabled={locked}
                            onChange={(e) => {
                              setCols((p) => p.map((x) => (x.key === c.key ? { ...x, visible: e.target.checked } : x)));
                              setColsDirty(true);
                            }}
                          />
                        </td>
                        <td className="p-2">
                          {meta?.defaultLabel ?? data.fields.find((f) => `cf:${f.fieldKey}` === c.key)?.label ?? c.label}
                          {!meta && <Badge variant="neutral" className="ml-2">Your field</Badge>}
                          {locked && <span className="ml-2 text-[var(--color-subtle-foreground)]">always shown</span>}
                        </td>
                        <td className="p-1.5">
                          <Input
                            className="h-8 text-xs min-w-[120px] max-w-56"
                            aria-label={`Heading for ${c.label}`}
                            value={c.label}
                            maxLength={40}
                            onChange={(e) => {
                              setCols((p) => p.map((x) => (x.key === c.key ? { ...x, label: e.target.value } : x)));
                              setColsDirty(true);
                            }}
                          />
                        </td>
                        <td className="p-1.5 text-right whitespace-nowrap">
                          <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Move ${c.label} up`} disabled={idx === 0} onClick={() => moveCol(c.key, -1)}>
                            <ArrowUp className="h-3.5 w-3.5" />
                          </Button>
                          <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Move ${c.label} down`} disabled={idx === shownCols.length - 1} onClick={() => moveCol(c.key, 1)}>
                            <ArrowDown className="h-3.5 w-3.5" />
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" size="sm" onClick={resetCols}>
                Back to the simple 5-column bill
              </Button>
              <Button size="sm" disabled={!colsDirty || busy === "cols"} onClick={() => void saveCols()}>
                {busy === "cols" ? "Saving..." : "Save columns"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ------------------------------- YOUR FIELDS ------------------------------ */}
      {tab === "fields" && (
        <div className="space-y-4">
          {LEVELS.map((lvl) => {
            const rows = data.fields.filter((f) => f.level === lvl.key);
            return (
              <Card key={lvl.key} className="overflow-hidden">
                <CardHeader className="flex-row items-center justify-between gap-2">
                  <div>
                    <CardTitle className="text-[var(--color-foreground)] font-semibold">{lvl.label}</CardTitle>
                    <p className="text-xs text-[var(--color-muted-foreground)]">{lvl.hint}</p>
                  </div>
                  <Button size="sm" variant="outline" onClick={() => setFieldForm(emptyFieldForm(lvl.key))}>
                    <Plus className="h-3.5 w-3.5" />
                    <span>Add field</span>
                  </Button>
                </CardHeader>
                {rows.length > 0 && (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Name</TableHead>
                        <TableHead>Type</TableHead>
                        {lvl.key === "voucher_line" && <TableHead>What it does</TableHead>}
                        {lvl.key === "voucher_line" && <TableHead>Name in formula</TableHead>}
                        <TableHead>Required</TableHead>
                        <TableHead>Prints</TableHead>
                        {(lvl.key === "voucher_header" || lvl.key === "voucher_line") && <TableHead>Used on</TableHead>}
                        <TableHead>In use</TableHead>
                        <TableHead className="text-right">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((f) => (
                        <TableRow key={f.id}>
                          <TableCell className="font-medium">{f.label}</TableCell>
                          <TableCell>{FIELD_TYPES.find((t) => t.key === f.fieldType)?.label}</TableCell>
                          {lvl.key === "voucher_line" && (
                            <TableCell className="text-xs">
                              {jobLabel((data.fieldJobs ?? []).find((j) => j.fieldId === f.id)?.job)}
                              {(() => {
                                const j = (data.fieldJobs ?? []).find((x) => x.fieldId === f.id);
                                if (!j || j.applies.mode === "all") return null;
                                return <span className="block text-[var(--color-muted-foreground)]">{j.applies.mode === "groups" ? `Only for items in: ${(j.applies.groups ?? []).join(", ")}` : `Only for ${j.appliesItems.length} chosen item${j.appliesItems.length === 1 ? "" : "s"}`}</span>;
                              })()}
                            </TableCell>
                          )}
                          {lvl.key === "voucher_line" && (
                            <TableCell className="font-mono text-xs">{f.fieldType === "number" ? f.fieldKey : ""}</TableCell>
                          )}
                          <TableCell>{f.isRequired ? "Yes" : "No"}</TableCell>
                          <TableCell>{f.showInPrint ? "Yes" : "No"}</TableCell>
                          {(lvl.key === "voucher_header" || lvl.key === "voucher_line") && (
                            <TableCell className="text-xs">
                              {f.voucherTypes && f.voucherTypes.length > 0 ? f.voucherTypes.map(typeName).join(", ") : "All bills"}
                            </TableCell>
                          )}
                          <TableCell>
                            <input
                              type="checkbox"
                              aria-label={`${f.label} in use`}
                              checked={f.isActive}
                              disabled={busy === `fa-${f.id}`}
                              onChange={(e) =>
                                void post(`fa-${f.id}`, { action: "updateField", id: f.id, field: { isActive: e.target.checked } }).then(
                                  (saved) => saved && loadCols(colType, saved)
                                )
                              }
                            />
                          </TableCell>
                          <TableCell className="text-right whitespace-nowrap">
                            <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Edit ${f.label}`} onClick={() => editField(f)}>
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Delete ${f.label}`} onClick={() => setDeleteField(f)}>
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
                {rows.length === 0 && (
                  <CardContent className="p-4 pt-0 text-xs text-[var(--color-subtle-foreground)]">No fields added yet.</CardContent>
                )}
                {lvl.key === "voucher_line" && (data.fieldJobs ?? []).some((j) => j.builtin) && (
                  <CardContent className="border-t border-[var(--color-border)] p-4 text-xs text-[var(--color-muted-foreground)]">
                    Built in, with their own columns on the bill:{" "}
                    {(data.fieldJobs ?? []).filter((j) => j.builtin).map((j) => `${j.label} (${jobLabel(j.job)})`).join(", ")}. They follow the same rules as your own fields and are switched on under Features.
                  </CardContent>
                )}
              </Card>
            );
          })}
        </div>
      )}

      {/* --------------------------------- CHARGES -------------------------------- */}
      {tab === "charges" && (
        <Card className="overflow-hidden">
          <CardHeader className="flex-row items-center justify-between gap-2">
            <div>
              <CardTitle className="text-[var(--color-foreground)] font-semibold">Charges below the items</CardTitle>
              <p className="text-xs text-[var(--color-muted-foreground)]">
                Freight, packing, loading, insurance, bill discount, TCS and the like. Each one posts to its own ledger. Round-off is applied automatically.
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={() => setChargeForm(emptyChargeForm())}>
              <Plus className="h-3.5 w-3.5" />
              <span>Add charge</span>
            </Button>
          </CardHeader>
          {data.charges.length > 0 ? (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Ledger</TableHead>
                  <TableHead className="text-right">Usual value</TableHead>
                  <TableHead>Effect</TableHead>
                  <TableHead>When</TableHead>
                  <TableHead>GST</TableHead>
                  <TableHead>In use</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.charges.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="font-medium">{c.name}</TableCell>
                    <TableCell>{c.accountName}</TableCell>
                    <TableCell className="tabular-nums-money">
                      {c.calcType === "percentage" ? formatBps(c.defaultValue) : formatINR(c.defaultValue)}
                    </TableCell>
                    <TableCell>{c.effect === "add" ? "Add" : "Deduct"}</TableCell>
                    <TableCell>{c.timing === "before_tax" ? "Before tax" : "After tax"}</TableCell>
                    <TableCell>{c.applyGst ? formatBps(c.gstRateBps) : "No"}</TableCell>
                    <TableCell>
                      <input
                        type="checkbox"
                        aria-label={`${c.name} in use`}
                        checked={c.isActive}
                        disabled={busy === `ca-${c.id}`}
                        onChange={(e) =>
                          void post(`ca-${c.id}`, { action: "updateCharge", id: c.id, charge: { isActive: e.target.checked } })
                        }
                      />
                    </TableCell>
                    <TableCell className="text-right whitespace-nowrap">
                      <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Edit ${c.name}`} onClick={() => editCharge(c)}>
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Delete ${c.name}`} onClick={() => setDeleteCharge(c)}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <CardContent className="p-4 pt-0 text-xs text-[var(--color-subtle-foreground)]">No charges added yet.</CardContent>
          )}
        </Card>
      )}

      {/* ----------------------------- VOUCHER SETTINGS --------------------------- */}
      {tab === "vouchers" && (
        <div className="space-y-4">
          <Card>
            <CardContent className="p-4 space-y-4">
              <div className="space-y-1 w-56">
                <Label htmlFor="vb-type">Voucher type</Label>
                <Select id="vb-type" value={vType} onChange={(e) => loadBehaviour(e.target.value)}>
                  {ALL_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {typeName(t)}
                    </option>
                  ))}
                </Select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="vb-title">Title on screen and print</Label>
                  <Input
                    id="vb-title"
                    value={behaviour.title}
                    maxLength={40}
                    onChange={(e) => setBehaviour((b) => ({ ...b, title: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="vb-narr">Usual narration</Label>
                  <Input
                    id="vb-narr"
                    value={behaviour.defaultNarration ?? ""}
                    maxLength={300}
                    onChange={(e) => setBehaviour((b) => ({ ...b, defaultNarration: e.target.value }))}
                  />
                </div>
                {isItemType && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="vb-ledger">Usual ledger for lines without an item</Label>
                      <SearchCombobox
                        id="vb-ledger"
                        value={behaviour.defaultLedgerId ?? ""}
                        selectedLabel={ledgerLabel || (behaviour.defaultLedgerId ? "Loading…" : "")}
                        placeholder="None"
                        onSearch={searchLineLedgers}
                        onSelect={(val, opt) => {
                          setBehaviour((b) => ({ ...b, defaultLedgerId: val || null }));
                          setLedgerLabel(opt?.label ?? "");
                        }}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="vb-formula">Calculated quantity</Label>
                      <Input
                        id="vb-formula"
                        className="font-mono"
                        placeholder={formulaFields.length >= 2 ? `${formulaFields[0]!.fieldKey} * ${formulaFields[1]!.fieldKey}` : "pieces * length"}
                        value={behaviour.qtyFormula ?? ""}
                        maxLength={200}
                        onChange={(e) => setBehaviour((b) => ({ ...b, qtyFormula: e.target.value }))}
                      />
                      <p className="text-[11px] text-[var(--color-subtle-foreground)]">
                        {formulaFields.length > 0
                          ? `Quantity is worked out from your number fields on the line. You can use: ${formulaFields.map((f) => f.fieldKey).join(", ")} with + - * / and brackets. Leave empty to type the quantity.`
                          : "Add number fields under Your fields > Bill line first (for example Pieces and Length), then write the calculation here."}
                      </p>
                    </div>
                  </>
                )}
              </div>

              {isItemType && (
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
                  <span className="text-[var(--color-muted-foreground)]">Must be filled before saving:</span>
                  {HEADER_FIELD_OPTIONS.map((h) => (
                    <label key={h.key} className="inline-flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={behaviour.requiredHeaderFields.includes(h.key)}
                        onChange={(e) =>
                          setBehaviour((b) => ({
                            ...b,
                            requiredHeaderFields: e.target.checked
                              ? [...b.requiredHeaderFields, h.key]
                              : b.requiredHeaderFields.filter((k) => k !== h.key),
                          }))
                        }
                      />
                      <span>{h.label}</span>
                    </label>
                  ))}
                  <label className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={behaviour.printAfterSave}
                      onChange={(e) => setBehaviour((b) => ({ ...b, printAfterSave: e.target.checked }))}
                    />
                    <span>Open the print page after saving</span>
                  </label>
                </div>
              )}

              <div className="flex justify-end">
                <Button size="sm" disabled={busy === "behaviour"} onClick={() => void saveBehaviour()}>
                  {busy === "behaviour" ? "Saving..." : "Save voucher settings"}
                </Button>
              </div>
            </CardContent>
          </Card>

          <Card className="overflow-hidden">
            <CardHeader className="flex-row items-center justify-between gap-2">
              <div>
                <CardTitle className="text-[var(--color-foreground)] font-semibold">Numbering for {typeName(vType)}</CardTitle>
                <p className="text-xs text-[var(--color-muted-foreground)]">
                  Keep more than one series, for example Cash and Credit, or one per branch.
                </p>
              </div>
              <Button size="sm" variant="outline" onClick={() => setSeriesForm(emptySeriesForm())}>
                <Plus className="h-3.5 w-3.5" />
                <span>Add series</span>
              </Button>
            </CardHeader>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Looks like</TableHead>
                  <TableHead>Restarts</TableHead>
                  <TableHead>Default</TableHead>
                  <TableHead>In use</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {currentSeries.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="font-medium">{s.name}</TableCell>
                    <TableCell className="font-mono text-xs">
                      {s.prefix}
                      {String(s.nextNumber).padStart(s.padding, "0")}
                      {s.suffix}
                    </TableCell>
                    <TableCell>{s.resetPolicy === "fy" ? "Every financial year" : "Never"}</TableCell>
                    <TableCell>
                      <input
                        type="radio"
                        name="default-series"
                        aria-label={`Make ${s.name} the default`}
                        checked={s.isDefault}
                        disabled={!s.isActive || busy === `sd-${s.id}`}
                        onChange={() => void post(`sd-${s.id}`, { action: "updateSeries", id: s.id, series: { isDefault: true } })}
                      />
                    </TableCell>
                    <TableCell>
                      <input
                        type="checkbox"
                        aria-label={`${s.name} in use`}
                        checked={s.isActive}
                        disabled={s.isDefault || busy === `sa-${s.id}`}
                        onChange={(e) => void post(`sa-${s.id}`, { action: "updateSeries", id: s.id, series: { isActive: e.target.checked } })}
                      />
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Edit ${s.name}`}
                        onClick={() =>
                          setSeriesForm({
                            id: s.id,
                            name: s.name,
                            prefix: s.prefix,
                            suffix: s.suffix,
                            padding: String(s.padding),
                            nextNumber: String(s.nextNumber),
                            restartYearly: s.resetPolicy === "fy",
                          })
                        }
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </div>
      )}

      {/* --------------------------------- FEATURES ------------------------------- */}
      {tab === "features" && (
        <Card>
          <CardHeader>
            <CardTitle className="text-[var(--color-foreground)] font-semibold">Features for the whole business</CardTitle>
            <p className="text-xs text-[var(--color-muted-foreground)]">
              Switch off what you do not use and it disappears from entry, print and reports. Your books are not changed.
            </p>
          </CardHeader>
          <CardContent className="p-4 pt-2 divide-y divide-[var(--color-border)]">
            {FEATURE_SWITCH_META.map((f) => (
              <label key={f.key} className="flex items-start justify-between gap-4 py-2.5 cursor-pointer">
                <span>
                  <span className="block text-sm font-medium">{f.label}</span>
                  <span className="block text-xs text-[var(--color-muted-foreground)]">{f.description}</span>
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  className="mt-1 h-4 w-4"
                  aria-label={f.label}
                  checked={data.features[f.key]}
                  disabled={busy === `feat-${f.key}`}
                  onChange={(e) =>
                    void post(`feat-${f.key}`, { action: "saveFeatures", features: { [f.key]: e.target.checked } }).then(
                      (saved) => saved && loadCols(colType, saved)
                    )
                  }
                />
              </label>
            ))}
          </CardContent>
        </Card>
      )}

      {/* ------------------------------ FIELD DIALOG ------------------------------ */}
      {fieldForm && (
        <Modal title={fieldForm.id ? "Edit field" : `New ${LEVELS.find((l) => l.key === fieldForm.level)?.label} field`} onClose={() => setFieldForm(null)}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="ff-label">Name</Label>
              <Input id="ff-label" autoFocus value={fieldForm.label} maxLength={60} onChange={(e) => setFieldForm({ ...fieldForm, label: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ff-type">Type</Label>
              <Select
                id="ff-type"
                value={fieldForm.fieldType}
                disabled={Boolean(fieldForm.id)}
                onChange={(e) => setFieldForm({ ...fieldForm, fieldType: e.target.value as FieldForm["fieldType"] })}
              >
                {FIELD_TYPES.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.label}
                  </option>
                ))}
              </Select>
            </div>
            {fieldForm.fieldType === "select" && (
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="ff-options">Choices, separated by commas</Label>
                <Input id="ff-options" placeholder="Red, Blue, Green" value={fieldForm.options} onChange={(e) => setFieldForm({ ...fieldForm, options: e.target.value })} />
              </div>
            )}
            {fieldForm.fieldType === "number" && (
              <>
                <div className="space-y-1">
                  <Label htmlFor="ff-min">Smallest allowed (optional)</Label>
                  <Input id="ff-min" inputMode="decimal" value={fieldForm.min} onChange={(e) => setFieldForm({ ...fieldForm, min: e.target.value })} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="ff-max">Largest allowed (optional)</Label>
                  <Input id="ff-max" inputMode="decimal" value={fieldForm.max} onChange={(e) => setFieldForm({ ...fieldForm, max: e.target.value })} />
                </div>
              </>
            )}
            {fieldForm.fieldType === "text" && (
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="ff-pattern">Must match this pattern (optional, for advanced use)</Label>
                <Input id="ff-pattern" className="font-mono" placeholder="^[A-Z]{2}[0-9]{2}[A-Z]{1,2}[0-9]{4}$" value={fieldForm.pattern} onChange={(e) => setFieldForm({ ...fieldForm, pattern: e.target.value })} />
              </div>
            )}
            {fieldForm.fieldType !== "boolean" && (
              <div className="space-y-1 sm:col-span-2">
                <Label htmlFor="ff-default">Filled in automatically with (optional)</Label>
                <Input id="ff-default" value={fieldForm.defaultValue} maxLength={200} onChange={(e) => setFieldForm({ ...fieldForm, defaultValue: e.target.value })} />
              </div>
            )}
          </div>
          {fieldForm.level === "voucher_line" && (
            <div className="space-y-2 rounded-[6px] border border-[var(--color-border)] p-3">
              <div className="space-y-1">
                <Label htmlFor="ff-job">What does this field do?</Label>
                <Select
                  id="ff-job"
                  value={fieldForm.job}
                  disabled={fieldForm.jobLocked}
                  onChange={(e) => {
                    const job = e.target.value as FieldJobKey;
                    const type = fieldTypeForJob(job);
                    setFieldForm({ ...fieldForm, job, ...(type && !fieldForm.id ? { fieldType: type } : {}) });
                  }}
                >
                  {FIELD_JOBS.filter((j) => {
                    // A saved field keeps its kind of box, so only the jobs that fit it are offered.
                    const need = fieldTypeForJob(j.job);
                    return !fieldForm.id || !need || need === fieldForm.fieldType || j.job === fieldForm.job;
                  }).map((j) => (
                    <option key={j.job} value={j.job}>
                      {j.label}
                    </option>
                  ))}
                </Select>
                <p className="text-xs text-[var(--color-muted-foreground)]">
                  {FIELD_JOBS.find((j) => j.job === fieldForm.job)?.meaning} For example: {FIELD_JOBS.find((j) => j.job === fieldForm.job)?.example}.
                </p>
                {fieldForm.jobLocked && (
                  <p className="text-xs text-[var(--color-warning)]">
                    This field has been used on posted bills, so what it does cannot be changed: the stock kept under it would no longer mean anything. Make a new field instead.
                  </p>
                )}
              </div>
              {(fieldForm.job === "kind" || fieldForm.job === "place") && fieldForm.fieldType !== "select" && (
                <div className="space-y-1">
                  <Label htmlFor="ff-job-values">{fieldForm.job === "kind" ? "Values, separated by commas" : "Places, separated by commas"}</Label>
                  <Input id="ff-job-values" placeholder={fieldForm.job === "kind" ? "S, M, L, XL" : "Shop, Godown"} value={fieldForm.options} onChange={(e) => setFieldForm({ ...fieldForm, options: e.target.value })} />
                </div>
              )}
              {fieldForm.job === "piece" && (
                <label className="flex items-center gap-1.5 text-xs">
                  <input type="checkbox" checked={fieldForm.uniqueAcrossItems} onChange={(e) => setFieldForm({ ...fieldForm, uniqueAcrossItems: e.target.checked })} />
                  <span>The same number can never be on two different items</span>
                </label>
              )}
              {fieldForm.job === "lot" && (
                <label className="flex items-center gap-1.5 text-xs">
                  <input type="checkbox" checked={fieldForm.hasExpiry} onChange={(e) => setFieldForm({ ...fieldForm, hasExpiry: e.target.checked })} />
                  <span>Lots have an expiry date (an expired lot is not sold without a yes)</span>
                </label>
              )}
              {fieldForm.job === "measure" && (
                <div className="space-y-1">
                  <Label htmlFor="ff-formula">Worked out by (optional)</Label>
                  <Input id="ff-formula" className="font-mono" placeholder="qty * 2.5" value={fieldForm.formula} onChange={(e) => setFieldForm({ ...fieldForm, formula: e.target.value })} />
                  <p className="text-xs text-[var(--color-muted-foreground)]">Leave empty to type it on each line. Use qty for the quantity and the formula names of your number fields.</p>
                </div>
              )}
              {fieldForm.job !== "info" && fieldForm.job !== "qty" && (
                <div className="space-y-1">
                  <Label htmlFor="ff-applies">Which items use this field?</Label>
                  <Select id="ff-applies" value={fieldForm.appliesMode} onChange={(e) => setFieldForm({ ...fieldForm, appliesMode: e.target.value as FieldForm["appliesMode"] })}>
                    <option value="all">All items</option>
                    <option value="groups">Items in chosen groups</option>
                    <option value="items">Chosen items</option>
                  </Select>
                  {fieldForm.appliesMode === "groups" && (
                    <>
                      <Input aria-label="Item groups, separated by commas" placeholder="Mobiles, Tablets" list="ff-groups" value={fieldForm.appliesGroups} onChange={(e) => setFieldForm({ ...fieldForm, appliesGroups: e.target.value })} />
                      <datalist id="ff-groups">{(data.itemGroups ?? []).map((g) => <option key={g} value={g} />)}</datalist>
                      <p className="text-xs text-[var(--color-muted-foreground)]">
                        An item&apos;s group is set on the item. {(data.itemGroups ?? []).length > 0 ? `Groups in use: ${(data.itemGroups ?? []).join(", ")}.` : "No item has a group yet."}
                      </p>
                    </>
                  )}
                  {fieldForm.appliesMode === "items" && (
                    <>
                      <SearchCombobox
                        value=""
                        selectedLabel=""
                        placeholder="Type to search items, then pick one to add"
                        inputClassName="h-8 text-xs"
                        onSearch={searchItems}
                        onSelect={(id, opt) => {
                          if (!id || fieldForm.appliesItems.some((i) => i.id === id)) return;
                          setFieldForm({ ...fieldForm, appliesItems: [...fieldForm.appliesItems, { id, name: opt?.label ?? id }] });
                        }}
                      />
                      <div className="flex flex-wrap gap-1.5">
                        {fieldForm.appliesItems.map((i) => (
                          <button key={i.id} type="button" className="rounded-full border border-[var(--color-border)] px-2 py-0.5 text-xs hover:border-[var(--color-danger)]" aria-label={`Remove ${i.name}`} onClick={() => setFieldForm({ ...fieldForm, appliesItems: fieldForm.appliesItems.filter((x) => x.id !== i.id) })}>
                            {i.name} ×
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          <div className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
            <label className="inline-flex items-center gap-1.5">
              <input type="checkbox" checked={fieldForm.isRequired} onChange={(e) => setFieldForm({ ...fieldForm, isRequired: e.target.checked })} />
              <span>Must be filled</span>
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input type="checkbox" checked={fieldForm.showInPrint} onChange={(e) => setFieldForm({ ...fieldForm, showInPrint: e.target.checked })} />
              <span>Show on the printed bill</span>
            </label>
          </div>
          {(fieldForm.level === "voucher_header" || fieldForm.level === "voucher_line") && (
            <div className="space-y-1.5 text-xs">
              <div className="text-[var(--color-muted-foreground)]">Use on (leave all unticked for every bill type):</div>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                {ITEM_TYPES.map((t) => (
                  <label key={t} className="inline-flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={fieldForm.voucherTypes.includes(t)}
                      onChange={(e) =>
                        setFieldForm({
                          ...fieldForm,
                          voucherTypes: e.target.checked
                            ? [...fieldForm.voucherTypes, t]
                            : fieldForm.voucherTypes.filter((x) => x !== t),
                        })
                      }
                    />
                    <span>{typeName(t)}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2 border-t border-[var(--color-border)]">
            <Button variant="outline" size="sm" onClick={() => setFieldForm(null)}>
              Cancel
            </Button>
            <Button size="sm" disabled={busy === "field"} onClick={() => void saveField()}>
              {busy === "field" ? "Saving..." : "Save field"}
            </Button>
          </div>
        </Modal>
      )}

      {/* ------------------------------ CHARGE DIALOG ----------------------------- */}
      {chargeForm && (
        <Modal title={chargeForm.id ? "Edit charge" : "New charge"} onClose={() => setChargeForm(null)}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <Label htmlFor="cf-name">Name</Label>
              <Input id="cf-name" autoFocus placeholder="Freight" value={chargeForm.name} maxLength={60} onChange={(e) => setChargeForm({ ...chargeForm, name: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cf-ledger">Ledger</Label>
              <SearchCombobox
                id="cf-ledger"
                value={chargeForm.accountId}
                selectedLabel={chargeForm.accountName}
                placeholder="Type to search ledgers"
                onSearch={searchChargeLedgers}
                onSelect={(val, opt) => setChargeForm({ ...chargeForm, accountId: val, accountName: opt?.label ?? "" })}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cf-calc">Worked out as</Label>
              <Select id="cf-calc" value={chargeForm.calcType} onChange={(e) => setChargeForm({ ...chargeForm, calcType: e.target.value as ChargeForm["calcType"] })}>
                <option value="fixed">A fixed amount</option>
                <option value="percentage">A percentage of the bill</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="cf-value">{chargeForm.calcType === "percentage" ? "Usual percentage" : "Usual amount (₹)"}</Label>
              <Input id="cf-value" inputMode="decimal" className="tabular-nums-money" placeholder="0" value={chargeForm.value} onChange={(e) => setChargeForm({ ...chargeForm, value: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="cf-effect">Effect on the bill</Label>
              <Select id="cf-effect" value={chargeForm.effect} onChange={(e) => setChargeForm({ ...chargeForm, effect: e.target.value as ChargeForm["effect"] })}>
                <option value="add">Add to the bill</option>
                <option value="deduct">Deduct from the bill</option>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="cf-timing">Applied</Label>
              <Select id="cf-timing" value={chargeForm.timing} onChange={(e) => setChargeForm({ ...chargeForm, timing: e.target.value as ChargeForm["timing"] })}>
                <option value="before_tax">Before tax</option>
                <option value="after_tax">After tax</option>
              </Select>
            </div>
            {chargeForm.timing === "before_tax" && (
              <>
                <label className="inline-flex items-center gap-1.5 text-xs">
                  <input type="checkbox" checked={chargeForm.applyGst} onChange={(e) => setChargeForm({ ...chargeForm, applyGst: e.target.checked })} />
                  <span>GST applies to this charge</span>
                </label>
                {chargeForm.applyGst && (
                  <div className="space-y-1">
                    <Label htmlFor="cf-gst">GST %</Label>
                    <Input id="cf-gst" inputMode="decimal" className="tabular-nums-money" value={chargeForm.gstRate} onChange={(e) => setChargeForm({ ...chargeForm, gstRate: e.target.value })} />
                  </div>
                )}
              </>
            )}
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-[var(--color-border)]">
            <Button variant="outline" size="sm" onClick={() => setChargeForm(null)}>
              Cancel
            </Button>
            <Button size="sm" disabled={busy === "charge"} onClick={() => void saveCharge()}>
              {busy === "charge" ? "Saving..." : "Save charge"}
            </Button>
          </div>
        </Modal>
      )}

      {/* ------------------------------ SERIES DIALOG ----------------------------- */}
      {seriesForm && (
        <Modal title={seriesForm.id ? "Edit series" : `New series for ${typeName(vType)}`} onClose={() => setSeriesForm(null)}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="sf-name">Name</Label>
              <Input id="sf-name" autoFocus placeholder="Cash" value={seriesForm.name} maxLength={40} onChange={(e) => setSeriesForm({ ...seriesForm, name: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sf-prefix">Prefix</Label>
              <Input id="sf-prefix" className="font-mono" placeholder="INV/C/" value={seriesForm.prefix} maxLength={16} onChange={(e) => setSeriesForm({ ...seriesForm, prefix: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sf-suffix">Suffix</Label>
              <Input id="sf-suffix" className="font-mono" value={seriesForm.suffix} maxLength={16} onChange={(e) => setSeriesForm({ ...seriesForm, suffix: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sf-start">Starts from</Label>
              <Input id="sf-start" inputMode="numeric" value={seriesForm.nextNumber} onChange={(e) => setSeriesForm({ ...seriesForm, nextNumber: e.target.value })} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sf-digits">Digits</Label>
              <Input id="sf-digits" inputMode="numeric" value={seriesForm.padding} onChange={(e) => setSeriesForm({ ...seriesForm, padding: e.target.value })} />
            </div>
          </div>
          <label className="inline-flex items-center gap-1.5 text-xs">
            <input type="checkbox" checked={seriesForm.restartYearly} onChange={(e) => setSeriesForm({ ...seriesForm, restartYearly: e.target.checked })} />
            <span>Restart numbering every financial year</span>
          </label>
          <p className="text-xs text-[var(--color-muted-foreground)]">
            Next number will look like{" "}
            <span className="font-mono text-[var(--color-foreground)]">
              {seriesForm.prefix}
              {String(Number.parseInt(seriesForm.nextNumber, 10) || 1).padStart(Math.min(8, Math.max(1, Number.parseInt(seriesForm.padding, 10) || 4)), "0")}
              {seriesForm.suffix}
            </span>
          </p>
          <div className="flex justify-end gap-2 pt-2 border-t border-[var(--color-border)]">
            <Button variant="outline" size="sm" onClick={() => setSeriesForm(null)}>
              Cancel
            </Button>
            <Button size="sm" disabled={busy === "series"} onClick={() => void saveSeries()}>
              {busy === "series" ? "Saving..." : "Save series"}
            </Button>
          </div>
        </Modal>
      )}

      <ConfirmDialog
        open={Boolean(deleteField)}
        title="Delete this field?"
        description={`"${deleteField?.label ?? ""}" will be removed from entry screens. Bills already saved keep the values that were typed.`}
        confirmLabel="Delete field"
        variant="danger"
        busy={busy === "delField"}
        onConfirm={() => {
          if (!deleteField) return;
          void post("delField", { action: "deleteField", id: deleteField.id }, "Field deleted.").then((saved) => {
            setDeleteField(null);
            if (saved) loadCols(colType, saved);
          });
        }}
        onCancel={() => setDeleteField(null)}
      />
      <ConfirmDialog
        open={Boolean(deleteCharge)}
        title="Delete this charge?"
        description={`"${deleteCharge?.name ?? ""}" will no longer be offered on new bills. Bills already saved are not changed.`}
        confirmLabel="Delete charge"
        variant="danger"
        busy={busy === "delCharge"}
        onConfirm={() => {
          if (!deleteCharge) return;
          void post("delCharge", { action: "deleteCharge", id: deleteCharge.id }, "Charge deleted.").then(() => setDeleteCharge(null));
        }}
        onCancel={() => setDeleteCharge(null)}
      />
    </div>
  );
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-4">
        <h2 className="text-base font-semibold">{title}</h2>
        {children}
      </div>
    </div>
  );
}

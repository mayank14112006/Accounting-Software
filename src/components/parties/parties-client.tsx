"use client";

import * as React from "react";
import Link from "next/link";
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import {
  ArrowUpDown,
  BookOpen,
  CheckCircle2,
  Pencil,
  Plus,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { en } from "@/lib/i18n/en";
import { INDIAN_STATES } from "@/lib/constants/gst";
import { formatINR, paiseToInputString, parseRupeesToPaise } from "@/lib/accounting/money";
import { validateGstin } from "@/lib/accounting/gst";
import type { PartyWithBalance } from "@/lib/services/parties";
import {
  CustomFieldInput,
  customValuesForSave,
  initialCustomValues,
  type CustomFieldDef,
} from "@/components/ui/custom-field-input";

interface PartiesClientProps {
  initialParties: PartyWithBalance[];
  initialTotalCount?: number;
  initialTotalPages?: number;
  defaultTypeFilter?: "all" | "customer" | "supplier";
  /** The business's own fields for parties, from Settings > Customise. */
  customFields?: CustomFieldDef[];
  /** False while "GST" is switched off: the GSTIN column and box are hidden. */
  gstOn?: boolean;
}

interface PartyFormState {
  type: "customer" | "supplier" | "both";
  name: string;
  tradeName: string;
  gstin: string;
  pan: string;
  gstRegistrationType: "regular" | "composition" | "unregistered" | "consumer";
  stateCode: string;
  phone: string;
  email: string;
  billingAddress: string;
  shippingAddress: string;
  city: string;
  pincode: string;
  creditLimit: string;
  creditDays: string;
  openingBalance: string;
  openingBalanceSide: "dr" | "cr";
  notes: string;
}

const EMPTY_FORM: PartyFormState = {
  type: "customer",
  name: "",
  tradeName: "",
  gstin: "",
  pan: "",
  gstRegistrationType: "unregistered",
  stateCode: "07",
  phone: "",
  email: "",
  billingAddress: "",
  shippingAddress: "",
  city: "",
  pincode: "",
  creditLimit: "0",
  creditDays: "30",
  openingBalance: "0",
  openingBalanceSide: "dr",
  notes: "",
};

const STATE_NAME_BY_CODE = new Map(INDIAN_STATES.map((s) => [s.code, s.name]));

export function PartiesClient({
  initialParties,
  initialTotalCount,
  initialTotalPages,
  defaultTypeFilter = "all",
  customFields = [],
  gstOn = true,
}: PartiesClientProps) {
  const [customValues, setCustomValues] = React.useState<Record<string, string>>({});
  const PAGE_SIZE = 50;
  const [parties, setParties] = React.useState<PartyWithBalance[]>(initialParties);
  const [totalCount, setTotalCount] = React.useState(initialTotalCount ?? initialParties.length);
  const [totalPages, setTotalPages] = React.useState(
    initialTotalPages ?? Math.max(1, Math.ceil(initialParties.length / PAGE_SIZE))
  );
  const [page, setPage] = React.useState(1);
  const [sort, setSort] = React.useState<"name_asc" | "name_desc" | "balance_desc" | "balance_asc">("name_asc");
  const [loading, setLoading] = React.useState(false);
  const didMount = React.useRef(false);
  const reqRef = React.useRef(0);
  const [typeFilter, setTypeFilter] = React.useState<"all" | "customer" | "supplier">(
    defaultTypeFilter
  );
  const [search, setSearch] = React.useState("");
  const [sorting, setSorting] = React.useState<SortingState>([]);
  const [modalOpen, setModalOpen] = React.useState(false);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [form, setForm] = React.useState<PartyFormState>(EMPTY_FORM);
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [dupPartyMessage, setDupPartyMessage] = React.useState<string | null>(null);

  const gstinCheck = React.useMemo(() => {
    if (!form.gstin.trim()) return null;
    return validateGstin(form.gstin);
  }, [form.gstin]);

  const duplicateNameMatch = React.useMemo(() => {
    const clean = form.name.trim().toLowerCase().replace(/\s+/g, " ");
    if (!clean) return null;
    return (
      parties.find(
        (p) =>
          p.id !== editingId &&
          p.name.trim().toLowerCase().replace(/\s+/g, " ") === clean
      ) ?? null
    );
  }, [form.name, parties, editingId]);

  const fetchPartiesPage = React.useCallback(
    async (
      nextPage: number,
      nextType: "all" | "customer" | "supplier",
      nextSearch: string,
      nextSort: string
    ) => {
      const id = ++reqRef.current;
      setLoading(true);
      try {
        const params = new URLSearchParams();
        params.set("page", String(nextPage));
        params.set("pageSize", String(PAGE_SIZE));
        params.set("sort", nextSort);
        if (nextType !== "all") params.set("type", nextType);
        if (nextSearch.trim()) params.set("search", nextSearch.trim());
        const res = await fetch(`/api/parties?${params.toString()}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (reqRef.current === id) {
          setParties(data.parties);
          setTotalCount(data.totalCount ?? data.parties.length);
          setTotalPages(data.totalPages ?? 1);
          setPage(data.page ?? nextPage);
        }
      } finally {
        if (reqRef.current === id) setLoading(false);
      }
    },
    []
  );

  React.useEffect(() => {
    if (!didMount.current) {
      didMount.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      void fetchPartiesPage(1, typeFilter, search, sort);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [typeFilter, search, sort, fetchPartiesPage]);

  const filtered = parties;

  const openCreate = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setCustomValues(initialCustomValues(customFields));
    setError(null);
    setModalOpen(true);
  };

  const openEdit = (p: PartyWithBalance) => {
    setEditingId(p.id);
    setCustomValues(initialCustomValues([], p.customValues));
    setForm({
      type: p.type,
      name: p.name,
      tradeName: p.tradeName ?? "",
      gstin: p.gstin ?? "",
      pan: p.pan ?? "",
      gstRegistrationType: p.gstRegistrationType,
      stateCode: p.stateCode,
      phone: p.phone ?? "",
      email: p.email ?? "",
      billingAddress: p.billingAddress ?? "",
      shippingAddress: p.shippingAddress ?? "",
      city: p.city ?? "",
      pincode: p.pincode ?? "",
      creditLimit: paiseToInputString(p.creditLimitPaise),
      creditDays: String(p.creditDays),
      openingBalance: paiseToInputString(p.openingBalancePaise),
      openingBalanceSide: p.openingBalanceSide,
      notes: p.notes ?? "",
    });
    setError(null);
    setModalOpen(true);
  };

  const refreshParties = async () => {
    await fetchPartiesPage(page, typeFilter, search, sort);
  };

  const submitParty = async (allowDuplicateName: boolean) => {
    setError(null);
    setDupPartyMessage(null);
    setSaving(true);
    try {
      const payload = {
        type: form.type,
        name: form.name,
        tradeName: form.tradeName || null,
        gstin: form.gstin || null,
        pan: form.pan || null,
        gstRegistrationType: form.gstRegistrationType,
        stateCode: form.stateCode,
        phone: form.phone || null,
        email: form.email || null,
        billingAddress: form.billingAddress || null,
        shippingAddress: form.shippingAddress || null,
        city: form.city || null,
        pincode: form.pincode || null,
        creditLimitPaise: parseRupeesToPaise(form.creditLimit || "0"),
        creditDays: Number.parseInt(form.creditDays || "0", 10) || 0,
        openingBalancePaise: parseRupeesToPaise(form.openingBalance || "0"),
        openingBalanceSide: form.openingBalanceSide,
        notes: form.notes || null,
        isActive: true,
        ...(customFields.length > 0
          ? {
              customValues: customValuesForSave(
                customFields,
                Object.fromEntries(customFields.map((d) => [d.fieldKey, customValues[d.fieldKey] ?? ""]))
              ),
            }
          : {}),
        allowDuplicateName,
      };

      const url = editingId ? `/api/parties/${editingId}` : "/api/parties";
      const method = editingId ? "PATCH" : "POST";
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 && !editingId && !allowDuplicateName && /already exists/i.test(data.error ?? "")) {
          setDupPartyMessage(data.error);
          return;
        }
        setError(data.error ?? "Failed to save party");
        return;
      }
      await refreshParties();
      setModalOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save party");
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await submitParty(false);
  };

  const columns = React.useMemo<ColumnDef<PartyWithBalance>[]>(
    () => [
      {
        accessorKey: "name",
        header: () => (
          <button
            type="button"
            className="inline-flex items-center gap-1 cursor-pointer hover:text-[var(--color-foreground)]"
            onClick={() => setSort((s) => (s === "name_asc" ? "name_desc" : "name_asc"))}
          >
            <span>{en.parties.columns.name}</span>
            <ArrowUpDown className="h-3 w-3" />
          </button>
        ),
        cell: ({ row }) => (
          <div>
            <Link
              href={`/parties/${row.original.id}`}
              className="font-medium text-[var(--color-foreground)] hover:text-[var(--color-primary)]"
            >
              {row.original.name}
            </Link>
            {row.original.city && (
              <div className="text-xs text-[var(--color-subtle-foreground)]">
                {row.original.city}
              </div>
            )}
          </div>
        ),
      },
      {
        accessorKey: "type",
        header: en.parties.columns.type,
        cell: ({ row }) => (
          <Badge variant={row.original.type === "customer" ? "primary" : "neutral"}>
            {en.parties.types[row.original.type]}
          </Badge>
        ),
      },
      {
        accessorKey: "gstin",
        header: en.parties.columns.gstin,
        cell: ({ row }) => (
          <span className="font-mono text-xs text-[var(--color-muted-foreground)]">
            {row.original.gstin ?? "—"}
          </span>
        ),
      },
      {
        accessorKey: "stateCode",
        header: en.parties.columns.state,
        cell: ({ row }) => (
          <span className="text-xs text-[var(--color-muted-foreground)]">
            {STATE_NAME_BY_CODE.get(row.original.stateCode) ?? row.original.stateCode}
          </span>
        ),
      },
      {
        accessorKey: "phone",
        header: en.parties.columns.phone,
        cell: ({ row }) => (
          <span className="text-xs text-[var(--color-muted-foreground)]">
            {row.original.phone ?? "—"}
          </span>
        ),
      },
      {
        id: "balance",
        accessorFn: (row) => (row.balanceSide === "dr" ? row.balancePaise : -row.balancePaise),
        header: () => (
          <button
            type="button"
            className="w-full inline-flex items-center justify-end gap-1 cursor-pointer hover:text-[var(--color-foreground)]"
            onClick={() => setSort((s) => (s === "balance_desc" ? "balance_asc" : "balance_desc"))}
          >
            <span>{en.parties.columns.balance}</span>
            <ArrowUpDown className="h-3 w-3" />
          </button>
        ),
        cell: ({ row }) => (
          <div className="tabular-nums-money font-medium">
            {formatINR(row.original.balancePaise, { side: row.original.balanceSide })}
          </div>
        ),
      },
      {
        id: "actions",
        header: () => <div className="text-right">{en.common.actions}</div>,
        cell: ({ row }) => (
          <div className="flex items-center justify-end gap-1">
            <Link href={`/parties/${row.original.id}`}>
              <Button variant="ghost" size="sm">
                <BookOpen className="h-3.5 w-3.5" />
                <span>{en.parties.viewLedger}</span>
              </Button>
            </Link>
            <Button variant="ghost" size="icon" onClick={() => openEdit(row.original)} aria-label={en.common.edit}>
              <Pencil className="h-3.5 w-3.5" />
            </Button>
          </div>
        ),
      },
    ],
    []
  );

  // A switched-off feature takes its column with it.
  const shownColumns = React.useMemo(
    () => (gstOn ? columns : columns.filter((c) => (c as { accessorKey?: string }).accessorKey !== "gstin")),
    [columns, gstOn]
  );
  const table = useReactTable({
    data: filtered,
    columns: shownColumns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{en.parties.title}</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">{en.parties.subtitle}</p>
        </div>
        <Button onClick={openCreate}>
          <Plus className="h-4 w-4" />
          <span>{en.parties.addParty}</span>
        </Button>
      </div>

      {/* Filters */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-1">
          {(["all", "customer", "supplier"] as const).map((t) => (
            <Button
              key={t}
              size="sm"
              variant={typeFilter === t ? "default" : "outline"}
              onClick={() => setTypeFilter(t)}
            >
              {t === "all"
                ? en.common.all
                : t === "customer"
                  ? en.parties.filterCustomer
                  : en.parties.filterSupplier}
            </Button>
          ))}
        </div>

        <div className="relative w-full sm:w-72">
          <Search className="h-3.5 w-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--color-subtle-foreground)]" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={en.parties.searchPlaceholder}
            className="pl-8"
          />
        </div>
      </div>

      {/* Table or Empty State */}
      {filtered.length === 0 && !loading ? (
        <Card className="p-10 text-center space-y-3">
          <h2 className="text-sm font-semibold">{en.parties.emptyTitle}</h2>
          <p className="text-sm text-[var(--color-muted-foreground)] max-w-md mx-auto">
            {en.parties.emptyDescription}
          </p>
          <div>
            <Button onClick={openCreate}>
              <Plus className="h-4 w-4" />
              <span>{en.parties.addParty}</span>
            </Button>
          </div>
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <Table>
            <TableHeader>
              {table.getHeaderGroups().map((hg) => (
                <TableRow key={hg.id}>
                  {hg.headers.map((header) => (
                    <TableHead key={header.id}>
                      {header.isPlaceholder
                        ? null
                        : flexRender(header.column.columnDef.header, header.getContext())}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {table.getRowModel().rows.map((row) => (
                <TableRow key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <TableCell key={cell.id}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <PaginationBar
            page={page}
            pageSize={PAGE_SIZE}
            totalCount={totalCount}
            totalPages={totalPages}
            onPageChange={(nextPage) => {
              void fetchPartiesPage(nextPage, typeFilter, search, sort);
            }}
          />
        </Card>
      )}

      {/* Add / Edit Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
          onClick={() => setModalOpen(false)}
        >
          <div
            className="w-full max-w-2xl rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5 my-8"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-3 border-b border-[var(--color-border)]">
              <h2 className="text-base font-semibold">
                {editingId ? en.parties.editParty : en.parties.addParty}
              </h2>
              <Button variant="ghost" size="icon" onClick={() => setModalOpen(false)} aria-label={en.common.close}>
                <X className="h-4 w-4" />
              </Button>
            </div>

            <form onSubmit={handleSubmit} className="mt-4 space-y-4">
              {error && (
                <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
                  {error}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="party-type">{en.parties.fields.type}</Label>
                  <Select
                    id="party-type"
                    value={form.type}
                    onChange={(e) => {
                      const nextType = e.target.value as PartyFormState["type"];
                      setForm((prev) => ({
                        ...prev,
                        type: nextType,
                        openingBalanceSide: editingId
                          ? prev.openingBalanceSide
                          : nextType === "supplier"
                            ? "cr"
                            : "dr",
                      }));
                    }}
                  >
                    <option value="customer">{en.parties.types.customer}</option>
                    <option value="supplier">{en.parties.types.supplier}</option>
                    <option value="both">{en.parties.types.both}</option>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="party-name">{en.parties.fields.name}</Label>
                  <Input
                    id="party-name"
                    required
                    value={form.name}
                    onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                  />
                  {duplicateNameMatch && (
                    <div className="text-[11px] text-[var(--color-warning)] mt-1">
                      A party named &ldquo;{duplicateNameMatch.name}&rdquo; already exists. Check before creating a duplicate.
                    </div>
                  )}
                </div>

                <div className={gstOn ? "space-y-1" : "hidden"}>
                  <Label htmlFor="party-gstin">{en.parties.fields.gstin}</Label>
                  <Input
                    id="party-gstin"
                    maxLength={15}
                    value={form.gstin}
                    onChange={(e) => {
                      const v = e.target.value.toUpperCase();
                      const res = v.length === 15 ? validateGstin(v) : null;
                      setForm((p) => ({
                        ...p,
                        gstin: v,
                        stateCode: res?.valid && res.stateCode ? res.stateCode : p.stateCode,
                        pan: res?.valid && res.pan ? res.pan : p.pan,
                        gstRegistrationType: res?.valid ? "regular" : p.gstRegistrationType,
                      }));
                    }}
                  />
                  {gstinCheck && (
                    <div
                      className={`text-[11px] flex items-center gap-1 ${
                        gstinCheck.valid
                          ? "text-[var(--color-success)]"
                          : "text-[var(--color-danger)]"
                      }`}
                    >
                      {gstinCheck.valid && <CheckCircle2 className="h-3 w-3" />}
                      <span>{gstinCheck.valid ? en.parties.gstinValid : gstinCheck.error}</span>
                    </div>
                  )}
                </div>

                <div className="space-y-1">
                  <Label htmlFor="party-gst-type">{en.parties.fields.gstRegType}</Label>
                  <Select
                    id="party-gst-type"
                    value={form.gstRegistrationType}
                    onChange={(e) =>
                      setForm((p) => ({
                        ...p,
                        gstRegistrationType: e.target.value as PartyFormState["gstRegistrationType"],
                      }))
                    }
                  >
                    <option value="regular">{en.parties.gstTypes.regular}</option>
                    <option value="composition">{en.parties.gstTypes.composition}</option>
                    <option value="unregistered">{en.parties.gstTypes.unregistered}</option>
                    <option value="consumer">{en.parties.gstTypes.consumer}</option>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="party-state">{en.parties.fields.state}</Label>
                  <Select
                    id="party-state"
                    value={form.stateCode}
                    onChange={(e) => setForm((p) => ({ ...p, stateCode: e.target.value }))}
                  >
                    {INDIAN_STATES.map((s) => (
                      <option key={s.code} value={s.code}>
                        {s.code} - {s.name}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="party-phone">{en.parties.fields.phone}</Label>
                  <Input
                    id="party-phone"
                    value={form.phone}
                    onChange={(e) => setForm((p) => ({ ...p, phone: e.target.value }))}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="party-city">{en.parties.fields.city}</Label>
                  <Input
                    id="party-city"
                    value={form.city}
                    onChange={(e) => setForm((p) => ({ ...p, city: e.target.value }))}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="party-pincode">{en.parties.fields.pincode}</Label>
                  <Input
                    id="party-pincode"
                    maxLength={6}
                    value={form.pincode}
                    onChange={(e) => setForm((p) => ({ ...p, pincode: e.target.value }))}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="party-opening">{en.parties.fields.openingBalance}</Label>
                  <div className="flex gap-2">
                    <Input
                      id="party-opening"
                      className="tabular-nums-money"
                      value={form.openingBalance}
                      onChange={(e) => setForm((p) => ({ ...p, openingBalance: e.target.value }))}
                    />
                    <Select
                      className="w-24"
                      value={form.openingBalanceSide}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, openingBalanceSide: e.target.value as "dr" | "cr" }))
                      }
                    >
                      <option value="dr">{en.common.dr}</option>
                      <option value="cr">{en.common.cr}</option>
                    </Select>
                  </div>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="party-credit-limit">{en.parties.fields.creditLimit}</Label>
                  <div className="flex gap-2">
                    <Input
                      id="party-credit-limit"
                      className="tabular-nums-money"
                      value={form.creditLimit}
                      onChange={(e) => setForm((p) => ({ ...p, creditLimit: e.target.value }))}
                    />
                    <Input
                      className="w-24 tabular-nums-money"
                      type="number"
                      min={0}
                      placeholder={en.parties.daysSuffix}
                      value={form.creditDays}
                      onChange={(e) => setForm((p) => ({ ...p, creditDays: e.target.value }))}
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-1">
                <Label htmlFor="party-address">{en.parties.fields.billingAddress}</Label>
                <Textarea
                  id="party-address"
                  rows={2}
                  value={form.billingAddress}
                  onChange={(e) => setForm((p) => ({ ...p, billingAddress: e.target.value }))}
                />
              </div>

              {customFields.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {customFields.map((d) => (
                    <div key={d.fieldKey} className="space-y-1">
                      <Label htmlFor={`party-cf-${d.fieldKey}`}>
                        {d.label}
                        {d.isRequired ? " *" : ""}
                      </Label>
                      <CustomFieldInput
                        id={`party-cf-${d.fieldKey}`}
                        def={d}
                        value={customValues[d.fieldKey] ?? ""}
                        onChange={(v) => setCustomValues((p) => ({ ...p, [d.fieldKey]: v }))}
                      />
                    </div>
                  ))}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--color-border)]">
                <Button variant="outline" onClick={() => setModalOpen(false)}>
                  {en.common.cancel}
                </Button>
                <Button type="submit" disabled={saving}>
                  {saving ? en.common.saving : en.common.save}
                </Button>
              </div>
            </form>
          </div>
        </div>
      )}
      <ConfirmDialog
        open={Boolean(dupPartyMessage)}
        title="Duplicate party name"
        description={dupPartyMessage ?? ""}
        confirmLabel="Create anyway"
        busy={saving}
        onConfirm={() => void submitParty(true)}
        onCancel={() => setDupPartyMessage(null)}
      />
    </div>
  );
}

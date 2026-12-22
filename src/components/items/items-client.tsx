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
import { ArrowUpDown, History, Pencil, Plus, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { PaginationBar } from "@/components/ui/pagination-bar";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { en } from "@/lib/i18n/en";
import { GST_RATE_BPS_OPTIONS } from "@/lib/constants/gst";
import {
  formatBps,
  formatINR,
  formatQty,
  formatRate,
  parsePercentToBps,
  parseQtyToMilli,
  parseRateToTenK,
} from "@/lib/accounting/money";
import type { ItemWithUnit } from "@/lib/services/items";
import { PackUnitsEditor } from "@/components/items/pack-units-editor";
import {
  CustomFieldInput,
  customValuesForSave,
  initialCustomValues,
  type CustomFieldDef,
} from "@/components/ui/custom-field-input";

interface UnitOption {
  id: string;
  code: string;
  name: string;
}

interface ItemsClientProps {
  initialItems: ItemWithUnit[];
  initialTotalCount?: number;
  initialTotalPages?: number;
  units: UnitOption[];
  defaultLowStockOnly?: boolean;
  /** The business's own fields for items, from Settings > Customise. */
  customFields?: CustomFieldDef[];
  /** False while "Stock" is switched off: quantities, stock value and low-stock controls are hidden. */
  stockOn?: boolean;
  /** False while "GST" is switched off: HSN/SAC and tax fields are hidden. */
  gstOn?: boolean;
}

interface ItemFormState {
  itemType: "goods" | "service";
  name: string;
  sku: string;
  hsnSac: string;
  baseUnitId: string;
  taxability: "taxable" | "exempt" | "nil_rated" | "non_gst";
  gstRateBps: string;
  cessRate: string;
  saleRate: string;
  purchaseRate: string;
  isTaxInclusiveSale: boolean;
  isTaxInclusivePurchase: boolean;
  openingQty: string;
  openingRate: string;
  lowStock: string;
}

function makeEmptyForm(defaultUnitId: string): ItemFormState {
  return {
    itemType: "goods",
    name: "",
    sku: "",
    hsnSac: "",
    baseUnitId: defaultUnitId,
    taxability: "taxable",
    gstRateBps: "1800",
    cessRate: "0",
    saleRate: "0",
    purchaseRate: "0",
    isTaxInclusiveSale: false,
    isTaxInclusivePurchase: false,
    openingQty: "0",
    openingRate: "0",
    lowStock: "0",
  };
}

export function ItemsClient({
  initialItems,
  initialTotalCount,
  initialTotalPages,
  units,
  defaultLowStockOnly = false,
  customFields = [],
  stockOn = true,
  gstOn = true,
}: ItemsClientProps) {
  const [customValues, setCustomValues] = React.useState<Record<string, string>>({});
  const PAGE_SIZE = 50;
  const defaultUnitId = units.find((u) => u.code === "PCS")?.id ?? units[0]?.id ?? "";
  const [items, setItems] = React.useState<ItemWithUnit[]>(initialItems);
  const [totalCount, setTotalCount] = React.useState(initialTotalCount ?? initialItems.length);
  const [totalPages, setTotalPages] = React.useState(
    initialTotalPages ?? Math.max(1, Math.ceil(initialItems.length / PAGE_SIZE))
  );
  const [page, setPage] = React.useState(1);
  const [sort, setSort] = React.useState<"name_asc" | "name_desc" | "qty_asc" | "qty_desc" | "value_desc">("name_asc");
  const [loading, setLoading] = React.useState(false);
  const didMount = React.useRef(false);
  const reqRef = React.useRef(0);
  const [search, setSearch] = React.useState("");
  const [lowStockOnly, setLowStockOnly] = React.useState(defaultLowStockOnly);
  const [sorting, setSorting] = React.useState<SortingState>([]);
  const [modalOpen, setModalOpen] = React.useState(false);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [originalUnitId, setOriginalUnitId] = React.useState<string>("");
  const [unitConversionFactor, setUnitConversionFactor] = React.useState<string>("");
  const [form, setForm] = React.useState<ItemFormState>(() => makeEmptyForm(defaultUnitId));
  const [error, setError] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  const fetchItemsPage = React.useCallback(
    async (nextPage: number, nextSearch: string, nextLow: boolean, nextSort: string) => {
      const id = ++reqRef.current;
      setLoading(true);
      try {
        const params = new URLSearchParams();
        params.set("page", String(nextPage));
        params.set("pageSize", String(PAGE_SIZE));
        params.set("sort", nextSort);
        if (nextLow) params.set("lowStockOnly", "true");
        if (nextSearch.trim()) params.set("search", nextSearch.trim());
        const res = await fetch(`/api/items?${params.toString()}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (reqRef.current === id) {
          setItems(data.items);
          setTotalCount(data.totalCount ?? data.items.length);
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
      void fetchItemsPage(1, search, lowStockOnly, sort);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [search, lowStockOnly, sort, fetchItemsPage]);

  const filtered = items;

  const openCreate = () => {
    setEditingId(null);
    setOriginalUnitId("");
    setUnitConversionFactor("");
    setForm(makeEmptyForm(defaultUnitId));
    setCustomValues(initialCustomValues(customFields));
    setError(null);
    setModalOpen(true);
  };

  const openEdit = (item: ItemWithUnit) => {
    setEditingId(item.id);
    setCustomValues(initialCustomValues([], item.customValues));
    setOriginalUnitId(item.baseUnitId);
    setUnitConversionFactor("");
    setForm({
      itemType: item.itemType,
      name: item.name,
      sku: item.sku ?? "",
      hsnSac: item.hsnSac ?? "",
      baseUnitId: item.baseUnitId,
      taxability: item.taxability,
      gstRateBps: String(item.gstRateBps),
      cessRate: String(item.cessRateBps / 100),
      saleRate: String(item.saleRateTenK / 10000),
      purchaseRate: String(item.purchaseRateTenK / 10000),
      isTaxInclusiveSale: item.isTaxInclusiveSale,
      isTaxInclusivePurchase: item.isTaxInclusivePurchase,
      openingQty: String(item.openingQtyMilli / 1000),
      openingRate: String(item.openingRateTenK / 10000),
      lowStock: String(item.lowStockMilli / 1000),
    });
    setError(null);
    setModalOpen(true);
  };

  const refreshItems = async () => {
    await fetchItemsPage(page, search, lowStockOnly, sort);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const payload = {
        itemType: form.itemType,
        name: form.name,
        sku: form.sku || null,
        hsnSac: form.hsnSac || null,
        baseUnitId: form.baseUnitId,
        taxability: form.taxability,
        gstRateBps: Number.parseInt(form.gstRateBps, 10) || 0,
        cessRateBps: parsePercentToBps(form.cessRate || "0"),
        saleRateTenK: parseRateToTenK(form.saleRate || "0"),
        purchaseRateTenK: parseRateToTenK(form.purchaseRate || "0"),
        isTaxInclusiveSale: form.isTaxInclusiveSale,
        isTaxInclusivePurchase: form.isTaxInclusivePurchase,
        openingQtyMilli: parseQtyToMilli(form.openingQty || "0"),
        openingRateTenK: parseRateToTenK(form.openingRate || "0"),
        lowStockMilli: parseQtyToMilli(form.lowStock || "0"),
        isActive: true,
        ...(customFields.length > 0
          ? {
              customValues: customValuesForSave(
                customFields,
                Object.fromEntries(customFields.map((d) => [d.fieldKey, customValues[d.fieldKey] ?? ""]))
              ),
            }
          : {}),
        ...(editingId && form.baseUnitId !== originalUnitId && unitConversionFactor.trim()
          ? { unitConversionFactor: Number(unitConversionFactor) }
          : {}),
      };

      const url = editingId ? `/api/items/${editingId}` : "/api/items";
      const method = editingId ? "PATCH" : "POST";
      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Failed to save item");
        return;
      }
      await refreshItems();
      setModalOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save item");
    } finally {
      setSaving(false);
    }
  };

  const columns = React.useMemo<ColumnDef<ItemWithUnit>[]>(
    () => [
      {
        accessorKey: "name",
        header: () => (
          <button
            type="button"
            className="inline-flex items-center gap-1 cursor-pointer hover:text-[var(--color-foreground)]"
            onClick={() => setSort((s) => (s === "name_asc" ? "name_desc" : "name_asc"))}
          >
            <span>{en.items.columns.name}</span>
            <ArrowUpDown className="h-3 w-3" />
          </button>
        ),
        cell: ({ row }) => (
          <div>
            <div className="flex items-center gap-2">
              {stockOn ? (
                <Link
                  href={`/items/${row.original.id}`}
                  className="font-medium text-[var(--color-foreground)] hover:text-[var(--color-primary)]"
                >
                  {row.original.name}
                </Link>
              ) : (
                <span className="font-medium text-[var(--color-foreground)]">{row.original.name}</span>
              )}
              {stockOn && row.original.isLowStock && (
                <Badge variant="warning">{en.items.lowStockBadge}</Badge>
              )}
            </div>
            {row.original.sku && (
              <div className="text-[11px] font-mono text-[var(--color-subtle-foreground)]">
                {row.original.sku}
              </div>
            )}
          </div>
        ),
      },
      {
        accessorKey: "hsnSac",
        header: en.items.columns.hsn,
        cell: ({ row }) => (
          <span className="font-mono text-xs text-[var(--color-muted-foreground)]">
            {row.original.hsnSac ?? "—"}
          </span>
        ),
      },
      {
        accessorKey: "gstRateBps",
        header: en.items.columns.gst,
        cell: ({ row }) => (
          <span className="text-xs">
            {row.original.taxability === "taxable"
              ? formatBps(row.original.gstRateBps)
              : en.items.taxability[row.original.taxability]}
          </span>
        ),
      },
      {
        accessorKey: "saleRateTenK",
        header: () => <div className="text-right">{en.items.columns.saleRate}</div>,
        cell: ({ row }) => (
          <div className="tabular-nums-money">{formatRate(row.original.saleRateTenK)}</div>
        ),
      },
      {
        accessorKey: "avgCostTenK",
        header: () => <div className="text-right">{en.items.columns.avgCost}</div>,
        cell: ({ row }) => (
          <div className="tabular-nums-money text-[var(--color-muted-foreground)]">
            {row.original.itemType === "goods" ? formatRate(row.original.avgCostTenK) : "—"}
          </div>
        ),
      },
      {
        accessorKey: "currentQtyMilli",
        header: () => <div className="text-right">{en.items.columns.qty}</div>,
        cell: ({ row }) => (
          <div className="tabular-nums-money font-medium">
            {row.original.itemType === "goods"
              ? `${formatQty(row.original.currentQtyMilli)} ${row.original.unitCode}`
              : "—"}
          </div>
        ),
      },
      {
        accessorKey: "stockValuePaise",
        header: () => <div className="text-right">{en.items.columns.value}</div>,
        cell: ({ row }) => (
          <div className="tabular-nums-money font-medium">
            {row.original.itemType === "goods" ? formatINR(row.original.stockValuePaise) : "—"}
          </div>
        ),
      },
      {
        id: "actions",
        header: () => <div className="text-right">{en.common.actions}</div>,
        cell: ({ row }) => (
          <div className="flex items-center justify-end gap-1">
            <Link href={`/items/${row.original.id}`}>
              <Button variant="ghost" size="sm">
                <History className="h-3.5 w-3.5" />
                <span>{en.items.viewStockLedger}</span>
              </Button>
            </Link>
            <Button variant="ghost" size="icon" onClick={() => openEdit(row.original)} aria-label={en.common.edit}>
              <Pencil className="h-3.5 w-3.5" />
            </Button>
          </div>
        ),
      },
    ],
    [stockOn]
  );
  // A switched-off feature takes its columns with it.
  const shownColumns = React.useMemo(() => {
    const hidden = new Set<string>([...(stockOn ? [] : ["avgCostTenK", "currentQtyMilli", "stockValuePaise"]), ...(gstOn ? [] : ["hsnSac", "gstRateBps"])]);
    return columns.filter((c) => !hidden.has(String((c as { accessorKey?: string }).accessorKey ?? "")));
  }, [columns, stockOn, gstOn]);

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
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{en.items.title}</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">{en.items.subtitle}</p>
        </div>
        {stockOn && (
          <>
            <Link href="/items/stock-count" className="sm:ml-auto">
              <Button variant="outline">Count stock</Button>
            </Link>
            <Link href="/reports/stock-depth">
              <Button variant="outline">Stock in detail</Button>
            </Link>
          </>
        )}
        <Link href="/items/labels" className={stockOn ? undefined : "sm:ml-auto"}>
          <Button variant="outline">Print labels</Button>
        </Link>
        <Button onClick={openCreate}>
          <Plus className="h-4 w-4" />
          <span>{en.items.addItem}</span>
        </Button>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <label className={`inline-flex items-center gap-2 text-xs text-[var(--color-muted-foreground)] cursor-pointer ${stockOn ? "" : "invisible"}`} aria-hidden={!stockOn}>
          <input
            type="checkbox"
            tabIndex={stockOn ? 0 : -1}
            checked={lowStockOnly}
            onChange={(e) => setLowStockOnly(e.target.checked)}
            className="rounded border-[var(--color-border)]"
          />
          <span>{en.items.lowStockOnly}</span>
        </label>

        <div className="relative w-full sm:w-72">
          <Search className="h-3.5 w-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--color-subtle-foreground)]" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={en.items.searchPlaceholder}
            className="pl-8"
          />
        </div>
      </div>

      {filtered.length === 0 && !loading ? (
        <Card className="p-10 text-center space-y-3">
          <h2 className="text-sm font-semibold">{en.items.emptyTitle}</h2>
          <p className="text-sm text-[var(--color-muted-foreground)] max-w-md mx-auto">
            {en.items.emptyDescription}
          </p>
          <div>
            <Button onClick={openCreate}>
              <Plus className="h-4 w-4" />
              <span>{en.items.addItem}</span>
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
              void fetchItemsPage(nextPage, search, lowStockOnly, sort);
            }}
          />
        </Card>
      )}

      {/* Add / Edit Item Modal */}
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
                {editingId ? en.items.editItem : en.items.addItem}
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
                  <Label htmlFor="item-type">{en.items.fields.itemType}</Label>
                  <Select
                    id="item-type"
                    value={form.itemType}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, itemType: e.target.value as "goods" | "service" }))
                    }
                  >
                    <option value="goods">{en.items.types.goods}</option>
                    <option value="service">{en.items.types.service}</option>
                  </Select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="item-name">{en.items.fields.name}</Label>
                  <Input
                    id="item-name"
                    required
                    value={form.name}
                    onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="item-sku">{en.items.fields.sku}</Label>
                  <Input
                    id="item-sku"
                    value={form.sku}
                    onChange={(e) => setForm((p) => ({ ...p, sku: e.target.value }))}
                  />
                </div>

                <div className={gstOn ? "space-y-1" : "hidden"}>
                  <Label htmlFor="item-hsn">{en.items.fields.hsnSac}</Label>
                  <Input
                    id="item-hsn"
                    value={form.hsnSac}
                    onChange={(e) => setForm((p) => ({ ...p, hsnSac: e.target.value }))}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor="item-unit">{en.items.fields.unit}</Label>
                  <Select
                    id="item-unit"
                    value={form.baseUnitId}
                    onChange={(e) => setForm((p) => ({ ...p, baseUnitId: e.target.value }))}
                  >
                    {units.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.code} - {u.name}
                      </option>
                    ))}
                  </Select>
                  {editingId && form.baseUnitId !== originalUnitId && (
                    <div className="pt-1 space-y-1">
                      <Label htmlFor="item-unit-factor" className="text-[11px] text-[var(--color-warning)]">
                        Conversion factor (new units per 1 old unit)
                      </Label>
                      <Input
                        id="item-unit-factor"
                        className="h-7 text-xs tabular-nums-money"
                        placeholder="e.g. 10 (if 1 Box = 10 Pcs)"
                        value={unitConversionFactor}
                        onChange={(e) => setUnitConversionFactor(e.target.value)}
                      />
                    </div>
                  )}
                </div>

                <div className={gstOn ? "space-y-1" : "hidden"}>
                  <Label htmlFor="item-taxability">{en.items.fields.taxability}</Label>
                  <Select
                    id="item-taxability"
                    value={form.taxability}
                    onChange={(e) =>
                      setForm((p) => ({
                        ...p,
                        taxability: e.target.value as ItemFormState["taxability"],
                      }))
                    }
                  >
                    <option value="taxable">{en.items.taxability.taxable}</option>
                    <option value="exempt">{en.items.taxability.exempt}</option>
                    <option value="nil_rated">{en.items.taxability.nil_rated}</option>
                    <option value="non_gst">{en.items.taxability.non_gst}</option>
                  </Select>
                </div>

                {gstOn && form.taxability === "taxable" && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="item-gst">{en.items.fields.gstRate}</Label>
                      <Select
                        id="item-gst"
                        value={form.gstRateBps}
                        onChange={(e) => setForm((p) => ({ ...p, gstRateBps: e.target.value }))}
                      >
                        {GST_RATE_BPS_OPTIONS.map((bps) => (
                          <option key={bps} value={String(bps)}>
                            {formatBps(bps)}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="item-cess">{en.items.fields.cessRate}</Label>
                      <Input
                        id="item-cess"
                        className="tabular-nums-money"
                        value={form.cessRate}
                        onChange={(e) => setForm((p) => ({ ...p, cessRate: e.target.value }))}
                      />
                    </div>
                  </>
                )}

                <div className="space-y-1">
                  <Label htmlFor="item-sale">{en.items.fields.saleRate}</Label>
                  <Input
                    id="item-sale"
                    className="tabular-nums-money"
                    value={form.saleRate}
                    onChange={(e) => setForm((p) => ({ ...p, saleRate: e.target.value }))}
                  />
                  <label className={gstOn ? "inline-flex items-center gap-1.5 text-[11px] text-[var(--color-muted-foreground)]" : "hidden"}>
                    <input
                      type="checkbox"
                      checked={form.isTaxInclusiveSale}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, isTaxInclusiveSale: e.target.checked }))
                      }
                    />
                    <span>{en.items.fields.taxInclusiveSale}</span>
                  </label>
                </div>

                <div className="space-y-1">
                  <Label htmlFor="item-purchase">{en.items.fields.purchaseRate}</Label>
                  <Input
                    id="item-purchase"
                    className="tabular-nums-money"
                    value={form.purchaseRate}
                    onChange={(e) => setForm((p) => ({ ...p, purchaseRate: e.target.value }))}
                  />
                  <label className={gstOn ? "inline-flex items-center gap-1.5 text-[11px] text-[var(--color-muted-foreground)]" : "hidden"}>
                    <input
                      type="checkbox"
                      checked={form.isTaxInclusivePurchase}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, isTaxInclusivePurchase: e.target.checked }))
                      }
                    />
                    <span>{en.items.fields.taxInclusivePurchase}</span>
                  </label>
                </div>

                {stockOn && form.itemType === "goods" && !editingId && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor="item-open-qty">{en.items.fields.openingQty}</Label>
                      <Input
                        id="item-open-qty"
                        className="tabular-nums-money"
                        value={form.openingQty}
                        onChange={(e) => setForm((p) => ({ ...p, openingQty: e.target.value }))}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="item-open-rate">{en.items.fields.openingRate}</Label>
                      <Input
                        id="item-open-rate"
                        className="tabular-nums-money"
                        value={form.openingRate}
                        onChange={(e) => setForm((p) => ({ ...p, openingRate: e.target.value }))}
                      />
                    </div>
                  </>
                )}

                {stockOn && form.itemType === "goods" && (
                  <div className="space-y-1">
                    <Label htmlFor="item-low">{en.items.fields.lowStock}</Label>
                    <Input
                      id="item-low"
                      className="tabular-nums-money"
                      value={form.lowStock}
                      onChange={(e) => setForm((p) => ({ ...p, lowStock: e.target.value }))}
                    />
                  </div>
                )}
              </div>

              {editingId && (
                <PackUnitsEditor itemId={editingId} baseUnitId={form.baseUnitId} units={units.map((u) => ({ id: u.id, code: u.code }))} />
              )}

              {customFields.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {customFields.map((d) => (
                    <div key={d.fieldKey} className="space-y-1">
                      <Label htmlFor={`item-cf-${d.fieldKey}`}>
                        {d.label}
                        {d.isRequired ? " *" : ""}
                      </Label>
                      <CustomFieldInput
                        id={`item-cf-${d.fieldKey}`}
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
    </div>
  );
}

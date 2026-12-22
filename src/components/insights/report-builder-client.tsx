"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Download, Play, Save, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PaginationBar } from "@/components/ui/pagination-bar";
import { SearchCombobox, type ComboboxOption } from "@/components/ui/search-combobox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type Kind = "text" | "date" | "money" | "qty" | "number" | "percent";
interface FieldOption {
  key: string;
  label: string;
  kind: Kind;
  measure: boolean;
  groupable: boolean;
  groupOnly: boolean;
}
interface DatasetOption {
  key: "lines" | "vouchers";
  label: string;
  voucherTypes: Array<{ key: string; label: string }>;
  defaultTypes: string[];
  fields: FieldOption[];
}
interface Definition {
  dataset: "lines" | "vouchers";
  columns: string[];
  groupBy: string | null;
  filters: {
    fromDate: string;
    toDate: string;
    voucherTypes: string[];
    partyId?: string | null;
    itemId?: string | null;
    partyLabel?: string | null;
    itemLabel?: string | null;
    costCentreId?: string | null;
    minTotalPaise?: number | null;
    maxTotalPaise?: number | null;
  };
  compare: "none" | "previous_period" | "previous_year";
  sort?: { key: string; dir: "asc" | "desc" } | null;
}
interface SavedView {
  id: string;
  name: string;
  definition: Definition;
}
interface Result {
  columns: Array<{ key: string; label: string; kind: Kind }>;
  rows: Array<Record<string, string | number | null>>;
  totals: Record<string, number>;
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  period: { fromDate: string; toDate: string };
  comparePeriod: { fromDate: string; toDate: string } | null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

function show(kind: Kind, v: string | number | null | undefined, key: string): string {
  if (v === null || v === undefined || v === "") return kind === "text" ? "" : "–";
  if (kind === "money") return (Number(v) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (kind === "qty") return (Number(v) / 1000).toLocaleString("en-IN", { maximumFractionDigits: 3 });
  if (kind === "percent") return `${(Number(v) / 100).toFixed(1)}%`;
  if (kind === "number") return Number(v).toLocaleString("en-IN", { maximumFractionDigits: 4 });
  if (kind === "date") return ddmmyyyy(String(v));
  const s = String(v);
  // A month group is stored as 2026-04; show it as Apr 2026.
  if ((key === "group" || key === "month") && /^\d{4}-\d{2}$/.test(s)) return `${MONTHS[Number(s.slice(5)) - 1]} ${s.slice(0, 4)}`;
  return s;
}

/** Rupees typed by the user, as paise; null when empty or not a number. */
function rupeesToPaise(text: string): number | null {
  const t = text.replace(/,/g, "").trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
}

const selectClass = "h-9 w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-sm text-[var(--color-foreground)]";

export function ReportBuilderClient({ defaultFrom, defaultTo, canSave }: { defaultFrom: string; defaultTo: string; canSave: boolean }) {
  const [datasets, setDatasets] = React.useState<DatasetOption[] | null>(null);
  const [views, setViews] = React.useState<SavedView[]>([]);
  const [costCentres, setCostCentres] = React.useState<Array<{ id: string; name: string }>>([]);
  const [def, setDef] = React.useState<Definition>({
    dataset: "lines",
    columns: ["date", "number", "party", "item", "qty", "total"],
    groupBy: null,
    filters: { fromDate: defaultFrom, toDate: defaultTo, voucherTypes: ["sales", "bill_of_supply", "credit_note"] },
    compare: "none",
    sort: null,
  });
  const [minText, setMinText] = React.useState("");
  const [maxText, setMaxText] = React.useState("");
  const [result, setResult] = React.useState<Result | null>(null);
  const [ranDef, setRanDef] = React.useState<Definition | null>(null);
  const [viewId, setViewId] = React.useState("");
  const [viewName, setViewName] = React.useState("");
  const [busy, setBusy] = React.useState<"run" | "export" | "save" | "delete" | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [replaceAsk, setReplaceAsk] = React.useState(false);
  const [deleteAsk, setDeleteAsk] = React.useState(false);

  React.useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/report-builder");
        const json = await res.json();
        if (!res.ok) {
          setErr(json.error ?? "The report builder could not be loaded.");
          return;
        }
        setDatasets(json.datasets);
        setViews(json.views);
        setCostCentres(json.costCentres);
      } catch {
        setErr("The report builder could not be loaded. Check that the app is running and try again.");
      }
    })();
  }, []);

  const ds = datasets?.find((d) => d.key === def.dataset) ?? null;
  const grouped = Boolean(def.groupBy);
  const offered = ds ? ds.fields.filter((f) => (grouped ? f.measure : !f.groupOnly)) : [];

  const fullDef = React.useCallback(
    (d: Definition): Definition => ({ ...d, filters: { ...d.filters, minTotalPaise: rupeesToPaise(minText), maxTotalPaise: rupeesToPaise(maxText) } }),
    [minText, maxText]
  );

  const run = async (d: Definition, page: number) => {
    setBusy("run");
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/report-builder/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ definition: d, page }) });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "The report could not be run. Please check your choices.");
        return;
      }
      setResult(json as Result);
      setRanDef(d);
    } catch {
      setErr("The report could not be run. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const exportExcel = async () => {
    const d = ranDef ?? fullDef(def);
    setBusy("export");
    setErr(null);
    try {
      const res = await fetch("/api/report-builder/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ definition: d, format: "xlsx", title: viewName.trim() || "Custom report" }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        setErr(json.error ?? "The Excel file could not be made. Please try again.");
        return;
      }
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? "custom-report.xlsx";
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setErr("The Excel file could not be made. Check that the app is running and try again.");
    } finally {
      setBusy(null);
    }
  };

  const save = async (replace: boolean) => {
    setBusy("save");
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/report-builder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "save", name: viewName, definition: fullDef(def), replace }),
      });
      const json = await res.json();
      if (res.status === 409 && !replace) {
        setReplaceAsk(true);
        return;
      }
      if (!res.ok) {
        setErr(json.error ?? "The view could not be saved. Please try again.");
        return;
      }
      setViews(json.views);
      setViewId(json.view.id);
      setMsg(`Saved as "${json.view.name}". Choose it from Saved views to open it again.`);
    } catch {
      setErr("The view could not be saved. Check that the app is running and try again.");
    } finally {
      setBusy(null);
      if (replace) setReplaceAsk(false);
    }
  };

  const openView = (id: string) => {
    setViewId(id);
    const v = views.find((x) => x.id === id);
    if (!v) {
      setViewName("");
      return;
    }
    setViewName(v.name);
    setDef(v.definition);
    setMinText(v.definition.filters.minTotalPaise != null ? String(v.definition.filters.minTotalPaise / 100) : "");
    setMaxText(v.definition.filters.maxTotalPaise != null ? String(v.definition.filters.maxTotalPaise / 100) : "");
    setMsg(null);
    void run(v.definition, 1);
  };

  const removeView = async () => {
    setBusy("delete");
    setErr(null);
    try {
      const res = await fetch("/api/report-builder", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "delete", id: viewId }) });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "The view could not be removed.");
        return;
      }
      setViews(json.views);
      setViewId("");
      setViewName("");
      setMsg("The saved view was removed.");
    } catch {
      setErr("The view could not be removed. Check that the app is running and try again.");
    } finally {
      setBusy(null);
      setDeleteAsk(false);
    }
  };

  const changeDataset = (key: "lines" | "vouchers") => {
    const next = datasets?.find((d) => d.key === key);
    if (!next) return;
    setDef({
      dataset: key,
      columns: key === "lines" ? ["date", "number", "party", "item", "qty", "total"] : ["date", "number", "type", "party", "total"],
      groupBy: null,
      filters: { fromDate: def.filters.fromDate, toDate: def.filters.toDate, voucherTypes: next.defaultTypes, partyId: def.filters.partyId, partyLabel: def.filters.partyLabel, costCentreId: def.filters.costCentreId },
      compare: "none",
      sort: null,
    });
    setResult(null);
  };

  const changeGroup = (groupBy: string | null) => {
    if (!ds) return;
    const measures = ds.fields.filter((f) => f.measure);
    setDef((d) => ({
      ...d,
      groupBy,
      columns: groupBy
        ? d.columns.filter((k) => measures.some((m) => m.key === k)).length
          ? d.columns.filter((k) => measures.some((m) => m.key === k))
          : ["total"]
        : d.columns.filter((k) => !ds.fields.find((f) => f.key === k)?.groupOnly).length > 1
          ? d.columns.filter((k) => !ds.fields.find((f) => f.key === k)?.groupOnly)
          : d.dataset === "lines"
            ? ["date", "number", "party", "item", "qty", "total"]
            : ["date", "number", "type", "party", "total"],
      compare: groupBy ? d.compare : "none",
      sort: null,
    }));
  };

  const toggleColumn = (key: string, on: boolean) => setDef((d) => ({ ...d, columns: on ? [...d.columns, key] : d.columns.filter((k) => k !== key), sort: null }));
  const toggleType = (key: string, on: boolean) =>
    setDef((d) => ({ ...d, filters: { ...d.filters, voucherTypes: on ? [...d.filters.voucherTypes, key] : d.filters.voucherTypes.filter((k) => k !== key) } }));

  const searchParties = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/parties?search=${encodeURIComponent(q)}&pageSize=20`);
    if (!res.ok) return [];
    const json = (await res.json()) as { parties: Array<{ id: string; name: string }> };
    return json.parties.map((p) => ({ value: p.id, label: p.name }));
  }, []);
  const searchItems = React.useCallback(async (q: string): Promise<ComboboxOption[]> => {
    const res = await fetch(`/api/items?search=${encodeURIComponent(q)}&pageSize=20`);
    if (!res.ok) return [];
    const json = (await res.json()) as { items: Array<{ id: string; name: string }> };
    return json.items.map((i) => ({ value: i.id, label: i.name }));
  }, []);

  const sortBy = (key: string) => {
    const base = ranDef ?? fullDef(def);
    const dir: "asc" | "desc" = base.sort?.key === key && base.sort.dir === "desc" ? "asc" : "desc";
    const next = { ...base, sort: { key, dir } };
    setDef((d) => ({ ...d, sort: { key, dir } }));
    void run(next, 1);
  };

  return (
    <div className="space-y-4">
      <div>
        <Link href="/reports" className="no-print inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Reports</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Report builder</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">Choose what to report on, the columns, filters and grouping, then run it. Save the choice as a view to open it again later.</p>
      </div>

      {msg && <div role="status" className="rounded-[6px] border border-[#bbf7d0] bg-[var(--color-success-soft)] px-3 py-2 text-xs text-[var(--color-success)]">{msg}</div>}
      {err && <div role="alert" className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">{err}</div>}

      <Card className="no-print">
        <CardHeader>
          <CardTitle className="text-sm font-semibold">What to show</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {!datasets ? (
            <p className="text-sm text-[var(--color-muted-foreground)]">{err ? "Open this screen again to retry." : "Loading…"}</p>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1">
                  <Label htmlFor="rb-view">Saved views</Label>
                  <select id="rb-view" className={selectClass} value={viewId} onChange={(e) => openView(e.target.value)}>
                    <option value="">{views.length ? "Choose a saved view" : "No saved views yet"}</option>
                    {views.map((v) => (
                      <option key={v.id} value={v.id}>{v.name}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1 sm:col-span-1 lg:col-span-2">
                  <Label htmlFor="rb-dataset">Report on</Label>
                  <select id="rb-dataset" className={selectClass} value={def.dataset} onChange={(e) => changeDataset(e.target.value as "lines" | "vouchers")}>
                    {datasets.map((d) => (
                      <option key={d.key} value={d.key}>{d.label}</option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="rb-group">Group by</Label>
                  <select id="rb-group" className={selectClass} value={def.groupBy ?? ""} onChange={(e) => changeGroup(e.target.value || null)}>
                    <option value="">No grouping (every row)</option>
                    {ds?.fields.filter((f) => f.groupable).map((f) => (
                      <option key={f.key} value={f.key}>{f.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              <fieldset className="space-y-1.5">
                <legend className="text-xs font-medium text-[var(--color-foreground)]">{grouped ? "Figures to add up for each group" : "Columns"}</legend>
                <div className="flex flex-wrap gap-x-5 gap-y-1.5">
                  {offered.map((f) => (
                    <label key={f.key} className="inline-flex items-center gap-1.5 text-sm">
                      <input type="checkbox" checked={def.columns.includes(f.key)} onChange={(e) => toggleColumn(f.key, e.target.checked)} />
                      <span>{f.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <fieldset className="space-y-1.5">
                <legend className="text-xs font-medium text-[var(--color-foreground)]">Kinds of entry</legend>
                <div className="flex flex-wrap gap-x-5 gap-y-1.5">
                  {ds?.voucherTypes.map((t) => (
                    <label key={t.key} className="inline-flex items-center gap-1.5 text-sm">
                      <input type="checkbox" checked={def.filters.voucherTypes.includes(t.key)} onChange={(e) => toggleType(t.key, e.target.checked)} />
                      <span>{t.label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>

              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1">
                  <Label htmlFor="rb-from">From</Label>
                  <Input id="rb-from" type="date" value={def.filters.fromDate} onChange={(e) => setDef((d) => ({ ...d, filters: { ...d.filters, fromDate: e.target.value } }))} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="rb-to">To</Label>
                  <Input id="rb-to" type="date" value={def.filters.toDate} onChange={(e) => setDef((d) => ({ ...d, filters: { ...d.filters, toDate: e.target.value } }))} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="rb-party">Party</Label>
                  <SearchCombobox
                    id="rb-party"
                    value={def.filters.partyId ?? ""}
                    selectedLabel={def.filters.partyLabel ?? undefined}
                    placeholder="Any party"
                    allowClear
                    onSearch={searchParties}
                    onSelect={(val, opt) => setDef((d) => ({ ...d, filters: { ...d.filters, partyId: val || null, partyLabel: opt?.label ?? null } }))}
                  />
                </div>
                {def.dataset === "lines" && (
                  <div className="space-y-1">
                    <Label htmlFor="rb-item">Item</Label>
                    <SearchCombobox
                      id="rb-item"
                      value={def.filters.itemId ?? ""}
                      selectedLabel={def.filters.itemLabel ?? undefined}
                      placeholder="Any item"
                      allowClear
                      onSearch={searchItems}
                      onSelect={(val, opt) => setDef((d) => ({ ...d, filters: { ...d.filters, itemId: val || null, itemLabel: opt?.label ?? null } }))}
                    />
                  </div>
                )}
                <div className="space-y-1">
                  <Label htmlFor="rb-min">Bill total from (₹)</Label>
                  <Input id="rb-min" inputMode="decimal" placeholder="Any" value={minText} onChange={(e) => setMinText(e.target.value.replace(/[^0-9.,]/g, ""))} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="rb-max">Bill total up to (₹)</Label>
                  <Input id="rb-max" inputMode="decimal" placeholder="Any" value={maxText} onChange={(e) => setMaxText(e.target.value.replace(/[^0-9.,]/g, ""))} />
                </div>
                {costCentres.length > 0 && (
                  <div className="space-y-1">
                    <Label htmlFor="rb-cc">Cost centre</Label>
                    <select id="rb-cc" className={selectClass} value={def.filters.costCentreId ?? ""} onChange={(e) => setDef((d) => ({ ...d, filters: { ...d.filters, costCentreId: e.target.value || null } }))}>
                      <option value="">Any cost centre</option>
                      {costCentres.map((c) => (
                        <option key={c.id} value={c.id}>{c.name}</option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="space-y-1">
                  <Label htmlFor="rb-compare">Compare with</Label>
                  <select
                    id="rb-compare"
                    className={selectClass}
                    value={def.compare}
                    disabled={!grouped}
                    onChange={(e) => setDef((d) => ({ ...d, compare: e.target.value as Definition["compare"] }))}
                  >
                    <option value="none">{grouped ? "Nothing" : "Group the report to compare"}</option>
                    <option value="previous_year">The same dates last year</option>
                    <option value="previous_period">The period just before</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-end gap-2 pt-1">
                <Button onClick={() => void run(fullDef(def), 1)} disabled={busy !== null}>
                  <Play className="h-3.5 w-3.5" />
                  <span>{busy === "run" ? "Running…" : "Run report"}</span>
                </Button>
                <Button variant="outline" onClick={() => void exportExcel()} disabled={busy !== null || !result}>
                  <Download className="h-3.5 w-3.5" />
                  <span>{busy === "export" ? "Preparing…" : "Excel"}</span>
                </Button>
                {canSave && (
                  <>
                    <div className="space-y-1 grow max-w-xs">
                      <Label htmlFor="rb-name">Save as view</Label>
                      <Input id="rb-name" placeholder="Name of the view" maxLength={60} value={viewName} onChange={(e) => setViewName(e.target.value)} />
                    </div>
                    <Button variant="outline" onClick={() => void save(false)} disabled={busy !== null || !viewName.trim()}>
                      <Save className="h-3.5 w-3.5" />
                      <span>{busy === "save" ? "Saving…" : "Save view"}</span>
                    </Button>
                    {viewId && (
                      <Button variant="ghost" onClick={() => setDeleteAsk(true)} disabled={busy !== null} aria-label="Remove this saved view" title="Remove this saved view">
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {result && (
        <Card className="overflow-hidden">
          <CardHeader>
            <CardTitle className="text-sm font-semibold">
              {viewName.trim() || "Result"}: {ddmmyyyy(result.period.fromDate)} to {ddmmyyyy(result.period.toDate)}
              {result.comparePeriod && (
                <span className="font-normal text-[var(--color-muted-foreground)]"> compared with {ddmmyyyy(result.comparePeriod.fromDate)} to {ddmmyyyy(result.comparePeriod.toDate)}</span>
              )}
              <span className="font-normal text-[var(--color-muted-foreground)]"> · {result.totalCount.toLocaleString("en-IN")} row{result.totalCount === 1 ? "" : "s"}</span>
            </CardTitle>
          </CardHeader>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  {result.columns.map((c) => {
                    const sortable = c.key !== "previous" && c.key !== "change" && c.key !== "changePct";
                    const active = ranDef?.sort?.key === c.key;
                    return (
                      <TableHead key={c.key} className={c.kind === "text" || c.kind === "date" ? "" : "text-right"}>
                        {sortable ? (
                          <button type="button" className="cursor-pointer hover:text-[var(--color-foreground)]" onClick={() => sortBy(c.key)} title="Sort by this column">
                            {c.label}
                            {active ? (ranDef?.sort?.dir === "asc" ? " ↑" : " ↓") : ""}
                          </button>
                        ) : (
                          c.label
                        )}
                      </TableHead>
                    );
                  })}
                </TableRow>
              </TableHeader>
              <TableBody>
                {result.rows.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={result.columns.length} className="text-center text-sm text-[var(--color-muted-foreground)] py-6">
                      Nothing matches these choices.
                    </TableCell>
                  </TableRow>
                )}
                {result.rows.map((r, i) => (
                  <TableRow key={i}>
                    {result.columns.map((c) => (
                      <TableCell key={c.key} className={c.kind === "text" || c.kind === "date" ? "" : "text-right tabular-nums"}>
                        {show(c.kind, r[c.key], c.key)}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
                {result.rows.length > 0 && Object.keys(result.totals).length > 0 && (
                  <TableRow className="font-semibold">
                    {result.columns.map((c, i) => (
                      <TableCell key={c.key} className={c.kind === "text" || c.kind === "date" ? "" : "text-right tabular-nums"}>
                        {c.key in result.totals ? show(c.kind, result.totals[c.key], c.key) : i === 0 ? "Total (all rows)" : ""}
                      </TableCell>
                    ))}
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
          {result.totalCount > result.pageSize && ranDef && (
            <PaginationBar page={result.page} pageSize={result.pageSize} totalCount={result.totalCount} totalPages={result.totalPages} onPageChange={(p) => void run(ranDef, p)} />
          )}
        </Card>
      )}

      <ConfirmDialog
        open={replaceAsk}
        title="Replace the saved view?"
        description={`A view named "${viewName.trim()}" already exists. Replace it with the choices on screen?`}
        confirmLabel="Replace view"
        busy={busy === "save"}
        onCancel={() => setReplaceAsk(false)}
        onConfirm={() => void save(true)}
      />
      <ConfirmDialog
        open={deleteAsk}
        title="Remove this saved view?"
        description="Only the saved choices are removed. Nothing in your books changes."
        confirmLabel="Remove view"
        variant="danger"
        busy={busy === "delete"}
        onCancel={() => setDeleteAsk(false)}
        onConfirm={() => void removeView()}
      />
    </div>
  );
}

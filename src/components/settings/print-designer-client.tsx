"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowDown, ArrowLeft, ArrowUp, Copy, Plus, Star, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { en } from "@/lib/i18n/en";
import { InvoiceSheet, type SheetData } from "@/components/print/invoice-sheet";
import {
  DEFAULT_COPY_LABELS,
  PAPER_OPTIONS,
  defaultPrintTemplateConfig,
  isThermalPaper,
  paperSizeMm,
  type PrintBlocks,
  type PrintTemplateConfig,
} from "@/lib/print/template";
import type { PrintTemplateDTO } from "@/lib/services/print-templates";

const TYPES = ["sales", "bill_of_supply", "purchase", "credit_note", "debit_note"] as const;
const typeName = (t: string) => en.vouchers.types[t as keyof typeof en.vouchers.types] ?? t;

const BLOCK_LABELS: Array<{ key: keyof PrintBlocks; label: string }> = [
  { key: "amountInWords", label: "Amount in words" },
  { key: "taxBreakup", label: "CGST, SGST and IGST shown separately" },
  { key: "hsnSummary", label: "HSN tax summary" },
  { key: "bankDetails", label: "Bank details" },
  { key: "upiQr", label: "UPI QR code" },
  { key: "terms", label: "Terms" },
  { key: "customHeaderFields", label: "Your own bill fields" },
  { key: "transportDetails", label: "Transport details box" },
  { key: "receivedBalance", label: "Received and balance amounts" },
  { key: "youSaved", label: '"You saved" line' },
];

const IMAGE_SLOTS: Array<{ key: "logo" | "headerImage" | "footerImage" | "signatureImage" | "watermarkImage"; label: string }> = [
  { key: "logo", label: "Logo" },
  { key: "headerImage", label: "Header picture" },
  { key: "footerImage", label: "Footer picture" },
  { key: "signatureImage", label: "Signature" },
  { key: "watermarkImage", label: "Watermark picture" },
];

/** A made-up bill for the preview when the business has not saved a bill of this kind yet. */
function sampleSheet(voucherType: string): SheetData {
  const line = (n: number, name: string, qty: number, rate: number) => {
    const taxable = qty * rate * 100;
    const tax = Math.round(taxable * 0.18);
    return {
      id: `s${n}`,
      lineNo: n,
      description: name,
      hsnSac: "9999",
      qtyMilli: qty * 1000,
      rateTenK: rate * 10000,
      discountPaise: 0,
      taxableValuePaise: taxable,
      gstRateBps: 1800,
      cgstPaise: Math.round(tax / 2),
      sgstPaise: tax - Math.round(tax / 2),
      igstPaise: 0,
      lineTotalPaise: taxable + tax,
      cessRateBps: 0,
      taxability: "taxable",
      isTaxInclusive: 0,
      customValuesJson: null,
      unitCode: "PCS",
      accountName: null,
    };
  };
  const lines = [line(1, "Sample item one", 2, 500), line(2, "Sample item two", 5, 120)];
  const taxable = lines.reduce((s, l) => s + l.taxableValuePaise, 0);
  const cgst = lines.reduce((s, l) => s + l.cgstPaise, 0);
  const sgst = lines.reduce((s, l) => s + l.sgstPaise, 0);
  return {
    voucher: {
      id: "sample",
      voucherType,
      voucherNumber: "SAMPLE/0001",
      voucherDate: new Date().toISOString().slice(0, 10),
      dueDate: null,
      placeOfSupplyStateCode: "07",
      taxableTotalPaise: taxable,
      cgstTotalPaise: cgst,
      sgstTotalPaise: sgst,
      igstTotalPaise: 0,
      cessTotalPaise: 0,
      roundOffPaise: 0,
      grandTotalPaise: taxable + cgst + sgst,
      status: "posted",
      metadataJson: null,
    },
    business: {
      name: "Your Business Name",
      gstin: null,
      address: "Your address",
      city: null,
      pincode: null,
      phone: null,
      bankName: null,
      bankAccountNo: null,
      bankIfsc: null,
      bankBranch: null,
      upiId: null,
    },
    party: { name: "Sample Customer", gstin: null, billingAddress: "Customer address", city: null, phone: null, stateCode: "07" },
    lines,
    pendingPaise: taxable + cgst + sgst,
  };
}

export function PrintDesignerClient({
  initialTemplates,
  samples,
  headerFields,
  lineFields,
}: {
  initialTemplates: PrintTemplateDTO[];
  samples: Record<string, SheetData | null>;
  headerFields: Record<string, Array<{ key: string; label: string }>>;
  lineFields: Record<string, Array<{ key: string; label: string }>>;
}) {
  const [templates, setTemplates] = React.useState(initialTemplates);
  const [voucherType, setVoucherType] = React.useState<string>("sales");
  const ofType = templates.filter((t) => t.voucherType === voucherType);
  const [selectedId, setSelectedId] = React.useState<string | null>(
    () => initialTemplates.find((t) => t.voucherType === "sales")?.id ?? null
  );
  const selected = templates.find((t) => t.id === selectedId) ?? null;
  const [name, setName] = React.useState(selected?.name ?? "");
  const [config, setConfig] = React.useState<PrintTemplateConfig>(selected?.config ?? defaultPrintTemplateConfig());
  const [dirty, setDirty] = React.useState(false);
  const [busy, setBusy] = React.useState<string | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [pendingSwitch, setPendingSwitch] = React.useState<{ type: string; id: string | null } | null>(null);

  const load = (type: string, id: string | null, list: PrintTemplateDTO[] = templates) => {
    const t = list.find((x) => x.id === id) ?? null;
    setVoucherType(type);
    setSelectedId(t?.id ?? null);
    setName(t?.name ?? "");
    setConfig(t?.config ?? defaultPrintTemplateConfig());
    setDirty(false);
  };

  const requestSwitch = (type: string, id: string | null) => {
    if (dirty) setPendingSwitch({ type, id });
    else load(type, id);
  };

  const patch = (p: Partial<PrintTemplateConfig>) => {
    setConfig((c) => ({ ...c, ...p }));
    setDirty(true);
  };

  const post = async (key: string, body: Record<string, unknown>, okMsg: string) => {
    setBusy(key);
    setErr(null);
    setMsg(null);
    try {
      const res = await fetch("/api/print-templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok) {
        setErr(json.error ?? "Could not save. Please try again.");
        return null;
      }
      setTemplates(json.templates as PrintTemplateDTO[]);
      setMsg(okMsg);
      return json as { template: PrintTemplateDTO | null; templates: PrintTemplateDTO[] };
    } catch {
      setErr("Could not save. Check that the app is running and try again.");
      return null;
    } finally {
      setBusy(null);
    }
  };

  const createNew = async (copyFrom?: PrintTemplateDTO) => {
    const base = copyFrom ? `${copyFrom.name} copy` : "New template";
    let candidate = base;
    for (let i = 2; ofType.some((t) => t.name.toLowerCase() === candidate.toLowerCase()); i++) candidate = `${base} ${i}`;
    const res = await post(
      "create",
      { action: "create", voucherType, name: candidate, config: copyFrom ? copyFrom.config : undefined, isDefault: ofType.length === 0 },
      "Template added."
    );
    if (res?.template) load(voucherType, res.template.id, res.templates);
  };

  const save = async () => {
    if (!selected) return;
    const res = await post("save", { action: "update", id: selected.id, name, config }, "Template saved.");
    if (res?.template) load(voucherType, res.template.id, res.templates);
  };

  const pickImage = (slot: (typeof IMAGE_SLOTS)[number]["key"], file: File | undefined) => {
    setErr(null);
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      setErr("Choose a PNG, JPG or WebP picture.");
      return;
    }
    if (file.size > 300 * 1024) {
      setErr("That picture is too large. Choose one smaller than 300 KB.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => patch({ [slot]: String(reader.result) } as Partial<PrintTemplateConfig>);
    reader.onerror = () => setErr("That picture could not be read. Try another file.");
    reader.readAsDataURL(file);
  };

  const thermal = isThermalPaper(config.paper);
  // The preview is shrunk to fit beside the settings; the printed size is not affected.
  const previewBoxRef = React.useRef<HTMLDivElement>(null);
  const [previewBoxWidth, setPreviewBoxWidth] = React.useState(0);
  React.useEffect(() => {
    const el = previewBoxRef.current;
    if (!el) return;
    const measure = () => setPreviewBoxWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const sheetWidthPx = (paperSizeMm(selected ? config : defaultPrintTemplateConfig()).widthMm * 96) / 25.4;
  const previewZoom = previewBoxWidth > 0 ? Math.min(1, Math.max(0.3, (previewBoxWidth - 28) / sheetWidthPx)) : 1;
  const sheet = samples[voucherType] ?? sampleSheet(voucherType);
  const usingSample = !samples[voucherType];

  // Custom columns offered: the built-in ones plus the business's own line fields for this kind of bill.
  const columnRows = React.useMemo(() => {
    const known = new Set(config.columns.map((c) => c.key));
    const extra = (lineFields[voucherType] ?? [])
      .filter((f) => !known.has(`cf:${f.key}`))
      .map((f) => ({ key: `cf:${f.key}`, label: f.label, widthPct: 0, visible: false }));
    return [...config.columns, ...extra];
  }, [config.columns, lineFields, voucherType]);

  const setColumns = (next: PrintTemplateConfig["columns"]) => patch({ columns: next });
  const moveColumn = (idx: number, dir: -1 | 1) => {
    const j = idx + dir;
    if (j < 0 || j >= columnRows.length) return;
    const next = [...columnRows];
    [next[idx], next[j]] = [next[j]!, next[idx]!];
    setColumns(next);
  };
  const totalWidth = columnRows.filter((c) => c.visible).reduce((s, c) => s + c.widthPct, 0);

  return (
    <div className="space-y-4">
      <div className="no-print">
        <Link
          href="/settings"
          className="inline-flex items-center gap-1 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Settings</span>
        </Link>
        <h1 className="text-xl font-semibold tracking-tight">Print designer</h1>
        <p className="text-sm text-[var(--color-muted-foreground)]">
          Save as many print layouts as you like for each kind of bill. The preview on the right changes as you go.
        </p>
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

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)] gap-4 items-start">
        {/* ------------------------------- Settings ------------------------------- */}
        <div className="space-y-4">
          <Card>
            <CardContent className="p-4 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="pd-type">Kind of bill</Label>
                  <Select
                    id="pd-type"
                    value={voucherType}
                    onChange={(e) => requestSwitch(e.target.value, templates.find((t) => t.voucherType === e.target.value)?.id ?? null)}
                  >
                    {TYPES.map((t) => (
                      <option key={t} value={t}>
                        {typeName(t)}
                      </option>
                    ))}
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="pd-template">Template</Label>
                  <Select
                    id="pd-template"
                    value={selectedId ?? ""}
                    disabled={ofType.length === 0}
                    onChange={(e) => requestSwitch(voucherType, e.target.value || null)}
                  >
                    {ofType.length === 0 && <option value="">None saved yet</option>}
                    {ofType.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                        {t.isDefault ? " (usual)" : ""}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={busy === "create"} onClick={() => void createNew()}>
                  <Plus className="h-3.5 w-3.5" />
                  <span>{busy === "create" ? "Adding..." : "New template"}</span>
                </Button>
                {selected && (
                  <>
                    <Button size="sm" variant="outline" disabled={busy === "create" || dirty} onClick={() => void createNew(selected)}>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Duplicate</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy === "default"}
                      onClick={() =>
                        void post(
                          "default",
                          { action: "setDefault", id: selected.id, isDefault: !selected.isDefault },
                          selected.isDefault ? "This is no longer the usual template." : `"${selected.name}" is now the usual template for ${typeName(voucherType)}.`
                        )
                      }
                    >
                      <Star className="h-3.5 w-3.5" />
                      <span>{selected.isDefault ? "Stop using as usual" : "Use as usual"}</span>
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => setConfirmDelete(true)}>
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Delete</span>
                    </Button>
                  </>
                )}
              </div>
              {!selected && (
                <p className="text-xs text-[var(--color-muted-foreground)]">
                  No template is saved for {typeName(voucherType)} yet, so these bills print in the standard layout. Add a template to design your own.
                </p>
              )}
            </CardContent>
          </Card>

          {selected && (
            <>
              <Card>
                <CardHeader>
                  <CardTitle className="text-[var(--color-foreground)] font-semibold">Name and paper</CardTitle>
                </CardHeader>
                <CardContent className="p-4 pt-2 space-y-3">
                  <div className="space-y-1">
                    <Label htmlFor="pd-name">Template name</Label>
                    <Input
                      id="pd-name"
                      value={name}
                      maxLength={60}
                      onChange={(e) => {
                        setName(e.target.value);
                        setDirty(true);
                      }}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label htmlFor="pd-paper">Paper</Label>
                      <Select
                        id="pd-paper"
                        value={config.paper}
                        onChange={(e) => {
                          const paper = e.target.value as PrintTemplateConfig["paper"];
                          patch({ paper, orientation: isThermalPaper(paper) ? "portrait" : config.orientation });
                        }}
                      >
                        {PAPER_OPTIONS.map((p) => (
                          <option key={p.key} value={p.key}>
                            {p.label}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="pd-orient">Direction</Label>
                      <Select
                        id="pd-orient"
                        value={config.orientation}
                        disabled={thermal}
                        onChange={(e) => patch({ orientation: e.target.value as PrintTemplateConfig["orientation"] })}
                      >
                        <option value="portrait">Portrait (tall)</option>
                        <option value="landscape">Landscape (wide)</option>
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="pd-copies">Number of copies</Label>
                      <Select id="pd-copies" value={String(config.copies)} onChange={(e) => patch({ copies: Number(e.target.value) })}>
                        {[1, 2, 3, 4].map((n) => (
                          <option key={n} value={n}>
                            {n}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="pd-font">Text size</Label>
                      <Select id="pd-font" value={config.fontSize} onChange={(e) => patch({ fontSize: e.target.value as PrintTemplateConfig["fontSize"] })}>
                        <option value="small">Small</option>
                        <option value="medium">Medium</option>
                        <option value="large">Large</option>
                      </Select>
                    </div>
                  </div>
                  <label className="inline-flex items-center gap-1.5 text-xs">
                    <input type="checkbox" checked={config.showCopyLabels} onChange={(e) => patch({ showCopyLabels: e.target.checked })} />
                    <span>Print a label on each copy</span>
                  </label>
                  {config.showCopyLabels && (
                    <div className="grid grid-cols-1 gap-2">
                      {Array.from({ length: config.copies }, (_, i) => (
                        <Input
                          key={i}
                          className="h-8 text-xs"
                          aria-label={`Label for copy ${i + 1}`}
                          maxLength={40}
                          value={config.copyLabels[i] ?? DEFAULT_COPY_LABELS[i] ?? ""}
                          onChange={(e) => {
                            const next = Array.from({ length: Math.max(config.copies, config.copyLabels.length) }, (_, k) =>
                              k === i ? e.target.value : config.copyLabels[k] ?? DEFAULT_COPY_LABELS[k] ?? ""
                            );
                            patch({ copyLabels: next });
                          }}
                        />
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-[var(--color-foreground)] font-semibold">Columns</CardTitle>
                </CardHeader>
                <CardContent className="p-4 pt-2 space-y-3">
                  <div className="flex flex-col gap-1.5 text-xs">
                    <label className="inline-flex items-center gap-1.5">
                      <input type="radio" name="pd-colmode" checked={config.columnsMode === "bill"} onChange={() => patch({ columnsMode: "bill" })} />
                      <span>Print the columns each bill was entered with</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5">
                      <input type="radio" name="pd-colmode" checked={config.columnsMode === "custom"} onChange={() => patch({ columnsMode: "custom" })} />
                      <span>Choose the columns for this template</span>
                    </label>
                  </div>
                  {config.columnsMode === "custom" && (
                    <>
                      <div className="overflow-x-auto border border-[var(--color-border)] rounded-[6px]">
                        <table className="w-full text-xs border-collapse">
                          <thead className="bg-[var(--color-surface-muted)] border-b border-[var(--color-border)]">
                            <tr>
                              <th className="p-2 text-left w-12">Print</th>
                              <th className="p-2 text-left">Heading</th>
                              <th className="p-2 text-right w-20">Width %</th>
                              <th className="p-2 text-right w-20">Order</th>
                            </tr>
                          </thead>
                          <tbody>
                            {columnRows.map((c, idx) => (
                              <tr key={c.key} className="border-b border-[var(--color-border)] last:border-0">
                                <td className="p-2">
                                  <input
                                    type="checkbox"
                                    aria-label={`Print ${c.label}`}
                                    checked={c.visible}
                                    onChange={(e) => setColumns(columnRows.map((x) => (x.key === c.key ? { ...x, visible: e.target.checked } : x)))}
                                  />
                                </td>
                                <td className="p-1.5">
                                  <Input
                                    className="h-8 text-xs min-w-[110px]"
                                    aria-label={`Heading for ${c.label}`}
                                    maxLength={40}
                                    value={c.label}
                                    onChange={(e) => setColumns(columnRows.map((x) => (x.key === c.key ? { ...x, label: e.target.value } : x)))}
                                  />
                                </td>
                                <td className="p-1.5">
                                  <Input
                                    className="h-8 text-xs tabular-nums-money"
                                    aria-label={`Width of ${c.label} in percent`}
                                    inputMode="numeric"
                                    placeholder="Auto"
                                    value={c.widthPct > 0 ? String(c.widthPct) : ""}
                                    onChange={(e) => {
                                      const n = Math.min(80, Math.max(0, Number.parseInt(e.target.value, 10) || 0));
                                      setColumns(columnRows.map((x) => (x.key === c.key ? { ...x, widthPct: n } : x)));
                                    }}
                                  />
                                </td>
                                <td className="p-1.5 text-right whitespace-nowrap">
                                  <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Move ${c.label} up`} disabled={idx === 0} onClick={() => moveColumn(idx, -1)}>
                                    <ArrowUp className="h-3.5 w-3.5" />
                                  </Button>
                                  <Button variant="ghost" size="icon" className="h-7 w-7" aria-label={`Move ${c.label} down`} disabled={idx === columnRows.length - 1} onClick={() => moveColumn(idx, 1)}>
                                    <ArrowDown className="h-3.5 w-3.5" />
                                  </Button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      {totalWidth > 95 && (
                        <p className="text-xs text-[var(--color-warning)]">
                          The widths add up to {totalWidth}%. Keep them at 95% or less, or leave some empty to size themselves.
                        </p>
                      )}
                    </>
                  )}
                  <div className="grid grid-cols-2 gap-3 items-end">
                    <div className="space-y-1">
                      <Label htmlFor="pd-minrows">Smallest number of rows</Label>
                      <Input
                        id="pd-minrows"
                        inputMode="numeric"
                        className="tabular-nums-money"
                        value={String(config.minRows)}
                        onChange={(e) => patch({ minRows: Math.min(40, Math.max(0, Number.parseInt(e.target.value, 10) || 0)) })}
                      />
                    </div>
                    <label className="inline-flex items-center gap-1.5 text-xs pb-2">
                      <input type="checkbox" checked={config.repeatHeader} onChange={(e) => patch({ repeatHeader: e.target.checked })} />
                      <span>Repeat the headings on every page</span>
                    </label>
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-[var(--color-foreground)] font-semibold">Branding</CardTitle>
                </CardHeader>
                <CardContent className="p-4 pt-2 space-y-3">
                  <div className="space-y-2">
                    {IMAGE_SLOTS.map((slot) => (
                      <div key={slot.key} className="flex items-center justify-between gap-2 text-xs">
                        <span className="w-32 shrink-0">{slot.label}</span>
                        {config[slot.key] ? (
                          <>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={config[slot.key]!} alt={`${slot.label} chosen`} className="h-8 max-w-24 object-contain border border-[var(--color-border)] bg-white" />
                            <Button size="sm" variant="outline" onClick={() => patch({ [slot.key]: null } as Partial<PrintTemplateConfig>)}>
                              Remove
                            </Button>
                          </>
                        ) : (
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            aria-label={`Choose ${slot.label.toLowerCase()}`}
                            className="text-xs max-w-[220px]"
                            onChange={(e) => {
                              pickImage(slot.key, e.target.files?.[0]);
                              e.target.value = "";
                            }}
                          />
                        )}
                      </div>
                    ))}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label htmlFor="pd-accent">Accent colour</Label>
                      <input
                        id="pd-accent"
                        type="color"
                        className="h-9 w-full rounded-[6px] border border-[var(--color-border)] bg-[var(--color-surface)]"
                        value={config.accentColor}
                        onChange={(e) => patch({ accentColor: e.target.value })}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="pd-wm">Watermark words</Label>
                      <Input id="pd-wm" maxLength={40} value={config.watermarkText} onChange={(e) => patch({ watermarkText: e.target.value })} />
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="pd-header">Line at the top</Label>
                    <Input id="pd-header" maxLength={200} value={config.headerText} onChange={(e) => patch({ headerText: e.target.value })} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="pd-footer">Line at the bottom</Label>
                    <Input id="pd-footer" maxLength={300} value={config.footerText} onChange={(e) => patch({ footerText: e.target.value })} />
                  </div>
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle className="text-[var(--color-foreground)] font-semibold">What to print</CardTitle>
                </CardHeader>
                <CardContent className="p-4 pt-2 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                    {BLOCK_LABELS.map((bl) => (
                      <label key={bl.key} className="inline-flex items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={config.blocks[bl.key]}
                          onChange={(e) => patch({ blocks: { ...config.blocks, [bl.key]: e.target.checked } })}
                        />
                        <span>{bl.label}</span>
                      </label>
                    ))}
                  </div>
                  {config.blocks.transportDetails && (
                    <div className="space-y-1.5 text-xs">
                      <div className="text-[var(--color-muted-foreground)]">Fields that go in the transport box:</div>
                      {(headerFields[voucherType] ?? []).length === 0 ? (
                        <p className="text-[var(--color-subtle-foreground)]">
                          Add bill fields such as Vehicle No. or Transport under Settings &gt; Customise &gt; Your fields first.
                        </p>
                      ) : (
                        <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                          {(headerFields[voucherType] ?? []).map((f) => (
                            <label key={f.key} className="inline-flex items-center gap-1.5">
                              <input
                                type="checkbox"
                                checked={config.transportFieldKeys.includes(f.key)}
                                onChange={(e) =>
                                  patch({
                                    transportFieldKeys: e.target.checked
                                      ? [...config.transportFieldKeys, f.key]
                                      : config.transportFieldKeys.filter((k) => k !== f.key),
                                  })
                                }
                              />
                              <span>{f.label}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  {config.blocks.terms && (
                    <div className="space-y-1">
                      <Label htmlFor="pd-terms">Terms</Label>
                      <Textarea id="pd-terms" rows={3} maxLength={1500} value={config.terms} onChange={(e) => patch({ terms: e.target.value })} />
                    </div>
                  )}
                </CardContent>
              </Card>

              <div className="flex items-center justify-end gap-2 sticky bottom-2">
                {dirty && <Badge variant="warning">Not saved yet</Badge>}
                <Button disabled={!dirty || busy === "save"} onClick={() => void save()}>
                  {busy === "save" ? "Saving..." : "Save template"}
                </Button>
              </div>
            </>
          )}
        </div>

        {/* -------------------------------- Preview ------------------------------- */}
        <div className="space-y-2 lg:sticky lg:top-4">
          <div className="flex items-center justify-between text-xs text-[var(--color-muted-foreground)]">
            <span>
              Preview: {usingSample ? "a sample bill (no bill of this kind saved yet)" : `your latest bill ${sheet.voucher.voucherNumber}`}
            </span>
            {config.copies > 1 && <span>First of {config.copies} copies</span>}
          </div>
          <div ref={previewBoxRef} className="overflow-auto rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface-muted)] p-3 max-h-[80vh]">
            <div className="border border-[var(--color-border)] w-fit mx-auto bg-white" style={{ zoom: previewZoom }}>
              <InvoiceSheet
                data={sheet}
                config={selected ? config : defaultPrintTemplateConfig()}
                copyLabel={selected && config.showCopyLabels ? config.copyLabels[0] ?? DEFAULT_COPY_LABELS[0] : undefined}
              />
            </div>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDelete}
        title="Delete this template?"
        description={`"${selected?.name ?? ""}" will be removed. Bills are not changed; they will print with the usual template instead.`}
        confirmLabel="Delete template"
        variant="danger"
        busy={busy === "delete"}
        onConfirm={() => {
          if (!selected) return;
          void post("delete", { action: "delete", id: selected.id }, "Template deleted.").then((res) => {
            setConfirmDelete(false);
            if (res) load(voucherType, res.templates.find((t) => t.voucherType === voucherType)?.id ?? null, res.templates);
          });
        }}
        onCancel={() => setConfirmDelete(false)}
      />
      <ConfirmDialog
        open={Boolean(pendingSwitch)}
        title="Leave without saving?"
        description="You have changes to this template that are not saved yet."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        variant="danger"
        onConfirm={() => {
          if (pendingSwitch) load(pendingSwitch.type, pendingSwitch.id);
          setPendingSwitch(null);
        }}
        onCancel={() => setPendingSwitch(null)}
      />
    </div>
  );
}

"use client";

import { printRolesOf, usualSalesTitle } from "@/lib/print/roles";
import { upiAmountForPrint } from "@/lib/print/template";
import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { InvoiceSheet } from "@/components/print/invoice-sheet";
import { DEFAULT_COPY_LABELS, pageCss } from "@/lib/print/template";
import type { PrintTemplateDTO } from "@/lib/services/print-templates";
import { en } from "@/lib/i18n/en";
import {
  amountInWordsINR,
  formatBps,
  formatDateDDMMYYYY,
  formatINR,
  formatQty,
  formatRate,
} from "@/lib/accounting/money";
import { buildUpiPaymentUri, generateQrMatrix, qrMatrixToSvgPath } from "@/lib/print/upi-qr";
import { INDIAN_STATES } from "@/lib/constants/gst";
import { DEFAULT_VOUCHER_TITLES } from "@/lib/customisation/defaults";
import {
  NUMERIC_COLUMN_KEYS,
  formatCustomValue,
  formatLineCell,
  parseVoucherMeta,
} from "@/lib/customisation/meta";

const STATE_NAME_MAP = new Map(INDIAN_STATES.map((s) => [s.code, s.name]));

type TemplateId = "a4_classic" | "a4_modern" | "thermal_80mm";

interface InvoicePrintProps {
  voucher: {
    id: string;
    partyBillNo?: string | null;
    partyBillDate?: string | null;
    voucherType: string;
    voucherNumber: string;
    voucherDate: string;
    dueDate: string | null;
    placeOfSupplyStateCode: string | null;
    taxableTotalPaise: number;
    cgstTotalPaise: number;
    sgstTotalPaise: number;
    igstTotalPaise: number;
    cessTotalPaise: number;
    roundOffPaise: number;
    grandTotalPaise: number;
    status: string;
    metadataJson: string | null;
    partyId: string | null;
  };
  business: {
    name: string;
    gstin: string | null;
    address: string | null;
    city: string | null;
    pincode: string | null;
    phone: string | null;
    bankName: string | null;
    bankAccountNo: string | null;
    bankIfsc: string | null;
    bankBranch: string | null;
    upiId: string | null;
    defaultTemplate: string;
    invoiceHeaderText: string | null;
    invoiceFooterText: string | null;
    invoiceWatermark: string | null;
  };
  party: {
    name: string;
    gstin: string | null;
    billingAddress: string | null;
    city: string | null;
    phone: string | null;
    stateCode: string;
  } | null;
  lines: Array<{
    id: string;
    lineNo: number;
    description: string | null;
    hsnSac: string | null;
    qtyMilli: number;
    rateTenK: number;
    discountPaise: number;
    taxableValuePaise: number;
    gstRateBps: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    lineTotalPaise: number;
    cessRateBps: number;
    taxability: string;
    isTaxInclusive: number;
    customValuesJson: string | null;
    unitCode: string | null;
    accountName: string | null;
  }>;
  initialPrintPrefs?: {
    template: TemplateId;
    showHsn: boolean;
    showDiscount: boolean;
    showTaxBreakup: boolean;
    showBankQr: boolean;
    headerText: string;
    footerText: string;
    watermark: string;
  };
  /** Templates saved in the print designer for this kind of bill, and the one to open with. */
  savedTemplates?: { templates: PrintTemplateDTO[]; selectedId: string | null; partyDefaultId: string | null };
  pendingPaise?: number | null;
  /** Feature switches as they are now, so a chosen layout leaves out columns of a switched-off feature. */
  features?: { gst?: boolean; batches?: boolean; godowns?: boolean; discounts?: boolean };
}

export function InvoicePrintClient({
  voucher,
  business,
  party,
  lines,
  initialPrintPrefs,
  savedTemplates,
  pendingPaise = null,
  features,
}: InvoicePrintProps) {
  const designed = savedTemplates?.templates ?? [];
  const [designedId, setDesignedId] = React.useState<string>(savedTemplates?.selectedId ?? "");
  const [partyDefaultId, setPartyDefaultId] = React.useState<string | null>(savedTemplates?.partyDefaultId ?? null);
  const [partyBusy, setPartyBusy] = React.useState(false);
  const [partyError, setPartyError] = React.useState<string | null>(null);
  const designedTemplate = designed.find((t) => t.id === designedId) ?? null;

  const savePartyDefault = async (templateId: string | null) => {
    if (!voucher.partyId) return;
    setPartyBusy(true);
    setPartyError(null);
    try {
      const res = await fetch("/api/print-templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "setPartyDefault", partyId: voucher.partyId, voucherType: voucher.voucherType, templateId }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        setPartyError(json.error ?? "Could not save. Please try again.");
        return;
      }
      setPartyDefaultId(templateId);
    } catch {
      setPartyError("Could not save. Check that the app is running and try again.");
    } finally {
      setPartyBusy(false);
    }
  };
  const [template, setTemplate] = React.useState<TemplateId>(
    initialPrintPrefs?.template ?? ((business.defaultTemplate as TemplateId) || "a4_classic")
  );
  const [showHsn, setShowHsn] = React.useState(initialPrintPrefs?.showHsn ?? true);
  const [showDiscount, setShowDiscount] = React.useState(initialPrintPrefs?.showDiscount ?? true);
  const [showTaxBreakup, setShowTaxBreakup] = React.useState(initialPrintPrefs?.showTaxBreakup ?? true);
  const [showBankQr, setShowBankQr] = React.useState(initialPrintPrefs?.showBankQr ?? true);
  const [headerText, setHeaderText] = React.useState(
    initialPrintPrefs?.headerText ?? (business.invoiceHeaderText ?? "")
  );
  const [footerText, setFooterText] = React.useState(
    initialPrintPrefs?.footerText ??
      (business.invoiceFooterText ?? "Subject to local jurisdiction. Thank you for your business.")
  );
  const [watermark, setWatermark] = React.useState(
    voucher.status === "cancelled"
      ? "CANCELLED"
      : (initialPrintPrefs?.watermark ?? (business.invoiceWatermark ?? ""))
  );
  const [savedIndicator, setSavedIndicator] = React.useState(false);
  const didMountPrefs = React.useRef(false);

  // P8: persist print template & tick-boxes per voucher type
  React.useEffect(() => {
    if (!didMountPrefs.current) {
      didMountPrefs.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      fetch("/api/settings/print-prefs", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          voucherType: voucher.voucherType,
          template,
          showHsn,
          showDiscount,
          showTaxBreakup,
          showBankQr,
          headerText,
          footerText,
          watermark: voucher.status === "cancelled" ? (initialPrintPrefs?.watermark ?? "") : watermark,
        }),
      })
        .then((r) => {
          if (r.ok) {
            setSavedIndicator(true);
            window.setTimeout(() => setSavedIndicator(false), 1800);
          }
        })
        .catch(() => {});
    }, 250);
    return () => window.clearTimeout(timer);
  }, [
    voucher.voucherType,
    voucher.status,
    template,
    showHsn,
    showDiscount,
    showTaxBreakup,
    showBankQr,
    headerText,
    footerText,
    watermark,
    initialPrintPrefs?.watermark,
  ]);

  const qr = React.useMemo(() => {
    // What is still to be received, and only on a bill the customer pays (the same rule as the designed layouts).
    const amountPaise = upiAmountForPrint(voucher.voucherType, voucher.grandTotalPaise, pendingPaise);
    if (!business.upiId || amountPaise === null) return null;
    const uri = buildUpiPaymentUri({
      upiId: business.upiId,
      payeeName: business.name,
      amountPaise,
      note: voucher.voucherNumber,
    });
    const matrix = generateQrMatrix(uri);
    if (!matrix) return null;
    return { size: matrix.length, path: qrMatrixToSvgPath(matrix), uri };
  }, [business.upiId, business.name, voucher.grandTotalPaise, voucher.voucherNumber, voucher.voucherType, pendingPaise]);

  const meta = React.useMemo(() => parseVoucherMeta(voucher.metadataJson), [voucher.metadataJson]);
  // A title the business chose for itself is printed; otherwise the usual heading.
  // Who issued the bill: us (sales side) or the supplier (a purchase is our record of their bill).
  const roles = printRolesOf(
    voucher,
    business,
    party,
    voucher.voucherType === "bill_of_supply"
      ? en.vouchers.types.bill_of_supply
      : voucher.voucherType === "credit_note"
        ? en.vouchers.types.credit_note
        : voucher.cgstTotalPaise + voucher.sgstTotalPaise + voucher.igstTotalPaise === 0
          ? usualSalesTitle(business)
          : en.vouchers.detail.taxInvoice,
    meta.title
  );
  const title = roles.title;

  const isThermal = template === "thermal_80mm";
  const isModern = template === "a4_modern";

  // Bills that remember their own columns print those columns; earlier bills print as they always did.
  const THERMAL_KEYS = new Set(["item", "description", "qty", "rate", "line_total"]);
  const printColumns = meta.columns
    ? meta.columns.filter((c) => {
        if (c.key.startsWith("cf:")) {
          const f = meta.lineFields.find((x) => x.key === c.key.slice(3));
          if (f && !f.showInPrint) return false;
          return !isThermal;
        }
        if (isThermal) return THERMAL_KEYS.has(c.key);
        if (c.key === "hsn_sac") return showHsn;
        if (c.key === "discount_pct" || c.key === "discount_amt") return showDiscount;
        return true;
      })
    : null;
  const isNumericColumn = (key: string) =>
    NUMERIC_COLUMN_KEYS.has(key) ||
    (key.startsWith("cf:") && meta.lineFields.find((f) => f.key === key.slice(3))?.fieldType === "number");
  const printedHeaderFields = meta.headerFields
    .filter((f) => f.showInPrint)
    .map((f) => ({ label: f.label, value: formatCustomValue(meta.customValues[f.key], f.fieldType) }))
    .filter((f) => f.value);
  const itemsTaxablePaise = lines.reduce((sum, l) => sum + l.taxableValuePaise, 0);
  const chargeRow = (c: (typeof meta.charges)[number], key: string) => (
    <div key={key} className="flex justify-between">
      <span>{c.effect === "deduct" ? `Less: ${c.name}` : c.name}</span>
      <span className="tabular-nums">
        {c.effect === "deduct" ? "-" : ""}
        {formatINR(c.amountPaise)}
      </span>
    </div>
  );

  return (
    <div className="space-y-4">
      {/* Controls (hidden on print) */}
      <div className="no-print flex flex-col gap-3 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={`/vouchers/${voucher.id}`}>
              <Button variant="ghost" size="sm">
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{en.common.back}</span>
              </Button>
            </Link>
            {designed.length > 0 && (
              <Select
                className="h-8 w-52 text-xs"
                aria-label="Print layout"
                value={designedId}
                onChange={(e) => setDesignedId(e.target.value)}
              >
                <option value="">Standard layout</option>
                {designed.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                    {t.isDefault ? " (usual)" : ""}
                  </option>
                ))}
              </Select>
            )}
            {designedTemplate && party && voucher.partyId && (
              <Button
                size="sm"
                variant="outline"
                disabled={partyBusy}
                onClick={() => void savePartyDefault(partyDefaultId === designedTemplate.id ? null : designedTemplate.id)}
              >
                {partyBusy
                  ? "Saving..."
                  : partyDefaultId === designedTemplate.id
                    ? `Stop always using this for ${party.name}`
                    : `Always use this for ${party.name}`}
              </Button>
            )}
            {!designedTemplate && (["a4_classic", "a4_modern", "thermal_80mm"] as const).map((t) => (
              <Button
                key={t}
                size="sm"
                variant={template === t ? "default" : "outline"}
                onClick={() => setTemplate(t)}
              >
                {t === "a4_classic"
                  ? en.vouchers.print.templateClassic
                  : t === "a4_modern"
                    ? en.vouchers.print.templateModern
                    : en.vouchers.print.templateThermal}
              </Button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {savedIndicator && (
              <span className="text-[11px] text-[var(--color-success)] font-medium">
                Saved for {voucher.voucherType.replace("_", " ")}
              </span>
            )}
            <Button size="sm" onClick={() => window.print()}>
              <Printer className="h-3.5 w-3.5" />
              <span>{en.vouchers.print.printNow}</span>
            </Button>
          </div>
        </div>

        {partyError && <div role="alert" className="text-xs text-[var(--color-danger)]">{partyError}</div>}
        {designedTemplate ? (
          <p className="text-xs text-[var(--color-muted-foreground)]">
            Printing with your saved layout &quot;{designedTemplate.name}&quot;
            {designedTemplate.config.copies > 1 ? `, ${designedTemplate.config.copies} copies` : ""}. Change it under{" "}
            <Link href="/settings/print" className="text-[var(--color-primary)] hover:underline">
              Settings &gt; Print designer
            </Link>
            .
          </p>
        ) : (
        <div className="flex flex-wrap items-center gap-4 text-xs">
          <label className="inline-flex items-center gap-1.5">
            <input type="checkbox" checked={showHsn} onChange={(e) => setShowHsn(e.target.checked)} />
            <span>{en.vouchers.print.showHsn}</span>
          </label>
          <label className="inline-flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={showDiscount}
              onChange={(e) => setShowDiscount(e.target.checked)}
            />
            <span>{en.vouchers.print.showDiscount}</span>
          </label>
          <label className="inline-flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={showTaxBreakup}
              onChange={(e) => setShowTaxBreakup(e.target.checked)}
            />
            <span>{en.vouchers.print.showTaxBreakup}</span>
          </label>
          <label className="inline-flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={showBankQr}
              onChange={(e) => setShowBankQr(e.target.checked)}
            />
            <span>{en.vouchers.print.showBankQr}</span>
          </label>
          <Input
            className="h-7 w-40 text-xs"
            placeholder={en.vouchers.print.headerText}
            value={headerText}
            onChange={(e) => setHeaderText(e.target.value)}
          />
          <Input
            className="h-7 w-36 text-xs"
            placeholder={en.vouchers.print.watermark}
            value={watermark}
            onChange={(e) => setWatermark(e.target.value)}
          />
          <Input
            className="h-7 w-56 text-xs"
            placeholder={en.vouchers.print.footerText}
            value={footerText}
            onChange={(e) => setFooterText(e.target.value)}
          />
        </div>
        )}
      </div>

      {designedTemplate && (
        <>
          <style>{pageCss(designedTemplate.config)}</style>
          <div className="overflow-x-auto">
            {Array.from({ length: designedTemplate.config.copies }, (_, i) => (
              <div key={i} className="print-copy mx-auto w-fit border border-[var(--color-border)] mb-4">
                <InvoiceSheet
                  data={{ voucher, business, party, lines, pendingPaise, features }}
                  config={designedTemplate.config}
                  copyLabel={
                    designedTemplate.config.showCopyLabels
                      ? designedTemplate.config.copyLabels[i] ?? DEFAULT_COPY_LABELS[i]
                      : undefined
                  }
                  pageBreakAfter={i < designedTemplate.config.copies - 1}
                />
              </div>
            ))}
          </div>
        </>
      )}

      {/* Printable Invoice Sheet */}
      {!designedTemplate && (
      <div
        className={
          isThermal
            ? "relative mx-auto w-[80mm] bg-white text-black border border-[var(--color-border)] p-3 text-[11px] leading-snug"
            : "relative mx-auto max-w-[210mm] bg-white text-black border border-[var(--color-border)] p-8 text-xs"
        }
      >
        {watermark && (
          <div className="pointer-events-none select-none fixed sm:absolute inset-0 flex items-center justify-center opacity-10">
            <span className="text-5xl font-bold tracking-widest -rotate-12 uppercase">
              {watermark}
            </span>
          </div>
        )}

        {headerText && (
          <div className="text-center text-[11px] text-slate-600 mb-2">{headerText}</div>
        )}

        {/* Header */}
        <div
          className={
            isThermal
              ? "text-center border-b border-dashed border-black pb-2 mb-2"
              : isModern
                ? "flex justify-between items-start pb-4 mb-4 border-b-2 border-[#0f5c6e]"
                : "flex justify-between items-start pb-3 mb-3 border border-black p-3"
          }
        >
          <div data-print-block="issuer">
            {roles.topHeading && <div className="font-semibold uppercase text-[10px] text-slate-600">{roles.topHeading}</div>}
            <div className={isThermal ? "text-sm font-bold" : "text-lg font-bold text-[#0f172a]"}>
              {roles.top.name}
            </div>
            {roles.top.lines.map((l, i) => (
              <div key={i} className={l.mono ? "font-mono text-[11px] mt-0.5" : "text-[11px] text-slate-700"}>{l.text}</div>
            ))}
          </div>

          <div className={isThermal ? "mt-1" : "text-right"}>
            <div
              className={
                isModern
                  ? "text-base font-bold uppercase tracking-wider text-[#0f5c6e]"
                  : "text-sm font-bold uppercase"
              }
            >
              {title}
            </div>
            {roles.numbers.map((n, i) =>
              i === 0 ? (
                <div key={i} className="font-semibold mt-1">
                  {n.label ? `${n.label}: ` : ""}
                  <span className="font-mono">{n.value}</span>
                </div>
              ) : (
                <div key={i}>
                  {n.label}: {n.value}
                </div>
              )
            )}
            {(voucher.placeOfSupplyStateCode ?? party?.stateCode) && (
              <div className="text-[11px]">
                Place of Supply:{" "}
                {(() => {
                  const code = voucher.placeOfSupplyStateCode ?? party?.stateCode ?? "";
                  const name = STATE_NAME_MAP.get(code);
                  return name ? `${code} - ${name}` : code;
                })()}
              </div>
            )}
          </div>
        </div>

        {/* Bill To */}
        {roles.second && (
          <div data-print-block="receiver" className={isThermal ? "border-b border-dashed border-black pb-2 mb-2" : "mb-4"}>
            <div className="font-semibold uppercase text-[10px] text-slate-600">{roles.secondHeading}</div>
            <div className="font-semibold">{roles.second.name}</div>
            {roles.second.lines.map((l, i) => (
              <div key={i} className={l.mono ? "font-mono text-[11px]" : "text-[11px]"}>{l.text}</div>
            ))}
          </div>
        )}

        {printedHeaderFields.length > 0 && (
          <div
            className={
              isThermal
                ? "border-b border-dashed border-black pb-2 mb-2 space-y-0.5"
                : "mb-4 grid grid-cols-3 gap-x-6 gap-y-1 text-[11px]"
            }
          >
            {printedHeaderFields.map((f) => (
              <div key={f.label}>
                <span className="text-slate-600">{f.label}: </span>
                <span className="font-medium">{f.value}</span>
              </div>
            ))}
          </div>
        )}

        {/* Line Table */}
        {printColumns ? (
          <table
            className={
              isThermal
                ? "w-full border-collapse text-[10px] mb-2"
                : "w-full border-collapse text-[11px] mb-4 border border-slate-300"
            }
          >
            <thead>
              <tr className={isModern ? "bg-[#e6f2f5] text-[#0f172a]" : "bg-slate-100"}>
                <th className="p-1.5 text-left border-b border-slate-300">#</th>
                {printColumns.map((c) => (
                  <th
                    key={c.key}
                    className={`p-1.5 border-b border-slate-300 ${isNumericColumn(c.key) ? "text-right" : "text-left"}`}
                  >
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.id} className="border-b border-slate-200">
                  <td className="p-1.5">{l.lineNo}</td>
                  {printColumns.map((c) => (
                    <td
                      key={c.key}
                      className={`p-1.5 ${
                        isNumericColumn(c.key)
                          ? `text-right tabular-nums ${c.key === "line_total" ? "font-medium" : ""}`
                          : c.key === "hsn_sac"
                            ? "font-mono"
                            : ""
                      }`}
                    >
                      {formatLineCell(c.key, l, meta.lineFields)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
        <table
          className={
            isThermal
              ? "w-full border-collapse text-[10px] mb-2"
              : "w-full border-collapse text-[11px] mb-4 border border-slate-300"
          }
        >
          <thead>
            <tr className={isModern ? "bg-[#e6f2f5] text-[#0f172a]" : "bg-slate-100"}>
              <th className="p-1.5 text-left border-b border-slate-300">#</th>
              <th className="p-1.5 text-left border-b border-slate-300">{en.vouchers.form.description}</th>
              {!isThermal && showHsn && (
                <th className="p-1.5 text-left border-b border-slate-300">{en.vouchers.form.hsn}</th>
              )}
              <th className="p-1.5 text-right border-b border-slate-300">{en.vouchers.form.qty}</th>
              <th className="p-1.5 text-right border-b border-slate-300">{en.vouchers.form.rate}</th>
              {!isThermal && showDiscount && (
                <th className="p-1.5 text-right border-b border-slate-300">{en.vouchers.form.discount}</th>
              )}
              {!isThermal && (
                <>
                  <th className="p-1.5 text-right border-b border-slate-300">{en.vouchers.form.taxable}</th>
                  <th className="p-1.5 text-right border-b border-slate-300">{en.vouchers.form.gst}</th>
                  <th className="p-1.5 text-right border-b border-slate-300">Tax Amt</th>
                </>
              )}
              <th className="p-1.5 text-right border-b border-slate-300">{en.vouchers.form.lineTotal}</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => {
              const lineTaxPaise = l.cgstPaise + l.sgstPaise + l.igstPaise;
              return (
                <tr key={l.id} className="border-b border-slate-200">
                  <td className="p-1.5">{l.lineNo}</td>
                  <td className="p-1.5">{l.description ?? "—"}</td>
                  {!isThermal && showHsn && <td className="p-1.5 font-mono">{l.hsnSac ?? "—"}</td>}
                  <td className="p-1.5 text-right tabular-nums">{formatQty(l.qtyMilli)}</td>
                  <td className="p-1.5 text-right tabular-nums">{formatRate(l.rateTenK)}</td>
                  {!isThermal && showDiscount && (
                    <td className="p-1.5 text-right tabular-nums">
                      {l.discountPaise > 0 ? formatINR(l.discountPaise, { showSymbol: false }) : "—"}
                    </td>
                  )}
                  {!isThermal && (
                    <>
                      <td className="p-1.5 text-right tabular-nums">
                        {formatINR(l.taxableValuePaise, { showSymbol: false })}
                      </td>
                      <td className="p-1.5 text-right tabular-nums">{formatBps(l.gstRateBps)}</td>
                      <td className="p-1.5 text-right tabular-nums">
                        {lineTaxPaise > 0 ? formatINR(lineTaxPaise, { showSymbol: false }) : "0.00"}
                      </td>
                    </>
                  )}
                  <td className="p-1.5 text-right tabular-nums font-medium">
                    {formatINR(l.lineTotalPaise, { showSymbol: false })}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        )}

        {/* Totals */}
        <div className={isThermal ? "border-t border-dashed border-black pt-2 space-y-1" : "flex justify-between items-start gap-6"}>
          {!isThermal && (
            <div className="flex-1 space-y-3">
              <div>
                <div className="text-[10px] font-semibold uppercase text-slate-600">
                  {en.vouchers.detail.amountInWords}
                </div>
                <div className="text-xs font-medium">{amountInWordsINR(voucher.grandTotalPaise)}</div>
              </div>

              {roles.issuedByUs && showBankQr && (business.bankAccountNo || qr) && (
                <div className="flex items-start gap-4 pt-2 border-t border-slate-200">
                  {business.bankAccountNo && (
                    <div className="text-[11px] space-y-0.5">
                      <div className="font-semibold">{en.vouchers.print.bankDetails}</div>
                      <div>{business.bankName}</div>
                      <div className="font-mono">A/c: {business.bankAccountNo}</div>
                      <div className="font-mono">IFSC: {business.bankIfsc}</div>
                      {business.bankBranch && <div>{business.bankBranch}</div>}
                    </div>
                  )}
                  {qr && (
                    <div className="text-center">
                      <svg
                        viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`}
                        className="w-24 h-24 bg-white border border-slate-200"
                        shapeRendering="crispEdges"
                        aria-label={en.vouchers.print.scanToPay}
                      >
                        <path d={qr.path} fill="#000000" />
                      </svg>
                      <div className="text-[9px] text-slate-600 mt-0.5">
                        {en.vouchers.print.scanToPay}
                        <a href={qr.uri} className="block underline text-[#0f5c6e]">
                          Pay by UPI
                        </a>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className={isThermal ? "w-full space-y-1" : "w-64 space-y-1"}>
            {meta.charges.some((c) => c.timing === "before_tax") && (
              <div className="flex justify-between">
                <span>Items</span>
                <span className="tabular-nums">{formatINR(itemsTaxablePaise)}</span>
              </div>
            )}
            {meta.charges.filter((c) => c.timing === "before_tax").map((c, i) => chargeRow(c, `b${i}`))}
            <div className="flex justify-between">
              <span>{en.vouchers.form.taxableTotal}</span>
              <span className="tabular-nums">{formatINR(voucher.taxableTotalPaise)}</span>
            </div>
            {showTaxBreakup && voucher.cgstTotalPaise > 0 && (
              <div className="flex justify-between">
                <span>{en.vouchers.form.cgst}</span>
                <span className="tabular-nums">{formatINR(voucher.cgstTotalPaise)}</span>
              </div>
            )}
            {showTaxBreakup && voucher.sgstTotalPaise > 0 && (
              <div className="flex justify-between">
                <span>{en.vouchers.form.sgst}</span>
                <span className="tabular-nums">{formatINR(voucher.sgstTotalPaise)}</span>
              </div>
            )}
            {showTaxBreakup && voucher.igstTotalPaise > 0 && (
              <div className="flex justify-between">
                <span>{en.vouchers.form.igst}</span>
                <span className="tabular-nums">{formatINR(voucher.igstTotalPaise)}</span>
              </div>
            )}
            {voucher.cessTotalPaise > 0 && (
              <div className="flex justify-between">
                <span>{en.vouchers.form.cess}</span>
                <span className="tabular-nums">{formatINR(voucher.cessTotalPaise)}</span>
              </div>
            )}
            {meta.charges.filter((c) => c.timing !== "before_tax").map((c, i) => chargeRow(c, `a${i}`))}
            {voucher.roundOffPaise !== 0 && (
              <div className="flex justify-between">
                <span>{en.vouchers.form.roundOff}</span>
                <span className="tabular-nums">{formatINR(voucher.roundOffPaise)}</span>
              </div>
            )}
            <div className="flex justify-between font-bold text-sm border-t border-black pt-1">
              <span>{en.vouchers.form.grandTotal}</span>
              <span className="tabular-nums">{formatINR(voucher.grandTotalPaise)}</span>
            </div>
          </div>
        </div>

        {/* Thermal QR & Footer */}
        {isThermal && showBankQr && qr && (
          <div className="mt-3 text-center">
            <svg
              viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`}
              className="w-24 h-24 mx-auto bg-white"
              shapeRendering="crispEdges"
            >
              <path d={qr.path} fill="#000000" />
            </svg>
            <div className="text-[9px]">{en.vouchers.print.scanToPay}</div>
            <a href={qr.uri} className="text-[9px] underline">
              Pay by UPI
            </a>
          </div>
        )}

        <div className={isThermal ? "mt-3 text-center text-[10px]" : "mt-8 flex justify-between items-end pt-4 border-t border-slate-200"}>
          <div className="text-[11px] text-slate-600">{footerText}</div>
          {!isThermal && roles.issuedByUs && (
            <div className="text-right">
              <div className="text-[11px] font-semibold">For {business.name}</div>
              <div className="h-10" />
              <div className="text-[10px] text-slate-600 border-t border-slate-400 pt-1">
                {en.vouchers.print.authorizedSignatory}
              </div>
            </div>
          )}
        </div>
      </div>
      )}
    </div>
  );
}

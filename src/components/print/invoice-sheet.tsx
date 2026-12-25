"use client";

import { printRolesOf, usualSalesTitle } from "@/lib/print/roles";
import * as React from "react";
import { en } from "@/lib/i18n/en";
import { amountInWordsINR, formatBps, formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money";
import { buildUpiPaymentUri, generateQrMatrix, qrMatrixToSvgPath } from "@/lib/print/upi-qr";
import { INDIAN_STATES } from "@/lib/constants/gst";
import { DEFAULT_VOUCHER_TITLES } from "@/lib/customisation/defaults";
import {
  NUMERIC_COLUMN_KEYS,
  formatCustomValue,
  formatLineCell,
  parseVoucherMeta,
  type ColumnSnapshot,
} from "@/lib/customisation/meta";
import {
  buildHsnSummary,
  computeYouSavedPaise,
  isThermalPaper,
  paddingRowCount,
  paperSizeMm,
  billCarriesOf,
  resolvePrintColumns,
  upiAmountForPrint,
  type PrintFeatureSwitches,
  type PrintTemplateConfig,
} from "@/lib/print/template";

const STATE_NAME_MAP = new Map(INDIAN_STATES.map((s) => [s.code, s.name]));

export interface SheetVoucher {
  id: string;
  /** The supplier's own bill number and date, printed on a purchase record. */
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
}

export interface SheetBusiness {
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
}

export interface SheetParty {
  name: string;
  gstin: string | null;
  billingAddress: string | null;
  city: string | null;
  phone: string | null;
  stateCode: string;
}

export interface SheetLine {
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
}

export interface SheetData {
  voucher: SheetVoucher;
  business: SheetBusiness;
  party: SheetParty | null;
  lines: SheetLine[];
  /** How much of the bill is still to be received or paid; null when the bill has no open-bill record. */
  pendingPaise: number | null;
  /** Feature switches as they are now; columns of a switched-off feature are not printed from a chosen layout. */
  features?: PrintFeatureSwitches;
}

/** The line table every bill printed with before bills remembered their own columns. */
const EARLIER_PRINT_COLUMNS: readonly ColumnSnapshot[] = [
  { key: "description", label: en.vouchers.form.description },
  { key: "hsn_sac", label: en.vouchers.form.hsn },
  { key: "qty", label: en.vouchers.form.qty },
  { key: "rate", label: en.vouchers.form.rate },
  { key: "discount_amt", label: en.vouchers.form.discount },
  { key: "taxable_value", label: en.vouchers.form.taxable },
  { key: "gst_pct", label: en.vouchers.form.gst },
  { key: "tax_amount", label: "Tax Amt" },
  { key: "line_total", label: en.vouchers.form.lineTotal },
];

const FONT_PX = { small: 10, medium: 11.5, large: 13 } as const;

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 12, fontWeight: bold ? 700 : 400 }}>
      <span>{label}</span>
      <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{value}</span>
    </div>
  );
}

/**
 * One printed bill, laid out entirely from a saved template. Used by the print page (once per
 * copy) and by the live preview in the print designer.
 */
export function InvoiceSheet({
  data,
  config,
  copyLabel,
  pageBreakAfter = false,
}: {
  data: SheetData;
  config: PrintTemplateConfig;
  copyLabel?: string;
  pageBreakAfter?: boolean;
}) {
  const { voucher, business, party, lines } = data;
  const meta = React.useMemo(() => parseVoucherMeta(voucher.metadataJson), [voucher.metadataJson]);
  const thermal = isThermalPaper(config.paper);
  const { widthMm } = paperSizeMm(config);
  const accent = config.accentColor;
  const b = config.blocks;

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

  const columns = resolvePrintColumns(config, meta, EARLIER_PRINT_COLUMNS, data.features, billCarriesOf(voucher, lines));
  const isNumeric = (key: string) =>
    NUMERIC_COLUMN_KEYS.has(key) ||
    key === "tax_amount" ||
    (key.startsWith("cf:") && meta.lineFields.find((f) => f.key === key.slice(3))?.fieldType === "number");
  const cell = (key: string, l: SheetLine): string => {
    if (key === "tax_amount") return formatINR(l.cgstPaise + l.sgstPaise + l.igstPaise, { showSymbol: false });
    return formatLineCell(key, l, meta.lineFields);
  };

  const transportKeys = new Set(config.transportFieldKeys);
  const allHeaderFields = meta.headerFields
    .filter((f) => f.showInPrint)
    .map((f) => ({ key: f.key, label: f.label, value: formatCustomValue(meta.customValues[f.key], f.fieldType) }))
    .filter((f) => f.value);
  const transportFields = b.transportDetails ? allHeaderFields.filter((f) => transportKeys.has(f.key)) : [];
  const headerFields = b.customHeaderFields
    ? allHeaderFields.filter((f) => !(b.transportDetails && transportKeys.has(f.key)))
    : [];

  const qr = React.useMemo(() => {
    // The code asks for what is still to be received, and only on a bill the customer pays.
    const amountPaise = upiAmountForPrint(voucher.voucherType, voucher.grandTotalPaise, data.pendingPaise);
    if (!b.upiQr || !business.upiId || amountPaise === null) return null;
    const uri = buildUpiPaymentUri({
      upiId: business.upiId,
      payeeName: business.name,
      amountPaise,
      note: voucher.voucherNumber,
    });
    const matrix = generateQrMatrix(uri);
    return matrix ? { size: matrix.length, path: qrMatrixToSvgPath(matrix), uri } : null;
  }, [b.upiQr, business.upiId, business.name, voucher.grandTotalPaise, voucher.voucherNumber, voucher.voucherType, data.pendingPaise]);

  const itemsTaxablePaise = lines.reduce((sum, l) => sum + l.taxableValuePaise, 0);
  const hsnRows = b.hsnSummary && !thermal ? buildHsnSummary(lines) : [];
  const youSaved = b.youSaved ? computeYouSavedPaise(lines, meta.charges) : 0;
  const padRows = paddingRowCount(lines.length, config.minRows);
  const watermarkText = voucher.status === "cancelled" ? "CANCELLED" : config.watermarkText;
  const pos = voucher.placeOfSupplyStateCode ?? party?.stateCode ?? "";
  const showReceived = b.receivedBalance && data.pendingPaise !== null;
  const border = "1px solid #cbd5e1";
  const td: React.CSSProperties = { padding: thermal ? "2px 3px" : "4px 6px", verticalAlign: "top" };

  const chargeRow = (c: (typeof meta.charges)[number], key: string) => (
    <Row
      key={key}
      label={c.effect === "deduct" ? `Less: ${c.name}` : c.name}
      value={`${c.effect === "deduct" ? "-" : ""}${formatINR(c.amountPaise)}`}
    />
  );

  return (
    <div
      className="invoice-sheet"
      data-paper={config.paper}
      style={{
        position: "relative",
        width: `${widthMm}mm`,
        maxWidth: "100%",
        margin: "0 auto",
        background: "#ffffff",
        color: "#000000",
        padding: thermal ? "2mm" : "8mm",
        fontSize: FONT_PX[config.fontSize] * (thermal ? 0.9 : 1),
        lineHeight: 1.35,
        boxSizing: "border-box",
        breakAfter: pageBreakAfter ? "page" : "auto",
        pageBreakAfter: pageBreakAfter ? "always" : "auto",
        overflow: "hidden",
      }}
    >
      {(watermarkText || config.watermarkImage) && (
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            opacity: 0.1,
            pointerEvents: "none",
          }}
        >
          {config.watermarkImage && voucher.status !== "cancelled" ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={config.watermarkImage} alt="" style={{ maxWidth: "60%", maxHeight: "60%" }} />
          ) : (
            <span style={{ fontSize: "4em", fontWeight: 700, letterSpacing: "0.1em", transform: "rotate(-12deg)", textTransform: "uppercase" }}>
              {watermarkText}
            </span>
          )}
        </div>
      )}

      {copyLabel && (
        <div style={{ textAlign: "right", fontSize: "0.85em", fontWeight: 600, textTransform: "uppercase", marginBottom: 2 }}>
          {copyLabel}
        </div>
      )}

      {config.headerImage && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={config.headerImage} alt="" style={{ width: "100%", maxHeight: "40mm", objectFit: "contain", marginBottom: 6 }} />
      )}
      {config.headerText && (
        <div style={{ textAlign: "center", color: "#475569", marginBottom: 4 }}>{config.headerText}</div>
      )}

      {/* Seller and bill details */}
      <div
        style={{
          display: thermal ? "block" : "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 12,
          textAlign: thermal ? "center" : "left",
          paddingBottom: 6,
          marginBottom: 6,
          borderBottom: thermal ? "1px dashed #000" : `2px solid ${accent}`,
        }}
      >
        <div style={{ display: thermal ? "block" : "flex", gap: 10, alignItems: "flex-start" }}>
          {config.logo && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={config.logo} alt="" style={{ height: thermal ? "12mm" : "18mm", maxWidth: "40mm", objectFit: "contain" }} />
          )}
          <div data-print-block="issuer">
            {roles.topHeading && (
              <div style={{ fontSize: "0.85em", fontWeight: 600, textTransform: "uppercase", color: "#475569" }}>{roles.topHeading}</div>
            )}
            <div style={{ fontSize: thermal ? "1.25em" : "1.6em", fontWeight: 700 }}>{roles.top.name}</div>
            {roles.top.lines.map((l, i) => (
              <div key={i} style={l.mono ? { fontFamily: "monospace" } : undefined}>{l.text}</div>
            ))}
          </div>
        </div>
        <div style={{ textAlign: thermal ? "center" : "right", marginTop: thermal ? 4 : 0 }}>
          <div style={{ fontSize: "1.25em", fontWeight: 700, textTransform: "uppercase", color: accent }}>{title}</div>
          {roles.numbers.map((n, i) =>
            i === 0 ? (
              <div key={i} style={{ fontFamily: "monospace", fontWeight: 600 }}>
                {n.label ? <span style={{ fontFamily: "inherit" }}>{n.label}: </span> : null}
                {n.value}
              </div>
            ) : (
              <div key={i}>
                {n.label}: {n.value}
              </div>
            )
          )}
          {pos && (
            <div>
              Place of Supply: {STATE_NAME_MAP.get(pos) ? `${pos} - ${STATE_NAME_MAP.get(pos)}` : pos}
            </div>
          )}
        </div>
      </div>

      {roles.second && (
        <div style={{ marginBottom: 6 }} data-print-block="receiver">
          <div style={{ fontSize: "0.85em", fontWeight: 600, textTransform: "uppercase", color: "#475569" }}>{roles.secondHeading}</div>
          <div style={{ fontWeight: 600 }}>{roles.second.name}</div>
          {roles.second.lines.map((l, i) => (
            <div key={i} style={l.mono ? { fontFamily: "monospace" } : undefined}>{l.text}</div>
          ))}
        </div>
      )}

      {headerFields.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: thermal ? "1fr" : "repeat(3, 1fr)", gap: "2px 16px", marginBottom: 6 }}>
          {headerFields.map((f) => (
            <div key={f.key}>
              <span style={{ color: "#475569" }}>{f.label}: </span>
              <span style={{ fontWeight: 500 }}>{f.value}</span>
            </div>
          ))}
        </div>
      )}

      {transportFields.length > 0 && (
        <div style={{ border, padding: "4px 6px", marginBottom: 6 }}>
          <div style={{ fontSize: "0.85em", fontWeight: 600, textTransform: "uppercase", color: "#475569" }}>Transport details</div>
          <div style={{ display: "grid", gridTemplateColumns: thermal ? "1fr" : "repeat(3, 1fr)", gap: "2px 16px" }}>
            {transportFields.map((f) => (
              <div key={f.key}>
                <span style={{ color: "#475569" }}>{f.label}: </span>
                <span style={{ fontWeight: 500 }}>{f.value}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Items. The heading row repeats on every printed page when the template says so. */}
      <table style={{ width: "100%", borderCollapse: "collapse", marginBottom: 8, border: thermal ? "none" : border }}>
        <thead style={{ display: config.repeatHeader ? "table-header-group" : "table-row-group" }}>
          <tr style={{ background: thermal ? "transparent" : `${accent}1f` }}>
            <th style={{ ...td, textAlign: "left", borderBottom: border, width: "5%" }}>#</th>
            {columns.map((c) => (
              <th
                key={c.key}
                style={{
                  ...td,
                  textAlign: isNumeric(c.key) ? "right" : "left",
                  borderBottom: border,
                  width: c.widthPct > 0 ? `${c.widthPct}%` : undefined,
                }}
              >
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.id} style={{ borderBottom: "1px solid #e2e8f0", breakInside: "avoid", pageBreakInside: "avoid" }}>
              <td style={td}>{l.lineNo}</td>
              {columns.map((c) => (
                <td
                  key={c.key}
                  style={{
                    ...td,
                    textAlign: isNumeric(c.key) ? "right" : "left",
                    fontVariantNumeric: isNumeric(c.key) ? "tabular-nums" : undefined,
                    fontWeight: c.key === "line_total" ? 600 : 400,
                    fontFamily: c.key === "hsn_sac" ? "monospace" : undefined,
                    // Numbers listed under the item keep their own lines.
                    whiteSpace: c.key === "item" || c.key === "description" ? "pre-line" : undefined,
                  }}
                >
                  {cell(c.key, l)}
                </td>
              ))}
            </tr>
          ))}
          {Array.from({ length: padRows }, (_, i) => (
            <tr key={`pad-${i}`} className="sheet-pad-row" style={{ borderBottom: "1px solid #f1f5f9" }}>
              <td style={td}>&nbsp;</td>
              {columns.map((c) => (
                <td key={c.key} style={td}></td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>

      {/* Totals stay together, after the last line, so they land on the last page. */}
      <div
        className="sheet-totals"
        style={{
          display: thermal ? "block" : "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 16,
          breakInside: "avoid",
          pageBreakInside: "avoid",
          borderTop: thermal ? "1px dashed #000" : "none",
          paddingTop: thermal ? 4 : 0,
        }}
      >
        {!thermal && (
          <div style={{ flex: 1, minWidth: 0 }}>
            {b.amountInWords && (
              <div style={{ marginBottom: 6 }}>
                <div style={{ fontSize: "0.85em", fontWeight: 600, textTransform: "uppercase", color: "#475569" }}>
                  {en.vouchers.detail.amountInWords}
                </div>
                <div style={{ fontWeight: 500 }}>{amountInWordsINR(voucher.grandTotalPaise)}</div>
              </div>
            )}
            {roles.issuedByUs && ((b.bankDetails && business.bankAccountNo) || qr) && (
              <div style={{ display: "flex", gap: 14, alignItems: "flex-start", paddingTop: 4, borderTop: "1px solid #e2e8f0" }}>
                {b.bankDetails && business.bankAccountNo && (
                  <div>
                    <div style={{ fontWeight: 600 }}>{en.vouchers.print.bankDetails}</div>
                    <div>{business.bankName}</div>
                    <div style={{ fontFamily: "monospace" }}>A/c: {business.bankAccountNo}</div>
                    <div style={{ fontFamily: "monospace" }}>IFSC: {business.bankIfsc}</div>
                    {business.bankBranch && <div>{business.bankBranch}</div>}
                  </div>
                )}
                {qr && (
                  <div style={{ textAlign: "center" }}>
                    <svg
                      viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`}
                      style={{ width: "24mm", height: "24mm", background: "#fff", border: "1px solid #e2e8f0" }}
                      shapeRendering="crispEdges"
                      aria-label={en.vouchers.print.scanToPay}
                    >
                      <path d={qr.path} fill="#000000" />
                    </svg>
                    <div style={{ fontSize: "0.8em", color: "#475569" }}>{en.vouchers.print.scanToPay}</div>
                    <a href={qr.uri} style={{ fontSize: "0.8em", color: accent, textDecoration: "underline" }}>
                      Pay by UPI
                    </a>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <div style={{ width: thermal ? "100%" : "38%", minWidth: thermal ? undefined : "58mm" }}>
          {meta.charges.some((c) => c.timing === "before_tax") && <Row label="Items" value={formatINR(itemsTaxablePaise)} />}
          {meta.charges.filter((c) => c.timing === "before_tax").map((c, i) => chargeRow(c, `b${i}`))}
          <Row label={en.vouchers.form.taxableTotal} value={formatINR(voucher.taxableTotalPaise)} />
          {b.taxBreakup && voucher.cgstTotalPaise > 0 && <Row label={en.vouchers.form.cgst} value={formatINR(voucher.cgstTotalPaise)} />}
          {b.taxBreakup && voucher.sgstTotalPaise > 0 && <Row label={en.vouchers.form.sgst} value={formatINR(voucher.sgstTotalPaise)} />}
          {b.taxBreakup && voucher.igstTotalPaise > 0 && <Row label={en.vouchers.form.igst} value={formatINR(voucher.igstTotalPaise)} />}
          {!b.taxBreakup && voucher.cgstTotalPaise + voucher.sgstTotalPaise + voucher.igstTotalPaise > 0 && (
            <Row label="GST" value={formatINR(voucher.cgstTotalPaise + voucher.sgstTotalPaise + voucher.igstTotalPaise)} />
          )}
          {voucher.cessTotalPaise > 0 && <Row label={en.vouchers.form.cess} value={formatINR(voucher.cessTotalPaise)} />}
          {meta.charges.filter((c) => c.timing !== "before_tax").map((c, i) => chargeRow(c, `a${i}`))}
          {voucher.roundOffPaise !== 0 && <Row label={en.vouchers.form.roundOff} value={formatINR(voucher.roundOffPaise)} />}
          <div style={{ borderTop: "1px solid #000", marginTop: 2, paddingTop: 2, fontSize: "1.15em" }}>
            <Row label={en.vouchers.form.grandTotal} value={formatINR(voucher.grandTotalPaise)} bold />
          </div>
          {showReceived && (
            <>
              <Row label="Received" value={formatINR(voucher.grandTotalPaise - (data.pendingPaise ?? 0))} />
              <Row label="Balance" value={formatINR(data.pendingPaise ?? 0)} bold />
            </>
          )}
          {youSaved > 0 && (
            <div style={{ marginTop: 4, textAlign: "center", fontWeight: 600, color: accent }}>
              You saved {formatINR(youSaved)}
            </div>
          )}
        </div>
      </div>

      {thermal && qr && (
        <div style={{ marginTop: 6, textAlign: "center" }}>
          <svg viewBox={`-2 -2 ${qr.size + 4} ${qr.size + 4}`} style={{ width: "24mm", height: "24mm" }} shapeRendering="crispEdges">
            <path d={qr.path} fill="#000000" />
          </svg>
          <div style={{ fontSize: "0.8em" }}>{en.vouchers.print.scanToPay}</div>
          <a href={qr.uri} style={{ fontSize: "0.8em", color: "#000", textDecoration: "underline" }}>
            Pay by UPI
          </a>
        </div>
      )}

      {hsnRows.length > 0 && (
        <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 8, border, breakInside: "avoid", pageBreakInside: "avoid" }}>
          <thead>
            <tr style={{ background: `${accent}1f` }}>
              {["HSN/SAC", "GST %", "Taxable", "CGST", "SGST", "IGST", "Total Tax"].map((h, i) => (
                <th key={h} style={{ ...td, textAlign: i === 0 ? "left" : "right", borderBottom: border }}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {hsnRows.map((r) => (
              <tr key={`${r.hsnSac}-${r.gstRateBps}`} style={{ borderBottom: "1px solid #e2e8f0" }}>
                <td style={{ ...td, fontFamily: "monospace" }}>{r.hsnSac || "—"}</td>
                {[formatBps(r.gstRateBps), r.taxablePaise, r.cgstPaise, r.sgstPaise, r.igstPaise, r.totalTaxPaise].map((v, i) => (
                  <td key={i} style={{ ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                    {typeof v === "number" ? formatINR(v, { showSymbol: false }) : v}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {b.terms && config.terms.trim() && (
        <div style={{ marginTop: 8, breakInside: "avoid", pageBreakInside: "avoid" }}>
          <div style={{ fontSize: "0.85em", fontWeight: 600, textTransform: "uppercase", color: "#475569" }}>Terms</div>
          <div style={{ whiteSpace: "pre-wrap" }}>{config.terms}</div>
        </div>
      )}

      <div
        style={{
          marginTop: thermal ? 6 : 18,
          display: thermal ? "block" : "flex",
          justifyContent: "space-between",
          alignItems: "flex-end",
          textAlign: thermal ? "center" : "left",
          gap: 12,
          paddingTop: 6,
          borderTop: "1px solid #e2e8f0",
          breakInside: "avoid",
          pageBreakInside: "avoid",
        }}
      >
        <div style={{ color: "#475569" }}>{config.footerText}</div>
        {!thermal && roles.issuedByUs && (
          <div style={{ textAlign: "right" }}>
            <div style={{ fontWeight: 600 }}>For {business.name}</div>
            {config.signatureImage ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={config.signatureImage} alt="" style={{ height: "14mm", maxWidth: "45mm", objectFit: "contain", marginLeft: "auto" }} />
            ) : (
              <div style={{ height: "12mm" }} />
            )}
            <div style={{ fontSize: "0.85em", color: "#475569", borderTop: "1px solid #94a3b8", paddingTop: 2 }}>
              {en.vouchers.print.authorizedSignatory}
            </div>
          </div>
        )}
      </div>

      {config.footerImage && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={config.footerImage} alt="" style={{ width: "100%", maxHeight: "30mm", objectFit: "contain", marginTop: 6 }} />
      )}
    </div>
  );
}

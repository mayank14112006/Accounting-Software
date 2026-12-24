import { printRolesOf, usualSalesTitle } from "./roles.ts";
import { amountInWordsINR, formatBps, formatDateDDMMYYYY, formatINR, formatQty, formatRate } from "../accounting/money.ts";
import { DEFAULT_VOUCHER_TITLES } from "../customisation/defaults.ts";
import { parseVoucherMeta } from "../customisation/meta.ts";
import { PdfDoc, fitText, wrapText } from "./pdf.ts";
import { buildUpiPaymentUri, generateQrMatrix } from "./upi-qr.ts";

const money = (paise: number) => formatINR(paise, { showSymbol: false });
const LEFT = 40;
const RIGHT = 555;
const BOTTOM = 790;

export interface BillPdfInput {
  voucher: {
    voucherType: string;
    voucherNumber: string;
    voucherDate: string;
    dueDate: string | null;
    /** The supplier's own bill number and date, printed on a purchase record. */
    partyBillNo?: string | null;
    partyBillDate?: string | null;
    status: string;
    taxableTotalPaise: number;
    cgstTotalPaise: number;
    sgstTotalPaise: number;
    igstTotalPaise: number;
    cessTotalPaise: number;
    roundOffPaise: number;
    grandTotalPaise: number;
    metadataJson: string | null;
  };
  business: {
    name: string;
    gstin: string | null;
    address: string | null;
    city: string | null;
    pincode: string | null;
    phone: string | null;
    upiId: string | null;
    bankName?: string | null;
    bankAccountNo?: string | null;
    bankIfsc?: string | null;
  };
  party: { name: string; gstin: string | null; billingAddress: string | null; city: string | null; phone: string | null } | null;
  lines: ReadonlyArray<{
    lineNo: number;
    description: string | null;
    hsnSac: string | null;
    qtyMilli: number;
    rateTenK: number;
    gstRateBps: number;
    taxableValuePaise: number;
    lineTotalPaise: number;
    unitCode: string | null;
  }>;
  /** Still to be received on this bill; null when the bill has no open-bill record. */
  pendingPaise: number | null;
}

function businessHeader(doc: PdfDoc, b: BillPdfInput["business"]): number {
  let y = 52;
  doc.text(LEFT, y, b.name, { size: 16, bold: true });
  y += 14;
  for (const line of [b.address, [b.city, b.pincode].filter(Boolean).join(" - "), b.gstin ? `GSTIN: ${b.gstin}` : "", b.phone ? `Ph: ${b.phone}` : ""]) {
    if (!line) continue;
    doc.text(LEFT, y, fitText(line, 300, 9), { size: 9, gray: 0.25 });
    y += 11;
  }
  return y;
}

/** Draws a UPI QR code with a tappable "Pay by UPI" link. Returns true when something was drawn. */
function upiBlock(doc: PdfDoc, x: number, y: number, b: BillPdfInput["business"], amountPaise: number, note: string): boolean {
  if (!b.upiId || amountPaise <= 0) return false;
  const uri = buildUpiPaymentUri({ upiId: b.upiId, payeeName: b.name, amountPaise, note });
  const matrix = generateQrMatrix(uri);
  if (matrix) doc.qr(x, y, 78, matrix);
  const textX = matrix ? x + 88 : x;
  doc.text(textX, y + 12, "Pay by UPI", { size: 10, bold: true });
  doc.text(textX, y + 25, `Amount: Rs. ${money(amountPaise)}`, { size: 9 });
  doc.text(textX, y + 37, `UPI ID: ${b.upiId}`, { size: 9 });
  doc.text(textX, y + 51, "Tap here to pay on your phone", { size: 9, gray: 0.2 });
  doc.line(textX, y + 53, textX + 128, y + 53, { gray: 0.2 });
  doc.link(textX, y + 42, 130, 14, uri);
  if (matrix) doc.link(x, y, 78, 78, uri);
  return true;
}

/** A sales or purchase bill as a PDF file. */
export function buildBillPdf(input: BillPdfInput): Buffer {
  const { voucher: v, business, party, lines } = input;
  const meta = parseVoucherMeta(v.metadataJson);
  const doc = new PdfDoc();
  // Who issued the bill: us (sales side) or the supplier (a purchase is our record of their bill).
  const roles = printRolesOf(v, business, party, v.voucherType === "sales" ? (Number(v.cgstTotalPaise ?? 0) + Number(v.sgstTotalPaise ?? 0) + Number(v.igstTotalPaise ?? 0) === 0 ? usualSalesTitle(business) : "Tax Invoice") : (DEFAULT_VOUCHER_TITLES[v.voucherType] ?? "Bill"), meta.title);
  const title = roles.title;

  let y = 52;
  if (roles.topHeading) {
    doc.text(LEFT, y - 12, roles.topHeading.toUpperCase(), { size: 8, bold: true, gray: 0.4 });
  }
  doc.text(LEFT, y, fitText(roles.top.name, 300, 16, true), { size: 16, bold: true });
  y += 14;
  for (const line of roles.top.lines) {
    doc.text(LEFT, y, fitText(line.text, 300, 9), { size: 9, gray: 0.25 });
    y += 11;
  }
  doc.text(RIGHT, 52, title.toUpperCase(), { size: 13, bold: true, align: "right" });
  let ny = 68;
  roles.numbers.forEach((n, i) => {
    doc.text(RIGHT, ny, n.label ? `${n.label}: ${n.value}` : n.value, { size: i === 0 ? 11 : 9, bold: i === 0, align: "right" });
    ny += i === 0 ? 13 : 11;
  });
  if (v.status === "cancelled") doc.text(RIGHT, ny + 3, "CANCELLED", { size: 12, bold: true, align: "right", gray: 0.4 });
  y = Math.max(y, ny + 6) + 6;
  doc.line(LEFT, y, RIGHT, y, { gray: 0.2, width: 1 });
  y += 16;

  if (roles.second) {
    doc.text(LEFT, y, roles.secondHeading.toUpperCase(), { size: 8, bold: true, gray: 0.4 });
    y += 12;
    doc.text(LEFT, y, fitText(roles.second.name, 400, 10, true), { size: 10, bold: true });
    y += 12;
    for (const line of roles.second.lines) {
      doc.text(LEFT, y, fitText(line.text, 400, 9), { size: 9, gray: 0.25 });
      y += 11;
    }
    y += 6;
  }

  // A bill that carries no GST at all (GST switched off, or nothing taxable) prints without the GST
  // columns. A bill entered with GST always prints them, whatever the switch says now.
  const showGst = v.cgstTotalPaise + v.sgstTotalPaise + v.igstTotalPaise + v.cessTotalPaise > 0 || lines.some((l) => Boolean(l.hsnSac) || l.gstRateBps > 0);
  // Item table. Column right edges for the figures, left edges for the words.
  const cols = { no: LEFT + 2, item: LEFT + 24, hsn: 270, qty: 345, rate: 405, gst: 445, taxable: 500, total: RIGHT - 2 };
  const tableHead = () => {
    doc.rect(LEFT, y, RIGHT - LEFT, 16, { gray: 0.92 });
    const ty = y + 11;
    doc.text(cols.no, ty, "#", { size: 8, bold: true });
    doc.text(cols.item, ty, "Item", { size: 8, bold: true });
    if (showGst) doc.text(cols.hsn, ty, "HSN/SAC", { size: 8, bold: true });
    doc.text(cols.qty, ty, "Qty", { size: 8, bold: true, align: "right" });
    doc.text(cols.rate, ty, "Rate", { size: 8, bold: true, align: "right" });
    if (showGst) doc.text(cols.gst, ty, "GST", { size: 8, bold: true, align: "right" });
    if (showGst) doc.text(cols.taxable, ty, "Taxable", { size: 8, bold: true, align: "right" });
    doc.text(cols.total, ty, "Total", { size: 8, bold: true, align: "right" });
    y += 16;
  };
  tableHead();
  for (const l of lines) {
    const nameLines = wrapText(l.description ?? "Item", cols.hsn - cols.item - 8, 9).slice(0, 3);
    const rowH = 6 + nameLines.length * 11;
    if (y + rowH > BOTTOM) {
      doc.text(RIGHT, BOTTOM + 14, "Continued on the next page", { size: 8, align: "right", gray: 0.4 });
      doc.addPage();
      y = 48;
      doc.text(LEFT, y, `${title} ${v.voucherNumber} (continued)`, { size: 9, bold: true });
      y += 12;
      tableHead();
    }
    const ty = y + 12;
    doc.text(cols.no, ty, String(l.lineNo), { size: 9 });
    nameLines.forEach((t, i) => doc.text(cols.item, ty + i * 11, t, { size: 9 }));
    if (showGst) doc.text(cols.hsn, ty, fitText(l.hsnSac ?? "", 50, 9), { size: 9 });
    doc.text(cols.qty, ty, `${formatQty(l.qtyMilli)}${l.unitCode ? ` ${l.unitCode}` : ""}`, { size: 9, align: "right" });
    doc.text(cols.rate, ty, formatRate(l.rateTenK), { size: 9, align: "right" });
    if (showGst) doc.text(cols.gst, ty, formatBps(l.gstRateBps), { size: 9, align: "right" });
    if (showGst) doc.text(cols.taxable, ty, money(l.taxableValuePaise), { size: 9, align: "right" });
    doc.text(cols.total, ty, money(l.lineTotalPaise), { size: 9, bold: true, align: "right" });
    y += rowH;
    doc.line(LEFT, y, RIGHT, y, { gray: 0.85 });
  }

  // Totals, kept together on one page.
  const totalRows: Array<[string, string, boolean?]> = [];
  const itemsTaxable = lines.reduce((s, l) => s + l.taxableValuePaise, 0);
  const before = meta.charges.filter((c) => c.timing === "before_tax");
  if (before.length > 0) totalRows.push(["Items", money(itemsTaxable)]);
  for (const c of before) totalRows.push([c.effect === "deduct" ? `Less: ${c.name}` : c.name, `${c.effect === "deduct" ? "-" : ""}${money(c.amountPaise)}`]);
  if (showGst) totalRows.push(["Taxable value", money(v.taxableTotalPaise)]);
  if (v.cgstTotalPaise > 0) totalRows.push(["CGST", money(v.cgstTotalPaise)]);
  if (v.sgstTotalPaise > 0) totalRows.push(["SGST", money(v.sgstTotalPaise)]);
  if (v.igstTotalPaise > 0) totalRows.push(["IGST", money(v.igstTotalPaise)]);
  if (v.cessTotalPaise > 0) totalRows.push(["Cess", money(v.cessTotalPaise)]);
  for (const c of meta.charges.filter((x) => x.timing !== "before_tax")) {
    totalRows.push([c.effect === "deduct" ? `Less: ${c.name}` : c.name, `${c.effect === "deduct" ? "-" : ""}${money(c.amountPaise)}`]);
  }
  if (v.roundOffPaise !== 0) totalRows.push(["Round-off", money(v.roundOffPaise)]);
  totalRows.push(["Grand Total", `Rs. ${money(v.grandTotalPaise)}`, true]);
  const showBalance = input.pendingPaise !== null && v.voucherType === "sales" && v.status !== "cancelled";
  if (showBalance) {
    totalRows.push(["Received", money(v.grandTotalPaise - input.pendingPaise!)]);
    totalRows.push(["Balance to pay", `Rs. ${money(input.pendingPaise!)}`, true]);
  }
  const blockH = Math.max(totalRows.length * 13 + 16, 110);
  if (y + blockH + 40 > BOTTOM + 20) {
    doc.addPage();
    y = 48;
  }
  y += 12;
  const topOfTotals = y;
  for (const [label, value, strong] of totalRows) {
    if (strong) doc.line(380, y - 9, RIGHT, y - 9, { gray: 0.3 });
    doc.text(380, y, label, { size: strong ? 10 : 9, bold: Boolean(strong) });
    doc.text(RIGHT - 2, y, value, { size: strong ? 10 : 9, bold: Boolean(strong), align: "right" });
    y += 13;
  }

  // Left of the totals: amount in words and the UPI code.
  let ly = topOfTotals;
  doc.text(LEFT, ly, "AMOUNT IN WORDS", { size: 8, bold: true, gray: 0.4 });
  ly += 11;
  for (const t of wrapText(amountInWordsINR(v.grandTotalPaise), 300, 9).slice(0, 3)) {
    doc.text(LEFT, ly, t, { size: 9 });
    ly += 11;
  }
  ly += 6;
  const toPay = input.pendingPaise ?? v.grandTotalPaise;
  if (v.voucherType === "sales" && v.status !== "cancelled" && upiBlock(doc, LEFT, ly, business, toPay, v.voucherNumber)) ly += 84;
  if (roles.issuedByUs && business.bankAccountNo) {
    doc.text(LEFT, ly + 8, `Bank: ${business.bankName ?? ""}  A/c: ${business.bankAccountNo}  IFSC: ${business.bankIfsc ?? ""}`, { size: 8, gray: 0.25 });
    ly += 14;
  }

  const footY = Math.max(y, ly) + 24;
  if (roles.issuedByUs) doc.text(RIGHT, Math.min(footY, BOTTOM + 10), `For ${business.name}`, { size: 9, bold: true, align: "right" });
  return doc.toBuffer();
}

export interface StatementPdfInput {
  business: BillPdfInput["business"];
  party: { name: string; gstin: string | null; billingAddress: string | null; city: string | null; phone: string | null };
  fromDate: string;
  toDate: string;
  openingPaise: number;
  openingSide: "dr" | "cr";
  closingPaise: number;
  closingSide: "dr" | "cr";
  entries: ReadonlyArray<{
    date: string;
    voucherNumber: string;
    narration: string;
    debitPaise: number;
    creditPaise: number;
    runningBalancePaise: number;
    runningBalanceSide: "dr" | "cr";
  }>;
  openBills: ReadonlyArray<{ refNumber: string; refDate: string; dueDate: string; pendingAmountPaise: number; overdueDays: number }>;
}

const withSide = (paise: number, side: "dr" | "cr") => `${money(paise)} ${paise === 0 ? "" : side === "dr" ? "Dr" : "Cr"}`.trim();

/** A party's statement of account as a PDF file: the ledger for a period and the bills still open. */
export function buildStatementPdf(input: StatementPdfInput): Buffer {
  const doc = new PdfDoc();
  let y = businessHeader(doc, input.business);
  doc.text(RIGHT, 52, "STATEMENT OF ACCOUNT", { size: 13, bold: true, align: "right" });
  doc.text(RIGHT, 68, `${formatDateDDMMYYYY(input.fromDate)} to ${formatDateDDMMYYYY(input.toDate)}`, { size: 9, align: "right" });
  y = Math.max(y, 96) + 6;
  doc.line(LEFT, y, RIGHT, y, { gray: 0.2, width: 1 });
  y += 16;
  doc.text(LEFT, y, fitText(input.party.name, 400, 11, true), { size: 11, bold: true });
  y += 12;
  for (const line of [input.party.billingAddress, input.party.city, input.party.gstin ? `GSTIN: ${input.party.gstin}` : ""]) {
    if (!line) continue;
    doc.text(LEFT, y, fitText(line, 400, 9), { size: 9, gray: 0.25 });
    y += 11;
  }
  y += 8;

  const c = { date: LEFT + 2, no: LEFT + 62, narr: LEFT + 140, dr: 400, cr: 470, bal: RIGHT - 2 };
  const head = () => {
    doc.rect(LEFT, y, RIGHT - LEFT, 16, { gray: 0.92 });
    const ty = y + 11;
    doc.text(c.date, ty, "Date", { size: 8, bold: true });
    doc.text(c.no, ty, "Voucher", { size: 8, bold: true });
    doc.text(c.narr, ty, "Details", { size: 8, bold: true });
    doc.text(c.dr, ty, "Debit", { size: 8, bold: true, align: "right" });
    doc.text(c.cr, ty, "Credit", { size: 8, bold: true, align: "right" });
    doc.text(c.bal, ty, "Balance", { size: 8, bold: true, align: "right" });
    y += 16;
  };
  const newPageIfNeeded = (need: number) => {
    if (y + need <= BOTTOM) return;
    doc.addPage();
    y = 48;
    doc.text(LEFT, y, `Statement of ${fitText(input.party.name, 300, 9, true)} (continued)`, { size: 9, bold: true });
    y += 12;
    head();
  };
  head();
  doc.text(c.narr, y + 12, "Opening balance", { size: 9, bold: true });
  doc.text(c.bal, y + 12, withSide(input.openingPaise, input.openingSide), { size: 9, bold: true, align: "right" });
  y += 17;
  for (const e of input.entries) {
    newPageIfNeeded(17);
    const ty = y + 12;
    doc.text(c.date, ty, formatDateDDMMYYYY(e.date), { size: 9 });
    doc.text(c.no, ty, fitText(e.voucherNumber, 74, 9), { size: 9 });
    doc.text(c.narr, ty, fitText(e.narration || "", 190, 9), { size: 9, gray: 0.2 });
    if (e.debitPaise > 0) doc.text(c.dr, ty, money(e.debitPaise), { size: 9, align: "right" });
    if (e.creditPaise > 0) doc.text(c.cr, ty, money(e.creditPaise), { size: 9, align: "right" });
    doc.text(c.bal, ty, withSide(e.runningBalancePaise, e.runningBalanceSide), { size: 9, align: "right" });
    y += 17;
    doc.line(LEFT, y, RIGHT, y, { gray: 0.88 });
  }
  newPageIfNeeded(24);
  doc.text(c.narr, y + 14, "Closing balance", { size: 10, bold: true });
  doc.text(c.bal, y + 14, `Rs. ${withSide(input.closingPaise, input.closingSide)}`, { size: 10, bold: true, align: "right" });
  y += 30;

  if (input.openBills.length > 0) {
    if (y + 60 > BOTTOM) {
      doc.addPage();
      y = 48;
    }
    doc.text(LEFT, y, "BILLS STILL OPEN", { size: 8, bold: true, gray: 0.4 });
    y += 6;
    for (const b of input.openBills) {
      if (y + 15 > BOTTOM) {
        doc.addPage();
        y = 48;
      }
      const ty = y + 12;
      doc.text(LEFT + 2, ty, fitText(b.refNumber, 110, 9), { size: 9 });
      doc.text(LEFT + 120, ty, `dated ${formatDateDDMMYYYY(b.refDate)}`, { size: 9, gray: 0.25 });
      doc.text(LEFT + 230, ty, b.overdueDays > 0 ? `overdue by ${b.overdueDays} days` : `due ${formatDateDDMMYYYY(b.dueDate)}`, { size: 9, gray: b.overdueDays > 0 ? 0 : 0.25 });
      doc.text(RIGHT - 2, ty, money(b.pendingAmountPaise), { size: 9, align: "right" });
      y += 15;
    }
    y += 10;
  }

  const due = input.closingSide === "dr" ? input.closingPaise : 0;
  if (due > 0) {
    if (y + 90 > BOTTOM + 20) {
      doc.addPage();
      y = 48;
    }
    upiBlock(doc, LEFT, y, input.business, due, `Statement ${input.party.name}`.slice(0, 30));
  }
  return doc.toBuffer();
}

import ExcelJS from "exceljs";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { newId } from "../accounting/engine.ts";
import { ValidationError } from "../accounting/errors.ts";
import { parseBankAmountPaise, parseBankDate } from "../bank/parser.ts";

/** One supplier invoice as it appears in the GSTR-2B statement downloaded from the GST portal. */
export interface Gstr2bInvoice {
  supplierGstin: string;
  supplierName: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  taxablePaise: number;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  cessPaise: number;
}

export type Gstr2bStatus = "matched" | "mismatch" | "only_in_2b" | "only_in_books";

export interface Gstr2bMatchRow {
  status: Gstr2bStatus;
  supplierGstin: string;
  supplierName: string;
  invoiceNumber: string;
  invoiceDate: string | null;
  voucherId: string | null;
  voucherNumber: string | null;
  portalTaxablePaise: number | null;
  portalTaxPaise: number | null;
  booksTaxablePaise: number | null;
  booksTaxPaise: number | null;
  /** Plain words for what differs; empty when matched. */
  note: string;
}

const client = sqliteOf;

function rupeesToPaise(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v * 100);
  if (typeof v === "string" && v.trim()) return parseBankAmountPaise(v);
  return 0;
}

/** Bill numbers are compared without spaces, punctuation, case or zeros in front of a number ("AS/0012" = "as-12"). */
export function billNumberKey(n: string | null | undefined): string {
  // Split into runs of letters and runs of digits. Zeros in front of each number are dropped, and
  // the runs are kept apart, so "25-26/007" = "25-26/7" while "1/23" and "12/3" stay different.
  const runs = (n ?? "").toUpperCase().match(/[A-Z]+|\d+/g) ?? [];
  return runs.map((r) => (/^\d+$/.test(r) ? r.replace(/^0+(?=\d)/, "") : r)).join("|");
}

/** Reads the JSON file the GST portal gives for GSTR-2B (the "B2B" supplier invoices in it). */
export function parseGstr2bJson(text: string): Gstr2bInvoice[] {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new ValidationError("This file is not a GSTR-2B file. Download the JSON or Excel file from the GST portal and upload that.");
  }
  const r = root as { data?: { docdata?: { b2b?: unknown } }; docdata?: { b2b?: unknown }; b2b?: unknown };
  const b2b = r?.data?.docdata?.b2b ?? r?.docdata?.b2b ?? r?.b2b;
  if (!Array.isArray(b2b)) {
    throw new ValidationError("No supplier invoices were found in this file. Check that it is the GSTR-2B download.");
  }
  const out: Gstr2bInvoice[] = [];
  for (const sup of b2b as Array<Record<string, unknown>>) {
    const gstin = String(sup.ctin ?? "").trim().toUpperCase();
    const name = String(sup.trdnm ?? "").trim();
    for (const inv of (Array.isArray(sup.inv) ? sup.inv : []) as Array<Record<string, unknown>>) {
      const items = (Array.isArray(inv.items) ? inv.items : []) as Array<Record<string, unknown>>;
      const sum = (k: string) => items.reduce((s, it) => s + rupeesToPaise(it[k]), 0);
      const number = String(inv.inum ?? "").trim();
      if (!gstin || !number) continue;
      out.push({
        supplierGstin: gstin,
        supplierName: name,
        invoiceNumber: number,
        invoiceDate: parseBankDate(String(inv.dt ?? "")),
        taxablePaise: items.length ? sum("txval") : rupeesToPaise(inv.txval),
        igstPaise: items.length ? sum("igst") : rupeesToPaise(inv.igst),
        cgstPaise: items.length ? sum("cgst") : rupeesToPaise(inv.cgst),
        sgstPaise: items.length ? sum("sgst") : rupeesToPaise(inv.sgst),
        cessPaise: items.length ? sum("cess") : rupeesToPaise(inv.cess),
      });
    }
  }
  return out;
}

const COLUMN_HINTS: Record<keyof Omit<Gstr2bInvoice, "supplierName"> | "supplierName", RegExp> = {
  supplierGstin: /gstin/i,
  supplierName: /trade|legal name|supplier name/i,
  invoiceNumber: /(invoice|bill|document|note)\s*(number|no)/i,
  invoiceDate: /(invoice|bill|document|note)\s*date/i,
  taxablePaise: /taxable/i,
  igstPaise: /integrated|igst/i,
  cgstPaise: /central|cgst/i,
  sgstPaise: /state|sgst|utgst/i,
  cessPaise: /cess/i,
};

/** Reads supplier invoices from rows of a spreadsheet (the portal's Excel "B2B" sheet, or a simple list). */
export function parseGstr2bGrid(grid: readonly string[][]): Gstr2bInvoice[] {
  for (let h = 0; h < Math.min(grid.length, 15); h++) {
    // The portal prints its headings over two rows; join them column by column.
    const top = grid[h] ?? [];
    const below = grid[h + 1] ?? [];
    for (const [headers, dataStart] of [
      [top.map((c, i) => `${c ?? ""} ${below[i] ?? ""}`.trim()), h + 2],
      [top.map((c) => (c ?? "").trim()), h + 1],
    ] as Array<[string[], number]>) {
      const col = (re: RegExp) => headers.findIndex((x) => re.test(x));
      const idx = {
        gstin: col(COLUMN_HINTS.supplierGstin),
        name: col(COLUMN_HINTS.supplierName),
        number: col(COLUMN_HINTS.invoiceNumber),
        date: col(COLUMN_HINTS.invoiceDate),
        taxable: col(COLUMN_HINTS.taxablePaise),
        igst: col(COLUMN_HINTS.igstPaise),
        cgst: col(COLUMN_HINTS.cgstPaise),
        sgst: col(COLUMN_HINTS.sgstPaise),
        cess: col(COLUMN_HINTS.cessPaise),
      };
      if (idx.gstin < 0 || idx.number < 0 || idx.taxable < 0) continue;
      const out: Gstr2bInvoice[] = [];
      for (let i = dataStart; i < grid.length; i++) {
        const row = grid[i] ?? [];
        const gstin = (row[idx.gstin] ?? "").trim().toUpperCase();
        const number = (row[idx.number] ?? "").trim();
        if (!/^[0-9A-Z]{15}$/.test(gstin) || !number) continue;
        const cell = (k: number) => (k >= 0 ? rupeesToPaise(row[k] ?? "") : 0);
        out.push({
          supplierGstin: gstin,
          supplierName: idx.name >= 0 ? (row[idx.name] ?? "").trim() : "",
          invoiceNumber: number,
          invoiceDate: idx.date >= 0 ? parseBankDate(row[idx.date] ?? "") : null,
          taxablePaise: cell(idx.taxable),
          igstPaise: cell(idx.igst),
          cgstPaise: cell(idx.cgst),
          sgstPaise: cell(idx.sgst),
          cessPaise: cell(idx.cess),
        });
      }
      if (out.length > 0) return out;
    }
  }
  return [];
}

function cellText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "object") {
    const o = v as { text?: string; result?: unknown; richText?: Array<{ text: string }> };
    if (o.richText) return o.richText.map((t) => t.text).join("");
    if (o.text !== undefined) return String(o.text);
    if (o.result !== undefined) return String(o.result);
    return "";
  }
  return String(v);
}

/** Reads an uploaded GSTR-2B file: the portal's JSON, its Excel workbook, or a CSV list. */
export async function parseGstr2bFile(fileName: string, buffer: Buffer): Promise<Gstr2bInvoice[]> {
  const lower = fileName.toLowerCase();
  let invoices: Gstr2bInvoice[] = [];
  if (lower.endsWith(".json")) {
    invoices = parseGstr2bJson(buffer.toString("utf8"));
  } else if (lower.endsWith(".xlsx")) {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    } catch {
      throw new ValidationError("This Excel file could not be opened. Save it again as .xlsx and upload it.");
    }
    const sheets = [...wb.worksheets].sort((a, b) => (/^b2b$/i.test(b.name) ? 1 : 0) - (/^b2b$/i.test(a.name) ? 1 : 0));
    for (const ws of sheets) {
      const grid: string[][] = [];
      ws.eachRow({ includeEmpty: true }, (row) => {
        const cells: string[] = [];
        for (let c = 1; c <= Math.min(ws.columnCount, 40); c++) cells.push(cellText(row.getCell(c).value));
        grid.push(cells);
      });
      invoices = parseGstr2bGrid(grid);
      if (invoices.length > 0) break;
    }
  } else if (lower.endsWith(".csv")) {
    const grid = buffer
      .toString("utf8")
      .split(/\r?\n/)
      .map((line) => line.split(",").map((c) => c.replace(/^"|"$/g, "").trim()));
    invoices = parseGstr2bGrid(grid);
  } else {
    throw new ValidationError("Upload the GSTR-2B as a JSON, Excel (.xlsx) or CSV file.");
  }
  if (invoices.length === 0) {
    throw new ValidationError("No supplier invoices could be read from this file. Check that it is the GSTR-2B download.");
  }
  if (invoices.length > 20_000) {
    throw new ValidationError("This file has more than 20,000 invoices. Upload one month at a time.");
  }
  return invoices;
}

const SETTING_KEY = "gstr2b_upload";

export interface Gstr2bUpload {
  fileName: string;
  uploadedAt: string;
  fromDate: string;
  toDate: string;
  invoices: Gstr2bInvoice[];
}

/** Keeps the uploaded statement so the comparison can be reopened and re-checked as bills are added. */
export function saveGstr2bUpload(db: AppDb, businessId: string, fileName: string, invoices: Gstr2bInvoice[]): Gstr2bUpload {
  const dates = invoices.map((i) => i.invoiceDate).filter((d): d is string => Boolean(d)).sort();
  const today = new Date().toISOString().slice(0, 10);
  const upload: Gstr2bUpload = {
    fileName,
    uploadedAt: new Date().toISOString(),
    fromDate: dates[0] ?? today,
    toDate: dates[dates.length - 1] ?? today,
    invoices,
  };
  const sqlite = client(db);
  const now = new Date().toISOString();
  const existing = sqlite.prepare("SELECT id FROM settings WHERE business_id = ? AND key = ?").get(businessId, SETTING_KEY) as
    | { id: string }
    | undefined;
  if (existing) {
    sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(upload), now, existing.id);
  } else {
    sqlite
      .prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(newId("set"), businessId, SETTING_KEY, JSON.stringify(upload), now);
  }
  return upload;
}

export function getGstr2bUpload(db: AppDb, businessId: string): Gstr2bUpload | null {
  const row = client(db).prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = ?").get(businessId, SETTING_KEY) as
    | { v: string }
    | undefined;
  if (!row) return null;
  try {
    const u = JSON.parse(row.v) as Gstr2bUpload;
    return Array.isArray(u.invoices) ? u : null;
  } catch {
    return null;
  }
}

/** A rupee either way is treated as the same figure; suppliers and portals round differently. */
const TOLERANCE_PAISE = 100;

/**
 * Compares the uploaded GSTR-2B with the purchase bills in the books for the same dates.
 * A bill is matched by the supplier's GSTIN and the bill number.
 */
export function matchGstr2b(
  db: AppDb,
  businessId: string,
  upload: Pick<Gstr2bUpload, "fromDate" | "toDate" | "invoices">
): { rows: Gstr2bMatchRow[]; counts: Record<Gstr2bStatus, number> } {
  const books = client(db)
    .prepare(
      `SELECT v.id, v.voucher_number AS voucherNumber, v.voucher_date AS voucherDate, v.party_bill_no AS billNo,
              v.party_bill_date AS billDate, v.taxable_total_paise AS taxable,
              v.cgst_total_paise + v.sgst_total_paise + v.igst_total_paise AS tax,
              UPPER(TRIM(p.gstin)) AS gstin, p.name AS partyName
       FROM vouchers v JOIN parties p ON p.id = v.party_id
       WHERE v.business_id = ? AND v.voucher_type = 'purchase' AND v.status = 'posted'
         AND p.gstin IS NOT NULL AND TRIM(p.gstin) <> ''
         AND COALESCE(v.party_bill_date, v.voucher_date) >= ? AND COALESCE(v.party_bill_date, v.voucher_date) <= ?`
    )
    .all(businessId, upload.fromDate, upload.toDate) as Array<{
    id: string;
    voucherNumber: string;
    voucherDate: string;
    billNo: string | null;
    billDate: string | null;
    taxable: number;
    tax: number;
    gstin: string;
    partyName: string;
  }>;

  // Bills dated just outside the statement's dates still count when their number matches.
  const allByKey = new Map<string, (typeof books)[number]>();
  for (const b of client(db)
    .prepare(
      `SELECT v.id, v.voucher_number AS voucherNumber, v.voucher_date AS voucherDate, v.party_bill_no AS billNo,
              v.party_bill_date AS billDate, v.taxable_total_paise AS taxable,
              v.cgst_total_paise + v.sgst_total_paise + v.igst_total_paise AS tax,
              UPPER(TRIM(p.gstin)) AS gstin, p.name AS partyName
       FROM vouchers v JOIN parties p ON p.id = v.party_id
       WHERE v.business_id = ? AND v.voucher_type = 'purchase' AND v.status = 'posted'
         AND p.gstin IS NOT NULL AND TRIM(p.gstin) <> '' AND v.party_bill_no IS NOT NULL`
    )
    .all(businessId) as typeof books) {
    const key = `${b.gstin}|${billNumberKey(b.billNo)}`;
    if (billNumberKey(b.billNo) && !allByKey.has(key)) allByKey.set(key, b);
  }

  const rows: Gstr2bMatchRow[] = [];
  const usedVoucherIds = new Set<string>();
  for (const inv of upload.invoices) {
    const key = `${inv.supplierGstin}|${billNumberKey(inv.invoiceNumber)}`;
    const book = allByKey.get(key);
    const portalTax = inv.igstPaise + inv.cgstPaise + inv.sgstPaise;
    if (!book) {
      rows.push({
        status: "only_in_2b",
        supplierGstin: inv.supplierGstin,
        supplierName: inv.supplierName,
        invoiceNumber: inv.invoiceNumber,
        invoiceDate: inv.invoiceDate,
        voucherId: null,
        voucherNumber: null,
        portalTaxablePaise: inv.taxablePaise,
        portalTaxPaise: portalTax,
        booksTaxablePaise: null,
        booksTaxPaise: null,
        note: "The supplier has filed this bill but it is not entered in your books.",
      });
      continue;
    }
    usedVoucherIds.add(book.id);
    const taxableDiff = Math.abs(book.taxable - inv.taxablePaise);
    const taxDiff = Math.abs(book.tax - portalTax);
    const notes: string[] = [];
    if (taxableDiff > TOLERANCE_PAISE) notes.push("the taxable value differs");
    if (taxDiff > TOLERANCE_PAISE) notes.push("the GST amount differs");
    rows.push({
      status: notes.length === 0 ? "matched" : "mismatch",
      supplierGstin: inv.supplierGstin,
      supplierName: inv.supplierName || book.partyName,
      invoiceNumber: inv.invoiceNumber,
      invoiceDate: inv.invoiceDate,
      voucherId: book.id,
      voucherNumber: book.voucherNumber,
      portalTaxablePaise: inv.taxablePaise,
      portalTaxPaise: portalTax,
      booksTaxablePaise: book.taxable,
      booksTaxPaise: book.tax,
      note: notes.length === 0 ? "" : `Found in your books, but ${notes.join(" and ")}.`,
    });
  }
  for (const b of books) {
    if (usedVoucherIds.has(b.id)) continue;
    rows.push({
      status: "only_in_books",
      supplierGstin: b.gstin,
      supplierName: b.partyName,
      invoiceNumber: b.billNo ?? "",
      invoiceDate: b.billDate ?? b.voucherDate,
      voucherId: b.id,
      voucherNumber: b.voucherNumber,
      portalTaxablePaise: null,
      portalTaxPaise: null,
      booksTaxablePaise: b.taxable,
      booksTaxPaise: b.tax,
      note: b.billNo
        ? "Entered in your books but the supplier has not filed it yet."
        : "Entered in your books without the supplier's bill number, so it cannot be matched.",
    });
  }

  const counts: Record<Gstr2bStatus, number> = { matched: 0, mismatch: 0, only_in_2b: 0, only_in_books: 0 };
  for (const r of rows) counts[r.status] += 1;
  const order: Record<Gstr2bStatus, number> = { mismatch: 0, only_in_2b: 1, only_in_books: 2, matched: 3 };
  rows.sort((a, b) => order[a.status] - order[b.status] || a.supplierName.localeCompare(b.supplierName) || a.invoiceNumber.localeCompare(b.invoiceNumber));
  return { rows, counts };
}

import crypto from "node:crypto";
import Papa from "papaparse";
import ExcelJS from "exceljs";
import { parseRupeesToPaise } from "../accounting/money.ts";
import { ValidationError } from "../accounting/errors.ts";

export interface ColumnMappingSpec {
  bankName: string;
  dateCol: string;
  narrationCol: string;
  refCol?: string | null;
  debitCol?: string | null;
  creditCol?: string | null;
  amountCol?: string | null;
  typeCol?: string | null;
  balanceCol?: string | null;
  dateFormat?: string;
  headerRowIndex: number;
}

export interface ParsedBankRow {
  rowIndex: number;
  txnDate: string; // YYYY-MM-DD
  valueDate: string | null;
  narration: string;
  referenceNo: string | null;
  debitPaise: number;
  creditPaise: number;
  balancePaise: number | null;
  rowFingerprint: string;
  rawJson: string;
}

export interface UnreadableBankRow {
  rowNumber: number; // 1-based row number in the spreadsheet
  rawText: string;
  reason: string;
  rawCells: string[];
}

export interface ParsedStatementResult {
  rows: ParsedBankRow[];
  unreadableRows: UnreadableBankRow[];
  wasReversedOrder: boolean;
  openingBalancePaise: number | null;
  closingBalancePaise: number | null;
  computedClosingPaise: number | null;
  totalDebitPaise: number;
  totalCreditPaise: number;
  balanceCheckPassed: boolean | null;
}

export function normalizeHeader(h: string): string {
  return h.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function computeHeaderSignature(headers: readonly string[]): string {
  const joined = headers.map(normalizeHeader).filter(Boolean).join("|");
  return crypto.createHash("sha256").update(joined).digest("hex").slice(0, 24);
}

export function computeRowFingerprint(input: {
  txnDate: string;
  debitPaise: number;
  creditPaise: number;
  narration: string;
  balancePaise: number | null;
}): string {
  const normNarr = input.narration.toLowerCase().replace(/\s+/g, " ").trim();
  const payload = `${input.txnDate}|${input.debitPaise}|${input.creditPaise}|${normNarr}|${input.balancePaise ?? ""}`;
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 32);
}

/**
 * Load raw 2D grid of cell strings from CSV or XLSX buffer.
 */
/**
 * The text of a statement saved as CSV or text. Excel's "Unicode text" is UTF-16, which read as
 * plain text is gibberish; and a photo or PDF renamed ".csv" is not text at all. Each is either
 * read properly or refused in plain words, so a file never sits unread with no message.
 */
function statementText(buffer: Buffer, fileName: string): string {
  const startsWith = (...bytes: number[]) => bytes.every((b, i) => buffer[i] === b);
  const name = fileName.trim() || "This file";
  if (startsWith(0xff, 0xd8, 0xff) || startsWith(0x89, 0x50, 0x4e, 0x47) || startsWith(0x47, 0x49, 0x46, 0x38) || buffer.subarray(8, 12).toString("latin1") === "WEBP") {
    throw new ValidationError(`${name} is a picture, not a statement. Ask your bank for the statement as PDF, Excel or CSV and upload that.`);
  }
  if (buffer.subarray(0, 5).toString("latin1") === "%PDF-") {
    throw new ValidationError(`${name} is a PDF with the wrong ending to its name. Rename it to end in .pdf and upload it again.`);
  }
  if (startsWith(0x50, 0x4b, 0x03, 0x04) || startsWith(0xd0, 0xcf, 0x11, 0xe0)) {
    throw new ValidationError(`${name} is an Excel file with the wrong ending to its name. Rename it to end in .xlsx and upload it again.`);
  }
  if (startsWith(0xff, 0xfe)) return buffer.subarray(2).toString("utf16le");
  if (startsWith(0xfe, 0xff)) return Buffer.from(buffer.subarray(2)).swap16().toString("utf16le");
  // No marker: UTF-16 shows as a zero byte beside almost every letter.
  const sample = buffer.subarray(0, Math.min(buffer.length, 4000));
  let zeroOdd = 0;
  let zeroEven = 0;
  for (let i = 0; i < sample.length; i += 1) {
    if (sample[i] === 0) {
      if (i % 2 === 1) zeroOdd += 1;
      else zeroEven += 1;
    }
  }
  const half = sample.length / 2;
  if (half >= 4 && zeroOdd > half * 0.6 && zeroEven < half * 0.1) return buffer.toString("utf16le");
  if (half >= 4 && zeroEven > half * 0.6 && zeroOdd < half * 0.1) return Buffer.from(buffer.subarray(0, buffer.length - (buffer.length % 2))).swap16().toString("utf16le");
  if (zeroOdd + zeroEven > 0) {
    throw new ValidationError(`${name} could not be read as a statement. Save it from Excel as "CSV" or "Excel workbook" and upload it again.`);
  }
  return buffer.toString("utf8").replace(/^\uFEFF/, "");
}

export async function readSpreadsheetGrid(
  buffer: Buffer,
  fileName: string
): Promise<string[][]> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    const sheet = wb.worksheets[0];
    if (!sheet) return [];
    const grid: string[][] = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const values: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        const val = cell.value;
        let str = "";
        if (val instanceof Date) {
          const dd = String(val.getUTCDate()).padStart(2, "0");
          const mm = String(val.getUTCMonth() + 1).padStart(2, "0");
          const yyyy = val.getUTCFullYear();
          str = `${dd}/${mm}/${yyyy}`;
        } else if (
          typeof val === "number" &&
          val > 25000 &&
          val < 80000 &&
          typeof cell.numFmt === "string" &&
          /[dmy]/i.test(cell.numFmt)
        ) {
          // Excel serial date (epoch 1899-12-30)
          const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(val) * 86400000);
          const dd = String(dt.getUTCDate()).padStart(2, "0");
          const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
          const yyyy = dt.getUTCFullYear();
          str = `${dd}/${mm}/${yyyy}`;
        } else if (val && typeof val === "object" && "richText" in val) {
          const parts = (val as { richText?: Array<{ text?: string }> }).richText ?? [];
          str = parts.map((p) => p.text ?? "").join("");
        } else if (val && typeof val === "object" && "result" in val) {
          const res = (val as { result?: unknown }).result;
          if (res instanceof Date) {
            const dd = String(res.getUTCDate()).padStart(2, "0");
            const mm = String(res.getUTCMonth() + 1).padStart(2, "0");
            const yyyy = res.getUTCFullYear();
            str = `${dd}/${mm}/${yyyy}`;
          } else {
            str = String(res ?? "");
          }
        } else if (val && typeof val === "object" && "text" in val) {
          str = String((val as { text?: unknown }).text ?? "");
        } else if (val !== null && val !== undefined) {
          str = String(val);
        }
        while (values.length < colNumber - 1) values.push("");
        values[colNumber - 1] = str.trim();
      });
      if (values.some((c) => c !== "")) grid.push(values);
    });
    return grid;
  }

  // CSV via PapaParse
  const text = statementText(buffer, fileName);
  const parsed = Papa.parse<string[]>(text, {
    skipEmptyLines: "greedy",
  });
  return parsed.data.map((row) => row.map((c) => (c ?? "").trim()));
}

const MONTH_MAP: Record<string, string> = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

function isValidCalendarDate(yearStr: string, monthStr: string, dayStr: string): boolean {
  const y = Number.parseInt(yearStr, 10);
  const m = Number.parseInt(monthStr, 10);
  const d = Number.parseInt(dayStr, 10);
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Parses common Indian bank statement dates into ISO YYYY-MM-DD:
 * - DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY, DD/MM/YY, DD-MM-YY, DD.MM.YY
 * - DD MMM YYYY, DD/Nov/26, DD-Nov-2026
 * - YYYY-MM-DD
 * Rejects impossible calendar dates (e.g. 31/02/2026).
 */
export function parseBankDate(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;

  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return isValidCalendarDate(isoMatch[1]!, isoMatch[2]!, isoMatch[3]!)
      ? `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`
      : null;
  }

  const dmyMatch = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1]!.padStart(2, "0");
    const month = dmyMatch[2]!.padStart(2, "0");
    let year = dmyMatch[3]!;
    if (year.length === 2) {
      const n = Number.parseInt(year, 10);
      year = String(n >= 70 ? 1900 + n : 2000 + n);
    }
    return isValidCalendarDate(year, month, day) ? `${year}-${month}-${day}` : null;
  }

  const dMonYMatch = s.match(/^(\d{1,2})[\s\-\/\.]([A-Za-z]{3,9})[\s\-\/\.](\d{2,4})$/);
  if (dMonYMatch) {
    const day = dMonYMatch[1]!.padStart(2, "0");
    const monKey = dMonYMatch[2]!.slice(0, 3).toLowerCase();
    const month = MONTH_MAP[monKey];
    let year = dMonYMatch[3]!;
    if (year.length === 2) {
      const n = Number.parseInt(year, 10);
      year = String(n >= 70 ? 1900 + n : 2000 + n);
    }
    if (month && isValidCalendarDate(year, month, day)) return `${year}-${month}-${day}`;
  }

  return null;
}

/**
 * Safely parse a bank amount string ("1,23,456.78", "45,000.00 Cr", "-", "") into integer paise.
 */
export function parseBankAmountPaise(raw: string | undefined | null): number {
  if (!raw) return 0;
  let cleaned = raw
    .replace(/₹/g, "")
    .replace(/INR/gi, "")
    .replace(/,/g, "")
    .replace(/\b(cr|dr)\b/gi, "")
    .trim();
  if (cleaned === "" || cleaned === "-" || cleaned === "--") return 0;
  // Handle parenthesized negative "(500.00)"
  if (/^\(\d+(\.\d+)?\)$/.test(cleaned)) {
    cleaned = `-${cleaned.slice(1, -1)}`;
  }
  try {
    return parseRupeesToPaise(cleaned);
  } catch {
    return 0;
  }
}

function findColumn(headers: readonly string[], patterns: readonly RegExp[]): string | null {
  for (const pat of patterns) {
    const found = headers.find((h) => pat.test(normalizeHeader(h)));
    if (found) return found;
  }
  return null;
}

/**
 * Detects the header row index and auto-maps columns for SBI, HDFC, ICICI, Axis, Kotak, etc.
 */
export function autoDetectBankMapping(grid: readonly string[][]): {
  headerRowIndex: number;
  headers: string[];
  signature: string;
  mapping: ColumnMappingSpec | null;
  confidence: "high" | "needs_manual";
} {
  let headerRowIndex = 0;
  let bestScore = -1;

  const limit = Math.min(grid.length, 20);
  for (let i = 0; i < limit; i++) {
    const row = grid[i]!;
    const joined = row.map(normalizeHeader);
    let score = 0;
    if (joined.some((h) => /date/.test(h))) score += 2;
    if (joined.some((h) => /narration|description|particular|remark/.test(h))) score += 2;
    if (joined.some((h) => /debit|withdrawal|^dr$/.test(h))) score += 2;
    if (joined.some((h) => /credit|deposit|^cr$/.test(h))) score += 2;
    if (joined.some((h) => /amount/.test(h))) score += 1;
    if (joined.some((h) => /balance|^bal$/.test(h))) score += 1;
    if (score > bestScore) {
      bestScore = score;
      headerRowIndex = i;
    }
  }

  const headers = (grid[headerRowIndex] ?? []).map((h) => h.trim());
  const signature = computeHeaderSignature(headers);

  const dateCol = findColumn(headers, [/^txn date$/, /^transaction date$/, /^tran date$/, /^date$/]);
  const narrationCol = findColumn(headers, [
    /narration/,
    /transaction remarks/,
    /description/,
    /particular/,
    /remark/,
  ]);
  const refCol = findColumn(headers, [/chq.*ref/, /ref.*no/, /cheque/, /chqno/, /utr/, /reference/]);
  const debitCol = findColumn(headers, [/withdrawal/, /^debit$/, /^dr$/, /debit amt/]);
  const creditCol = findColumn(headers, [/deposit/, /^credit$/, /^cr$/, /credit amt/]);
  const amountCol = findColumn(headers, [/^amount$/]);
  const typeCol = findColumn(headers, [/dr cr/, /cr dr/, /^type$/, /txn type/]);
  const balanceCol = findColumn(headers, [/closing balance/, /^balance/, /^bal$/]);

  const hasAmountCols = Boolean((debitCol && creditCol) || amountCol);

  if (dateCol && narrationCol && hasAmountCols) {
    let bankName = "Generic Bank";
    if (headers.some((h) => /narration/i.test(h) && /withdrawal amt/i.test(h))) bankName = "HDFC Bank";
    else if (headers.some((h) => /transaction remarks/i.test(h))) bankName = "ICICI Bank";
    else if (headers.some((h) => /txn date/i.test(h) && /description/i.test(h))) bankName = "SBI";
    else if (headers.some((h) => /^tran date$/i.test(h) && /particulars/i.test(h))) bankName = "Axis Bank";
    else if (amountCol && typeCol) bankName = "Kotak Bank";

    return {
      headerRowIndex,
      headers,
      signature,
      confidence: "high",
      mapping: {
        bankName,
        dateCol,
        narrationCol,
        refCol,
        debitCol: debitCol && creditCol ? debitCol : null,
        creditCol: debitCol && creditCol ? creditCol : null,
        amountCol: debitCol && creditCol ? null : amountCol,
        typeCol: debitCol && creditCol ? null : typeCol,
        balanceCol,
        dateFormat: "DD/MM/YYYY",
        headerRowIndex,
      },
    };
  }

  return {
    headerRowIndex,
    headers,
    signature,
    confidence: "needs_manual",
    mapping: null,
  };
}

/**
 * Parses a spreadsheet grid using a resolved ColumnMappingSpec and checks
 * `opening + credits - debits === closing`.
 */
export function parseBankStatementGrid(
  grid: readonly string[][],
  mapping: ColumnMappingSpec
): ParsedStatementResult {
  const headerRow = (grid[mapping.headerRowIndex] ?? []).map((h) => h.trim());
  const colIdx = (name: string | null | undefined) =>
    name ? headerRow.findIndex((h) => h === name || normalizeHeader(h) === normalizeHeader(name)) : -1;

  const dateIdx = colIdx(mapping.dateCol);
  const narrIdx = colIdx(mapping.narrationCol);
  const refIdx = colIdx(mapping.refCol);
  const debitIdx = colIdx(mapping.debitCol);
  const creditIdx = colIdx(mapping.creditCol);
  const amtIdx = colIdx(mapping.amountCol);
  const typeIdx = colIdx(mapping.typeCol);
  const balIdx = colIdx(mapping.balanceCol);

  if (dateIdx < 0 || narrIdx < 0) {
    throw new Error("Invalid column mapping: Date or Narration column not found.");
  }

  const rows: ParsedBankRow[] = [];
  const unreadableRows: UnreadableBankRow[] = [];
  let explicitOpeningBalancePaise: number | null = null;
  let explicitClosingBalancePaise: number | null = null;
  let totalDebitPaise = 0;
  let totalCreditPaise = 0;

  for (let i = mapping.headerRowIndex + 1; i < grid.length; i++) {
    const rawRow = grid[i]!;
    if (rawRow.every((c) => c.trim() === "")) continue;

    const rawDate = rawRow[dateIdx] ?? "";
    const narration = (rawRow[narrIdx] ?? "").trim();
    const balanceRaw = balIdx >= 0 ? rawRow[balIdx] : undefined;
    const balancePaise = balanceRaw && balanceRaw.trim() !== "" ? parseBankAmountPaise(balanceRaw) : null;
    const rawText = rawRow.filter((c) => c.trim() !== "").join(" | ");

    // Detect explicit Opening Balance row (HDFC, SBI, Axis)
    if (/opening\s*balance|b\/f|brought\s*forward/i.test(narration)) {
      if (balancePaise !== null) {
        explicitOpeningBalancePaise = balancePaise;
      }
      continue;
    }

    // Detect explicit Closing Balance / statement summary row
    if (/^closing\s*balance\b|^c\/f\b|^carried\s*forward\b|^statement\s*summary\b|^grand\s*total\b/i.test(narration)) {
      if (balancePaise !== null) {
        explicitClosingBalancePaise = balancePaise;
      }
      continue;
    }

    const txnDate = parseBankDate(rawDate);
    if (!txnDate) {
      unreadableRows.push({
        rowNumber: i + 1,
        rawText,
        reason: rawDate.trim() ? `Could not read date "${rawDate.trim()}"` : "Missing transaction date",
        rawCells: [...rawRow],
      });
      continue;
    }

    let debitPaise = 0;
    let creditPaise = 0;
    if (debitIdx >= 0 || creditIdx >= 0) {
      debitPaise = debitIdx >= 0 ? Math.abs(parseBankAmountPaise(rawRow[debitIdx])) : 0;
      creditPaise = creditIdx >= 0 ? Math.abs(parseBankAmountPaise(rawRow[creditIdx])) : 0;
    } else if (amtIdx >= 0) {
      const amtRaw = rawRow[amtIdx] ?? "";
      const signedAmt = parseBankAmountPaise(amtRaw);
      const typeVal = typeIdx >= 0 ? (rawRow[typeIdx] ?? "").toLowerCase() : "";
      if (/\bcr\b|credit|deposit/.test(typeVal) || /\bcr\b/i.test(amtRaw)) {
        creditPaise = Math.abs(signedAmt);
      } else if (/\bdr\b|debit|withdraw/.test(typeVal) || /\bdr\b/i.test(amtRaw) || signedAmt < 0) {
        debitPaise = Math.abs(signedAmt);
      } else {
        creditPaise = Math.abs(signedAmt);
      }
    }

    if (debitPaise === 0 && creditPaise === 0) {
      unreadableRows.push({
        rowNumber: i + 1,
        rawText,
        reason: "Could not read a valid debit or credit amount",
        rawCells: [...rawRow],
      });
      continue;
    }

    const referenceNo = refIdx >= 0 ? ((rawRow[refIdx] ?? "").trim() || null) : null;
    totalDebitPaise += debitPaise;
    totalCreditPaise += creditPaise;

    rows.push({
      rowIndex: rows.length,
      txnDate,
      valueDate: null,
      narration: narration || "(No narration)",
      referenceNo,
      debitPaise,
      creditPaise,
      balancePaise,
      rowFingerprint: computeRowFingerprint({
        txnDate,
        debitPaise,
        creditPaise,
        narration,
        balancePaise,
      }),
      rawJson: JSON.stringify(rawRow),
    });
  }

  // Detect newest-first statements and normalize to chronological order BEFORE balance check
  let wasReversedOrder = false;
  if (rows.length >= 2) {
    let ascPairs = 0;
    let descPairs = 0;
    for (let i = 1; i < rows.length; i++) {
      const prev = rows[i - 1]!.txnDate;
      const cur = rows[i]!.txnDate;
      if (cur > prev) ascPairs += 1;
      else if (cur < prev) descPairs += 1;
    }
    if (descPairs > ascPairs || (descPairs > 0 && rows[0]!.txnDate > rows[rows.length - 1]!.txnDate)) {
      rows.reverse();
      rows.forEach((r, idx) => {
        r.rowIndex = idx;
      });
      wasReversedOrder = true;
    }
  }

  // Infer opening balance from first chronological row if no explicit opening row existed
  const firstWithBal = rows.find((r) => r.balancePaise !== null);
  const openingBalancePaise =
    explicitOpeningBalancePaise !== null
      ? explicitOpeningBalancePaise
      : firstWithBal && firstWithBal.balancePaise !== null
        ? firstWithBal.balancePaise - firstWithBal.creditPaise + firstWithBal.debitPaise
        : null;

  let lastBalancePaise: number | null = explicitClosingBalancePaise;
  if (lastBalancePaise === null) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i]!.balancePaise !== null) {
        lastBalancePaise = rows[i]!.balancePaise;
        break;
      }
    }
  }

  const computedClosingPaise =
    openingBalancePaise !== null ? openingBalancePaise + totalCreditPaise - totalDebitPaise : null;
  const closingBalancePaise = lastBalancePaise;
  const balanceCheckPassed =
    computedClosingPaise !== null && closingBalancePaise !== null
      ? computedClosingPaise === closingBalancePaise
      : null;

  return {
    rows,
    unreadableRows,
    wasReversedOrder,
    openingBalancePaise,
    closingBalancePaise,
    computedClosingPaise,
    totalDebitPaise,
    totalCreditPaise,
    balanceCheckPassed,
  };
}

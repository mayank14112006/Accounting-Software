import crypto from "node:crypto";
import Papa from "papaparse";
import ExcelJS from "exceljs";
import { parseRupeesToPaise } from "../accounting/money.ts";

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

export interface ParsedStatementResult {
  rows: ParsedBankRow[];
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
        } else if (val && typeof val === "object" && "result" in val) {
          str = String((val as { result?: unknown }).result ?? "");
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
  const text = buffer.toString("utf8").replace(/^\uFEFF/, "");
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

/**
 * Parses common Indian bank statement dates into ISO YYYY-MM-DD:
 * - DD/MM/YYYY, DD-MM-YYYY, DD/MM/YY, DD-MM-YY
 * - DD MMM YYYY (e.g. "03 Nov 2026" for SBI)
 * - YYYY-MM-DD
 */
export function parseBankDate(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;

  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  const dmyMatch = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (dmyMatch) {
    const day = dmyMatch[1]!.padStart(2, "0");
    const month = dmyMatch[2]!.padStart(2, "0");
    let year = dmyMatch[3]!;
    if (year.length === 2) {
      const n = Number.parseInt(year, 10);
      year = String(n >= 70 ? 1900 + n : 2000 + n);
    }
    const mNum = Number.parseInt(month, 10);
    const dNum = Number.parseInt(day, 10);
    if (mNum >= 1 && mNum <= 12 && dNum >= 1 && dNum <= 31) {
      return `${year}-${month}-${day}`;
    }
  }

  const dMonYMatch = s.match(/^(\d{1,2})[\s\-]([A-Za-z]{3,9})[\s\-](\d{2,4})$/);
  if (dMonYMatch) {
    const day = dMonYMatch[1]!.padStart(2, "0");
    const monKey = dMonYMatch[2]!.slice(0, 3).toLowerCase();
    const month = MONTH_MAP[monKey];
    let year = dMonYMatch[3]!;
    if (year.length === 2) year = `20${year}`;
    if (month) return `${year}-${month}-${day}`;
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
  let openingBalancePaise: number | null = null;
  let lastBalancePaise: number | null = null;
  let totalDebitPaise = 0;
  let totalCreditPaise = 0;

  for (let i = mapping.headerRowIndex + 1; i < grid.length; i++) {
    const rawRow = grid[i]!;
    const rawDate = rawRow[dateIdx] ?? "";
    const narration = (rawRow[narrIdx] ?? "").trim();
    const balanceRaw = balIdx >= 0 ? rawRow[balIdx] : undefined;
    const balancePaise = balanceRaw && balanceRaw.trim() !== "" ? parseBankAmountPaise(balanceRaw) : null;

    // Detect explicit Opening Balance row (HDFC, SBI, Axis)
    if (/opening\s*balance|b\/f|brought\s*forward/i.test(narration)) {
      if (balancePaise !== null) {
        openingBalancePaise = balancePaise;
        lastBalancePaise = balancePaise;
      }
      continue;
    }

    const txnDate = parseBankDate(rawDate);
    if (!txnDate) continue;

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

    if (debitPaise === 0 && creditPaise === 0) continue;

    // Infer opening balance from first row if no explicit opening row existed
    if (openingBalancePaise === null && balancePaise !== null && rows.length === 0) {
      openingBalancePaise = balancePaise - creditPaise + debitPaise;
    }

    const referenceNo = refIdx >= 0 ? ((rawRow[refIdx] ?? "").trim() || null) : null;
    totalDebitPaise += debitPaise;
    totalCreditPaise += creditPaise;
    if (balancePaise !== null) lastBalancePaise = balancePaise;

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

  const computedClosingPaise =
    openingBalancePaise !== null ? openingBalancePaise + totalCreditPaise - totalDebitPaise : null;
  const closingBalancePaise = lastBalancePaise;
  const balanceCheckPassed =
    computedClosingPaise !== null && closingBalancePaise !== null
      ? computedClosingPaise === closingBalancePaise
      : null;

  return {
    rows,
    openingBalancePaise,
    closingBalancePaise,
    computedClosingPaise,
    totalDebitPaise,
    totalCreditPaise,
    balanceCheckPassed,
  };
}

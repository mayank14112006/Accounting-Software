import { computeRowFingerprint, parseBankDate } from "./parser.ts";

/** One printed line of a PDF page: its pieces of text from left to right, with where each sits. */
export interface PdfLineCell {
  x: number;
  xEnd: number;
  text: string;
}
export interface PdfLine {
  cells: PdfLineCell[];
}

export interface PdfStatementRow {
  txnDate: string;
  narration: string;
  referenceNo: string | null;
  debitPaise: number;
  creditPaise: number;
  balancePaise: number;
  rowFingerprint: string;
}

export interface PdfStatementResult {
  rows: PdfStatementRow[];
  /** Lines that looked like transactions but could not be read with certainty. Never dropped silently. */
  unreadable: Array<{ lineNumber: number; rawText: string; reason: string }>;
  openingBalancePaise: number | null;
  closingBalancePaise: number | null;
  computedClosingPaise: number | null;
  totalDebitPaise: number;
  totalCreditPaise: number;
  /** True only when every row moves the running balance by exactly its own amount and the totals tie. */
  balanceCheckPassed: boolean;
  wasReversedOrder: boolean;
}

const AMOUNT_RE = /^\(?-?(?:₹|Rs\.?|INR)?\s?\d{1,3}(?:,\d{2,3})*(?:\.\d{2})\)?\s?(?:CR|DR|Cr|Dr|cr|dr)?\.?$|^\(?-?\d+\.\d{2}\)?\s?(?:CR|DR|Cr|Dr|cr|dr)?\.?$/;

function parseAmount(text: string): { paise: number; marker: "cr" | "dr" | null } | null {
  const t = text.trim();
  if (!AMOUNT_RE.test(t)) return null;
  const marker = /cr\.?$/i.test(t) ? "cr" : /dr\.?$/i.test(t) ? "dr" : null;
  const negative = t.startsWith("-") || t.startsWith("(") || t.startsWith("(-");
  const digits = t.replace(/[^0-9.]/g, "");
  const [whole, frac = "00"] = digits.split(".");
  if (!whole) return null;
  const paise = Number(whole) * 100 + Number(frac.slice(0, 2).padEnd(2, "0"));
  if (!Number.isSafeInteger(paise)) return null;
  return { paise: negative ? -paise : paise, marker };
}

function lineText(line: PdfLine): string {
  return line.cells.map((c) => c.text).join(" ").replace(/\s+/g, " ").trim();
}

/** Reads the date at the start of a line; it may be one piece ("01/11/2026") or three ("01 Nov 2026"). */
function leadingDate(words: string[]): { date: string; used: number } | null {
  for (const n of [3, 2, 1]) {
    if (words.length < n) continue;
    const d = parseBankDate(words.slice(0, n).join(" "));
    if (d) return { date: d, used: n };
  }
  return null;
}

interface RawRow {
  lineNumber: number;
  rawText: string;
  txnDate: string;
  narration: string;
  amountPaise: number;
  balancePaise: number;
  /** Direction known from the line itself (a Cr/Dr mark, or separate debit and credit figures). */
  hint: "debit" | "credit" | null;
  amountXEnd: number;
}

/**
 * Reads a bank statement from the text of a PDF without any AI. A line is a transaction when it
 * starts with a date and ends with an amount and a balance. Whether money came in or went out is
 * taken from the running balance, which also proves the statement was read completely.
 */
export function parsePdfStatementLines(lines: readonly PdfLine[]): PdfStatementResult {
  const raw: RawRow[] = [];
  const unreadable: PdfStatementResult["unreadable"] = [];
  let explicitOpening: number | null = null;
  let explicitClosing: number | null = null;
  let debitColX: number | null = null;
  let creditColX: number | null = null;

  lines.forEach((line, idx) => {
    const text = lineText(line);
    if (!text) return;

    // Column headings tell us where the "money out" and "money in" figures are printed.
    if (/\bdate\b/i.test(text) && /\bbalance\b/i.test(text)) {
      for (const c of line.cells) {
        if (/withdraw|debit|\bdr\b|paid out/i.test(c.text)) debitColX = c.xEnd;
        else if (/deposit|credit|\bcr\b|paid in/i.test(c.text)) creditColX = c.xEnd;
      }
      return;
    }

    const amountCells = line.cells
      .map((c) => ({ cell: c, amt: parseAmount(c.text) }))
      .filter((x): x is { cell: PdfLineCell; amt: NonNullable<ReturnType<typeof parseAmount>> } => x.amt !== null);

    if (/opening\s*balance|\bb\/f\b|brought\s*forward/i.test(text)) {
      const last = amountCells[amountCells.length - 1];
      if (last) explicitOpening = last.amt.marker === "dr" ? -Math.abs(last.amt.paise) : last.amt.paise;
      return;
    }
    if (/closing\s*balance|\bc\/f\b|carried\s*forward/i.test(text)) {
      const last = amountCells[amountCells.length - 1];
      if (last) explicitClosing = last.amt.marker === "dr" ? -Math.abs(last.amt.paise) : last.amt.paise;
      return;
    }

    const words = text.split(" ");
    const lead = leadingDate(words);
    if (!lead) {
      // A line with no date and no figures continues the description of the row above it.
      const prev = raw[raw.length - 1];
      if (prev && amountCells.length === 0 && prev.lineNumber === idx && text.length <= 120 && !/page \d+|statement|generated/i.test(text)) {
        prev.narration = `${prev.narration} ${text}`.slice(0, 300);
        prev.lineNumber = idx + 1;
      }
      return;
    }

    if (amountCells.length < 2) {
      unreadable.push({ lineNumber: idx + 1, rawText: text, reason: "The amount or the balance is missing on this line." });
      return;
    }

    const balanceEntry = amountCells[amountCells.length - 1]!;
    const balancePaise = balanceEntry.amt.marker === "dr" ? -Math.abs(balanceEntry.amt.paise) : balanceEntry.amt.paise;
    const money = amountCells.slice(0, -1);
    let amountEntry = money[money.length - 1]!;
    let hint: RawRow["hint"] = null;
    if (money.length >= 2) {
      // Separate "out" and "in" figures on one line: one of them is nil.
      const [out, inn] = [money[money.length - 2]!, money[money.length - 1]!];
      if (out.amt.paise !== 0 && inn.amt.paise === 0) {
        amountEntry = out;
        hint = "debit";
      } else if (inn.amt.paise !== 0 && out.amt.paise === 0) {
        amountEntry = inn;
        hint = "credit";
      }
    }
    if (!hint && amountEntry.amt.marker) hint = amountEntry.amt.marker === "cr" ? "credit" : "debit";
    if (!hint && amountEntry.amt.paise < 0) hint = "debit";

    const skip = new Set(amountCells.map((a) => a.cell));
    const narrationWords = line.cells
      .filter((c) => !skip.has(c))
      .map((c) => c.text)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim()
      .split(" ")
      .slice(lead.used);
    // A second date straight after the first is the value date, not part of the description.
    const second = leadingDate(narrationWords);
    const narration = (second ? narrationWords.slice(second.used) : narrationWords).join(" ").trim();

    raw.push({
      lineNumber: idx + 1,
      rawText: text,
      txnDate: lead.date,
      narration: narration || "Bank entry",
      amountPaise: Math.abs(amountEntry.amt.paise),
      balancePaise,
      hint,
      amountXEnd: amountEntry.cell.xEnd,
    });
  });

  const resolve = (ordered: RawRow[]) => {
    const rows: PdfStatementRow[] = [];
    const problems: PdfStatementResult["unreadable"] = [];
    let prev: number | null = explicitOpening;
    let consistent = true;
    for (const r of ordered) {
      let direction: "debit" | "credit" | null = null;
      if (prev !== null) {
        if (prev + r.amountPaise === r.balancePaise) direction = "credit";
        else if (prev - r.amountPaise === r.balancePaise) direction = "debit";
        else consistent = false;
      }
      if (!direction) direction = r.hint;
      if (!direction && debitColX !== null && creditColX !== null) {
        direction = Math.abs(r.amountXEnd - debitColX) <= Math.abs(r.amountXEnd - creditColX) ? "debit" : "credit";
      }
      if (!direction) {
        problems.push({ lineNumber: r.lineNumber, rawText: r.rawText, reason: "Could not tell whether this is money in or money out." });
        consistent = false;
        prev = r.balancePaise;
        continue;
      }
      const debitPaise = direction === "debit" ? r.amountPaise : 0;
      const creditPaise = direction === "credit" ? r.amountPaise : 0;
      rows.push({
        txnDate: r.txnDate,
        narration: r.narration,
        referenceNo: null,
        debitPaise,
        creditPaise,
        balancePaise: r.balancePaise,
        rowFingerprint: computeRowFingerprint({
          txnDate: r.txnDate,
          debitPaise,
          creditPaise,
          narration: r.narration,
          balancePaise: r.balancePaise,
        }),
      });
      prev = r.balancePaise;
    }
    return { rows, problems, consistent };
  };

  let wasReversedOrder = false;
  let attempt = resolve(raw);
  if (!attempt.consistent && raw.length > 1 && explicitOpening === null) {
    const reversed = resolve([...raw].reverse());
    if (reversed.consistent) {
      attempt = reversed;
      wasReversedOrder = true;
    }
  }

  const rows = attempt.rows;
  const totalDebitPaise = rows.reduce((s, r) => s + r.debitPaise, 0);
  const totalCreditPaise = rows.reduce((s, r) => s + r.creditPaise, 0);
  const first = rows[0];
  const last = rows[rows.length - 1];
  const openingBalancePaise =
    explicitOpening !== null ? explicitOpening : first ? first.balancePaise - first.creditPaise + first.debitPaise : null;
  const closingBalancePaise = explicitClosing !== null ? explicitClosing : last ? last.balancePaise : null;
  const computedClosingPaise =
    openingBalancePaise !== null ? openingBalancePaise + totalCreditPaise - totalDebitPaise : null;

  return {
    rows,
    unreadable: [...unreadable, ...attempt.problems],
    openingBalancePaise,
    closingBalancePaise,
    computedClosingPaise,
    totalDebitPaise,
    totalCreditPaise,
    balanceCheckPassed:
      rows.length > 0 &&
      attempt.consistent &&
      computedClosingPaise !== null &&
      closingBalancePaise !== null &&
      computedClosingPaise === closingBalancePaise,
    wasReversedOrder,
  };
}

/**
 * Pulls the printed lines out of a PDF, keeping where each piece of text sits. Returns null when
 * the PDF cannot be read here (scanned pages, a password, or a damaged file).
 */
export async function extractPdfLines(buffer: Buffer, password?: string): Promise<PdfLine[] | null> {
  try {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const doc = await pdfjs.getDocument({
      data: new Uint8Array(buffer),
      password: password || undefined,
      useSystemFonts: true,
    }).promise;
    // A statement longer than can be read here is not read in part: a partly read statement could
    // still pass its balance check and silently lose its last pages.
    if (tooLongToReadWithoutHelp(doc.numPages)) return [];
    const out: PdfLine[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const byY = new Map<number, PdfLineCell[]>();
      for (const item of content.items) {
        if (!("str" in item) || !String(item.str).trim()) continue;
        const t = item.transform as number[];
        const x = t[4] ?? 0;
        const y = Math.round((t[5] ?? 0) / 3) * 3;
        const cell = { x, xEnd: x + (item.width ?? 0), text: String(item.str).trim() };
        const list = byY.get(y);
        if (list) list.push(cell);
        else byY.set(y, [cell]);
      }
      for (const y of [...byY.keys()].sort((a, b) => b - a)) {
        const cells = byY.get(y)!.sort((a, b) => a.x - b.x);
        // Pieces printed right next to each other are one word or figure.
        const merged: PdfLineCell[] = [];
        for (const c of cells) {
          const prev = merged[merged.length - 1];
          if (prev && c.x - prev.xEnd < 1.5) {
            prev.text += c.text;
            prev.xEnd = c.xEnd;
          } else {
            merged.push({ ...c });
          }
        }
        out.push({ cells: merged });
      }
    }
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** The most pages of a PDF statement that are read here; a longer one goes to the other reader or is split by the user. */
export const MAX_STATEMENT_PAGES = 60;
export function tooLongToReadWithoutHelp(pages: number): boolean {
  return pages > MAX_STATEMENT_PAGES;
}

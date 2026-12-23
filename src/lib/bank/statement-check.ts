/**
 * Does a bank statement add up?
 *
 * A statement is right when opening balance + money in - money out = closing balance, and when
 * each line's running balance follows from the line before. When it is not right, the user is
 * shown the first line where the running balance stops agreeing, because that is where a line is
 * missing or was read wrongly.
 */
export interface CheckRow {
  txnDate: string;
  narration: string;
  debitPaise: number;
  creditPaise: number;
  balancePaise: number | null;
}

export interface StatementBreak {
  /** Position in the statement, counting from 1. */
  lineNumber: number;
  txnDate: string;
  narration: string;
  /** What the balance should be after this line, going by the line before it. */
  expectedBalancePaise: number;
  /** What the statement itself shows after this line. */
  statedBalancePaise: number;
}

export interface StatementCheck {
  openingPaise: number | null;
  closingPaise: number | null;
  computedClosingPaise: number | null;
  /** null when there is nothing to check against (no balances anywhere). */
  passed: boolean | null;
  /** Where the closing balance came from: the statement's own summary, or the last line's running balance. */
  closingFrom: "summary" | "last_line" | null;
  firstBreak: StatementBreak | null;
}

export function checkStatement(rows: readonly CheckRow[], summaryOpeningPaise: number | null, summaryClosingPaise: number | null): StatementCheck {
  const withBalance = rows.filter((r) => r.balancePaise !== null);
  const first = rows[0];
  const last = withBalance[withBalance.length - 1];

  // Opening: the statement's own figure, or worked back from the first line's running balance.
  let openingPaise = summaryOpeningPaise;
  if (openingPaise === null && first && first.balancePaise !== null) openingPaise = first.balancePaise - first.creditPaise + first.debitPaise;

  // Closing: the statement's own figure. A summary that is missing, or that reads as zero while the
  // last line shows a balance, was not read; the last line's running balance is the closing balance.
  let closingPaise = summaryClosingPaise;
  let closingFrom: StatementCheck["closingFrom"] = summaryClosingPaise === null ? null : "summary";
  const lastIsFinalLine = last !== undefined && last === rows[rows.length - 1];
  if (lastIsFinalLine && (closingPaise === null || (closingPaise === 0 && last!.balancePaise !== 0))) {
    closingPaise = last!.balancePaise;
    closingFrom = "last_line";
  }

  const totalIn = rows.reduce((s, r) => s + r.creditPaise, 0);
  const totalOut = rows.reduce((s, r) => s + r.debitPaise, 0);
  const computedClosingPaise = openingPaise !== null ? openingPaise + totalIn - totalOut : null;

  // The first line whose running balance does not follow from the one before it.
  let firstBreak: StatementBreak | null = null;
  if (openingPaise !== null) {
    let running = openingPaise;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      const expected = running + r.creditPaise - r.debitPaise;
      if (r.balancePaise !== null) {
        if (r.balancePaise !== expected && !firstBreak) {
          firstBreak = { lineNumber: i + 1, txnDate: r.txnDate, narration: r.narration, expectedBalancePaise: expected, statedBalancePaise: r.balancePaise };
        }
        running = r.balancePaise;
      } else {
        running = expected;
      }
    }
  }

  const passed = computedClosingPaise !== null && closingPaise !== null ? computedClosingPaise === closingPaise && firstBreak === null : withBalance.length > 0 && openingPaise !== null ? firstBreak === null : null;
  return { openingPaise, closingPaise, computedClosingPaise, passed, closingFrom, firstBreak };
}

/* ------------------------------------------------------------------ whose statement is it */

const BANKS: Array<{ name: string; words: RegExp; ifsc: string[] }> = [
  { name: "State Bank of India", words: /\bstate bank of india\b|\bsbi\b/i, ifsc: ["SBIN"] },
  { name: "HDFC Bank", words: /\bhdfc bank\b|\bhdfc\b/i, ifsc: ["HDFC"] },
  { name: "ICICI Bank", words: /\bicici bank\b|\bicici\b/i, ifsc: ["ICIC"] },
  { name: "Axis Bank", words: /\baxis bank\b/i, ifsc: ["UTIB"] },
  { name: "Kotak Mahindra Bank", words: /\bkotak mahindra\b|\bkotak\b/i, ifsc: ["KKBK"] },
  { name: "Bank of Maharashtra", words: /\bbank of maharashtra\b|\bmahabank\b/i, ifsc: ["MAHB"] },
  { name: "Bank of Baroda", words: /\bbank of baroda\b/i, ifsc: ["BARB"] },
  { name: "Punjab National Bank", words: /\bpunjab national bank\b/i, ifsc: ["PUNB"] },
  { name: "Canara Bank", words: /\bcanara bank\b/i, ifsc: ["CNRB"] },
  { name: "Union Bank of India", words: /\bunion bank of india\b/i, ifsc: ["UBIN"] },
  { name: "Bank of India", words: /\bbank of india\b/i, ifsc: ["BKID"] },
  { name: "Indian Bank", words: /\bindian bank\b/i, ifsc: ["IDIB"] },
  { name: "Indian Overseas Bank", words: /\bindian overseas bank\b/i, ifsc: ["IOBA"] },
  { name: "Central Bank of India", words: /\bcentral bank of india\b/i, ifsc: ["CBIN"] },
  { name: "UCO Bank", words: /\buco bank\b/i, ifsc: ["UCBA"] },
  { name: "IDBI Bank", words: /\bidbi bank\b|\bidbi\b/i, ifsc: ["IBKL"] },
  { name: "IDFC First Bank", words: /\bidfc first\b|\bidfc\b/i, ifsc: ["IDFB"] },
  { name: "IndusInd Bank", words: /\bindusind\b/i, ifsc: ["INDB"] },
  { name: "Yes Bank", words: /\byes bank\b/i, ifsc: ["YESB"] },
  { name: "Federal Bank", words: /\bfederal bank\b/i, ifsc: ["FDRL"] },
  { name: "RBL Bank", words: /\brbl bank\b/i, ifsc: ["RATN"] },
  { name: "AU Small Finance Bank", words: /\bau small finance\b/i, ifsc: ["AUBL"] },
  { name: "Bandhan Bank", words: /\bbandhan bank\b/i, ifsc: ["BDBL"] },
  { name: "South Indian Bank", words: /\bsouth indian bank\b/i, ifsc: ["SIBL"] },
  { name: "Karnataka Bank", words: /\bkarnataka bank\b/i, ifsc: ["KARB"] },
  { name: "Punjab & Sind Bank", words: /\bpunjab (and|&) sind bank\b/i, ifsc: ["PSIB"] },
  { name: "Saraswat Bank", words: /\bsaraswat\b/i, ifsc: ["SRCB"] },
];

/**
 * The bank a statement is from, read from the top of the statement (its heading and the
 * account's own IFSC). Lines further down name other banks in every NEFT and UPI line, so only
 * the heading is looked at. Returns null when the heading does not say.
 */
export function detectStatementBank(headingText: string): string | null {
  // The heading ends where the lines begin: at the first line that starts with a date, or at the
  // row of column titles. Every NEFT and UPI line below that names some other bank.
  const lines = headingText.split(/\r?\n/);
  const firstLine = lines.findIndex((l) => /^[\s,"]*\d{1,2}[\/\-. ][A-Za-z0-9]{1,3}[\/\-. ]\d{2,4}/.test(l) || /\b(narration|particulars|description|transaction remarks)\b/i.test(l));
  const head = (firstLine >= 0 ? lines.slice(0, firstLine) : lines).join("\n").slice(0, 1500);
  // "Bank of India" is also the end of "State Bank of India", "Union Bank of India" and so on, so the longest name wins.
  const byName = BANKS.filter((b) => b.words.test(head)).sort((a, b) => b.name.length - a.name.length)[0];
  if (byName) return byName.name;
  const ifsc = /\bIFSC\b[^\n]{0,20}?\b([A-Z]{4})0[A-Z0-9]{6}\b/.exec(head.toUpperCase());
  if (ifsc) return BANKS.find((b) => b.ifsc.includes(ifsc[1]!.toUpperCase()))?.name ?? null;
  return null;
}

/** True when the account the statement was uploaded into is plainly a different bank. */
export function isDifferentBank(detected: string | null, accountBankName: string): boolean {
  if (!detected) return false;
  const bank = BANKS.find((b) => b.name === detected);
  if (!bank) return false;
  const chosen = accountBankName.trim();
  if (!chosen) return false;
  if (bank.words.test(chosen) || bank.ifsc.some((c) => chosen.toUpperCase().includes(c))) return false;
  // The chosen account names some other bank we know: a clear mismatch. A name we do not recognise ("Main account") is left alone.
  return BANKS.some((b) => b.name !== detected && (b.words.test(chosen) || b.ifsc.some((c) => new RegExp(`\\b${c}\\b`, "i").test(chosen))));
}

/** Cuts a long statement's text into parts on line ends, so every page reaches the reader and nothing is dropped. */
export function splitStatementText(text: string, maxChars = 12000): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let current = "";
  for (const line of text.split(/\r?\n/)) {
    if (current.length + line.length + 1 > maxChars && current) {
      parts.push(current);
      current = "";
    }
    // A single line longer than the limit is cut on spaces rather than lost.
    if (line.length > maxChars) {
      for (let at = 0; at < line.length; at += maxChars) parts.push(line.slice(at, at + maxChars));
      continue;
    }
    current += (current ? "\n" : "") + line;
  }
  if (current) parts.push(current);
  return parts;
}

import { cleanBusinessName } from "../understand/names.ts";

/**
 * Reads who a bank line is from or to, in code (no AI).
 *
 * Banks write the same payment in many shapes:
 *   UPI/CR/612345678901/SHREE GANESH TRADERS/okicici
 *   UPI-RAMESH KUMAR-ramesh@okaxis-HDFC0001234-612345678901-PAYMENT
 *   NEFT DR-SBIN0001234-OKHLA PROPERTIES-RENT NOV
 *   IMPS/612345679999/HDFC0000123/HINDUSTAN WHOLESALE HUB/INV 42
 * The payee's name is what the user recognises, so it is pulled out and the reference numbers,
 * bank codes and UPI ids are kept apart from it.
 */
export type PayeeChannel = "upi" | "neft" | "rtgs" | "imps" | "ach" | "card" | "cheque" | "cash" | "atm" | "charges" | "interest" | "transfer" | "other";

export interface Payee {
  channel: PayeeChannel;
  /** The person or business, as written, with reference numbers removed. Null when the line names nobody. */
  payeeName: string | null;
  upiId: string | null;
  ifsc: string | null;
  reference: string | null;
  remark: string | null;
}

const IFSC = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const UPI_ID = /^[a-z0-9._-]{2,}@[a-z][a-z0-9.]{1,}$/i;
// Words that are part of how the bank writes the line, never a name.
const NOISE = new Set([
  "upi", "neft", "rtgs", "imps", "ach", "nach", "ecs", "pos", "ecom", "atm", "cr", "dr", "c", "d", "by", "to", "transfer", "trf", "tfr", "txn", "ref", "refno", "utr", "inb", "mob", "mb", "ib", "net", "netbanking",
  "payment", "pay", "paid", "from", "for", "inward", "outward", "debit", "credit", "clg", "chq", "cheque", "dep", "deposit", "wdl", "withdrawal", "cash", "self", "p2a", "p2m", "p2p", "mmt", "bil", "billpay", "bbps", "onl", "online", "ft", "fund", "funds", "n", "na", "null", "collect", "sent", "received", "no", "remarks", "micr", "tpt", "thru", "through", "via", "ac", "acct", "account",
]);
// The short bank handles that follow a name in a UPI line ("/okicici", "/HDFC", "/SBIN").
const BANK_TAGS = new Set([
  "okicici", "okaxis", "okhdfcbank", "oksbi", "ybl", "ibl", "axl", "paytm", "apl", "upi", "hdfc", "hdfcbank", "icici", "icic", "sbi", "sbin", "axis", "utib", "kotak", "kkbk", "pnb", "punb", "bob", "barb", "yesb", "yes", "idfb", "idfc", "indb", "ubin", "canara", "cnrb", "boi", "bkid", "mahb", "bom", "iob", "ioba", "federal", "fdrl", "rbl", "ratn", "airp", "airtel", "jio", "fino", "aubl", "au", "citi", "hsbc", "dbs", "sc", "scbl", "uco", "ucba", "central", "cbin", "indian", "idib", "union",
]);

// Words that say what a payment was for. Alone they are a remark, never the payee.
const REMARK_ONLY = new Set(["salary", "sal", "advance", "adv", "rent", "bill", "bills", "invoice", "inv", "order", "loan", "emi", "refund", "fees", "fee", "purchase", "sale", "sales", "goods", "material", "commission", "bonus", "wages", "gift", "personal", "family", "misc", "others", "other", "expenses", "exp", "nov", "dec", "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct"]);

const isRef = (t: string) => /^\d{5,}$/.test(t) || /^[A-Z]{0,6}\d{6,}[A-Z0-9]*$/i.test(t) || (/^[A-Z0-9]{12,}$/i.test(t) && (t.match(/\d/g) ?? []).length >= 6);
const isMasked = (t: string) => /^[xX*]{2,}\d*$/.test(t) || /^\d*[xX*]{3,}\d*$/.test(t) || /^\*+$/.test(t);
const plain = (w: string) => w.toLowerCase().replace(/[^a-z0-9]/g, "");

function channelOf(text: string): PayeeChannel {
  const t = ` ${text.toUpperCase().replace(/[^A-Z0-9]+/g, " ")} `;
  if (/ (ATM|ATW|NWD|AWB|CWDR) /.test(t) || / CASH (WDL|WITHDRAWAL|WD) /.test(t)) return "atm";
  if (/ (CHARGES|CHGS|CHG|CHRG|CHRGS) /.test(t)) return "charges";
  if (/ UPI /.test(t) || /[a-z0-9._-]{2,}@[a-z]/i.test(text)) return "upi";
  if (/ RTGS /.test(t)) return "rtgs";
  if (/ NEFT /.test(t)) return "neft";
  if (/ (IMPS|MMT) /.test(t)) return "imps";
  if (/ (ACH|NACH|ECS|MANDATE) /.test(t)) return "ach";
  if (/ (POS|ECOM|VISA|MASTERCARD|RUPAY) /.test(t)) return "card";
  if (/ (CHQ|CHEQUE|CLG|CLEARING) /.test(t)) return "cheque";
  if (/ (INT|INTEREST) /.test(t) || /INT\.?\s*(PD|CR|PAID|COLL)/i.test(text)) return "interest";
  if (/ CASH /.test(t) || / (CDM|BNA) /.test(t)) return "cash";
  if (/ (TRANSFER|TRF|TFR|FT|INB|IB) /.test(t)) return "transfer";
  return "other";
}

/** Reads the payee out of one bank narration. */
export function extractPayee(narration: string): Payee {
  // "M/S" is part of a name, not a separator.
  let text = (narration ?? "").replace(/\bM\s*\/\s*S\b\.?/gi, " ").replace(/\s+/g, " ").trim();
  const channel = channelOf(text);
  const out: Payee = { channel, payeeName: null, upiId: null, ifsc: null, reference: null, remark: null };
  if (!text) return out;

  // A UPI id is taken out first: it may itself hold dots and hyphens.
  const upi = /[a-z0-9][a-z0-9._-]{1,}@[a-z][a-z0-9.]{1,}/i.exec(text);
  if (upi) {
    // "UPI-RAMESH KUMAR-ramesh.kumar@oksbi": the hyphens before the id belong to the line, not the id.
    // Ids are written in small letters and names in capitals, so the id starts after the last part in capitals.
    const at = upi[0].lastIndexOf("@");
    const segs = upi[0].slice(0, at).split("-");
    let from = segs.length - 1;
    while (from > 0 && !/^[A-Z][A-Z .]*$/.test(segs[from - 1]!)) from -= 1;
    const id = `${segs.slice(from).join("-")}${upi[0].slice(at)}`;
    const start = upi.index + (upi[0].length - id.length);
    out.upiId = id.toLowerCase();
    text = `${text.slice(0, start)} / ${text.slice(start + id.length)}`;
  }

  // Lines that name nobody: the bank's own charges, interest, ATM and plain cash.
  const nobody = channel === "atm" || channel === "charges" || channel === "interest" || channel === "cash";

  // Banks put "/", "-", ":" or "|" between the parts of a line.
  const parts = text.split(/[\/|:\-]+|\s{2,}/).map((p) => p.trim()).filter(Boolean);
  const kept: string[] = [];
  for (const part of parts) {
    const words: string[] = [];
    for (const w of part.split(/\s+/)) {
      const bare = w.replace(/[.,;()]+$/g, "");
      if (!bare) continue;
      if (IFSC.test(bare.toUpperCase())) {
        out.ifsc = out.ifsc ?? bare.toUpperCase();
        continue;
      }
      if (isRef(bare)) {
        out.reference = out.reference ?? bare;
        continue;
      }
      if (isMasked(bare)) continue;
      words.push(w);
    }
    // Bank words at either end of a part fall away; a name keeps its inner words as written.
    while (words.length && NOISE.has(plain(words[0]!))) words.shift();
    while (words.length && NOISE.has(plain(words[words.length - 1]!))) words.pop();
    if (words.length === 0) continue;
    if (words.length === 1 && BANK_TAGS.has(plain(words[0]!))) continue;
    kept.push(words.join(" "));
  }

  const isName = (part: string) => {
    if (part.replace(/[^a-z]/gi, "").length < 2) return false;
    // "Salary", "Rent Nov", "Inv 42" say what it was for, not who.
    return !part.split(" ").every((w) => REMARK_ONLY.has(plain(w)) || /^\d+$/.test(w));
  };
  if (!nobody) {
    const at = kept.findIndex(isName);
    if (at >= 0) {
      out.payeeName = kept[at]!.replace(/^[\s.]+|[\s.]+$/g, "").slice(0, 80);
      const rest = [...kept.slice(0, at), ...kept.slice(at + 1)].join(" ").trim();
      out.remark = rest ? rest.slice(0, 80) : null;
    } else {
      out.remark = kept.join(" ").slice(0, 80) || null;
      // A UPI line with no name still has someone behind it when the id is a name, not a phone number.
      if (out.upiId) {
        const handle = out.upiId.split("@")[0]!.replace(/[._-]+/g, " ").replace(/\d+/g, " ").replace(/\s+/g, " ").trim();
        if (handle.length >= 4) out.payeeName = handle.toUpperCase();
      }
    }
  } else {
    out.remark = kept.join(" ").slice(0, 80) || null;
  }
  return out;
}

/**
 * The key lines of the same payee share. It is the cleaned name; a line with no name falls back to
 * its UPI id, and a line that names nobody (charges, interest, ATM) is grouped by its channel.
 */
export function payeeNameKey(p: Payee): string {
  const name = cleanBusinessName(p.payeeName);
  if (name) return `n:${name}`;
  if (p.upiId) return `u:${p.upiId}`;
  return `c:${p.channel}`;
}

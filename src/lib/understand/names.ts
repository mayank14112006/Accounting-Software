/**
 * Comparing the names of businesses and people.
 *
 * A name printed on a bill or in a bank line is never written the same way twice: "M/s Shree
 * Shyam Traders Pvt. Ltd." and "SHRI SHYAM TRADERS" are the same business, while "Shree Shyam
 * Traders" and "Shree Ram Traders" are not. These helpers decide that in one place.
 */

// Words that say what kind of business it is, not which business it is.
const FORM_WORDS = [
  "m/s", "ms", "messrs", "pvt", "private", "ltd", "limited", "llp", "opc", "inc", "co", "company", "and co", "& co", "and sons", "& sons",
  "sons", "bros", "brothers", "prop", "proprietor", "huf", "regd",
];
const HONORIFIC = /\b(shree|shri|sri|sree|shre)\b/g;

/** A name reduced to the words that identify the business: no "M/s", "Pvt Ltd", dots or extra spaces. */
export function cleanBusinessName(name: string | null | undefined): string {
  let s = (name ?? "").toLowerCase();
  s = s.replace(/\bm\s*\/\s*s\b\.?/g, " ").replace(/&/g, " and ");
  s = s.replace(/[.,'"`()\-_/\\]+/g, " ").replace(/\s+/g, " ").trim();
  s = s.replace(HONORIFIC, "shri");
  // Longest forms first, so "private limited" goes before "limited".
  for (const w of [...FORM_WORDS].sort((a, b) => b.length - a.length)) {
    const plain = w.replace(/&/g, "and").replace(/[./]/g, " ").replace(/\s+/g, " ").trim();
    if (!plain) continue;
    s = s.replace(new RegExp(`(^|\\s)${plain.replace(/\s/g, "\\s")}(?=\\s|$)`, "g"), " ");
  }
  return s.replace(/\band\b\s*$/g, " ").replace(/\s+/g, " ").trim();
}

/** The words of a cleaned name. */
export function nameWords(name: string | null | undefined): string[] {
  return cleanBusinessName(name).split(" ").filter(Boolean);
}

/** True when two names are the same business name once cleaned. */
export function sameBusinessName(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = cleanBusinessName(a);
  return ca.length > 0 && ca === cleanBusinessName(b);
}

/**
 * True when two names are close enough to ask "is this the same?", but not the same. Close means
 * most of the words are shared. It is only ever a question, never a decision.
 */
export function closeBusinessName(a: string | null | undefined, b: string | null | undefined): boolean {
  const wa = nameWords(a);
  const wb = nameWords(b);
  if (wa.length === 0 || wb.length === 0 || wa.join(" ") === wb.join(" ")) return false;
  const setB = new Set(wb);
  const shared = wa.filter((w) => setB.has(w)).length;
  const union = new Set([...wa, ...wb]).size;
  return shared >= 1 && shared / union >= 0.5;
}

/** The state a GSTIN belongs to (its first two digits), or null when it is not a GSTIN. */
export function stateCodeFromGstin(gstin: string | null | undefined): string | null {
  const g = (gstin ?? "").trim().toUpperCase();
  return /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z0-9]Z[A-Z0-9]$/.test(g) ? g.slice(0, 2) : null;
}

export function cleanGstin(gstin: string | null | undefined): string | null {
  const g = (gstin ?? "").replace(/\s+/g, "").toUpperCase();
  return stateCodeFromGstin(g) ? g : null;
}

/** True when every word of `phrase` appears in `text` as a whole word, in order and together. */
export function hasWholeWords(text: string, phrase: string): boolean {
  const t = ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  const p = phrase.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return p.length > 0 && t.includes(` ${p} `);
}

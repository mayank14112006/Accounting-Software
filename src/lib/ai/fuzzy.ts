/**
 * Code-based fuzzy matching for extracted bill parties and line items.
 */

export interface FuzzyPartyRef {
  id: string;
  name: string;
  gstin: string | null;
}

export interface FuzzyItemRef {
  id: string;
  name: string;
  hsnSac: string | null;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function tokenJaccard(a: string, b: string): number {
  const ta = new Set(norm(a).split(" ").filter((t) => t.length >= 2));
  const tb = new Set(norm(b).split(" ").filter((t) => t.length >= 2));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) {
    if (tb.has(t)) inter += 1;
  }
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export function matchExtractedParty(
  params: { name?: string | null; gstin?: string | null },
  parties: readonly FuzzyPartyRef[]
): { partyId: string | null; matchReason: "gstin" | "exact_name" | "fuzzy_name" | "none"; score: number } {
  const gstin = params.gstin?.trim().toUpperCase();
  if (gstin) {
    const byGstin = parties.find((p) => p.gstin?.toUpperCase() === gstin);
    if (byGstin) return { partyId: byGstin.id, matchReason: "gstin", score: 1 };
  }

  const name = params.name?.trim();
  if (!name) return { partyId: null, matchReason: "none", score: 0 };

  const target = norm(name);
  let best: { id: string; score: number } | null = null;
  for (const p of parties) {
    const pNorm = norm(p.name);
    if (pNorm === target) return { partyId: p.id, matchReason: "exact_name", score: 1 };
    const score = tokenJaccard(name, p.name);
    if (score > (best?.score ?? 0)) {
      best = { id: p.id, score };
    }
  }

  if (best && best.score >= 0.5) {
    return { partyId: best.id, matchReason: "fuzzy_name", score: best.score };
  }
  return { partyId: null, matchReason: "none", score: best?.score ?? 0 };
}

export function matchExtractedItem(
  params: { name: string; hsnSac?: string | null },
  items: readonly FuzzyItemRef[]
): { itemId: string | null; score: number } {
  const target = norm(params.name);
  const hsn = params.hsnSac?.trim();

  let best: { id: string; score: number } | null = null;
  for (const it of items) {
    if (norm(it.name) === target) return { itemId: it.id, score: 1 };
    let score = tokenJaccard(params.name, it.name);
    if (hsn && it.hsnSac === hsn && score >= 0.25) {
      score = Math.min(0.95, score + 0.2);
    }
    if (score > (best?.score ?? 0)) {
      best = { id: it.id, score };
    }
  }
  if (best && best.score >= 0.45) {
    return { itemId: best.id, score: best.score };
  }
  return { itemId: null, score: best?.score ?? 0 };
}

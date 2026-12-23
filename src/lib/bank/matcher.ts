/**
 * Priority-order deterministic bank row matcher (NO AI in Phase 3).
 * Order of intelligence (Section 4 of Master Prompt):
 *   1. Saved user rules (ordered by ascending priority)
 *   2. Exact / fuzzy party name match in code
 *   3. Suspense A/c fallback
 */

export interface BankRuleCandidate {
  id: string;
  bankAccountId: string | null;
  priority: number;
  matchField: "narration" | "ref" | "both";
  matchType: "contains" | "starts_with" | "exact" | "regex";
  pattern: string;
  targetAccountId: string;
  targetPartyId: string | null;
  voucherType: "receipt" | "payment" | "contra" | "journal";
  isActive: boolean;
}

export interface PartyCandidate {
  id: string;
  name: string;
  accountId: string;
  type: "customer" | "supplier" | "both";
}

export interface BankRowMatchResult {
  matchSource: "rule" | "fuzzy_party" | "suspense";
  matchedRuleId: string | null;
  suggestedAccountId: string;
  suggestedPartyId: string | null;
  suggestedVoucherType: "receipt" | "payment" | "contra" | "journal";
  confidenceBps: number; // 0..10000
}

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function ruleMatches(rule: BankRuleCandidate, narration: string, refNo: string | null): boolean {
  const targets: string[] = [];
  if (rule.matchField === "narration" || rule.matchField === "both") targets.push(narration);
  if ((rule.matchField === "ref" || rule.matchField === "both") && refNo) targets.push(refNo);

  const patRaw = rule.pattern.trim();
  if (!patRaw) return false;
  const patNorm = normalizeText(patRaw);
  const patLower = patRaw.toLowerCase();

  for (const t of targets) {
    const tLower = t.toLowerCase();
    const tNorm = normalizeText(t);
    if (rule.matchType === "exact") {
      if (tLower === patLower || tNorm === patNorm) return true;
    } else if (rule.matchType === "starts_with") {
      if (tLower.startsWith(patLower) || tNorm.startsWith(patNorm)) return true;
    } else if (rule.matchType === "contains") {
      if (tLower.includes(patLower) || (patNorm.length >= 3 && tNorm.includes(patNorm))) return true;
    } else if (rule.matchType === "regex") {
      try {
        if (new RegExp(patRaw, "i").test(t)) return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "co",
  "company",
  "pvt",
  "ltd",
  "llp",
  "traders",
  "trading",
  "enterprises",
  "mart",
  "store",
  "house",
  "india",
  "upi",
  "neft",
  "imps",
  "rtgs",
  "cr",
  "dr",
  "pay",
  "transfer",
  "chq",
  "dep",
]);

/**
 * Round 5: a party is matched on whole words only ("Ram" never matches "RAMESH KUMAR" or
 * "PARAMOUNT"), a name of one word or shorter than 5 letters never matches by itself, and a
 * name match is only ever a suggestion: its score stays below the line for approving in bulk.
 */
export const NAME_SUGGESTION_BPS = 6000;

function scorePartyFuzzy(narrationNorm: string, partyName: string): number {
  const partyNorm = normalizeText(partyName);
  const words = partyNorm.split(" ").filter(Boolean);
  if (words.length < 2 || partyNorm.length < 5) return 0;
  const padded = ` ${narrationNorm} `;
  // The whole name, as whole words, in the bank line.
  if (padded.includes(` ${partyNorm} `)) return NAME_SUGGESTION_BPS;
  // Or every identifying word of the name (not "traders", "store", ...), each as a whole word.
  const tokens = words.filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
  if (tokens.length < 2) return 0;
  const narrTokens = new Set(narrationNorm.split(" "));
  return tokens.every((t) => narrTokens.has(t)) ? NAME_SUGGESTION_BPS - 500 : 0;
}

export interface BuiltinLedgerSuggestions {
  bankChargesAccountId?: string;
  interestPaidAccountId?: string;
  interestReceivedAccountId?: string;
  cashAccountId?: string;
}

export function matchBankRow(input: {
  bankAccountId: string;
  narration: string;
  referenceNo: string | null;
  debitPaise: number;
  creditPaise: number;
  rules: readonly BankRuleCandidate[];
  parties: readonly PartyCandidate[];
  suspenseAccountId: string;
  builtinAccounts?: BuiltinLedgerSuggestions;
}): BankRowMatchResult {
  const defaultVoucherType: "receipt" | "payment" =
    input.creditPaise > 0 ? "receipt" : "payment";

  // 1. Saved user rules (sorted by ascending priority)
  const orderedRules = [...input.rules]
    .filter((r) => r.isActive && (!r.bankAccountId || r.bankAccountId === input.bankAccountId))
    .sort((a, b) => a.priority - b.priority);

  for (const rule of orderedRules) {
    if (ruleMatches(rule, input.narration, input.referenceNo)) {
      return {
        matchSource: "rule",
        matchedRuleId: rule.id,
        suggestedAccountId: rule.targetAccountId,
        suggestedPartyId: rule.targetPartyId,
        suggestedVoucherType: rule.voucherType,
        confidenceBps: 9800,
      };
    }
  }

  // 2. Exact / fuzzy party match in code
  const narrNorm = normalizeText(`${input.narration} ${input.referenceNo ?? ""}`);
  let bestParty: PartyCandidate | null = null;
  let bestScore = 0;

  for (const party of input.parties) {
    const score = scorePartyFuzzy(narrNorm, party.name);
    if (score > bestScore) {
      bestScore = score;
      bestParty = party;
    }
  }

  if (bestParty && bestScore > 0) {
    return {
      matchSource: "fuzzy_party",
      matchedRuleId: null,
      suggestedAccountId: bestParty.accountId,
      suggestedPartyId: bestParty.id,
      suggestedVoucherType: defaultVoucherType,
      confidenceBps: bestScore,
    };
  }

  // 3. Built-in obvious ledger suggestions (NO AI): bank charges, interest, cash withdrawal/deposit
  const text = `${input.narration} ${input.referenceNo ?? ""}`;
  const b = input.builtinAccounts;
  if (b) {
    if (
      input.debitPaise > 0 &&
      b.bankChargesAccountId &&
      /bank\s*charg|sms\s*ch(?:a)?rg|annual\s*fee|ledger\s*folio|min(?:imum)?\s*bal(?:ance)?\s*charg|service\s*charg|card\s*fee|amc\s*charg|neft\s*charg|rtgs\s*charg|imps\s*charg|cheque\s*return\s*charg|chq\s*ret\s*charg|gst\s*on\s*charg/i.test(
        text
      )
    ) {
      return {
        matchSource: "rule",
        matchedRuleId: null,
        suggestedAccountId: b.bankChargesAccountId,
        suggestedPartyId: null,
        suggestedVoucherType: "payment",
        confidenceBps: 8400,
      };
    }

    if (
      input.creditPaise > 0 &&
      b.interestReceivedAccountId &&
      /\bint(?:erest)?\b|\bint\.?\s*cr\b/i.test(text)
    ) {
      return {
        matchSource: "rule",
        matchedRuleId: null,
        suggestedAccountId: b.interestReceivedAccountId,
        suggestedPartyId: null,
        suggestedVoucherType: "receipt",
        confidenceBps: 8200,
      };
    }

    if (
      input.debitPaise > 0 &&
      b.interestPaidAccountId &&
      /\bint(?:erest)?\b|\bod\s*int|\bloan\s*int|\bint\.?\s*dr\b/i.test(text)
    ) {
      return {
        matchSource: "rule",
        matchedRuleId: null,
        suggestedAccountId: b.interestPaidAccountId,
        suggestedPartyId: null,
        suggestedVoucherType: "payment",
        confidenceBps: 8200,
      };
    }

    if (
      input.debitPaise > 0 &&
      b.cashAccountId &&
      /cash\s*w\/?d|cash\s*withdr|atm\s*(?:cash|w\/?d|wdl|withdr)|self\s*(?:chq|cheque|cash)|cwdr/i.test(
        text
      )
    ) {
      return {
        matchSource: "rule",
        matchedRuleId: null,
        suggestedAccountId: b.cashAccountId,
        suggestedPartyId: null,
        suggestedVoucherType: "contra",
        confidenceBps: 8500,
      };
    }

    if (
      input.creditPaise > 0 &&
      b.cashAccountId &&
      /cash\s*dep|cdm\s*dep|by\s*cash|cash\s*cr\b/i.test(text)
    ) {
      return {
        matchSource: "rule",
        matchedRuleId: null,
        suggestedAccountId: b.cashAccountId,
        suggestedPartyId: null,
        suggestedVoucherType: "contra",
        confidenceBps: 8500,
      };
    }
  }

  // 4. Fallback to Suspense A/c (never silently guess)
  return {
    matchSource: "suspense",
    matchedRuleId: null,
    suggestedAccountId: input.suspenseAccountId,
    suggestedPartyId: null,
    suggestedVoucherType: defaultVoucherType,
    confidenceBps: 2000,
  };
}

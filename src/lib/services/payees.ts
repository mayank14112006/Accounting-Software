import { sqliteOf, type AppDb } from "@/db/index.ts";
import { newId, writeAuditLog } from "../accounting/engine.ts";
import { NotFoundError, ValidationError } from "../accounting/errors.ts";
import { partyInputSchema } from "../accounting/validators.ts";
import { extractPayee, payeeNameKey, type Payee } from "../bank/payee.ts";
import { categoryByKey, categoryFromKeywords, DEFAULT_CATEGORIES, type Category } from "../understand/categories.ts";
import { cleanBusinessName, hasWholeWords, nameWords, sameBusinessName } from "../understand/names.ts";
import { getAboutBusiness, saveAboutBusiness, type AboutBusiness } from "./about-business.ts";
import { ensureCategoryLedger } from "./bill-understanding.ts";
import { createParty } from "./parties.ts";
import { getCategories } from "./category-words.ts";

/**
 * Bank statements, one question per payee.
 *
 * Every bank line has its payee read out of it. Lines of the same payee make one group, and the
 * user answers "who is this?" once for the group. The answer is turned into the right entry for
 * every line, and is remembered as a "known payee" so that the next statement needs no answer.
 *
 * Nothing here posts anything. Answering a group fills in its lines and marks them approved;
 * posting is still the user's "Post" on the statement (or the standing approval of known payees,
 * when the user has switched that on).
 */

export type PayeeAnswer =
  /** A party already in the books. `refund` confirms money moving the unusual way (paid to a customer, received from a supplier). */
  | { kind: "party"; partyId: string; refund?: boolean }
  /** A party to add when the group is approved. */
  | { kind: "new_party"; role: "customer" | "supplier"; name: string }
  /** A member of staff: salary, or an advance. */
  | { kind: "staff"; name: string; advance?: boolean }
  /** A plain category (food, fuel, my own money, a loan, tax, cash, ...). */
  | { kind: "category"; categoryKey: string; otherBankAccountId?: string | null; interestPaise?: number | null }
  /** Keep what the user's own rule filled in. */
  | { kind: "rule" }
  /** Not sure, decide later. */
  | { kind: "later" };

export interface PayeeGroupLine {
  id: string;
  txnDate: string;
  narration: string;
  debitPaise: number;
  creditPaise: number;
  reviewStatus: string;
}

export interface PayeeGroup {
  key: string;
  payeeName: string;
  upiId: string | null;
  channel: string;
  lineCount: number;
  pendingCount: number;
  inPaise: number;
  outPaise: number;
  firstDate: string;
  lastDate: string;
  lines: PayeeGroupLine[];
  /** same = answered before (or the user's own rule); suggested = the app's guess; ask = needs an answer. */
  status: "same" | "suggested" | "ask" | "later" | "done";
  suggestion: PayeeAnswer | null;
  /** The suggestion in plain words, for example "Food and refreshments" or "Customer: Verma Kirana Store". */
  suggestionText: string | null;
  /** Why the app thinks so, in plain words. */
  reason: string | null;
  /** A question that must not be skipped, for example "Is this a refund?". */
  question: string | null;
}

interface RowRec {
  id: string;
  txnDate: string;
  narration: string;
  referenceNo: string | null;
  debitPaise: number;
  creditPaise: number;
  reviewStatus: string;
  isDuplicate: number;
  matchSource: string;
  matchedRuleId: string | null;
  suggestedAccountId: string | null;
  suggestedPartyId: string | null;
  rawJson: string | null;
  payeeKey: string | null;
  payeeJson: string | null;
}

export interface KnownPayeeRow {
  id: string;
  payeeKey: string;
  payeeName: string;
  upiId: string | null;
  bankCode: string | null;
  direction: "in" | "out" | "both";
  partyId: string | null;
  categoryKey: string | null;
  answerJson: string | null;
  timesConfirmed: number;
  lastUsedAt: string;
}

const KNOWN_COLS = `id, payee_key AS payeeKey, payee_name AS payeeName, upi_id AS upiId, bank_code AS bankCode, direction, party_id AS partyId,
  category_key AS categoryKey, answer_json AS answerJson, times_confirmed AS timesConfirmed, last_used_at AS lastUsedAt`;

function parseMeta(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------ reading payees onto rows */

/** Reads the payee of every line of a statement that does not have one yet, and stores it on the line. */
export function ensureRowPayees(db: AppDb, businessId: string, batchId: string): void {
  const sqlite = sqliteOf(db);
  const rows = sqlite.prepare("SELECT id, narration FROM bank_rows WHERE business_id = ? AND batch_id = ? AND payee_key IS NULL").all(businessId, batchId) as Array<{ id: string; narration: string }>;
  if (rows.length === 0) return;
  const upd = sqlite.prepare("UPDATE bank_rows SET payee_key = ?, payee_json = ? WHERE id = ?");
  for (const r of rows) {
    const p = extractPayee(r.narration);
    upd.run(payeeNameKey(p), JSON.stringify(p), r.id);
  }
}

function loadRows(db: AppDb, businessId: string, batchId: string): RowRec[] {
  ensureRowPayees(db, businessId, batchId);
  return sqliteOf(db)
    .prepare(
      `SELECT id, txn_date AS txnDate, narration, reference_no AS referenceNo, debit_paise AS debitPaise, credit_paise AS creditPaise,
              review_status AS reviewStatus, is_duplicate AS isDuplicate, match_source AS matchSource, matched_rule_id AS matchedRuleId,
              suggested_account_id AS suggestedAccountId, suggested_party_id AS suggestedPartyId, raw_json AS rawJson,
              payee_key AS payeeKey, payee_json AS payeeJson
       FROM bank_rows WHERE business_id = ? AND batch_id = ? ORDER BY row_index`
    )
    .all(businessId, batchId) as RowRec[];
}

const payeeOf = (r: RowRec): Payee => {
  try {
    return r.payeeJson ? (JSON.parse(r.payeeJson) as Payee) : extractPayee(r.narration);
  } catch {
    return extractPayee(r.narration);
  }
};

const RETURN_WORDS = /\b(return|returned|rtn|reversal|reversed|rev|bounce|bounced|dishonou?r(ed)?|failed txn|chq ret|ecs ret|unpaid)\b/i;

/**
 * Puts every line of a statement into its payee group.
 * - Lines with the same payee name are one group, however the bank wrote them.
 * - Two people with the same name but different UPI ids are kept apart.
 * - A returned or reversed payment and the line it cancels form a group of their own.
 */
function groupKeys(rows: RowRec[]): Map<string, string> {
  const keyOf = new Map<string, string>();
  const live = rows.filter((r) => r.isDuplicate === 0 && !(r.reviewStatus === "skipped" && !parseMeta(r.rawJson).alreadyEnteredVoucherId));

  // Returned or reversed payments: the return line and the earlier line of the same amount the other way.
  const taken = new Set<string>();
  for (const r of live) {
    if (!RETURN_WORDS.test(r.narration) || taken.has(r.id)) continue;
    const amount = r.debitPaise || r.creditPaise;
    const partner = live.find(
      (o) => o.id !== r.id && !taken.has(o.id) && (r.debitPaise > 0 ? o.creditPaise === amount : o.debitPaise === amount) && Math.abs(Date.parse(o.txnDate) - Date.parse(r.txnDate)) <= 10 * 86_400_000
    );
    if (!partner) continue;
    taken.add(r.id);
    taken.add(partner.id);
    const key = `rev:${[r.id, partner.id].sort()[0]}`;
    keyOf.set(r.id, key);
    keyOf.set(partner.id, key);
  }

  const upisByName = new Map<string, Set<string>>();
  for (const r of live) {
    if (keyOf.has(r.id)) continue;
    const p = payeeOf(r);
    const nk = r.payeeKey ?? payeeNameKey(p);
    if (nk.startsWith("n:") && p.upiId) upisByName.set(nk, (upisByName.get(nk) ?? new Set<string>()).add(p.upiId));
  }
  for (const r of live) {
    if (keyOf.has(r.id)) continue;
    const p = payeeOf(r);
    const nk = r.payeeKey ?? payeeNameKey(p);
    const upis = upisByName.get(nk);
    // The same name with more than one UPI id is more than one person.
    keyOf.set(r.id, upis && upis.size > 1 ? `${nk}|${p.upiId ?? "-"}` : nk);
  }
  return keyOf;
}

/* ------------------------------------------------------------------ what the app thinks a group is */

interface Context {
  parties: Array<{ id: string; name: string; type: string; accountId: string }>;
  known: KnownPayeeRow[];
  about: AboutBusiness;
  accountNames: Map<string, string>;
  /** The categories with this business's own words (Settings). */
  categories: Category[];
}

function loadContext(db: AppDb, businessId: string): Context {
  const sqlite = sqliteOf(db);
  return {
    parties: sqlite.prepare("SELECT id, name, type, account_id AS accountId FROM parties WHERE business_id = ? AND is_active = 1").all(businessId) as Context["parties"],
    known: sqlite.prepare(`SELECT ${KNOWN_COLS} FROM known_payees WHERE business_id = ?`).all(businessId) as KnownPayeeRow[],
    about: getAboutBusiness(db, businessId),
    categories: getCategories(db, businessId),
    accountNames: new Map((sqlite.prepare("SELECT id, name FROM accounts WHERE business_id = ?").all(businessId) as Array<{ id: string; name: string }>).map((a) => [a.id, a.name])),
  };
}

/** The remembered answer for a payee: by UPI id first, then by name. */
export function findKnownPayee(known: readonly KnownPayeeRow[], payee: { key: string; upiId: string | null }, direction: "in" | "out"): KnownPayeeRow | null {
  const fits = (k: KnownPayeeRow) => k.direction === "both" || k.direction === direction;
  const nameKey = payee.key.split("|")[0]!;
  if (payee.upiId) {
    const byUpi = known.find((k) => k.upiId === payee.upiId && fits(k));
    if (byUpi) return byUpi;
    // The same name answered before under a different UPI id is a different person.
    return known.find((k) => k.payeeKey === nameKey && fits(k) && !k.upiId) ?? null;
  }
  return known.find((k) => k.payeeKey === nameKey && fits(k)) ?? null;
}

function describe(answer: PayeeAnswer, ctx: Context): string {
  if (answer.kind === "party") {
    const p = ctx.parties.find((x) => x.id === answer.partyId);
    return p ? `${p.type === "supplier" ? "Supplier" : p.type === "customer" ? "Customer" : "Party"}: ${p.name}` : "A party in your books";
  }
  if (answer.kind === "new_party") return `New ${answer.role}: ${answer.name}`;
  if (answer.kind === "staff") return `Staff: ${answer.name} (${answer.advance ? "advance" : "salary"})`;
  if (answer.kind === "category") return categoryByKey(answer.categoryKey)?.label ?? "Other";
  if (answer.kind === "rule") return "As your rule says";
  return "Decide later";
}

/** A party whose name is the payee's name. One short word alone never counts. */
function partyByName(payeeName: string | null, parties: Context["parties"]): Context["parties"][number] | null {
  const words = nameWords(payeeName);
  if (words.length === 0) return null;
  for (const p of parties) {
    const pw = nameWords(p.name);
    if (pw.length === 0) continue;
    const strong = pw.length >= 2 || pw[0]!.length >= 5;
    if (!strong) continue;
    if (sameBusinessName(p.name, payeeName)) return p;
    // Every word of the party's name appears in the payee's name as whole words, together.
    if (pw.length >= 2 && hasWholeWords(words.join(" "), pw.join(" "))) return p;
  }
  return null;
}

type Thought = Pick<PayeeGroup, "status" | "suggestion" | "suggestionText" | "reason" | "question">;

function suggestFor(group: { key: string; payee: Payee; rows: RowRec[] }, ctx: Context): Thought {
  const pending = group.rows.filter((r) => r.reviewStatus === "pending");
  const rows = pending.length ? pending : group.rows;
  const inCount = rows.filter((r) => r.creditPaise > 0).length;
  const direction: "in" | "out" = inCount * 2 >= rows.length ? "in" : "out";
  const text = rows.map((r) => r.narration).join(" ");
  const name = group.payee.payeeName;
  const make = (status: PayeeGroup["status"], suggestion: PayeeAnswer | null, reason: string | null, question: string | null = null): Thought => ({
    status,
    suggestion,
    suggestionText: suggestion ? describe(suggestion, ctx) : null,
    reason,
    question,
  });

  if (group.key.startsWith("rev:")) {
    return make("suggested", { kind: "category", categoryKey: "reversal" }, "These two lines cancel each other: a payment and its return. Neither is a sale or an expense.");
  }

  // 1. Answered before.
  const known = findKnownPayee(ctx.known, { key: group.key, upiId: group.payee.upiId }, direction);
  if (known) {
    try {
      const answer = JSON.parse(known.answerJson ?? "null") as PayeeAnswer | null;
      const stillThere = answer && (answer.kind !== "party" || ctx.parties.some((p) => p.id === answer.partyId));
      if (answer && stillThere) return make("same", answer, "Same as last time");
    } catch {
      // an unreadable answer is simply asked again
    }
  }

  // 2. The user's own rule filled these lines in.
  if (rows.length > 0 && rows.every((r) => r.matchSource === "rule" && r.matchedRuleId)) {
    return make("same", { kind: "rule" }, `Your rule: ${ctx.accountNames.get(rows[0]!.suggestedAccountId ?? "") ?? "saved rule"}`);
  }

  // 3. What the owner told us about the business.
  const mentions = (list: string[]) => list.find((n) => n.trim().length >= 3 && (hasWholeWords(name ?? "", n) || hasWholeWords(text, n) || (name ? sameBusinessName(name, n) : false)));
  const nobody = group.payee.channel === "atm" || group.payee.channel === "cash" || group.payee.channel === "charges" || group.payee.channel === "interest";
  const owner = mentions(ctx.about.ownerNames) ?? (!nobody && /\bself\b/i.test(text) ? "you" : undefined);
  if (owner) {
    return make("suggested", { kind: "category", categoryKey: direction === "in" ? "owner_in" : "owner_out" }, owner === "you" ? "The line says it is your own transfer." : `You told us ${owner} is an owner or family member.`);
  }
  const staff = mentions(ctx.about.staffNames);
  if (staff && direction === "out") return make("suggested", { kind: "staff", name: staff }, `You told us ${staff} is on your staff.`);
  const ownAccount = mentions(ctx.about.ownAccounts);
  if (ownAccount) return make("suggested", { kind: "category", categoryKey: "own_transfer" }, `You told us "${ownAccount}" is one of your own accounts.`);

  // 4. Lines the bank itself explains, and everyday payees, by whole-word keywords.
  const byWords: Category | null = categoryFromKeywords(`${name ?? ""} ${text}`, direction, ctx.categories);
  if (byWords && byWords.key !== "equipment") {
    const personal = ctx.about.dailySpendIs === "personal" && ["food", "fuel", "travel"].includes(byWords.key);
    return make(
      "suggested",
      { kind: "category", categoryKey: personal ? "owner_out" : byWords.key },
      personal ? "You told us food, fuel and travel from this account are personal spending." : `The line mentions ${byWords.label.toLowerCase()}.`
    );
  }
  if (group.payee.channel === "charges") return make("suggested", { kind: "category", categoryKey: "bank_charges" }, "A charge taken by the bank.");
  if (group.payee.channel === "atm") return make("suggested", { kind: "category", categoryKey: "cash_withdrawn" }, "Cash taken out at an ATM.");
  if (group.payee.channel === "interest") return make("suggested", { kind: "category", categoryKey: direction === "in" ? "interest_received" : "loan_interest" }, "Interest from the bank.");

  // 5. A party with this name. A name is only ever a suggestion.
  // Not when this name was already answered under another UPI id: that is a different person of the same name.
  const nameKey = group.key.split("|")[0]!;
  const otherPerson = Boolean(group.payee.upiId) && ctx.known.some((k) => k.payeeKey === nameKey && k.upiId && k.upiId !== group.payee.upiId);
  const party = otherPerson ? null : partyByName(name, ctx.parties);
  if (party) {
    const unusual = (direction === "out" && party.type === "customer") || (direction === "in" && party.type === "supplier");
    return make(
      "suggested",
      { kind: "party", partyId: party.id },
      "The name matches a party in your books.",
      unusual ? (party.type === "customer" ? `Money went out to ${party.name}, who is a customer. Is this a refund?` : `Money came in from ${party.name}, who is a supplier. Is this a refund?`) : null
    );
  }

  // 6. Suggested earlier by the AI helper.
  const ai = rows.map((r) => parseMeta(r.rawJson).aiAnswer).find(Boolean) as PayeeAnswer | undefined;
  if (ai) return make("suggested", ai, "Suggested by the AI helper");

  if (rows.some((r) => parseMeta(r.rawJson).later)) return make("later", null, "You chose to decide later.");

  // 7. Nothing to go on: ask, and never assume a sale.
  const biggest = Math.max(...rows.map((r) => r.creditPaise));
  // D7: the owner said many customers simply pay without a bill, so a small UPI receipt from an unknown person is most likely one of them.
  if (direction === "in" && ctx.about.manyCustomersWithoutBill === true && group.payee.channel === "upi" && biggest > 0 && biggest <= 1_000_000) {
    return make("suggested", { kind: "category", categoryKey: "walk_in_sales" }, "You told us many customers pay without a bill.");
  }
  if (direction === "in" && biggest >= 5_000_000 && biggest % 100_000 === 0) {
    return make("ask", null, null, "A large round amount came in. Is it payment for goods, a loan, or your own money?");
  }
  return make("ask", null, null);
}

const NO_NAME: Record<string, string> = { charges: "Bank charges", interest: "Interest", atm: "Cash withdrawn (ATM)", cash: "Cash at the bank", cheque: "Cheque with no name" };

/** Every payee of a statement, as cards with one question each, plus the counts for the top of the screen. */
export function getBatchPayeeGroups(db: AppDb, businessId: string, batchId: string) {
  const rows = loadRows(db, businessId, batchId);
  const ctx = loadContext(db, businessId);
  const keys = groupKeys(rows);
  const byKey = new Map<string, RowRec[]>();
  for (const r of rows) {
    const k = keys.get(r.id);
    if (!k) continue;
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  const groups: PayeeGroup[] = [];
  for (const [key, list] of byKey) {
    const payee = payeeOf(list.find((r) => payeeOf(r).payeeName) ?? list[0]!);
    const pendingCount = list.filter((r) => r.reviewStatus === "pending").length;
    const thought: Thought = pendingCount === 0 ? { status: "done", suggestion: null, suggestionText: null, reason: null, question: null } : suggestFor({ key, payee, rows: list }, ctx);
    const dates = list.map((r) => r.txnDate).sort();
    groups.push({
      key,
      payeeName: key.startsWith("rev:") ? `Returned payment${payee.payeeName ? `: ${payee.payeeName}` : ""}` : (payee.payeeName ?? NO_NAME[payee.channel] ?? payee.upiId ?? "Lines with no name"),
      upiId: payee.upiId,
      channel: payee.channel,
      lineCount: list.length,
      pendingCount,
      inPaise: list.reduce((s, r) => s + r.creditPaise, 0),
      outPaise: list.reduce((s, r) => s + r.debitPaise, 0),
      firstDate: dates[0]!,
      lastDate: dates[dates.length - 1]!,
      lines: list.map((r) => ({ id: r.id, txnDate: r.txnDate, narration: r.narration, debitPaise: r.debitPaise, creditPaise: r.creditPaise, reviewStatus: r.reviewStatus })),
      ...thought,
    });
  }
  const order = { ask: 0, suggested: 1, same: 2, later: 3, done: 4 } as const;
  groups.sort((a, b) => order[a.status] - order[b.status] || b.inPaise + b.outPaise - (a.inPaise + a.outPaise));
  const count = (s: PayeeGroup["status"]) => groups.filter((g) => g.status === s).length;
  return {
    groups,
    summary: { payees: groups.length, same: count("same"), suggested: count("suggested"), ask: count("ask") + count("later"), done: count("done"), duplicateLines: rows.filter((r) => r.isDuplicate === 1).length },
  };
}

/* ------------------------------------------------------------------ answering a group */

const CONTRA = new Set(["cash_withdrawn", "cash_deposited", "own_transfer"]);

function rememberPayee(db: AppDb, businessId: string, group: { key: string; payee: Payee }, direction: "in" | "out", answer: PayeeAnswer): void {
  if (answer.kind === "later" || answer.kind === "rule" || group.key.startsWith("rev:") || group.key.startsWith("c:")) return;
  const sqlite = sqliteOf(db);
  const nameKey = group.key.split("|")[0]!;
  const upiId = group.payee.upiId;
  const now = new Date().toISOString();
  // A party is remembered for money both ways; a one-way category only for its own way.
  const dir: "in" | "out" | "both" = answer.kind === "party" || answer.kind === "new_party" ? "both" : answer.kind === "category" && categoryByKey(answer.categoryKey)?.direction === "both" ? "both" : direction;
  const existing = sqlite
    .prepare("SELECT id FROM known_payees WHERE business_id = ? AND payee_key = ? AND COALESCE(upi_id, '') = ? AND (direction = ? OR direction = 'both' OR ? = 'both')")
    .get(businessId, nameKey, upiId ?? "", dir, dir) as { id: string } | undefined;
  const partyId = answer.kind === "party" ? answer.partyId : null;
  const categoryKey = answer.kind === "category" ? answer.categoryKey : answer.kind === "staff" ? (answer.advance ? "staff_advance" : "salary") : null;
  // What was said about one EMI (its interest part) is not carried to the next.
  const kept: PayeeAnswer = answer.kind === "category" ? { kind: "category", categoryKey: answer.categoryKey, otherBankAccountId: answer.otherBankAccountId ?? null } : answer;
  if (existing) {
    sqlite
      .prepare("UPDATE known_payees SET party_id = ?, category_key = ?, answer_json = ?, direction = ?, times_confirmed = times_confirmed + 1, last_used_at = ?, payee_name = ? WHERE id = ?")
      .run(partyId, categoryKey, JSON.stringify(kept), dir, now, group.payee.payeeName ?? nameKey, existing.id);
  } else {
    sqlite
      .prepare(
        `INSERT INTO known_payees (id, business_id, payee_key, payee_name, upi_id, bank_code, direction, party_id, category_key, answer_json, times_confirmed, last_used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(newId("kpy"), businessId, nameKey, group.payee.payeeName ?? nameKey, upiId, group.payee.ifsc, dir, partyId, categoryKey, JSON.stringify(kept), now, now);
  }
}

/**
 * Applies one answer to every waiting line of a payee and marks them approved. Creating a new
 * party, filling the lines and remembering the payee happen together or not at all.
 */
export function answerPayeeGroup(
  db: AppDb,
  businessId: string,
  batchId: string,
  groupKey: string,
  answer: PayeeAnswer
): { appliedLines: number; createdPartyId: string | null; leftLines: number } {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const sqlite = sqliteOf(tdb);
    const batch = sqlite.prepare("SELECT id, created_parties_json AS created FROM upload_batches WHERE id = ? AND business_id = ?").get(batchId, businessId) as { id: string; created: string | null } | undefined;
    if (!batch) throw new NotFoundError("This statement could not be found.");
    const rows = loadRows(tdb, businessId, batchId);
    const keys = groupKeys(rows);
    const list = rows.filter((r) => keys.get(r.id) === groupKey && r.reviewStatus === "pending");
    if (list.length === 0) throw new ValidationError("These lines have already been answered or posted.");
    const payee = payeeOf(list.find((r) => payeeOf(r).payeeName) ?? list[0]!);
    const now = new Date().toISOString();

    if (answer.kind === "later") {
      const upd = sqlite.prepare("UPDATE bank_rows SET raw_json = ?, updated_at = ? WHERE id = ?");
      for (const r of list) upd.run(JSON.stringify({ ...parseMeta(r.rawJson), later: true }), now, r.id);
      return { appliedLines: 0, createdPartyId: null, leftLines: list.length };
    }

    let createdPartyId: string | null = null;
    let resolved: PayeeAnswer = answer;
    if (answer.kind === "new_party") {
      const name = answer.name.trim();
      if (!name) throw new ValidationError("Enter the name of the customer or supplier.");
      // Never a second party of the same name: the user is pointed to the one already there.
      const same = (sqlite.prepare("SELECT id, name FROM parties WHERE business_id = ? AND is_active = 1").all(businessId) as Array<{ id: string; name: string }>).find((p) => cleanBusinessName(p.name) === cleanBusinessName(name));
      if (same) throw new ValidationError(`"${same.name}" is already in your books. Choose it instead of adding it again.`);
      const made = createParty(tdb, businessId, partyInputSchema.parse({
          name,
          type: answer.role,
          // D5: a new party is in the business's own state unless something says otherwise.
          stateCode: (sqlite.prepare("SELECT state_code AS s FROM businesses WHERE id = ?").get(businessId) as { s: string } | undefined)?.s ?? "07",
          notes: payee.upiId ? `UPI id seen in the bank statement: ${payee.upiId}` : undefined,
        }), { allowDuplicateName: true });
      createdPartyId = made.id;
      resolved = { kind: "party", partyId: made.id };
      let created: string[] = [];
      try {
        created = JSON.parse(batch.created ?? "[]") as string[];
      } catch {
        created = [];
      }
      sqlite.prepare("UPDATE upload_batches SET created_parties_json = ? WHERE id = ?").run(JSON.stringify([...created, made.id]), batchId);
    }
    if (answer.kind === "staff") {
      const name = answer.name.trim();
      if (!name) throw new ValidationError("Enter the staff member's name.");
      const about = getAboutBusiness(tdb, businessId);
      if (!about.staffNames.some((n) => cleanBusinessName(n) === cleanBusinessName(name))) saveAboutBusiness(tdb, businessId, { ...about, staffNames: [...about.staffNames, name] });
    }

    const setRow = sqlite.prepare(
      `UPDATE bank_rows SET suggested_account_id = ?, suggested_party_id = ?, suggested_voucher_type = ?, match_source = 'manual', confidence_bps = 10000,
                            review_status = 'confirmed', raw_json = ?, updated_at = ? WHERE id = ?`
    );
    let applied = 0;
    let left = 0;
    for (const r of list) {
      const isIn = r.creditPaise > 0;
      const amount = r.creditPaise || r.debitPaise;
      const meta = { ...parseMeta(r.rawJson) };
      delete meta.later;
      delete meta.aiAnswer;
      if (resolved.kind === "rule") {
        sqlite.prepare("UPDATE bank_rows SET review_status = 'confirmed', updated_at = ? WHERE id = ?").run(now, r.id);
        applied += 1;
        continue;
      }
      if (resolved.kind === "party") {
        const party = sqlite.prepare("SELECT id, name, type, account_id AS accountId FROM parties WHERE id = ? AND business_id = ? AND is_active = 1").get(resolved.partyId, businessId) as
          | { id: string; name: string; type: string; accountId: string }
          | undefined;
        if (!party) throw new ValidationError("Choose a customer or supplier from the list.");
        const unusual = (!isIn && party.type === "customer") || (isIn && party.type === "supplier");
        if (unusual && !resolved.refund && createdPartyId === null) {
          throw new ValidationError(
            party.type === "customer"
              ? `${party.name} is a customer, and this money went out. Confirm that it is a refund to them.`
              : `${party.name} is a supplier, and this money came in. Confirm that it is a refund from them.`
          );
        }
        // Oldest open bills are settled first; whatever is left stays as an advance. A refund is kept on account.
        if (unusual) delete meta.autoSettle;
        else meta.autoSettle = true;
        delete meta.splits;
        delete meta.reconcileBillId;
        setRow.run(party.accountId, party.id, isIn ? "receipt" : "payment", JSON.stringify(meta), now, r.id);
        applied += 1;
        continue;
      }
      // A plain category (staff is salary, or an advance).
      const categoryKey = resolved.kind === "staff" ? (resolved.advance ? "staff_advance" : "salary") : resolved.kind === "category" ? resolved.categoryKey : "";
      const category = categoryByKey(categoryKey);
      if (!category) throw new ValidationError("Choose what this is from the list.");
      if (category.direction !== "both" && category.direction !== (isIn ? "in" : "out")) {
        // The answer is about money going the other way; this line waits for its own answer.
        left += 1;
        continue;
      }
      let accountId: string;
      delete meta.ownTransfer;
      if (categoryKey === "own_transfer") {
        const other = resolved.kind === "category" ? resolved.otherBankAccountId : null;
        const otherAcc = other
          ? (sqlite.prepare("SELECT account_id AS accountId FROM bank_accounts WHERE business_id = ? AND (id = ? OR account_id = ?)").get(businessId, other, other) as { accountId: string } | undefined)
          : undefined;
        if (!otherAcc) throw new ValidationError("Choose which of your own accounts the money moved to or from.");
        accountId = otherAcc.accountId;
        meta.ownTransfer = true;
      } else {
        accountId = ensureCategoryLedger(tdb, businessId, categoryKey).id;
      }
      delete meta.splits;
      delete meta.autoSettle;
      delete meta.reconcileBillId;
      // An EMI holds a loan part and an interest part, when the user gives the interest.
      const interest = resolved.kind === "category" && categoryKey === "loan_repaid" ? Math.round(resolved.interestPaise ?? 0) : 0;
      if (interest > 0) {
        if (list.length !== 1) throw new ValidationError("Give the interest part one EMI at a time.");
        if (interest >= amount) throw new ValidationError("The interest part must be less than the EMI.");
        meta.splits = [
          { accountId, amountPaise: amount - interest },
          { accountId: ensureCategoryLedger(tdb, businessId, "loan_interest").id, amountPaise: interest },
        ];
      }
      setRow.run(accountId, null, CONTRA.has(categoryKey) ? "contra" : isIn ? "receipt" : "payment", JSON.stringify(meta), now, r.id);
      applied += 1;
    }

    // B12: an answer that fits none of the lines must say so, not answer "saved" and change nothing.
    if (applied === 0 && left > 0) {
      const cameIn = list[0]!.creditPaise > 0;
      const what = resolved.kind === "staff" ? "Salary and staff advances are" : `"${categoryByKey(resolved.kind === "category" ? resolved.categoryKey : "")?.label ?? "That"}" is`;
      throw new ValidationError(
        cameIn
          ? `${what} for money going out, but this money came in. Choose what the money that came in was for.`
          : `${what} for money coming in, but this money went out. Choose what the money was paid for.`
      );
    }

    if (applied > 0) {
      const answeredIn = list.filter((r) => r.creditPaise > 0).length;
      // The way the answered lines went: a one-way category is remembered for that way only.
      const cat = resolved.kind === "category" ? categoryByKey(resolved.categoryKey) : null;
      const dir: "in" | "out" = cat && cat.direction !== "both" ? cat.direction : answeredIn * 2 >= list.length ? "in" : "out";
      rememberPayee(tdb, businessId, { key: groupKey, payee }, dir, resolved.kind === "party" ? { kind: "party", partyId: resolved.partyId } : resolved);
    }
    writeAuditLog(tdb, { businessId, entityType: "upload_batch", entityId: batchId, action: "alter", newValue: { payee: payee.payeeName ?? groupKey, answer: resolved.kind, lines: applied } });
    return { appliedLines: applied, createdPartyId, leftLines: left };
  });
}

/** Approves every payee whose answer is the same as last time (or the user's own rule). Suggestions are never included. */
export function approveSamePayees(db: AppDb, businessId: string, batchId: string): { approvedPayees: number; approvedLines: number } {
  const { groups } = getBatchPayeeGroups(db, businessId, batchId);
  let approvedPayees = 0;
  let approvedLines = 0;
  for (const g of groups) {
    if (g.status !== "same" || !g.suggestion || g.question) continue;
    try {
      const res = answerPayeeGroup(db, businessId, batchId, g.key, g.suggestion);
      if (res.appliedLines > 0) {
        approvedPayees += 1;
        approvedLines += res.appliedLines;
      }
    } catch {
      // A payee that can no longer be applied as before simply stays as a question.
    }
  }
  return { approvedPayees, approvedLines };
}

/* ------------------------------------------------------------------ known payees (Settings) */

export function listKnownPayees(db: AppDb, businessId: string, opts: { search?: string; page?: number; pageSize?: number } = {}) {
  const sqlite = sqliteOf(db);
  const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 50));
  const page = Math.max(1, opts.page ?? 1);
  const q = (opts.search ?? "").trim().toLowerCase();
  const where = q ? "AND (LOWER(k.payee_name) LIKE ? OR LOWER(COALESCE(k.upi_id, '')) LIKE ? OR LOWER(COALESCE(p.name, '')) LIKE ?)" : "";
  const args: unknown[] = q ? [businessId, `%${q}%`, `%${q}%`, `%${q}%`] : [businessId];
  const totalCount = (sqlite.prepare(`SELECT COUNT(*) AS n FROM known_payees k LEFT JOIN parties p ON p.id = k.party_id WHERE k.business_id = ? ${where}`).get(...args) as { n: number }).n;
  const rows = sqlite
    .prepare(
      `SELECT k.id, k.payee_name AS payeeName, k.upi_id AS upiId, k.direction, k.party_id AS partyId, p.name AS partyName, k.category_key AS categoryKey,
              k.times_confirmed AS timesConfirmed, k.last_used_at AS lastUsedAt
       FROM known_payees k LEFT JOIN parties p ON p.id = k.party_id
       WHERE k.business_id = ? ${where} ORDER BY k.last_used_at DESC, k.payee_name LIMIT ? OFFSET ?`
    )
    .all(...args, pageSize, (page - 1) * pageSize) as Array<{ id: string; payeeName: string; upiId: string | null; direction: string; partyId: string | null; partyName: string | null; categoryKey: string | null; timesConfirmed: number; lastUsedAt: string }>;
  return {
    rows: rows.map((r) => ({ ...r, means: r.partyName ?? categoryByKey(r.categoryKey ?? "")?.label ?? "Not set" })),
    totalCount,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

/** Corrects what a known payee means. */
export function updateKnownPayee(db: AppDb, businessId: string, id: string, answer: Extract<PayeeAnswer, { kind: "party" | "category" }>): void {
  const sqlite = sqliteOf(db);
  if (answer.kind === "party" && !sqlite.prepare("SELECT 1 FROM parties WHERE id = ? AND business_id = ? AND is_active = 1").get(answer.partyId, businessId)) {
    throw new ValidationError("Choose a customer or supplier from the list.");
  }
  if (answer.kind === "category" && !categoryByKey(answer.categoryKey)) throw new ValidationError("Choose what this is from the list.");
  const res = sqlite
    .prepare("UPDATE known_payees SET party_id = ?, category_key = ?, answer_json = ?, last_used_at = ? WHERE id = ? AND business_id = ?")
    .run(answer.kind === "party" ? answer.partyId : null, answer.kind === "category" ? answer.categoryKey : null, JSON.stringify(answer), new Date().toISOString(), id, businessId);
  if (res.changes === 0) throw new NotFoundError("This payee is no longer in the list.");
}

export function deleteKnownPayee(db: AppDb, businessId: string, id: string): void {
  sqliteOf(db).prepare("DELETE FROM known_payees WHERE id = ? AND business_id = ?").run(id, businessId);
}

/**
 * Two entries that are the same payee written two ways are made to mean the same thing. Both
 * spellings stay in the list, so both keep being recognised.
 */
export function mergeKnownPayees(db: AppDb, businessId: string, keepId: string, otherId: string): void {
  const sqlite = sqliteOf(db);
  const keep = sqlite.prepare(`SELECT ${KNOWN_COLS} FROM known_payees WHERE id = ? AND business_id = ?`).get(keepId, businessId) as KnownPayeeRow | undefined;
  const other = sqlite.prepare(`SELECT ${KNOWN_COLS} FROM known_payees WHERE id = ? AND business_id = ?`).get(otherId, businessId) as KnownPayeeRow | undefined;
  if (!keep || !other || keep.id === other.id) throw new ValidationError("Choose two different payees to merge.");
  sqlite
    .prepare("UPDATE known_payees SET party_id = ?, category_key = ?, answer_json = ?, last_used_at = ? WHERE id = ?")
    .run(keep.partyId, keep.categoryKey, keep.answerJson, new Date().toISOString(), other.id);
}

/** The categories offered on a payee card, in the order of the question. */
export function payeeCategoryChoices(): Array<{ key: string; label: string; direction: string; expense: boolean }> {
  return DEFAULT_CATEGORIES.filter((c) => c.key !== "equipment" && c.key !== "not_sure").map((c) => ({ key: c.key, label: c.label, direction: c.direction, expense: Boolean(c.expense) }));
}

/* ------------------------------------------------------------------ standing approval of known payees */

const AUTO_POST_KEY = "post_known_payees";

/** Whether the user has switched on "Post known payees by themselves and show me a summary". Off unless switched on. */
export function getAutoPostKnownPayees(db: AppDb, businessId: string): boolean {
  const row = sqliteOf(db).prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = ?").get(businessId, AUTO_POST_KEY) as { v: string } | undefined;
  return row?.v === "true";
}

export function setAutoPostKnownPayees(db: AppDb, businessId: string, on: boolean): boolean {
  const sqlite = sqliteOf(db);
  const now = new Date().toISOString();
  const existing = sqlite.prepare("SELECT id FROM settings WHERE business_id = ? AND key = ?").get(businessId, AUTO_POST_KEY) as { id: string } | undefined;
  if (existing) sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(on), now, existing.id);
  else sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)").run(newId("set"), businessId, AUTO_POST_KEY, JSON.stringify(on), now);
  writeAuditLog(db, { businessId, entityType: "setting", entityId: AUTO_POST_KEY, action: "alter", newValue: { on } });
  return on;
}

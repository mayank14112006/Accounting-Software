import { z } from "zod";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { callGeminiStructured, getGeminiConfig } from "../ai/gemini.ts";
import { maskSensitiveNumbers } from "../ai/schemas.ts";
import { categoryByKey } from "../understand/categories.ts";
import { sameBusinessName } from "../understand/names.ts";
import { aboutBusinessText } from "./about-business.ts";
import { getAiUsageSummary, logAiUsage } from "../jobs/worker.ts";
import { getBatchPayeeGroups, payeeCategoryChoices, type PayeeAnswer, type PayeeGroup } from "./payees.ts";

/**
 * The AI helper for bank statements. It is asked about payees, not lines: every payee that is
 * still a question is sent, in batches, with what the owner said about the business, the parties
 * in the books and the list of plain categories. It may only answer with one of those.
 *
 * Its answers are suggestions. They are stored on the lines and shown on the payee's card as
 * "Suggested by the AI helper"; nothing is approved, and no bulk approve ever includes them.
 */
const aiGroupsSchema = z.object({
  groups: z.array(
    z.object({
      key: z.string(),
      answer: z.enum(["existing_party", "new_customer", "new_supplier", "new_staff", "category", "not_sure"]),
      partyName: z.string().optional().nullable(),
      cleanName: z.string().optional().nullable(),
      categoryKey: z.string().optional().nullable(),
    })
  ),
});

const BATCH = 30;
// Money coming in from a named business or person is a question about a customer. The helper may
// say whose money it is, but never that it is a sale or any other kind of income.
const ALLOWED_FOR_NAMED_MONEY_IN = new Set(["owner_in", "loan_taken", "own_transfer"]);

export function buildPayeePrompt(input: {
  business: { name: string };
  about: string | null;
  parties: ReadonlyArray<{ name: string; type: string }>;
  categories: ReadonlyArray<{ key: string; label: string; direction: string }>;
  groups: ReadonlyArray<{ key: string; payee: string; direction: "in" | "out"; lines: number; totalInr: string; samples: string[] }>;
}): string {
  return `You help a small Indian business understand its bank statement. For each payee below, say who it is. Return ONLY JSON: { "groups": [{ "key", "answer", "partyName", "cleanName", "categoryKey" }] } with one entry per payee, using the same "key".
The business is "${input.business.name}".
${input.about ? `What the owner told us:\n${input.about}\n` : ""}
Allowed answers:
- "existing_party": the payee is one of the parties listed below. Put that party's exact name in "partyName".
- "new_customer": a business or person who pays this business for goods or services and is not in the list. Put a clean, properly capitalised name in "cleanName".
- "new_supplier": a business this business buys from and is not in the list. Put a clean name in "cleanName".
- "new_staff": a person who is paid salary or wages. Put the name in "cleanName".
- "category": one of the categories listed below. Put its key in "categoryKey". The category must fit the direction of the money.
- "not_sure": when you cannot tell. Prefer this to guessing.
Rules:
- Money coming IN from a named business or person is a customer question: answer "existing_party", "new_customer" or "not_sure". Never answer that it is sales or income. The only categories allowed for it are the owner's own money, a loan taken, or a transfer between the owner's own accounts, and only when what the owner told us says so.
- Never invent a party name that is not in the list for "existing_party".
- Do not return account or ledger names.

Parties in the books: ${input.parties.length ? input.parties.map((p) => `${p.name} (${p.type})`).join("; ") : "none yet"}
Categories: ${input.categories.map((c) => `${c.key} = ${c.label} [money ${c.direction === "both" ? "in or out" : c.direction}]`).join("; ")}

Payees:
${input.groups.map((g) => `- key ${g.key}: "${g.payee}", money ${g.direction}, ${g.lines} line(s), total INR ${g.totalInr}. As written: ${g.samples.map((s) => `"${s}"`).join(" | ")}`).join("\n")}`;
}

/** Turns one answer from the helper into an answer the app accepts, or null when it is not allowed. */
export function acceptAiAnswer(
  raw: z.infer<typeof aiGroupsSchema>["groups"][number],
  group: Pick<PayeeGroup, "payeeName" | "inPaise" | "outPaise" | "channel">,
  parties: ReadonlyArray<{ id: string; name: string }>
): PayeeAnswer | null {
  const moneyIn = group.inPaise >= group.outPaise;
  const named = !["charges", "interest", "atm", "cash"].includes(group.channel);
  if (raw.answer === "not_sure") return null;
  if (raw.answer === "existing_party") {
    const party = parties.find((p) => sameBusinessName(p.name, raw.partyName));
    if (party) return { kind: "party", partyId: party.id };
    // Seen with the real helper: a party the owner's note mentions ("Orbit Trading Co buys from us")
    // is called "existing" although it is not in the books yet. It is offered as a new party, the
    // kind decided by which way the money went.
    const named = (raw.partyName ?? raw.cleanName ?? "").trim().slice(0, 160);
    return named ? { kind: "new_party", role: moneyIn ? "customer" : "supplier", name: named } : null;
  }
  const clean = (raw.cleanName ?? "").trim().slice(0, 160);
  if (raw.answer === "new_customer" || raw.answer === "new_supplier") {
    if (!clean) return null;
    // Never a second party under a name that is already in the books.
    const existing = parties.find((p) => sameBusinessName(p.name, clean));
    if (existing) return { kind: "party", partyId: existing.id };
    return { kind: "new_party", role: raw.answer === "new_customer" ? "customer" : "supplier", name: clean };
  }
  if (raw.answer === "new_staff") return clean && !moneyIn ? { kind: "staff", name: clean } : null;
  const category = categoryByKey(raw.categoryKey ?? "");
  if (!category || category.key === "not_sure" || category.key === "equipment") return null;
  if (category.direction !== "both" && category.direction !== (moneyIn ? "in" : "out")) return null;
  if (moneyIn && named && !ALLOWED_FOR_NAMED_MONEY_IN.has(category.key)) return null;
  // Which account an own transfer went to is for the user to say.
  return { kind: "category", categoryKey: category.key };
}

export async function suggestPayeeGroupsWithAi(db: AppDb, businessId: string, batchId: string, fetchImpl?: typeof fetch): Promise<{ asked: number; suggested: number; calls: number }> {
  const sqlite = sqliteOf(db);
  const ask = getBatchPayeeGroups(db, businessId, batchId).groups.filter((g) => g.status === "ask");
  if (ask.length === 0) return { asked: 0, suggested: 0, calls: 0 };
  const usage = getAiUsageSummary(db, businessId);
  if (usage.limitReached) throw new Error(`Today's limit for the AI helper has been reached (${usage.docsUsedToday} of ${usage.dailyLimit}). Raise the limit on the Upload screen, or answer these payees yourself.`);

  const business = sqlite.prepare("SELECT name FROM businesses WHERE id = ?").get(businessId) as { name: string };
  const parties = sqlite.prepare("SELECT id, name, type FROM parties WHERE business_id = ? AND is_active = 1 ORDER BY name LIMIT 600").all(businessId) as Array<{ id: string; name: string; type: string }>;
  const categories = payeeCategoryChoices();
  const about = aboutBusinessText(db, businessId);
  const cfg = getGeminiConfig(db, businessId);
  const setMeta = sqlite.prepare("UPDATE bank_rows SET raw_json = ?, updated_at = ? WHERE id = ? AND review_status = 'pending'");

  let suggested = 0;
  let calls = 0;
  // Every unanswered payee is covered, a batch at a time; none is left out because the statement is long.
  for (let at = 0; at < ask.length; at += BATCH) {
    const chunk = ask.slice(at, at + BATCH);
    const keyOf = new Map(chunk.map((g, i) => [`p${at + i + 1}`, g]));
    const prompt = buildPayeePrompt({
      business,
      about,
      parties,
      categories,
      groups: [...keyOf].map(([key, g]) => ({
        key,
        payee: g.payeeName,
        direction: g.inPaise >= g.outPaise ? "in" : "out",
        lines: g.lineCount,
        totalInr: (Math.max(g.inPaise, g.outPaise) / 100).toFixed(2),
        samples: g.lines.slice(0, 3).map((l) => maskSensitiveNumbers(l.narration)),
      })),
    });
    const { data, meta } = await callGeminiStructured({ prompt, schema: aiGroupsSchema, fetchImpl, apiKeyOverride: cfg.apiKey, modelOverride: cfg.model });
    calls += 1;
    logAiUsage(db, { businessId, model: meta.model, batchId, inputTokens: meta.inputTokens, outputTokens: meta.outputTokens, status: meta.retried ? "retry" : "success" });
    const now = new Date().toISOString();
    for (const raw of data.groups) {
      const group = keyOf.get(raw.key);
      if (!group) continue;
      const answer = acceptAiAnswer(raw, group, parties);
      if (!answer) continue;
      for (const line of group.lines) {
        if (line.reviewStatus !== "pending") continue;
        const row = sqlite.prepare("SELECT raw_json AS r FROM bank_rows WHERE id = ?").get(line.id) as { r: string | null };
        let current: Record<string, unknown> = {};
        try {
          const parsed = row.r ? (JSON.parse(row.r) as unknown) : {};
          current = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { raw: parsed };
        } catch {
          current = {};
        }
        setMeta.run(JSON.stringify({ ...current, aiAnswer: answer }), now, line.id);
      }
      suggested += 1;
    }
  }
  return { asked: ask.length, suggested, calls };
}

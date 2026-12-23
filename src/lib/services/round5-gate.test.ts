import { describe, expect, it } from "vitest";
import { extractedBillSchema } from "../ai/schemas.ts";
import { getAccountByCode } from "../accounting/engine.ts";
import { postConfirmedBankRows, removeUnusedParties, undoBankBatchImport } from "./bank-import.ts";
import { confirmAndPostExtractedBill, getBillBatchDetail } from "./bill-import.ts";
import { answerPayeeGroup, approveSamePayees, getBatchPayeeGroups } from "./payees.ts";
import { BIZ, assertAllInvariants, makeBankBatch, runMixedOperations } from "./test-kit.ts";

/**
 * The gate for round 5: the five accounting invariants (invariant 3 per party) after a random mix
 * of everyday work that also creates parties and items from uploaded bills, creates parties from
 * bank payee cards, posts by payee, undoes statements and answers them again.
 */
describe("Round 5 gate: invariants hold with parties made from bills and bank cards, undo and re-upload", () => {
  it("650 mixed operations", () => {
    const stats = { bills: 0, billParties: 0, statements: 0, payeeLines: 0, cardParties: 0, undone: 0, reposted: 0, removed: 0 };
    const batches: Array<{ batchId: string; posted: boolean }> = [];
    const PAYERS = ["FUTURA POLYMERS LTD", "ORBIT TRADING CO", "ZENITH AGRO", "MEHTA STEEL INDUSTRIES", "KAVERI RETAIL STORE", "PRIYA NAIR", "MOHAN LAL"];
    const PAYEES = ["ZOMATO", "HP PETROL PUMP", "LIC OF INDIA", "SHARMA ROADLINES", "GUPTA WHOLESALE MART", "DECCAN PACKAGING", "AIRTEL"];
    let serial = 0;

    const run = runMixedOperations({
      seed: 550055,
      count: 650,
      extraShare: 0.32,
      extraOp: (ctx, i, date) => {
        const { db, sqlite, rnd, pick } = ctx;
        const roll = rnd();
        try {
          if (roll < 0.3) {
            // An uploaded bill: sometimes a new supplier, sometimes one seen before; new items; sometimes paid on the spot.
            serial += 1;
            const supplierNo = 1 + Math.floor(rnd() * 6);
            const data = extractedBillSchema.parse({
              seller: { name: `Round Five Supplier ${supplierNo}`, city: "Delhi" },
              buyer: null,
              billNumber: `R5/${serial}`,
              billDate: date,
              lines: [
                { name: `Round Five Item ${1 + Math.floor(rnd() * 5)}`, qty: 1 + Math.floor(rnd() * 5), unit: "PCS", rate: 50 + Math.floor(rnd() * 200), gstRatePercent: pick([0, 5, 18]) },
                ...(rnd() < 0.3 ? [{ name: "Freight charges", qty: 1, rate: 100, gstRatePercent: 0 }] : []),
              ],
            });
            const holder = makeBankBatch(db, `Bill file ${serial}`);
            const attachmentId = (sqlite.prepare("SELECT attachment_id AS a FROM upload_batches WHERE id = ?").get(holder.batchId) as { a: string }).a;
            const cols = sqlite.prepare("PRAGMA table_info(extracted_documents)").all() as Array<{ name: string; notnull: number; dflt_value: string | null }>;
            const values: Record<string, unknown> = { id: `exd_gate_${serial}`, business_id: BIZ, batch_id: holder.batchId, attachment_id: attachmentId, review_status: "pending", ai_raw_json: JSON.stringify(data) };
            const now = new Date().toISOString();
            for (const c of cols) if (!(c.name in values) && c.notnull === 1 && c.dflt_value === null) values[c.name] = /_at$/.test(c.name) ? now : /paise|count|index|bps|is_/.test(c.name) ? 0 : "x";
            sqlite.prepare(`INSERT INTO extracted_documents (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values).map(() => "?").join(", ")})`).run(...Object.values(values));
            const u = getBillBatchDetail(db, BIZ, holder.batchId).doc.understood!;
            if (!u.party.partyId) stats.billParties += 1;
            confirmAndPostExtractedBill(db, BIZ, holder.batchId, {
              voucherType: "purchase",
              ...(u.party.partyId ? { partyId: u.party.partyId } : { newParty: u.newParty! }),
              voucherDate: date,
              partyBillNo: data.billNumber,
              confirmUnusualDate: true,
              payment: rnd() < 0.4 ? { mode: "cash", amountPaise: rnd() < 0.5 ? null : 1_000 } : { mode: "credit" },
              lines: u.lines.map((l, k) => ({
                ...(l.itemId ? { itemId: l.itemId } : l.newItem ? { newItem: l.newItem } : { kind: l.kind, categoryKey: l.categoryKey, description: data.lines[k]!.name }),
                qtyMilli: data.lines[k]!.qty * 1000,
                rateTenK: data.lines[k]!.rate * 10000,
                gstRateBps: data.lines[k]!.gstRatePercent * 100,
                sourceLineIndex: k,
              })),
            } as never);
            stats.bills += 1;
            return true;
          }
          if (roll < 0.75 || batches.length === 0) {
            // A bank statement answered by payee: known payees approved in one go, the rest answered card by card.
            const batch = makeBankBatch(db, `Payee bank ${batches.length + 1}`);
            const suspense = getAccountByCode(db, BIZ, "SUSPENSE").id;
            const n = 2 + Math.floor(rnd() * 4);
            for (let k = 0; k < n; k++) {
              const isIn = rnd() < 0.5;
              const who = isIn ? pick(PAYERS) : pick(PAYEES);
              const id = batch.addRow({ txnDate: date, narration: `${isIn ? "NEFT CR" : "NEFT DR"}-HDFC0000999-${who}-N${i}${k}`, creditPaise: isIn ? 10_000 + Math.floor(rnd() * 90_000) : 0, debitPaise: isIn ? 0 : 5_000 + Math.floor(rnd() * 40_000), confirmed: false });
              sqlite.prepare("UPDATE bank_rows SET match_source = 'suspense', confidence_bps = 2000, suggested_account_id = ? WHERE id = ?").run(suspense, id);
            }
            approveSamePayees(db, BIZ, batch.batchId);
            for (const g of getBatchPayeeGroups(db, BIZ, batch.batchId).groups) {
              if (g.pendingCount === 0) continue;
              const moneyIn = g.inPaise >= g.outPaise;
              const answer =
                g.suggestion && !g.question
                  ? g.suggestion
                  : g.suggestion && g.suggestion.kind === "party"
                    ? { ...g.suggestion, refund: true }
                    : moneyIn
                      ? rnd() < 0.7
                        ? ({ kind: "new_party", role: "customer", name: g.payeeName } as const)
                        : ({ kind: "category", categoryKey: "walk_in_sales" } as const)
                      : rnd() < 0.6
                        ? ({ kind: "new_party", role: "supplier", name: g.payeeName } as const)
                        : ({ kind: "category", categoryKey: "other_expense" } as const);
              try {
                const res = answerPayeeGroup(db, BIZ, batch.batchId, g.key, answer);
                if (res.createdPartyId) stats.cardParties += 1;
              } catch {
                // a name that is already in the books under the other kind of party: answered as that party's refund instead
                const same = sqlite.prepare("SELECT id FROM parties WHERE business_id = ? AND is_active = 1 AND UPPER(name) = ?").get(BIZ, g.payeeName.toUpperCase()) as { id: string } | undefined;
                if (same) answerPayeeGroup(db, BIZ, batch.batchId, g.key, { kind: "party", partyId: same.id, refund: true });
              }
            }
            const res = postConfirmedBankRows(db, BIZ, batch.batchId);
            stats.payeeLines += res.postedCount;
            stats.statements += 1;
            batches.push({ batchId: batch.batchId, posted: res.postedCount > 0 });
            return true;
          }
          // Undo an earlier statement, sometimes remove the parties it left unused, then answer it again ("re-upload").
          const target = pick(batches.filter((b) => b.posted));
          if (!target) return false;
          const undone = undoBankBatchImport(db, BIZ, target.batchId);
          stats.undone += 1;
          target.posted = false;
          if (rnd() < 0.4) stats.removed += removeUnusedParties(db, BIZ, undone.partiesLeft.filter((p) => p.unused).map((p) => p.id)).removed;
          if (rnd() < 0.7) {
            sqlite.prepare("UPDATE upload_batches SET status = 'ready_to_review' WHERE id = ?").run(target.batchId);
            approveSamePayees(db, BIZ, target.batchId);
            for (const g of getBatchPayeeGroups(db, BIZ, target.batchId).groups) {
              if (g.pendingCount === 0) continue;
              try {
                answerPayeeGroup(db, BIZ, target.batchId, g.key, g.suggestion ? (g.suggestion.kind === "party" ? { ...g.suggestion, refund: true } : g.suggestion) : { kind: "category", categoryKey: g.inPaise >= g.outPaise ? "walk_in_sales" : "other_expense" });
              } catch {
                // left as a question
              }
            }
            try {
              const res = postConfirmedBankRows(db, BIZ, target.batchId);
              if (res.postedCount > 0) {
                stats.reposted += 1;
                target.posted = true;
              }
            } catch {
              // nothing was answered this time
            }
          }
          return true;
        } catch (err) {
          if (err instanceof Error && /expect|toBe/.test(err.message)) throw err;
          return false;
        }
      },
    });
    try {
      const { db, sqlite } = run;
      expect(run.stats.created + run.stats.edited + run.stats.cancelled + run.stats.bankRows + run.stats.extra).toBeGreaterThanOrEqual(500);
      expect(stats.bills).toBeGreaterThan(30);
      expect(stats.billParties).toBeGreaterThanOrEqual(5);
      expect(stats.statements).toBeGreaterThan(40);
      expect(stats.payeeLines).toBeGreaterThan(100);
      expect(stats.cardParties).toBeGreaterThanOrEqual(5);
      expect(stats.undone).toBeGreaterThan(15);
      expect(stats.reposted).toBeGreaterThan(8);
      // Trial balance, stock, every party's balance against its open bills, and gross profit.
      assertAllInvariants(db, sqlite);
      console.log(`[Round 5 gate] ${JSON.stringify({ ...run.stats, ...stats })}`);
    } finally {
      run.cleanup();
    }
  }, 240_000);
});

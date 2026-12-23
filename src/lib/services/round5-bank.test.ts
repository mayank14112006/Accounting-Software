import { describe, expect, it } from "vitest";
import { getAccountByCode } from "../accounting/engine.ts";
import { matchBankRow } from "../bank/matcher.ts";
import { saveAboutBusiness } from "./about-business.ts";
import { acceptAiAnswer, suggestPayeeGroupsWithAi } from "./payee-ai.ts";
import fs from "node:fs";
import path from "node:path";
import { autoPostKnownPayees, createBankAccount, uploadAndProcessBankStatement } from "./bank-import.ts";
import { approveHighConfidenceRows, createBankRule, postConfirmedBankRows, removeUnusedParties, undoBankBatchImport } from "./bank-import.ts";
import { answerPayeeGroup, approveSamePayees, getAutoPostKnownPayees, getBatchPayeeGroups, listKnownPayees, setAutoPostKnownPayees, type PayeeGroup } from "./payees.ts";
import { createItemVoucher, listOpenBillsForParty } from "./vouchers.ts";
import { updateBusinessProfile } from "./settings.ts";
import { BIZ, assertAllInvariants, ledgerNetCredit, makeBankBatch, makeGoods, makeParty, setupTempDb } from "./test-kit.ts";

type Kit = ReturnType<typeof setupTempDb>;
type Batch = ReturnType<typeof makeBankBatch>;

/** A statement line as an upload leaves it on a new business: waiting, with nothing decided. */
function line(kit: Kit, batch: Batch, txnDate: string, narration: string, rupees: number, way: "in" | "out"): string {
  const id = batch.addRow({ txnDate, narration, creditPaise: way === "in" ? rupees * 100 : 0, debitPaise: way === "out" ? rupees * 100 : 0, confirmed: false });
  kit.sqlite.prepare("UPDATE bank_rows SET match_source = 'suspense', confidence_bps = 2000, suggested_account_id = ? WHERE id = ?").run(getAccountByCode(kit.db, BIZ, "SUSPENSE").id, id);
  return id;
}
const groupOf = (kit: Kit, batch: Batch, name: string): PayeeGroup => {
  const g = getBatchPayeeGroups(kit.db, BIZ, batch.batchId).groups.find((x) => x.payeeName.toLowerCase().includes(name.toLowerCase()));
  if (!g) throw new Error(`No payee card for "${name}"`);
  return g;
};
const accountCode = (kit: Kit, rowId: string) =>
  (kit.sqlite.prepare("SELECT a.code AS code FROM bank_rows r JOIN accounts a ON a.id = r.suggested_account_id WHERE r.id = ?").get(rowId) as { code: string }).code;
const sale = (kit: Kit, partyId: string, itemId: string, rupees: number, date = "2026-11-01") =>
  createItemVoucher(kit.db, { businessId: BIZ, voucherType: "sales", voucherDate: date, partyId, lines: [{ itemId, qtyMilli: 1_000, rateTenK: rupees * 10_000, gstRateBps: 0 }] }).voucher;

/** The 13 everyday lines measured in the owner's test. */
const THIRTEEN: Array<[string, number, "in" | "out"]> = [
  ["UPI/DR/402112345678/ZOMATO/HDFC/zomato@hdfcbank", 450, "out"],
  ["UPI/DR/402112345679/SWIGGY/ICIC/swiggy@icici", 380, "out"],
  ["UPI/DR/402155554444/HOTEL SAI PALACE/PUNB/saipalace@ybl", 1200, "out"],
  ["UPI/DR/402155554445/SHREE KRISHNA RESTAURANT/SBIN/krishnarest@oksbi", 640, "out"],
  ["POS 412356XXXXXX7890 HP PETROL PUMP SHIVAJI NAGAR", 2000, "out"],
  ["POS/INDIAN OIL FILLING STN/PUNE/120426", 1500, "out"],
  ["NEFT-SBIN0001234-FUTURA POLYMERS LTD-N092260000123456", 85000, "in"],
  ["UPI/CR/402198765432/RAMESH KUMAR/SBIN/ramesh.kumar@oksbi", 2500, "in"],
  ["UPI/CR/402198765433/SUNITA DEVI/YESB/sunita.devi@ybl", 1800, "in"],
  ["UPI/CR/402198765434/ANIL KUMAR VERMA/HDFC/anilverma@okhdfcbank", 3200, "in"],
  ["ACH D- LIC OF INDIA-1234567890", 5400, "out"],
  ["UPI/DR/402112345680/ZOMATO/HDFC/zomato@hdfcbank", 520, "out"],
  ["UPI/CR/402198765435/RAMESH KUMAR/SBIN/ramesh.kumar@oksbi", 1500, "in"],
];

describe("Round 5: bank statement, one question per payee", () => {
  it("the 13 everyday lines become cards that are understood; none is left as a blank question about accounts", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      THIRTEEN.forEach(([n, amt, way], i) => line(kit, batch, `2026-12-${String(i + 1).padStart(2, "0")}`, n, amt, way));
      const { groups, summary } = getBatchPayeeGroups(kit.db, BIZ, batch.batchId);
      // 13 lines, 11 payees: Zomato twice and Ramesh Kumar twice are one card each.
      expect(summary.payees).toBe(11);
      expect(groupOf(kit, batch, "zomato").lineCount).toBe(2);
      expect(groupOf(kit, batch, "ramesh").lineCount).toBe(2);
      // Food, fuel and insurance are understood with no AI key.
      const text = (name: string) => groupOf(kit, batch, name).suggestionText;
      expect(text("zomato")).toBe("Food and refreshments");
      expect(text("swiggy")).toBe("Food and refreshments");
      expect(text("hotel")).toBe("Food and refreshments");
      expect(text("restaurant")).toBe("Food and refreshments");
      expect(text("hp petrol")).toBe("Fuel");
      expect(text("indian oil")).toBe("Fuel");
      expect(text("lic")).toBe("Insurance");
      expect(groups.filter((g) => g.status === "suggested")).toHaveLength(7);
      // Money in from a company or a person is a question. It is never assumed to be a sale.
      for (const name of ["futura", "ramesh", "sunita", "anil"]) {
        const g = groupOf(kit, batch, name);
        expect(g.status).toBe("ask");
        expect(g.suggestion).toBeNull();
      }
      expect(summary).toMatchObject({ suggested: 7, ask: 4, same: 0 });
      // Nothing is approved until the user answers.
      expect(approveSamePayees(kit.db, BIZ, batch.batchId)).toEqual({ approvedPayees: 0, approvedLines: 0 });
      expect(approveHighConfidenceRows(kit.db, BIZ, batch.batchId).approvedCount).toBe(0);

      // The user answers the 11 cards: 7 by accepting the suggestion, 4 by saying who it is.
      for (const g of groups.filter((x) => x.status === "suggested")) answerPayeeGroup(kit.db, BIZ, batch.batchId, g.key, g.suggestion!);
      const futura = answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, "futura").key, { kind: "new_party", role: "customer", name: "Futura Polymers Ltd" });
      expect(futura.createdPartyId).toBeTruthy();
      for (const name of ["ramesh", "sunita", "anil"]) answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, name).key, { kind: "category", categoryKey: "walk_in_sales" });
      const posted = postConfirmedBankRows(kit.db, BIZ, batch.batchId);
      expect(posted).toMatchObject({ postedCount: 13, skippedCount: 0 });
      // The NEFT from the company is in the customer's account as an advance, not in Sales.
      const open = listOpenBillsForParty(kit.db, BIZ, futura.createdPartyId!);
      expect(Math.abs(open.reduce((s, b) => s + b.pendingAmountPaise, 0))).toBe(8_500_000);
      expect(ledgerNetCredit(kit.sqlite, getAccountByCode(kit.db, BIZ, "SALES_TAXABLE").id)).toBe(250_000 + 180_000 + 320_000 + 150_000);
      assertAllInvariants(kit.db, kit.sqlite);

      // Next month's statement: the same 11 payees need no answer at all.
      const next = makeBankBatch(kit.db, "Test Bank 2");
      THIRTEEN.forEach(([n, amt, way], i) => line(kit, next, `2027-01-${String(i + 1).padStart(2, "0")}`, n.replace(/4021/g, "5021"), amt, way));
      expect(getBatchPayeeGroups(kit.db, BIZ, next.batchId).summary).toMatchObject({ payees: 11, same: 11, suggested: 0, ask: 0 });
      expect(approveSamePayees(kit.db, BIZ, next.batchId)).toEqual({ approvedPayees: 11, approvedLines: 13 });
      expect(postConfirmedBankRows(kit.db, BIZ, next.batchId).postedCount).toBe(13);
      assertAllInvariants(kit.db, kit.sqlite);
      expect(listKnownPayees(kit.db, BIZ).totalCount).toBe(11);
    } finally {
      kit.cleanup();
    }
  });

  it("a party is matched on whole words only, and a name match is never approved in bulk", () => {
    const kit = setupTempDb();
    try {
      const suspense = getAccountByCode(kit.db, BIZ, "SUSPENSE").id;
      const mk = (name: string) => {
        const p = makeParty(kit.db, name, "customer");
        return { id: p.id, name, accountId: (kit.sqlite.prepare("SELECT account_id AS a FROM parties WHERE id = ?").get(p.id) as { a: string }).a, type: "customer" as const };
      };
      const parties = [mk("Ram"), mk("Raj Store"), mk("Anil"), mk("Verma Kirana Store")];
      const match = (narration: string, way: "in" | "out") =>
        matchBankRow({ bankAccountId: "b", narration, referenceNo: null, debitPaise: way === "out" ? 100 : 0, creditPaise: way === "in" ? 100 : 0, rules: [], parties, suspenseAccountId: suspense });
      // The measured faults.
      expect(match("UPI-RAMESH KUMAR-ramesh@okaxis-402100001111", "in").matchSource).toBe("suspense");
      expect(match("NEFT DR-HDFC0001234-PARAMOUNT LOGISTICS-FREIGHT", "out").matchSource).toBe("suspense");
      expect(match("UPI/CR/402100002222/RAJ KUMAR SHARMA/SBIN", "in").matchSource).toBe("suspense");
      expect(match("IMPS/402100003333/ANILKUMAR VERMA", "in").matchSource).toBe("suspense");
      // A full name as whole words is offered, but only as a suggestion.
      const full = match("UPI/CR/402100004444/VERMA KIRANA STORE/HDFC", "in");
      expect(full).toMatchObject({ matchSource: "fuzzy_party", suggestedPartyId: parties[3]!.id });
      expect(full.confidenceBps).toBeLessThan(8000);

      const batch = makeBankBatch(kit.db);
      const id = line(kit, batch, "2026-12-05", "UPI/CR/402100004444/VERMA KIRANA STORE/HDFC", 900, "in");
      kit.sqlite.prepare("UPDATE bank_rows SET match_source = 'fuzzy_party', confidence_bps = ?, suggested_party_id = ?, suggested_account_id = ? WHERE id = ?").run(full.confidenceBps, parties[3]!.id, parties[3]!.accountId, id);
      expect(approveHighConfidenceRows(kit.db, BIZ, batch.batchId).approvedCount).toBe(0);
      const card = groupOf(kit, batch, "verma");
      expect(card).toMatchObject({ status: "suggested", suggestionText: "Customer: Verma Kirana Store" });
      expect(approveSamePayees(kit.db, BIZ, batch.batchId).approvedLines).toBe(0);
    } finally {
      kit.cleanup();
    }
  });

  it("a saved rule uses the payee's name and is applied at once to the other waiting lines", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      const freight = getAccountByCode(kit.db, BIZ, "FREIGHT_INWARD").id;
      const ids = ["NEFT SBINN52026040207265132 SHARMA ROADLINES CO", "NEFT SBINN52026041107265999 SHARMA ROADLINES CO", "NEFT-HDFC0001234-SHARMA ROADLINES CO-N092260000777"].map((n, i) => line(kit, batch, `2026-12-0${i + 1}`, n, 4000 + i, "out"));
      line(kit, batch, "2026-12-09", "NEFT SBINN52026040207265133 GUPTA TRANSPORT", 3000, "out");
      // The offered rule text is the payee's name, with no reference number in it.
      const card = groupOf(kit, batch, "sharma roadlines");
      expect(card.payeeName).toBe("SHARMA ROADLINES CO");
      expect(card.payeeName).not.toMatch(/\d{5,}/);
      const rule = createBankRule(kit.db, BIZ, { pattern: card.payeeName, targetAccountId: freight, voucherType: "payment" });
      expect(rule.appliedCount).toBe(3);
      for (const id of ids) expect(accountCode(kit, id)).toBe("FREIGHT_INWARD");
      // From then on it is "your rule", approved with the things that are the same as last time.
      expect(groupOf(kit, batch, "sharma roadlines")).toMatchObject({ status: "same", reason: "Your rule: Freight Inward" });
      expect(approveSamePayees(kit.db, BIZ, batch.batchId)).toEqual({ approvedPayees: 1, approvedLines: 3 });
      expect(groupOf(kit, batch, "gupta transport").status).not.toBe("same");
    } finally {
      kit.cleanup();
    }
  });
});

describe("Round 5: standing approval of known payees", () => {
  it("is off unless switched on; when on, only payees answered before are posted, and one undo takes them back", async () => {
    const kit = setupTempDb();
    process.env.UPLOADS_DIR = kit.tmpDir;
    try {
      const deps = { isOn: getAutoPostKnownPayees, approveSame: approveSamePayees };
      const bank = createBankAccount(kit.db, BIZ, { bankName: "HDFC Bank", accountNumber: "50100012345678" });
      const csv = (rows: string[]) => Buffer.from(["Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows].join("\n"));
      const first = await uploadAndProcessBankStatement(kit.db, { businessId: BIZ, bankAccountId: bank.id, fileName: "a.csv", mimeType: "text/csv", buffer: csv(["03/12/2026,UPI/DR/402112345678/ZOMATO/HDFC,402112345678,03/12/2026,450.00,,", "04/12/2026,NEFT CR-HDFC0000999-ORBIT TRADING CO,N1,04/12/2026,,7000.00,"]) });
      // Off by default: nothing is posted by itself.
      expect(getAutoPostKnownPayees(kit.db, BIZ)).toBe(false);
      expect(autoPostKnownPayees(kit.db, BIZ, first.batch.id, deps)).toBeNull();
      for (const g of getBatchPayeeGroups(kit.db, BIZ, first.batch.id).groups) answerPayeeGroup(kit.db, BIZ, first.batch.id, g.key, g.suggestion ?? { kind: "new_party", role: "customer", name: "Orbit Trading Co" });
      postConfirmedBankRows(kit.db, BIZ, first.batch.id);

      setAutoPostKnownPayees(kit.db, BIZ, true);
      const second = await uploadAndProcessBankStatement(kit.db, {
        businessId: BIZ, bankAccountId: bank.id, fileName: "b.csv", mimeType: "text/csv",
        buffer: csv(["05/01/2027,UPI/DR/502112345678/ZOMATO/HDFC,502112345678,05/01/2027,300.00,,", "06/01/2027,NEFT CR-HDFC0000999-ORBIT TRADING CO,N2,06/01/2027,,5000.00,", "07/01/2027,UPI/DR/502112345679/SWIGGY/ICIC,502112345679,07/01/2027,200.00,,", "08/01/2027,NEFT CR-HDFC0000999-NEW PAYER LTD,N3,08/01/2027,,900.00,"]),
      });
      // The two known payees are posted; the suggestion (Swiggy) and the unknown payer wait for the user.
      expect(autoPostKnownPayees(kit.db, BIZ, second.batch.id, deps)).toEqual({ posted: 2, payees: 2 });
      const left = getBatchPayeeGroups(kit.db, BIZ, second.batch.id).summary;
      expect(left).toMatchObject({ done: 2, suggested: 1, ask: 1, same: 0 });
      assertAllInvariants(kit.db, kit.sqlite);
      expect(undoBankBatchImport(kit.db, BIZ, second.batch.id).cancelledCount).toBe(2);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });
});

describe("Round 5: the AI helper proposes, in groups, and never decides", () => {
  it("every unanswered payee is asked about in batches; answers are suggestions; a named payer is never turned into sales", async () => {
    const kit = setupTempDb();
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key";
    try {
      saveAboutBusiness(kit.db, BIZ, { sells: "goods", notes: "Payments to Sharma Roadlines are freight." });
      const verma = makeParty(kit.db, "Verma Kirana Store", "customer");
      const batch = makeBankBatch(kit.db);
      // 70 unknown payers (more than two batches of 30), plus four that test the rules.
      for (let i = 1; i <= 70; i++) line(kit, batch, "2026-12-01", `UPI/CR/4021000${String(i).padStart(5, "0")}/PAYER NUMBER${String.fromCharCode(64 + ((i - 1) % 26) + 1)}${String.fromCharCode(65 + Math.floor((i - 1) / 26))} KUMAR/SBIN`, 100 + i, "in");
      line(kit, batch, "2026-12-02", "NEFT CR-HDFC0000999-FUTURA POLYMERS LTD", 85000, "in");
      line(kit, batch, "2026-12-03", "NEFT DR-HDFC0000999-SHARMA ROADLINES", 4000, "out");
      line(kit, batch, "2026-12-04", "IMPS/402100009999/V K STORE", 900, "in");
      line(kit, batch, "2026-12-05", "NEFT CR-SBIN0001234-ORBIT TRADING CO", 7000, "in");
      const before = getBatchPayeeGroups(kit.db, BIZ, batch.batchId).summary;
      expect(before).toMatchObject({ payees: 74, ask: 74, suggested: 0 });

      const prompts: string[] = [];
      const fake: typeof fetch = async (_url, init) => {
        const prompt = JSON.stringify(JSON.parse(String(init?.body)).contents);
        prompts.push(prompt);
        const keys = [...prompt.matchAll(/key (p\d+): \\?"([^"\\]+)/g)].map((m) => ({ key: m[1]!, payee: m[2]! }));
        const groups = keys.map(({ key, payee }) =>
          payee.includes("FUTURA")
            ? { key, answer: "category", categoryKey: "walk_in_sales" } // not allowed: a named payer is a customer question
            : payee.includes("SHARMA ROADLINES")
              ? { key, answer: "category", categoryKey: "freight" }
              : payee.includes("V K STORE")
                ? { key, answer: "existing_party", partyName: "Verma Kirana Store" }
                : payee.includes("ORBIT")
                  ? { key, answer: "new_customer", cleanName: "Orbit Trading Co" }
                  : { key, answer: "not_sure" }
        );
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ groups }) }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 } }), { status: 200 });
      };
      const res = await suggestPayeeGroupsWithAi(kit.db, BIZ, batch.batchId, fake);
      // All 74 payees were sent, 30 at a time: none is dropped because the statement is long.
      expect(res).toEqual({ asked: 74, suggested: 3, calls: 3 });
      // What the owner said about the business, the parties and the categories go with every request.
      for (const p of prompts) {
        expect(p).toContain("Sharma Roadlines are freight");
        expect(p).toContain("Verma Kirana Store (customer)");
        expect(p).toContain("walk_in_sales");
      }
      const after = getBatchPayeeGroups(kit.db, BIZ, batch.batchId);
      expect(after.summary).toMatchObject({ suggested: 3, ask: 71, same: 0 });
      expect(groupOf(kit, batch, "futura")).toMatchObject({ status: "ask", suggestion: null });
      expect(groupOf(kit, batch, "sharma roadlines")).toMatchObject({ status: "suggested", suggestionText: "Freight and courier", reason: "Suggested by the AI helper" });
      expect(groupOf(kit, batch, "v k store")).toMatchObject({ status: "suggested", suggestion: { kind: "party", partyId: verma.id } });
      expect(groupOf(kit, batch, "orbit")).toMatchObject({ status: "suggested", suggestionText: "New customer: Orbit Trading Co" });
      // A party the helper calls "existing" but that is not in the books is offered as a new one, by the way the money went.
      expect(acceptAiAnswer({ key: "p1", answer: "existing_party", partyName: "Kaveri Retail Store" }, { payeeName: "KAVERI RETAIL STORE", inPaise: 100, outPaise: 0, channel: "upi" }, [])).toEqual({ kind: "new_party", role: "customer", name: "Kaveri Retail Store" });
      expect(acceptAiAnswer({ key: "p1", answer: "existing_party", partyName: "Deccan Packaging" }, { payeeName: "DECCAN PACKAGING", inPaise: 0, outPaise: 100, channel: "imps" }, [])).toEqual({ kind: "new_party", role: "supplier", name: "Deccan Packaging" });
      // A suggestion approves nothing and is never part of a bulk approve.
      expect(approveSamePayees(kit.db, BIZ, batch.batchId)).toEqual({ approvedPayees: 0, approvedLines: 0 });
      expect(approveHighConfidenceRows(kit.db, BIZ, batch.batchId).approvedCount).toBe(0);
      expect((kit.sqlite.prepare("SELECT COUNT(*) AS n FROM bank_rows WHERE batch_id = ? AND review_status <> 'pending'").get(batch.batchId) as { n: number }).n).toBe(0);
      expect((kit.sqlite.prepare("SELECT COUNT(*) AS n FROM parties WHERE name = 'Orbit Trading Co'").get() as { n: number }).n).toBe(0);
      // Once the user accepts it, it is a known payee: the next statement says "Same as last time".
      const orbit = groupOf(kit, batch, "orbit");
      answerPayeeGroup(kit.db, BIZ, batch.batchId, orbit.key, orbit.suggestion!);
      const next = makeBankBatch(kit.db, "Next");
      line(kit, next, "2027-01-05", "NEFT CR-SBIN0001234-ORBIT TRADING CO", 9000, "in");
      expect(groupOf(kit, next, "orbit")).toMatchObject({ status: "same", reason: "Same as last time" });
    } finally {
      process.env.GEMINI_API_KEY = prevKey;
      kit.cleanup();
    }
  });
});

describe("Round 5: situations a bank statement must handle", () => {
  it("1. the same payee written three ways is one group", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-12-01", "NEFT SBINN52026040207265132 FUTURA POLYMERS LTD", 10000, "in");
      line(kit, batch, "2026-12-02", "UPI/CR/402100001111/Futura Polymers Limited/HDFC/futura@hdfcbank", 5000, "in");
      line(kit, batch, "2026-12-03", "IMPS/402100002222/HDFC0000123/M/S FUTURA POLYMERS PVT LTD/INV 42", 2500, "in");
      const { groups } = getBatchPayeeGroups(kit.db, BIZ, batch.batchId);
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ lineCount: 3, inPaise: 1_750_000, outPaise: 0, firstDate: "2026-12-01", lastDate: "2026-12-03" });
    } finally {
      kit.cleanup();
    }
  });

  it("2. a customer pays exactly one bill, several bills in one transfer, more than is owed, and part of a bill", () => {
    const kit = setupTempDb();
    try {
      const item = makeGoods(kit.db, "Settle Item", 0);
      const pays = (name: string, bills: number[], paid: number) => {
        const cust = makeParty(kit.db, name, "customer");
        bills.forEach((b, i) => sale(kit, cust.id, item.id, b, `2026-11-0${i + 1}`));
        const batch = makeBankBatch(kit.db, `Bank ${name}`);
        line(kit, batch, "2026-12-05", `NEFT CR-HDFC0000999-${name.toUpperCase()}`, paid, "in");
        const card = groupOf(kit, batch, name);
        answerPayeeGroup(kit.db, BIZ, batch.batchId, card.key, { kind: "party", partyId: cust.id });
        expect(postConfirmedBankRows(kit.db, BIZ, batch.batchId)).toMatchObject({ postedCount: 1, skippedCount: 0 });
        const open = listOpenBillsForParty(kit.db, BIZ, cust.id).filter((b) => b.pendingAmountPaise !== 0);
        return { receivable: open.filter((b) => b.direction === "receivable" && b.pendingAmountPaise > 0).map((b) => b.pendingAmountPaise).sort((a, b) => a - b), all: open };
      };
      // Exactly one bill.
      expect(pays("Exact Payer", [4000], 4000).all).toEqual([]);
      // Several bills in one transfer: the oldest are settled first.
      expect(pays("Several Payer", [1000, 2000, 3000], 3000).receivable).toEqual([300_000]);
      // More than is owed: the bill is settled and the rest is an advance.
      const over = pays("Over Payer", [1000], 1500);
      expect(over.receivable).toEqual([]);
      expect(over.all).toHaveLength(1);
      expect(Math.abs(over.all[0]!.pendingAmountPaise)).toBe(50_000);
      // Part of a bill.
      expect(pays("Part Payer", [5000], 2000).receivable).toEqual([300_000]);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("3. an unknown person pays a small amount: walk-in sales or a new customer, the user's choice, remembered", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-12-01", "UPI/CR/402100001111/PRIYA NAIR/HDFC/priya.nair@okhdfcbank", 350, "in");
      line(kit, batch, "2026-12-02", "UPI/CR/402100001112/MOHAN LAL/SBIN/mohanlal@oksbi", 420, "in");
      expect(groupOf(kit, batch, "priya")).toMatchObject({ status: "ask", suggestion: null });
      answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, "priya").key, { kind: "category", categoryKey: "walk_in_sales" });
      const made = answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, "mohan").key, { kind: "new_party", role: "customer", name: "Mohan Lal" });
      expect(postConfirmedBankRows(kit.db, BIZ, batch.batchId).postedCount).toBe(2);
      expect(ledgerNetCredit(kit.sqlite, getAccountByCode(kit.db, BIZ, "SALES_TAXABLE").id)).toBe(35_000);
      const next = makeBankBatch(kit.db, "Next");
      line(kit, next, "2027-01-03", "UPI/CR/502100001111/PRIYA NAIR/HDFC/priya.nair@okhdfcbank", 500, "in");
      line(kit, next, "2027-01-04", "UPI/CR/502100001112/MOHAN LAL/SBIN/mohanlal@oksbi", 600, "in");
      expect(groupOf(kit, next, "priya")).toMatchObject({ status: "same", suggestionText: "Walk-in sales (customers I do not track by name)" });
      expect(groupOf(kit, next, "mohan")).toMatchObject({ status: "same", suggestion: { kind: "party", partyId: made.createdPartyId } });
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("4. a large round amount coming in is asked about, never assumed to be a sale", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-12-01", "RTGS CR-UTIB0000456-MEHTA STEEL INDUSTRIES-UTIBR52026041500012345", 500000, "in");
      const card = groupOf(kit, batch, "mehta");
      expect(card).toMatchObject({ status: "ask", suggestion: null });
      expect(card.question).toMatch(/payment for goods, a loan, or your own money/);
      answerPayeeGroup(kit.db, BIZ, batch.batchId, card.key, { kind: "category", categoryKey: "loan_taken" });
      postConfirmedBankRows(kit.db, BIZ, batch.batchId);
      expect(ledgerNetCredit(kit.sqlite, getAccountByCode(kit.db, BIZ, "UNSECURED_LOAN").id)).toBe(50_000_000);
      expect(ledgerNetCredit(kit.sqlite, getAccountByCode(kit.db, BIZ, "SALES_TAXABLE").id)).toBe(0);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("5. the owner's own name, a family member's name, or 'Self' is the owner's own money", () => {
    const kit = setupTempDb();
    try {
      saveAboutBusiness(kit.db, BIZ, { ownerNames: ["Mayank Goel", "Neha Goel"], dailySpendIs: "business" });
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-12-01", "NEFT CR-HDFC0000999-NEHA GOEL", 200000, "in");
      line(kit, batch, "2026-12-02", "UPI/DR/402100001111/MAYANK GOEL/SBIN/mayank@oksbi", 15000, "out");
      line(kit, batch, "2026-12-03", "IMPS/402100002222/TRANSFER TO SELF", 5000, "out");
      expect(groupOf(kit, batch, "neha")).toMatchObject({ status: "suggested", suggestionText: "Money I put into the business" });
      expect(groupOf(kit, batch, "mayank")).toMatchObject({ status: "suggested", suggestionText: "My personal spending" });
      const self = getBatchPayeeGroups(kit.db, BIZ, batch.batchId).groups.find((g) => g.lines.some((l) => l.narration.includes("SELF")))!;
      expect(self.suggestionText).toBe("My personal spending");
    } finally {
      kit.cleanup();
    }
  });

  it("6. a transfer between two of my own accounts, with both statements uploaded, is entered once", () => {
    const kit = setupTempDb();
    try {
      const a = makeBankBatch(kit.db, "Account A");
      const b = makeBankBatch(kit.db, "Account B");
      line(kit, a, "2026-12-05", "NEFT DR-TRANSFER TO OWN ACCOUNT B", 50000, "out");
      line(kit, b, "2026-12-05", "NEFT CR-TRANSFER FROM OWN ACCOUNT A", 50000, "in");
      const cardA = getBatchPayeeGroups(kit.db, BIZ, a.batchId).groups[0]!;
      answerPayeeGroup(kit.db, BIZ, a.batchId, cardA.key, { kind: "category", categoryKey: "own_transfer", otherBankAccountId: b.bank.id });
      expect(postConfirmedBankRows(kit.db, BIZ, a.batchId)).toMatchObject({ postedCount: 1, alreadyEnteredCount: 0 });
      const cardB = getBatchPayeeGroups(kit.db, BIZ, b.batchId).groups[0]!;
      answerPayeeGroup(kit.db, BIZ, b.batchId, cardB.key, { kind: "category", categoryKey: "own_transfer", otherBankAccountId: a.bank.id });
      expect(postConfirmedBankRows(kit.db, BIZ, b.batchId)).toMatchObject({ postedCount: 0, alreadyEnteredCount: 1 });
      const ledger = (bank: { id: string }) => (kit.sqlite.prepare("SELECT account_id AS x FROM bank_accounts WHERE id = ?").get(bank.id) as { x: string }).x;
      expect(ledgerNetCredit(kit.sqlite, ledger(a.bank))).toBe(5_000_000);
      expect(ledgerNetCredit(kit.sqlite, ledger(b.bank))).toBe(-5_000_000);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("7. cash withdrawn, cash deposited and ATM go to cash, not to an expense or a sale", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      const atm = line(kit, batch, "2026-12-01", "ATM WDL-SELF OKHLA PHASE II", 10000, "out");
      const wd = line(kit, batch, "2026-12-02", "CASH WITHDRAWAL BY CHEQUE SELF", 20000, "out");
      const dep = line(kit, batch, "2026-12-03", "CASH DEPOSIT BY SELF", 15000, "in");
      for (const g of getBatchPayeeGroups(kit.db, BIZ, batch.batchId).groups) {
        expect(g.status).toBe("suggested");
        answerPayeeGroup(kit.db, BIZ, batch.batchId, g.key, g.suggestion!);
      }
      for (const id of [atm, wd, dep]) expect(accountCode(kit, id)).toBe("CASH");
      expect(postConfirmedBankRows(kit.db, BIZ, batch.batchId).postedCount).toBe(3);
      expect(ledgerNetCredit(kit.sqlite, getAccountByCode(kit.db, BIZ, "CASH").id)).toBe(-1_500_000);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("8. a loan received, and an EMI split into loan and interest when the user gives the figure", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-12-01", "NEFT CR-HDFC0000999-BAJAJ FINANCE LTD-LOAN DISBURSEMENT", 300000, "in");
      line(kit, batch, "2026-12-10", "NACH DR BAJAJ FINANCE LTD 000012345678", 12500, "out");
      const { groups } = getBatchPayeeGroups(kit.db, BIZ, batch.batchId);
      expect(groups).toHaveLength(1);
      // One payee, two directions: the loan coming in and the EMI going out are answered one after the other.
      expect(answerPayeeGroup(kit.db, BIZ, batch.batchId, groups[0]!.key, { kind: "category", categoryKey: "loan_taken" })).toMatchObject({ appliedLines: 1, leftLines: 1 });
      answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, "bajaj").key, { kind: "category", categoryKey: "loan_repaid", interestPaise: 250_000 });
      expect(postConfirmedBankRows(kit.db, BIZ, batch.batchId)).toMatchObject({ postedCount: 2, skippedCount: 0 });
      expect(ledgerNetCredit(kit.sqlite, getAccountByCode(kit.db, BIZ, "UNSECURED_LOAN").id)).toBe(30_000_000 - 1_000_000);
      expect(ledgerNetCredit(kit.sqlite, getAccountByCode(kit.db, BIZ, "INTEREST_PAID").id)).toBe(-250_000);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("9. salary to several staff and a salary advance", () => {
    const kit = setupTempDb();
    try {
      saveAboutBusiness(kit.db, BIZ, { staffNames: ["Raju Driver"] });
      const batch = makeBankBatch(kit.db);
      const raju = line(kit, batch, "2026-12-01", "MMT/IMPS/412377778888/Salary/RAJU DRIVER/HDFC0001111", 12000, "out");
      const sita = line(kit, batch, "2026-12-01", "IMPS/412377778889/HDFC0001111/SITA KUMARI/salary nov", 9000, "out");
      const adv = line(kit, batch, "2026-12-15", "IMPS/412377778890/HDFC0001111/GOPAL YADAV/advance", 3000, "out");
      expect(groupOf(kit, batch, "raju")).toMatchObject({ status: "suggested", suggestionText: "Staff: Raju Driver (salary)" });
      answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, "raju").key, groupOf(kit, batch, "raju").suggestion!);
      answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, "sita").key, { kind: "staff", name: "Sita Kumari" });
      answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, "gopal").key, { kind: "staff", name: "Gopal Yadav", advance: true });
      expect(accountCode(kit, raju)).toBe("SALARIES");
      expect(accountCode(kit, sita)).toBe("SALARIES");
      expect(accountCode(kit, adv)).toBe("CAT_STAFF_ADVANCE");
      expect(postConfirmedBankRows(kit.db, BIZ, batch.batchId).postedCount).toBe(3);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("10. GST, TDS and PF payments go to their own accounts, not to expenses", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      const gst = line(kit, batch, "2026-12-01", "GST PORTAL CHALLAN CPIN 26120700012345", 18000, "out");
      const tds = line(kit, batch, "2026-12-02", "TDS CHALLAN OLTAS 281 BSR 0510308", 4200, "out");
      const pf = line(kit, batch, "2026-12-03", "EPFO PF PAYMENT TRRN 2612000012345", 7600, "out");
      const texts = getBatchPayeeGroups(kit.db, BIZ, batch.batchId).groups.map((g) => g.suggestionText).sort();
      expect(texts).toEqual(["GST paid", "PF or ESI paid", "TDS paid"]);
      for (const g of getBatchPayeeGroups(kit.db, BIZ, batch.batchId).groups) answerPayeeGroup(kit.db, BIZ, batch.batchId, g.key, g.suggestion!);
      expect(accountCode(kit, gst)).toBe("CAT_TAX_GST");
      expect(accountCode(kit, tds)).toBe("TDS_PAYABLE");
      expect(accountCode(kit, pf)).toBe("CAT_TAX_PF");
      const groupOfGst = kit.sqlite.prepare("SELECT g.code AS c FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.code = 'CAT_TAX_GST'").get() as { c: string };
      expect(groupOfGst.c).toBe("DUTIES_TAXES");
      expect(postConfirmedBankRows(kit.db, BIZ, batch.batchId).postedCount).toBe(3);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("11. a bank charge and the GST line next to it are both bank charges", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      const a = line(kit, batch, "2026-12-01", "SMS CHGS OCT 2026", 15, "out");
      const b = line(kit, batch, "2026-12-01", "GST ON CHARGES @18%", 3, "out");
      const { groups } = getBatchPayeeGroups(kit.db, BIZ, batch.batchId);
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ status: "suggested", suggestionText: "Bank charges", lineCount: 2 });
      answerPayeeGroup(kit.db, BIZ, batch.batchId, groups[0]!.key, groups[0]!.suggestion!);
      expect([accountCode(kit, a), accountCode(kit, b)]).toEqual(["BANK_CHARGES", "BANK_CHARGES"]);
    } finally {
      kit.cleanup();
    }
  });

  it("12. a returned cheque and the line it cancels are kept together; neither becomes a sale or an expense", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-12-01", "CHQ DEP - BHARAT HARDWARE MART 000123", 25000, "in");
      line(kit, batch, "2026-12-03", "CHQ RETURN 000123 INSUFFICIENT FUNDS", 25000, "out");
      const { groups } = getBatchPayeeGroups(kit.db, BIZ, batch.batchId);
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ lineCount: 2, status: "suggested", suggestionText: "A payment that was returned or reversed" });
      answerPayeeGroup(kit.db, BIZ, batch.batchId, groups[0]!.key, groups[0]!.suggestion!);
      expect(postConfirmedBankRows(kit.db, BIZ, batch.batchId).postedCount).toBe(2);
      const acc = kit.sqlite.prepare("SELECT id FROM accounts WHERE code = 'CAT_REVERSAL'").get() as { id: string };
      expect(ledgerNetCredit(kit.sqlite, acc.id)).toBe(0);
      expect(ledgerNetCredit(kit.sqlite, getAccountByCode(kit.db, BIZ, "SALES_TAXABLE").id)).toBe(0);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("13. a refund from a supplier and a refund to a customer are asked as refunds, never assumed", () => {
    const kit = setupTempDb();
    try {
      const supplier = makeParty(kit.db, "Gupta Wholesale Mart", "supplier");
      const customer = makeParty(kit.db, "Verma Kirana Store", "customer");
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-12-01", "NEFT CR-HDFC0000999-GUPTA WHOLESALE MART", 3000, "in");
      line(kit, batch, "2026-12-02", "NEFT DR-SBIN0001234-VERMA KIRANA STORE", 1200, "out");
      const g = groupOf(kit, batch, "gupta");
      expect(g.question).toMatch(/supplier\. Is this a refund\?/);
      expect(groupOf(kit, batch, "verma").question).toMatch(/customer\. Is this a refund\?/);
      // Without the user saying it is a refund, it is refused.
      expect(() => answerPayeeGroup(kit.db, BIZ, batch.batchId, g.key, { kind: "party", partyId: supplier.id })).toThrow(/Confirm that it is a refund/);
      expect(approveSamePayees(kit.db, BIZ, batch.batchId).approvedLines).toBe(0);
      answerPayeeGroup(kit.db, BIZ, batch.batchId, g.key, { kind: "party", partyId: supplier.id, refund: true });
      answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, "verma").key, { kind: "party", partyId: customer.id, refund: true });
      expect(postConfirmedBankRows(kit.db, BIZ, batch.batchId)).toMatchObject({ postedCount: 2, skippedCount: 0 });
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("14. a card machine or UPI collection paid in as one lump is walk-in sales", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-12-01", "PAYTM SETTLEMENT MID 12345678 01DEC", 18450, "in");
      line(kit, batch, "2026-12-02", "POS SETTLEMENT TID 87654321 HDFC BANK", 9200, "in");
      const { groups } = getBatchPayeeGroups(kit.db, BIZ, batch.batchId);
      for (const g of groups) expect(g).toMatchObject({ status: "suggested", suggestionText: "Card machine or UPI collection" });
    } finally {
      kit.cleanup();
    }
  });

  it("15. interest received, and a fixed deposit made and matured", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      const int = line(kit, batch, "2026-12-01", "INT.PD:01-08-2026 TO 31-10-2026", 842, "in");
      const made = line(kit, batch, "2026-12-02", "FD BOOKED 50300012345678", 100000, "out");
      const back = line(kit, batch, "2027-03-02", "FD CLOSURE 50300012345678 PROCEEDS", 100000, "in");
      for (const g of getBatchPayeeGroups(kit.db, BIZ, batch.batchId).groups) {
        expect(g.status).toBe("suggested");
        answerPayeeGroup(kit.db, BIZ, batch.batchId, g.key, g.suggestion!);
      }
      expect(accountCode(kit, int)).toBe("INTEREST_RECEIVED");
      expect(accountCode(kit, made)).toBe("CAT_FIXED_DEPOSIT");
      expect(accountCode(kit, back)).toBe("CAT_FIXED_DEPOSIT");
    } finally {
      kit.cleanup();
    }
  });

  it("16. the same statement uploaded twice, and a second statement that overlaps the first, never enter a line twice", async () => {
    const kit = setupTempDb();
    process.env.UPLOADS_DIR = kit.tmpDir;
    try {
      const bank = createBankAccount(kit.db, BIZ, { bankName: "HDFC Bank", accountNumber: "50100012345678" });
      const csv = fs.readFileSync(path.join(process.cwd(), "fixtures", "sample-bank-statement.csv"));
      const first = await uploadAndProcessBankStatement(kit.db, { businessId: BIZ, bankAccountId: bank.id, fileName: "nov.csv", mimeType: "text/csv", buffer: csv });
      const cards = getBatchPayeeGroups(kit.db, BIZ, first.batch.id);
      // The sample statement: 9 lines, 9 payees. On a new business 4 are understood and 5 are questions.
      expect(cards.summary).toMatchObject({ payees: 9, suggested: 4, ask: 5, same: 0 });
      expect(cards.groups.filter((g) => g.status === "suggested").map((g) => g.suggestionText).sort()).toEqual(["Bank charges", "Cash withdrawn", "Interest received", "Rent"]);
      for (const g of cards.groups) {
        if (g.status === "suggested") answerPayeeGroup(kit.db, BIZ, first.batch.id, g.key, g.suggestion!);
        else answerPayeeGroup(kit.db, BIZ, first.batch.id, g.key, g.inPaise > 0 ? { kind: "new_party", role: "customer", name: g.payeeName } : { kind: "new_party", role: "supplier", name: g.payeeName });
      }
      expect(postConfirmedBankRows(kit.db, BIZ, first.batch.id)).toMatchObject({ postedCount: 9, skippedCount: 0 });
      assertAllInvariants(kit.db, kit.sqlite);
      const vouchersAfterFirst = (kit.sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE status = 'posted'").get() as { n: number }).n;

      // The very same file again: every line is recognised as already entered and no card asks anything.
      const again = await uploadAndProcessBankStatement(kit.db, { businessId: BIZ, bankAccountId: bank.id, fileName: "nov-again.csv", mimeType: "text/csv", buffer: csv });
      const againCards = getBatchPayeeGroups(kit.db, BIZ, again.batch.id);
      expect(againCards.summary).toMatchObject({ payees: 0, duplicateLines: 9 });
      expect(() => postConfirmedBankRows(kit.db, BIZ, again.batch.id)).toThrow();

      // A statement whose dates overlap: the last three old lines plus two new ones.
      const lines = csv.toString("utf8").trim().split(/\r?\n/);
      // The new lines carry their running balance, as a real statement does.
      const lastBalance = Number(lines[lines.length - 1]!.split(",").pop());
      const overlap = [
        lines[0],
        ...lines.slice(-3),
        `02/12/2026,UPI/CR/612345690001/SHREE GANESH TRADERS/okicici,612345690001,02/12/2026,,12000.00,${(lastBalance + 12000).toFixed(2)}`,
        `03/12/2026,NEFT DR-SBIN0001234-OKHLA PROPERTIES-RENT DEC,NEFT9101,03/12/2026,25000.00,,${(lastBalance - 13000).toFixed(2)}`,
      ].join("\n");
      const third = await uploadAndProcessBankStatement(kit.db, { businessId: BIZ, bankAccountId: bank.id, fileName: "overlap.csv", mimeType: "text/csv", buffer: Buffer.from(overlap) });
      const thirdCards = getBatchPayeeGroups(kit.db, BIZ, third.batch.id);
      expect(thirdCards.summary).toMatchObject({ payees: 2, same: 2, ask: 0, suggested: 0, duplicateLines: 3 });
      expect(approveSamePayees(kit.db, BIZ, third.batch.id)).toEqual({ approvedPayees: 2, approvedLines: 2 });
      expect(postConfirmedBankRows(kit.db, BIZ, third.batch.id).postedCount).toBe(2);
      expect((kit.sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE status = 'posted'").get() as { n: number }).n).toBe(vouchersAfterFirst + 2);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("17. two different people with the same name are kept apart by their UPI ids", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-12-01", "UPI/CR/402100001111/RAHUL SHARMA/HDFC/rahul.sharma88@okhdfcbank", 500, "in");
      line(kit, batch, "2026-12-02", "UPI/CR/402100001112/RAHUL SHARMA/SBIN/rahulsharma.pune@oksbi", 700, "in");
      line(kit, batch, "2026-12-03", "UPI/CR/402100001113/RAHUL SHARMA/HDFC/rahul.sharma88@okhdfcbank", 900, "in");
      const { groups } = getBatchPayeeGroups(kit.db, BIZ, batch.batchId);
      expect(groups).toHaveLength(2);
      expect(groups.map((g) => g.lineCount).sort()).toEqual([1, 2]);
      const first = groups.find((g) => g.lineCount === 2)!;
      const made = answerPayeeGroup(kit.db, BIZ, batch.batchId, first.key, { kind: "new_party", role: "customer", name: "Rahul Sharma" });
      // The other Rahul Sharma is still a question, not "the same as last time".
      const other = getBatchPayeeGroups(kit.db, BIZ, batch.batchId).groups.find((g) => g.lineCount === 1)!;
      expect(other.status).toBe("ask");
      const next = makeBankBatch(kit.db, "Next");
      line(kit, next, "2027-01-01", "UPI/CR/502100001111/RAHUL SHARMA/HDFC/rahul.sharma88@okhdfcbank", 400, "in");
      line(kit, next, "2027-01-02", "UPI/CR/502100001112/RAHUL SHARMA/SBIN/rahulsharma.pune@oksbi", 400, "in");
      const again = getBatchPayeeGroups(kit.db, BIZ, next.batchId).groups;
      expect(again.find((g) => g.upiId === "rahul.sharma88@okhdfcbank")).toMatchObject({ status: "same", suggestion: { kind: "party", partyId: made.createdPartyId } });
      expect(again.find((g) => g.upiId === "rahulsharma.pune@oksbi")!.status).toBe("ask");
    } finally {
      kit.cleanup();
    }
  });

  it("18. a line dated in a locked period is not posted, and the user is told why in plain words", () => {
    const kit = setupTempDb();
    try {
      updateBusinessProfile(kit.db, BIZ, { booksBeginFrom: "2026-12-01" } as never);
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-11-15", "UPI/DR/402112345678/ZOMATO/HDFC/zomato@hdfcbank", 450, "out");
      line(kit, batch, "2026-12-05", "UPI/DR/402112345679/ZOMATO/HDFC/zomato@hdfcbank", 500, "out");
      const g = groupOf(kit, batch, "zomato");
      answerPayeeGroup(kit.db, BIZ, batch.batchId, g.key, g.suggestion!);
      const res = postConfirmedBankRows(kit.db, BIZ, batch.batchId);
      expect(res).toMatchObject({ postedCount: 1, skippedCount: 1 });
      expect(res.skipped[0]!.reason).not.toMatch(/SQLITE|undefined|null|paise/i);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("19. undo removes the entries, keeps the parties the statement added, and offers to remove the unused ones", () => {
    const kit = setupTempDb();
    try {
      const item = makeGoods(kit.db, "Undo Item", 0);
      const batch = makeBankBatch(kit.db);
      line(kit, batch, "2026-12-01", "NEFT CR-HDFC0000999-FUTURA POLYMERS LTD", 8000, "in");
      line(kit, batch, "2026-12-02", "NEFT CR-HDFC0000999-ZENITH AGRO", 6000, "in");
      const futura = answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, "futura").key, { kind: "new_party", role: "customer", name: "Futura Polymers Ltd" }).createdPartyId!;
      const zenith = answerPayeeGroup(kit.db, BIZ, batch.batchId, groupOf(kit, batch, "zenith").key, { kind: "new_party", role: "customer", name: "Zenith Agro" }).createdPartyId!;
      expect(postConfirmedBankRows(kit.db, BIZ, batch.batchId).postedCount).toBe(2);
      // One of them gets a bill of its own in the meantime.
      sale(kit, futura, item.id, 500, "2026-12-03");
      const undone = undoBankBatchImport(kit.db, BIZ, batch.batchId);
      expect(undone.cancelledCount).toBe(2);
      expect(undone.partiesLeft.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
        { id: futura, name: "Futura Polymers Ltd", unused: false },
        { id: zenith, name: "Zenith Agro", unused: true },
      ]);
      // Only the unused one can be removed, even if both are asked for.
      expect(removeUnusedParties(kit.db, BIZ, [futura, zenith])).toEqual({ removed: 1 });
      const active = (id: string) => (kit.sqlite.prepare("SELECT is_active AS a FROM parties WHERE id = ?").get(id) as { a: number }).a;
      expect([active(futura), active(zenith)]).toEqual([1, 0]);
      assertAllInvariants(kit.db, kit.sqlite);
      // The lines are waiting again and can be answered afresh.
      expect(getBatchPayeeGroups(kit.db, BIZ, batch.batchId).summary.done).toBe(0);
    } finally {
      kit.cleanup();
    }
  });
});

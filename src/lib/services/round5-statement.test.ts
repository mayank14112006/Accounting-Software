import { describe, expect, it } from "vitest";
import { extractBankPdfWithGemini } from "../ai/gemini.ts";
import { createBankAccount, getStatementInfo, getUploadBatchDetail, moveBatchToBank, postConfirmedBankRows, recheckBatchBalance, uploadAndProcessBankStatement } from "./bank-import.ts";
import { answerPayeeGroup, getBatchPayeeGroups } from "./payees.ts";
import { BIZ, assertAllInvariants, makeBankBatch, setupTempDb } from "./test-kit.ts";

const HEAD = "Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance";

describe("Round 5: a statement that does not add up cannot be posted until the user has seen where", () => {
  it("the first wrong line is found, posting is refused, and 'I have checked; post anyway' lets it through", async () => {
    const kit = setupTempDb();
    process.env.UPLOADS_DIR = kit.tmpDir;
    try {
      const bank = createBankAccount(kit.db, BIZ, { bankName: "HDFC Bank", accountNumber: "50100012345678" });
      // The third line's running balance does not follow: a line of 1,500.00 is missing before it.
      const csv = [
        HEAD,
        "01/12/2026,OPENING BALANCE,,,, ,10000.00",
        "02/12/2026,UPI/DR/402112345678/ZOMATO/HDFC,402112345678,02/12/2026,450.00,,9550.00",
        "03/12/2026,UPI/DR/402112345679/SWIGGY/ICIC,402112345679,03/12/2026,300.00,,9250.00",
        "05/12/2026,ACH D- LIC OF INDIA-1234567890,A1,05/12/2026,2000.00,,5750.00",
      ].join("\n");
      const up = await uploadAndProcessBankStatement(kit.db, { businessId: BIZ, bankAccountId: bank.id, fileName: "dec.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
      const detail = await getUploadBatchDetail(kit.db, BIZ, up.batch.id);
      expect(detail.batch.balanceCheckPassed).toBe(0);
      expect(detail.batch.statementInfo.balance?.firstBreak).toMatchObject({ lineNumber: 3, txnDate: "2026-12-05", expectedBalancePaise: 725_000, statedBalancePaise: 575_000 });
      for (const g of getBatchPayeeGroups(kit.db, BIZ, up.batch.id).groups) answerPayeeGroup(kit.db, BIZ, up.batch.id, g.key, g.suggestion!);
      // Not posted without the user's say-so, and the message says exactly where.
      expect(() => postConfirmedBankRows(kit.db, BIZ, up.batch.id)).toThrow(/first stops agreeing at line 3 \(05\/12\/2026/);
      expect((kit.sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE source_batch_id = ?").get(up.batch.id) as { n: number }).n).toBe(0);
      expect(postConfirmedBankRows(kit.db, BIZ, up.batch.id, { confirmBalanceMismatch: true }).postedCount).toBe(3);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("a closing balance that was read as zero is taken from the last line's running balance instead", () => {
    const kit = setupTempDb();
    try {
      const batch = makeBankBatch(kit.db, "Bank of Maharashtra");
      const add = (date: string, narration: string, outRs: number, inRs: number, balRs: number) => {
        const id = batch.addRow({ txnDate: date, narration, debitPaise: outRs * 100, creditPaise: inRs * 100, confirmed: false });
        kit.sqlite.prepare("UPDATE bank_rows SET balance_paise = ? WHERE id = ?").run(balRs * 100, id);
      };
      add("2026-12-01", "NEFT CR-HDFC0000999-ORBIT TRADING CO", 0, 5000, 15000);
      add("2026-12-02", "UPI/DR/402112345678/ZOMATO/HDFC", 450, 0, 14550);
      // As the owner's PDF was read: opening found, closing read as 0.00.
      kit.sqlite.prepare("UPDATE upload_batches SET opening_balance_paise = 1000000, closing_balance_paise = 0, balance_check_passed = 0 WHERE id = ?").run(batch.batchId);
      recheckBatchBalance(kit.db, BIZ, batch.batchId, "BANK OF MAHARASHTRA\nStatement of account");
      const row = kit.sqlite.prepare("SELECT closing_balance_paise AS c, computed_closing_paise AS k, balance_check_passed AS p FROM upload_batches WHERE id = ?").get(batch.batchId);
      expect(row).toEqual({ c: 1_455_000, k: 1_455_000, p: 1 });
      expect(getStatementInfo(kit.db, BIZ, batch.batchId)).toMatchObject({ balance: { closingFrom: "last_line", firstBreak: null }, detectedBank: "Bank of Maharashtra", differentBank: false });
    } finally {
      kit.cleanup();
    }
  });

  it("a statement uploaded into another bank's account is noticed and can be moved to a new account of the right bank", async () => {
    const kit = setupTempDb();
    process.env.UPLOADS_DIR = kit.tmpDir;
    try {
      const hdfc = createBankAccount(kit.db, BIZ, { bankName: "hdfc", accountNumber: "50100012345678" });
      const csv = ["BANK OF MAHARASHTRA,,,,,,", "Branch: Shivajinagar Pune IFSC: MAHB0000123,,,,,,", HEAD, "02/12/2026,UPI/DR/402112345678/ZOMATO/HDFC,402112345678,02/12/2026,450.00,,9550.00"].join("\n");
      const up = await uploadAndProcessBankStatement(kit.db, { businessId: BIZ, bankAccountId: hdfc.id, fileName: "bom.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
      expect(getStatementInfo(kit.db, BIZ, up.batch.id)).toMatchObject({ detectedBank: "Bank of Maharashtra", differentBank: true });
      const moved = moveBatchToBank(kit.db, BIZ, up.batch.id, { newBankName: "Bank of Maharashtra" });
      expect(moved.bankName).toBe("Bank of Maharashtra");
      expect(getStatementInfo(kit.db, BIZ, up.batch.id).differentBank).toBe(false);
      const g = getBatchPayeeGroups(kit.db, BIZ, up.batch.id).groups[0]!;
      answerPayeeGroup(kit.db, BIZ, up.batch.id, g.key, g.suggestion!);
      postConfirmedBankRows(kit.db, BIZ, up.batch.id, { confirmBalanceMismatch: true });
      // The entry is in the Bank of Maharashtra account, not in "hdfc".
      const net = (bankId: string) => (kit.sqlite.prepare("SELECT COALESCE(SUM(j.credit_paise - j.debit_paise), 0) AS n FROM journal_lines j JOIN bank_accounts b ON b.account_id = j.account_id WHERE b.id = ?").get(bankId) as { n: number }).n;
      expect(net(moved.bankAccountId)).toBe(45_000);
      expect(net(hdfc.id)).toBe(0);
      // Once lines are posted the statement stays where it is.
      expect(() => moveBatchToBank(kit.db, BIZ, up.batch.id, { bankAccountId: hdfc.id })).toThrow(/already posted/);
      assertAllInvariants(kit.db, kit.sqlite);
    } finally {
      kit.cleanup();
    }
  });

  it("a long statement is sent to the AI in parts and every line comes back; nothing is cut at 20,000 letters", async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-key";
    try {
      const lines = Array.from({ length: 250 }, (_, i) => `${String((i % 28) + 1).padStart(2, "0")}/12/2026 NEFT CR-HDFC0000999-PAYER NUMBER ${i + 1} INVOICE SETTLEMENT REMARK ${i + 1} 100.00 ${(10000 + (i + 1) * 100).toFixed(2)}`);
      const text = ["BANK OF MAHARASHTRA", "Opening Balance 10000.00", ...lines, "Closing Balance 35000.00"].join("\n");
      expect(text.length).toBeGreaterThan(20000);
      let calls = 0;
      const fake: typeof fetch = async (_url, init) => {
        calls += 1;
        const prompt = (JSON.parse(String(init?.body)) as { contents: Array<{ parts: Array<{ text?: string }> }> }).contents[0]!.parts.map((p) => p.text ?? "").join("");
        const rows = [...prompt.matchAll(/(\d{2})\/12\/2026 (NEFT CR-HDFC0000999-PAYER NUMBER (\d+)[^\n]*?) 100\.00 (\d+\.\d{2})/g)].map((m) => ({ date: `2026-12-${m[1]}`, narration: m[2], debit: 0, credit: 100, balance: Number(m[4]) }));
        const data = { openingBalance: prompt.includes("Opening Balance 10000.00") ? 10000 : null, closingBalance: prompt.includes("Closing Balance 35000.00") ? 35000 : null, rows };
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } }), { status: 200 });
      };
      const res = await extractBankPdfWithGemini({ buffer: Buffer.from(""), extractedText: text, fetchImpl: fake });
      expect(calls).toBeGreaterThan(1);
      expect(res.data.rows).toHaveLength(250);
      expect(res.data.rows[249]!.narration).toContain("PAYER NUMBER 250 ");
      expect(res.data).toMatchObject({ openingBalance: 10000, closingBalance: 35000 });
      expect(res.meta.inputTokens).toBe(5 * calls);
    } finally {
      process.env.GEMINI_API_KEY = prevKey;
    }
  });
});

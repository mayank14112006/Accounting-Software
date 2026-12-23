import { describe, expect, it } from "vitest";
import { checkStatement, detectStatementBank, isDifferentBank, splitStatementText } from "./statement-check.ts";

const row = (txnDate: string, narration: string, outRs: number, inRs: number, balRs: number | null) => ({ txnDate, narration, debitPaise: outRs * 100, creditPaise: inRs * 100, balancePaise: balRs === null ? null : balRs * 100 });

describe("Round 5: a statement that does not add up", () => {
  const good = [row("2026-12-01", "A", 0, 5000, 15000), row("2026-12-02", "B", 2000, 0, 13000), row("2026-12-03", "C", 0, 700, 13700)];

  it("the closing balance is read from the last line's running balance when the summary is missing or reads as zero", () => {
    // The Bank of Maharashtra case: the summary's closing balance was read as 0.00.
    const zero = checkStatement(good, 1_000_000, 0);
    expect(zero).toMatchObject({ closingPaise: 1_370_000, closingFrom: "last_line", computedClosingPaise: 1_370_000, passed: true, firstBreak: null });
    const missing = checkStatement(good, null, null);
    expect(missing).toMatchObject({ openingPaise: 1_000_000, closingPaise: 1_370_000, closingFrom: "last_line", passed: true });
    // A real closing figure printed on the statement is used as it is.
    expect(checkStatement(good, 1_000_000, 1_370_000)).toMatchObject({ closingFrom: "summary", passed: true });
  });

  it("when it does not add up, the first line whose running balance stops agreeing is named", () => {
    // The second line was read with the wrong amount (2,000 read as 200).
    const wrong = [good[0]!, row("2026-12-02", "NEFT DR-OKHLA PROPERTIES-RENT", 200, 0, 13000), good[2]!];
    const res = checkStatement(wrong, 1_000_000, 1_370_000);
    expect(res.passed).toBe(false);
    expect(res.firstBreak).toEqual({ lineNumber: 2, txnDate: "2026-12-02", narration: "NEFT DR-OKHLA PROPERTIES-RENT", expectedBalancePaise: 1_480_000, statedBalancePaise: 1_300_000 });
    // A line that is missing altogether shows up at the line after the gap.
    const gap = [good[0]!, good[2]!];
    expect(checkStatement(gap, 1_000_000, 1_370_000)).toMatchObject({ passed: false, firstBreak: { lineNumber: 2, narration: "C" } });
    // No balances anywhere: there is nothing to check against, and it is not called a pass.
    expect(checkStatement([row("2026-12-01", "A", 0, 100, null)], null, null).passed).toBeNull();
  });

  it("the bank is read from the statement's heading, and a different bank account is noticed", () => {
    const heading = "BANK OF MAHARASHTRA\nBranch: Shivajinagar Pune  IFSC: MAHB0000123\nStatement of account for M/s My Business";
    expect(detectStatementBank(heading)).toBe("Bank of Maharashtra");
    expect(detectStatementBank("Statement of Account\nIFSC Code : MAHB0000123")).toBe("Bank of Maharashtra");
    expect(detectStatementBank("STATE BANK OF INDIA  Account Statement")).toBe("State Bank of India");
    expect(detectStatementBank("Date,Narration,Amount")).toBeNull();
    // The owner's case: a Bank of Maharashtra statement uploaded into the account named "hdfc".
    expect(isDifferentBank("Bank of Maharashtra", "hdfc")).toBe(true);
    expect(isDifferentBank("Bank of Maharashtra", "Bank of Maharashtra Current A/c")).toBe(false);
    expect(isDifferentBank("Bank of Maharashtra", "MAHB main")).toBe(false);
    // An account with a name of the user's own is not second-guessed.
    expect(isDifferentBank("Bank of Maharashtra", "Shop account")).toBe(false);
    // The lines of a statement name other banks all the time; only the heading counts.
    expect(detectStatementBank(`${"x".repeat(1600)} HDFC BANK`)).toBeNull();
    // The case seen in the browser: a sheet with no heading, whose lines mention ICICI and HDFC.
    expect(detectStatementBank("Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance\n02/12/2026,UPI/DR/402112345679/SWIGGY/ICIC/swiggy@icici,,,380.00,,")).toBeNull();
    expect(detectStatementBank("03/12/2026 UPI/DR/402112345679/SWIGGY/ICIC/swiggy@icici 380.00\nHDFC BANK")).toBeNull();
    expect(detectStatementBank("ICICI Bank Ltd\nStatement of Transactions\nDate,Narration\n02/12/2026,UPI/SBI/x")).toBe("ICICI Bank");
  });

  it("a long statement is cut into parts on line ends and nothing is dropped", () => {
    const lines = Array.from({ length: 900 }, (_, i) => `0${(i % 9) + 1}/12/2026 NEFT CR-HDFC0000999-PAYER NUMBER ${i + 1} ${1000 + i}.00 ${50000 + i}.00`);
    const text = lines.join("\n");
    expect(text.length).toBeGreaterThan(40000);
    const parts = splitStatementText(text, 12000);
    expect(parts.length).toBeGreaterThan(3);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(12000);
    expect(parts.join("\n")).toBe(text);
    expect(parts[parts.length - 1]).toContain("PAYER NUMBER 900 ");
  });
});

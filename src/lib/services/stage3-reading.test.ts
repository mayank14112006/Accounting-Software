import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { attachments } from "@/db/schema/core.ts";
import { vouchers } from "@/db/schema/accounting.ts";
import { bankRows, extractedDocuments, uploadBatches } from "@/db/schema/imports.ts";
import { getAccountByCode, newId } from "../accounting/engine.ts";
import { extractPdfLines, parsePdfStatementLines, type PdfLine } from "../bank/pdf-statement.ts";
import { cancelVoucherWithSettlements, createItemVoucher, createReceiptOrPayment, getVoucherDetail } from "./vouchers.ts";
import { createCustomField, saveVoucherBehaviour } from "./customisation.ts";
import { parseVoucherMeta } from "../customisation/meta.ts";
import {
  parseBankRowMeta,
  postConfirmedBankRows,
  undoBankBatchImport,
  updateBankRow,
} from "./bank-import.ts";
import { confirmAndPostExtractedBill, getBillBatchDetail, getBillQueue, processBankPdfUpload } from "./bill-import.ts";
import { billNumberKey, matchGstr2b, parseGstr2bGrid, parseGstr2bJson } from "./gstr2b.ts";
import {
  BIZ,
  assertAllInvariants,
  makeBankBatch,
  makeGoods,
  makeParty,
  runMixedOperations,
  setupTempDb,
  type TestDb,
} from "./test-kit.ts";

/** Lays text out as a printed statement line: date, description, amount and balance in columns. */
function line(...cells: Array<[number, string]>): PdfLine {
  return { cells: cells.map(([x, text]) => ({ x, xEnd: x + text.length * 5, text })) };
}

const rupees = (paise: number) =>
  (paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A 200-line statement with a known running balance. */
function buildStatement(count: number, openingPaise: number) {
  const lines: PdfLine[] = [
    line([40, "ACCOUNT STATEMENT"]),
    line([40, "Date"], [110, "Narration"], [330, "Withdrawal"], [420, "Deposit"], [510, "Balance"]),
    line([40, "Opening Balance"], [500, rupees(openingPaise)]),
  ];
  let balance = openingPaise;
  let debit = 0;
  let credit = 0;
  for (let i = 0; i < count; i++) {
    const isIn = i % 3 !== 0;
    const amt = 10_000 + ((i * 7919) % 90_000);
    balance += isIn ? amt : -amt;
    if (isIn) credit += amt;
    else debit += amt;
    const day = String(1 + (i % 28)).padStart(2, "0");
    lines.push(
      line([40, `${day}/11/2026`], [110, isIn ? `NEFT CR CUSTOMER ${i}` : `UPI/${i}/SUPPLIER PAYMENT`], [isIn ? 420 : 330, rupees(amt)], [500, rupees(balance)])
    );
    if (i % 25 === 0) lines.push(line([110, `REF NO ${100000 + i}`]));
  }
  return { lines, closingPaise: balance, debit, credit };
}

/** Writes a real one-page PDF with the given lines so the whole upload path can be exercised. */
function buildPdf(rows: Array<Array<[number, string]>>): Buffer {
  const esc = (t: string) => t.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  let y = 780;
  let content = "";
  for (const cells of rows) {
    for (const [x, text] of cells) content += `BT /F1 9 Tf ${x} ${y} Td (${esc(text)}) Tj ET\n`;
    y -= 14;
  }
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 820] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) pdf += `${String(o).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

function addReadBill(db: TestDb, bill: Record<string, unknown>, status: "ready_to_review" | "failed_retry" | "needs_manual_entry" = "ready_to_review") {
  const now = new Date().toISOString();
  const attId = newId("att");
  const batchId = newId("ubt");
  db.insert(attachments).values({
    id: attId, businessId: BIZ, originalName: `${batchId}.jpg`, mimeType: "image/jpeg", sizeBytes: 10, sha256Hash: newId("sha"),
    storagePath: `${batchId}.jpg`, category: "bill", isDemo: 0, uploadedBy: "Owner", createdAt: now,
  }).run();
  db.insert(uploadBatches).values({
    id: batchId, businessId: BIZ, attachmentId: attId, detectedType: "bill", confirmedType: "bill", status,
    totalRows: 1, matchedRows: 0, postedRows: 0, isDemo: 0, uploadedBy: "Owner", createdAt: now, updatedAt: now,
  }).run();
  db.insert(extractedDocuments).values({
    id: newId("exd"), businessId: BIZ, batchId, attachmentId: attId, documentKind: "purchase_bill",
    aiRawJson: status === "ready_to_review" ? JSON.stringify(bill) : null, hasTotalMismatch: 0,
    reviewStatus: status === "needs_manual_entry" ? "needs_manual_entry" : "pending", createdAt: now, updatedAt: now,
  }).run();
  return batchId;
}

describe("Stage 3 reading bills and statements", () => {
  it("a 200-line PDF statement is read without AI and its running balance proves nothing was missed", () => {
    const { lines, closingPaise, debit, credit } = buildStatement(200, 5_00_000_00);
    const res = parsePdfStatementLines(lines);
    expect(res.rows).toHaveLength(200);
    expect(res.unreadable).toEqual([]);
    expect(res.openingBalancePaise).toBe(5_00_000_00);
    expect(res.closingBalancePaise).toBe(closingPaise);
    expect(res.totalDebitPaise).toBe(debit);
    expect(res.totalCreditPaise).toBe(credit);
    expect(res.balanceCheckPassed).toBe(true);
    expect(res.rows[0]).toMatchObject({ txnDate: "2026-11-01", debitPaise: 10_000, creditPaise: 0 });
    expect(res.rows[1]).toMatchObject({ txnDate: "2026-11-02", debitPaise: 0, creditPaise: 17_919, narration: "NEFT CR CUSTOMER 1" });
    // A description that runs on to a second printed line is joined to its row
    expect(res.rows[0]!.narration).toBe("UPI/0/SUPPLIER PAYMENT REF NO 100000");

    // A statement printed newest-first is put back in date order
    const reversed = parsePdfStatementLines([lines[1]!, ...lines.slice(3).filter((l) => l.cells.length > 1).reverse()]);
    expect(reversed.wasReversedOrder).toBe(true);
    expect(reversed.balanceCheckPassed).toBe(true);
    expect(reversed.closingBalancePaise).toBe(closingPaise);

    // A line with a missing figure is reported, never dropped quietly, and the check fails
    const broken = [...lines];
    broken[10] = line([40, "08/11/2026"], [110, "DAMAGED LINE"], [500, "1,234.00"]);
    const bad = parsePdfStatementLines(broken);
    expect(bad.balanceCheckPassed).toBe(false);
    expect(bad.unreadable.some((u) => u.rawText.includes("DAMAGED LINE"))).toBe(true);
  });

  it("an uploaded PDF statement is turned into bank rows with the same balance check, with no AI call", async () => {
    const { db, cleanup } = setupTempDb();
    try {
      const { bank } = makeBankBatch(db, "PDF Bank");
      makeParty(db, "Sharma Traders", "customer");
      const pdf = buildPdf([
        [[40, "Date"], [110, "Narration"], [330, "Withdrawal"], [420, "Deposit"], [510, "Balance"]],
        [[40, "Opening Balance"], [500, "10,000.00"]],
        [[40, "01/11/2026"], [110, "NEFT SHARMA TRADERS"], [420, "4,500.00"], [500, "14,500.00"]],
        [[40, "02/11/2026"], [110, "BANK CHARGES"], [330, "59.00"], [500, "14,441.00"]],
        [[40, "03/11/2026"], [110, "ATM CASH WITHDRAWAL"], [330, "2,000.00"], [500, "12,441.00"]],
        [[40, "Closing Balance"], [500, "12,441.00"]],
      ]);
      const read = await extractPdfLines(pdf);
      expect(read).not.toBeNull();
      expect(parsePdfStatementLines(read!).balanceCheckPassed).toBe(true);

      const res = await processBankPdfUpload(db, {
        businessId: BIZ, bankAccountId: bank.id, fileName: "nov.pdf", buffer: pdf,
        fetchImpl: (async () => {
          throw new Error("AI must not be called for a typed statement");
        }) as unknown as typeof fetch,
      });
      expect(res.status).toBe("ready_to_review");
      const batch = db.select().from(uploadBatches).where(eq(uploadBatches.id, res.batchId)).get()!;
      expect(batch).toMatchObject({
        totalRows: 3, openingBalancePaise: 10_000_00, closingBalancePaise: 12_441_00, computedClosingPaise: 12_441_00, balanceCheckPassed: 1,
      });
      const rows = db.select().from(bankRows).where(eq(bankRows.batchId, res.batchId)).all();
      expect(rows.map((r) => [r.txnDate, r.debitPaise, r.creditPaise])).toEqual([
        ["2026-11-01", 0, 4_500_00], ["2026-11-02", 59_00, 0], ["2026-11-03", 2_000_00, 0],
      ]);
      // Bank charges and cash withdrawals are suggested by rule, without AI
      const charges = getAccountByCode(db, BIZ, "BANK_CHARGES");
      expect(rows[1]!.suggestedAccountId).toBe(charges.id);
      expect(rows[2]!.suggestedVoucherType).toBe("contra");
      // Nothing is posted until the user confirms
      expect(rows.every((r) => r.reviewStatus === "pending" && r.postedVoucherId === null)).toBe(true);
    } finally {
      cleanup();
    }
  }, 60_000);

  it("the second bill from a supplier needs fewer corrections than the first, and the queue counts what is ready", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const supplier = makeParty(db, "Bharat Hardware Supply", "supplier", { gstin: "07AABCB1234C1Z5" });
      const cement = makeGoods(db, "Cement 50kg bag", 1800, 0);
      const rod = makeGoods(db, "TMT Bar 12mm", 1800, 0);
      const freight = getAccountByCode(db, BIZ, "OFFICE_EXP");

      // How the supplier prints things is nothing like the names in the books
      const printed = (billNumber: string) => ({
        documentKind: "purchase_bill", partyName: "B.H. SUPPLY CO", billNumber, billDate: "2026-12-10",
        lines: [
          { name: "OPC 53 GRADE", qty: 10, rate: 380, gstRatePercent: 18 },
          { name: "FE500 12 MM", qty: 5, rate: 620, gstRatePercent: 18 },
          { name: "CARTAGE", qty: 1, rate: 500, gstRatePercent: 18 },
        ],
      });
      const first = addReadBill(db, printed("BH/101"));
      const before = getBillBatchDetail(db, BIZ, first).doc;
      const corrections = (d: typeof before) =>
        (d.matchedPartyId ? 0 : 1) + d.lineMatches.filter((m) => !m.itemId && !m.accountId).length;
      expect(corrections(before)).toBe(4);
      expect(getBillQueue(db, BIZ).counts).toEqual({ ready: 0, attention: 1, failed: 0, reading: 0 });

      // The user picks the supplier, two items and a ledger, and posts
      confirmAndPostExtractedBill(db, BIZ, first, {
        voucherType: "purchase", partyId: supplier.id, voucherDate: "2026-12-10", partyBillNo: "BH/101",
        lines: [
          { itemId: cement.id, qtyMilli: 10_000, rateTenK: 3_800_000, gstRateBps: 1800, sourceLineIndex: 0 },
          { itemId: rod.id, qtyMilli: 5_000, rateTenK: 6_200_000, gstRateBps: 1800, sourceLineIndex: 1 },
          { accountId: freight.id, description: "Cartage", qtyMilli: 1000, rateTenK: 5_000_000, gstRateBps: 1800, sourceLineIndex: 2 },
        ],
      });

      // The next bill from the same supplier arrives already filled in
      const second = addReadBill(db, printed("BH/102"));
      const after = getBillBatchDetail(db, BIZ, second).doc;
      expect(after.matchedPartyId).toBe(supplier.id);
      expect(after.lineMatches.map((m) => m.itemId ?? m.accountId)).toEqual([cement.id, rod.id, freight.id]);
      expect(after.learnedLineCount).toBe(3);
      expect(corrections(after)).toBe(0);
      expect(after.refs.items.map((i) => i.name).sort()).toEqual(["Cement 50kg bag", "TMT Bar 12mm"]);

      // Another supplier's identical wording is not affected
      makeParty(db, "Other Supplier", "supplier");
      const other = addReadBill(db, { ...printed("OS/1"), partyName: "Other Supplier" });
      expect(getBillBatchDetail(db, BIZ, other).doc.learnedLineCount).toBe(0);

      addReadBill(db, {}, "failed_retry");
      addReadBill(db, {}, "needs_manual_entry");
      expect(getBillQueue(db, BIZ).counts).toEqual({ ready: 1, attention: 2, failed: 1, reading: 0 });

      // A 20-line bill from the same supplier is ready to post as read once its lines are known
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("one bank line is shared between two bills and bank charges, and undo takes all of it back", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Split Customer", "customer");
      const item = makeGoods(db, "Split Item");
      const sale = (qty: number) =>
        createItemVoucher(db, {
          businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-01", partyId: cust.id,
          lines: [{ itemId: item.id, qtyMilli: qty, rateTenK: 1_000_000, gstRateBps: 1800 }],
        }).voucher;
      const inv1 = sale(10_000); // ₹1,180
      const inv2 = sale(5_000); // ₹590
      const billOf = (voucherId: string) =>
        (sqlite.prepare("SELECT id FROM bill_references WHERE voucher_id = ?").get(voucherId) as { id: string }).id;
      const pending = (voucherId: string) =>
        (sqlite.prepare("SELECT original_amount_paise - settled_amount_paise AS p FROM bill_references WHERE voucher_id = ?").get(voucherId) as { p: number }).p;

      const { batchId, addRow, bank } = makeBankBatch(db, "Split Bank");
      // The customer paid ₹1,900 in one transfer: both bills in full and ₹130 on account
      const rowId = addRow({ txnDate: "2026-12-05", narration: "NEFT SPLIT CUSTOMER", creditPaise: 190_000, confirmed: false });
      const interest = getAccountByCode(db, BIZ, "INTEREST_RECEIVED");

      expect(() =>
        updateBankRow(db, BIZ, batchId, rowId, { splits: [{ partyId: cust.id, amountPaise: 100_000 }, { accountId: interest.id, amountPaise: 50_000 }] })
      ).toThrow(/add up to ₹1,500.00 but the bank line is ₹1,900.00/);
      expect(() =>
        updateBankRow(db, BIZ, batchId, rowId, { splits: [{ accountId: cust.accountId, amountPaise: 100_000 }, { accountId: interest.id, amountPaise: 90_000 }] })
      ).toThrow(/choose the party instead/);

      const saved = updateBankRow(db, BIZ, batchId, rowId, {
        splits: [
          { partyId: cust.id, billReferenceId: billOf(inv1.id), amountPaise: 118_000 },
          { partyId: cust.id, billReferenceId: billOf(inv2.id), amountPaise: 59_000 },
          { partyId: cust.id, amountPaise: 8_000 },
          { accountId: interest.id, amountPaise: 5_000 },
        ],
      });
      expect(saved.reviewStatus).toBe("confirmed");
      // Nothing is posted by saving the split
      expect(pending(inv1.id)).toBe(118_000);

      const posted = postConfirmedBankRows(db, BIZ, batchId);
      expect(posted).toMatchObject({ postedCount: 1, skippedCount: 0 });
      expect(pending(inv1.id)).toBe(0);
      expect(pending(inv2.id)).toBe(0);
      const row = db.select().from(bankRows).where(eq(bankRows.id, rowId)).get()!;
      const ids = parseBankRowMeta(row.rawJson).postedVoucherIds!;
      expect(ids).toHaveLength(2);
      const made = ids.map((id) => db.select().from(vouchers).where(eq(vouchers.id, id)).get()!);
      expect(made.map((v) => [v.voucherType, v.grandTotalPaise, v.status])).toEqual([
        ["receipt", 185_000, "posted"], ["receipt", 5_000, "posted"],
      ]);
      // The bank ledger moved by exactly the bank line
      const bankNet = sqlite.prepare("SELECT COALESCE(SUM(debit_paise - credit_paise), 0) AS n FROM journal_lines WHERE account_id = ?").get(bank.accountId) as { n: number };
      expect(bankNet.n).toBe(190_000);
      assertAllInvariants(db, sqlite);

      undoBankBatchImport(db, BIZ, batchId);
      expect(pending(inv1.id)).toBe(118_000);
      expect(pending(inv2.id)).toBe(59_000);
      expect(ids.map((id) => db.select().from(vouchers).where(eq(vouchers.id, id)).get()!.status)).toEqual(["cancelled", "cancelled"]);
      const undone = db.select().from(bankRows).where(eq(bankRows.id, rowId)).get()!;
      expect(undone.reviewStatus).toBe("pending");
      expect(parseBankRowMeta(undone.rawJson).postedVoucherIds).toBeUndefined();
      assertAllInvariants(db, sqlite);

      // A payment line shared between two expense ledgers
      const payRow = addRow({ txnDate: "2026-12-06", narration: "OFFICE PAYMENT", debitPaise: 70_000, confirmed: false });
      updateBankRow(db, BIZ, batchId, payRow, {
        splits: [
          { accountId: getAccountByCode(db, BIZ, "BANK_CHARGES").id, amountPaise: 20_000 },
          { accountId: getAccountByCode(db, BIZ, "OFFICE_EXP").id, amountPaise: 50_000 },
        ],
      });
      // The earlier customer line was put back to pending by the undo and is left alone here
      expect(postConfirmedBankRows(db, BIZ, batchId).postedCount).toBe(1);
      assertAllInvariants(db, sqlite);
      void createReceiptOrPayment;
    } finally {
      cleanup();
    }
  });

  it("GSTR-2B is compared with purchase bills: matched, amounts differ, not in the books, not filed", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const a = makeParty(db, "Alpha Steels", "supplier", { gstin: "07AAACA1111A1Z1" });
      const b = makeParty(db, "Beta Paints", "supplier", { gstin: "07AAACB2222B1Z2" });
      const item = makeGoods(db, "2B Item", 1800, 0);
      const buy = (partyId: string, billNo: string | null, qty: number, date = "2026-11-10") =>
        createItemVoucher(db, {
          businessId: BIZ, voucherType: "purchase", voucherDate: date, partyId, partyBillNo: billNo,
          lines: [{ itemId: item.id, qtyMilli: qty, rateTenK: 1_000_000, gstRateBps: 1800 }],
        }).voucher;
      buy(a.id, "AS/0012", 10_000); // taxable ₹1,000, GST ₹180
      buy(a.id, "AS/0013", 20_000); // taxable ₹2,000, GST ₹360
      buy(b.id, "BP-77", 5_000); // not on the portal
      buy(b.id, null, 1_000); // no bill number

      const invoices = parseGstr2bJson(
        JSON.stringify({
          data: {
            docdata: {
              b2b: [
                {
                  ctin: "07AAACA1111A1Z1", trdnm: "ALPHA STEELS",
                  inv: [
                    { inum: "as-12", dt: "10-11-2026", val: 1180, items: [{ rt: 18, txval: 1000, cgst: 90, sgst: 90, igst: 0 }] },
                    { inum: "AS/0013", dt: "10-11-2026", val: 2596, items: [{ rt: 18, txval: 2200, cgst: 198, sgst: 198, igst: 0 }] },
                    { inum: "AS/0014", dt: "12-11-2026", val: 590, items: [{ rt: 18, txval: 500, cgst: 45, sgst: 45, igst: 0 }] },
                  ],
                },
              ],
            },
          },
        })
      );
      expect(invoices).toHaveLength(3);
      expect(invoices[0]).toMatchObject({ supplierGstin: "07AAACA1111A1Z1", invoiceDate: "2026-11-10", taxablePaise: 100_000, cgstPaise: 9_000 });
      // "as-12" and "AS/0012" are the same bill number once punctuation and leading zeros are ignored
      expect(billNumberKey("as-12")).toBe(billNumberKey("AS/0012"));

      const result = matchGstr2b(db, BIZ, { fromDate: "2026-11-01", toDate: "2026-11-30", invoices });
      expect(result.counts).toEqual({ matched: 1, mismatch: 1, only_in_2b: 1, only_in_books: 2 });
      const byNo = (n: string) => result.rows.find((r) => r.invoiceNumber === n)!;
      expect(byNo("as-12")).toMatchObject({ status: "matched", booksTaxablePaise: 100_000, booksTaxPaise: 18_000 });
      expect(byNo("AS/0013")).toMatchObject({ status: "mismatch", portalTaxablePaise: 220_000, booksTaxablePaise: 200_000 });
      expect(byNo("AS/0013").note).toMatch(/taxable value differs and the GST amount differs/);
      expect(byNo("AS/0014").status).toBe("only_in_2b");
      expect(byNo("BP-77").status).toBe("only_in_books");
      expect(result.rows.find((r) => r.status === "only_in_books" && !r.invoiceNumber)!.note).toMatch(/without the supplier's bill number/);

      // The portal's Excel layout (two heading rows) reads the same invoices
      const grid = [
        ["GSTR-2B", "", "", "", "", "", "", ""],
        ["GSTIN of supplier", "Trade/Legal name", "Invoice Details", "", "", "Taxable Value (₹)", "Tax Amount", "", ""],
        ["", "", "Invoice number", "Invoice type", "Invoice Date", "", "Integrated Tax(₹)", "Central Tax(₹)", "State/UT Tax(₹)"],
        ["07AAACA1111A1Z1", "ALPHA STEELS", "AS/0012", "Regular", "10/11/2026", "1,000.00", "0.00", "90.00", "90.00"],
        ["Total", "", "", "", "", "1,000.00", "", "", ""],
      ];
      expect(parseGstr2bGrid(grid)).toEqual([
        {
          supplierGstin: "07AAACA1111A1Z1", supplierName: "ALPHA STEELS", invoiceNumber: "AS/0012", invoiceDate: "2026-11-10",
          taxablePaise: 100_000, igstPaise: 0, cgstPaise: 9_000, sgstPaise: 9_000, cessPaise: 0,
        },
      ]);
      expect(() => parseGstr2bJson("not json")).toThrow(/not a GSTR-2B file/);
      // Comparing posts nothing
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("Gate: 500 random operations with split bank lines, bank imports, edits, cancels and undo keep all 5 invariants, per party", () => {
    const run = runMixedOperations({
      seed: 30303,
      extraShare: 0.2,
      extraOp: (ctx, i, date) => {
        const { db, rnd, pick } = ctx;
        const charges = getAccountByCode(db, BIZ, "BANK_CHARGES");
        const interest = getAccountByCode(db, BIZ, "INTEREST_RECEIVED");
        if (rnd() < 0.08) {
          // Undo everything this statement has posted so far, then carry on
          undoBankBatchImport(db, BIZ, ctx.bankBatch.batchId);
          db.update(bankRows).set({ reviewStatus: "skipped" }).where(eq(bankRows.batchId, ctx.bankBatch.batchId)).run();
          db.update(uploadBatches).set({ status: "ready_to_review" }).where(eq(uploadBatches.id, ctx.bankBatch.batchId)).run();
          return true;
        }
        const isIn = rnd() < 0.6;
        const party = isIn ? pick(ctx.customers) : pick(ctx.suppliers);
        const second = isIn ? pick(ctx.customers) : pick(ctx.suppliers);
        const open = (ctx.sqlite
          .prepare(
            `SELECT id, original_amount_paise - settled_amount_paise AS pending FROM bill_references
             WHERE party_id = ? AND direction = ? AND status IN ('open','partial') AND voucher_id IS NOT NULL LIMIT 2`
          )
          .all(party.id, isIn ? "receivable" : "payable") as Array<{ id: string; pending: number }>).filter((b) => b.pending > 0);
        const parts = [
          ...open.map((b) => ({ partyId: party.id, billReferenceId: b.id, amountPaise: Math.max(100, Math.floor(b.pending / 2)) })),
          { partyId: second.id, amountPaise: (10 + Math.floor(rnd() * 90)) * 100 },
          { accountId: isIn ? interest.id : charges.id, amountPaise: (1 + Math.floor(rnd() * 20)) * 100 },
        ];
        const total = parts.reduce((s, p) => s + p.amountPaise, 0);
        const rowId = ctx.bankBatch.addRow({
          txnDate: date, narration: `SPLIT ROW ${i}`, debitPaise: isIn ? 0 : total, creditPaise: isIn ? total : 0, confirmed: false,
        });
        updateBankRow(db, BIZ, ctx.bankBatch.batchId, rowId, { splits: parts });
        const res = postConfirmedBankRows(db, BIZ, ctx.bankBatch.batchId);
        return res.postedCount > 0;
      },
    });
    try {
      expect(run.stats.created).toBeGreaterThan(150);
      expect(run.stats.edited).toBeGreaterThan(10);
      expect(run.stats.cancelled).toBeGreaterThan(5);
      expect(run.stats.bankRows).toBeGreaterThan(20);
      expect(run.stats.extra).toBeGreaterThan(40);
      const splitVouchers = run.sqlite
        .prepare("SELECT COUNT(*) AS n FROM vouchers WHERE idempotency_key LIKE 'bankrow_%_p%' OR idempotency_key LIKE 'bankrow_%_l'")
        .get() as { n: number };
      expect(splitVouchers.n).toBeGreaterThan(60);
      assertAllInvariants(run.db, run.sqlite);
    } finally {
      run.cleanup();
    }
  }, 180_000);
});

describe("Review pass 1: an uploaded bill follows the Customise settings", () => {
  it("own fields are asked for and saved, the bill remembers its layout, and a required field left empty is refused", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const supplier = makeParty(db, "Custom Fields Supplier", "supplier");
      const tile = makeGoods(db, "Uploaded Tile", 1800, 0);
      createCustomField(db, BIZ, { level: "voucher_header", label: "Vehicle No.", fieldType: "text", isRequired: true, voucherTypes: ["purchase"] });
      createCustomField(db, BIZ, { level: "voucher_line", label: "Pieces", fieldType: "number", voucherTypes: ["purchase"] });
      createCustomField(db, BIZ, { level: "voucher_line", label: "Length", fieldType: "number", voucherTypes: ["purchase"] });
      saveVoucherBehaviour(db, BIZ, "purchase", { qtyFormula: "pieces * length" });
      const read = () => addReadBill(db, { documentKind: "purchase_bill", partyName: "CUSTOM FIELDS SUPPLIER", billNumber: `CF/${Math.random().toString(36).slice(2, 7)}`, billDate: "2026-12-10", lines: [{ name: "TILE", qty: 4, rate: 100, gstRatePercent: 18 }] });
      const post = (batchId: string, billNo: string, extra: Record<string, unknown>, lineExtra: Record<string, unknown> = {}) =>
        confirmAndPostExtractedBill(db, BIZ, batchId, {
          voucherType: "purchase", partyId: supplier.id, voucherDate: "2026-12-10", partyBillNo: billNo, ...extra,
          lines: [{ itemId: tile.id, qtyMilli: 4_000, rateTenK: 1_000_000, gstRateBps: 1800, sourceLineIndex: 0, ...lineExtra }],
        });

      // The required field is enforced exactly as on the entry form, and nothing is posted.
      const first = read();
      const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE voucher_type = 'purchase'").get() as { n: number }).n;
      expect(() => post(first, "CF/1", {})).toThrow('"Vehicle No." is required.');
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE voucher_type = 'purchase'").get() as { n: number }).n).toBe(before);

      // With the field filled in, the bill is saved with its own fields and the layout in force.
      const result = post(first, "CF/1", { customValues: { vehicle_no: "HR55AB1234" } });
      const detail = getVoucherDetail(db, BIZ, result.voucher.id);
      const meta = parseVoucherMeta(detail.voucher.metadataJson);
      expect(meta.customValues).toEqual({ vehicle_no: "HR55AB1234" });
      expect(meta.columns!.some((c) => c.key === "cf:pieces")).toBe(true);
      // The line had no pieces or length, so the quantity read from the bill is kept.
      expect(detail.lines[0]!.qtyMilli).toBe(4_000);

      // With pieces and length given on the line, the quantity is worked out: 6 x 2.5 = 15.
      const second = read();
      const calc = post(second, "CF/2", { customValues: { vehicle_no: "HR55AB9999" } }, { customValues: { pieces: 6, length: 2.5 } });
      expect(getVoucherDetail(db, BIZ, calc.voucher.id).lines[0]!.qtyMilli).toBe(15_000);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Review pass 2: a bank line is never left 'posted' without a live voucher", () => {
  it("cancelling the voucher of a bank line frees the line; one part of a split line cannot be cancelled alone; undo still works afterwards", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Bank Cancel Customer", "customer");
      const { batchId, addRow } = makeBankBatch(db);
      const single = addRow({ txnDate: "2026-12-05", narration: "NEFT ONE", creditPaise: 40_000, partyId: cust.id });
      const splitRow = addRow({ txnDate: "2026-12-06", narration: "NEFT SPLIT", creditPaise: 30_000, confirmed: false });
      updateBankRow(db, BIZ, batchId, splitRow, { splits: [{ partyId: cust.id, amountPaise: 20_000 }, { accountId: getAccountByCode(db, BIZ, "INTEREST_RECEIVED").id, amountPaise: 10_000 }] });
      expect(postConfirmedBankRows(db, BIZ, batchId).postedCount).toBe(2);
      const rowOf = (id: string) => sqlite.prepare("SELECT review_status AS s, posted_voucher_id AS v, raw_json AS m FROM bank_rows WHERE id = ?").get(id) as { s: string; v: string | null; m: string | null };

      // Cancelling the single line's voucher from the voucher screen puts the line back to be reviewed.
      const singleVoucher = rowOf(single).v!;
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: singleVoucher, reason: "entered twice" });
      expect(rowOf(single)).toMatchObject({ s: "pending", v: null });

      // One part of a split line cannot be cancelled on its own: the line would be half posted.
      const parts = parseBankRowMeta(rowOf(splitRow).m).postedVoucherIds ?? [];
      expect(parts.length).toBe(2);
      expect(() => cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: parts[0]!, reason: "one part" })).toThrow(/part of a split bank line/);
      expect(rowOf(splitRow).s).toBe("posted");
      expect((sqlite.prepare("SELECT status FROM vouchers WHERE id = ?").get(parts[0]!) as { status: string }).status).toBe("posted");

      // Every posted line has live vouchers, and undo works.
      const posted = sqlite.prepare("SELECT COUNT(*) AS n FROM bank_rows WHERE batch_id = ? AND review_status = 'posted'").get(batchId) as { n: number };
      expect(posted.n).toBe(1);
      expect(undoBankBatchImport(db, BIZ, batchId).cancelledCount).toBe(1);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM bank_rows WHERE batch_id = ? AND review_status = 'posted'").get(batchId) as { n: number }).n).toBe(0);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("undo skips a voucher that was already cancelled before this rule existed", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Old Data Customer", "customer");
      const { batchId, addRow } = makeBankBatch(db);
      const row = addRow({ txnDate: "2026-12-05", narration: "NEFT OLD", creditPaise: 40_000, partyId: cust.id });
      postConfirmedBankRows(db, BIZ, batchId);
      const v = (sqlite.prepare("SELECT posted_voucher_id AS v FROM bank_rows WHERE id = ?").get(row) as { v: string }).v;
      // As older data could be: the voucher cancelled but the line still marked posted.
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: v, reason: "old", fromBankUndo: true });
      expect(() => undoBankBatchImport(db, BIZ, batchId)).not.toThrow();
      expect((sqlite.prepare("SELECT review_status AS s FROM bank_rows WHERE id = ?").get(row) as { s: string }).s).toBe("pending");
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

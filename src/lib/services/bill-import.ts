import { resolveVoucherCustomisation } from "./customisation.ts";
import crypto from "node:crypto";
import { extractPdfLines, parsePdfStatementLines } from "../bank/pdf-statement.ts";
import { learnFromPostedBill, lookupLearnedLines, lookupLearnedSupplier } from "./bill-learning.ts";
import fs from "node:fs";
import path from "node:path";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/db/index.ts";
import { attachments, businesses } from "@/db/schema/core.ts";
import { accounts, parties, vouchers } from "@/db/schema/accounting.ts";
import { items } from "@/db/schema/inventory.ts";
import {
  bankAccounts,
  bankRows,
  bankRules,
  extractedDocuments,
  uploadBatches,
} from "@/db/schema/imports.ts";
import {
  getAccountByCode,
  newId,
  writeAuditLog,
} from "../accounting/engine.ts";
import { NotFoundError, ValidationError } from "../accounting/errors.ts";
import {
  parsePercentToBps,
  parseQtyToMilli,
  parseRateToTenK,
  parseRupeesToPaise,
} from "../accounting/money.ts";
import { createItemVoucher } from "./vouchers.ts";
import {
  computeRowFingerprint,
  parseBankAmountPaise,
  parseBankDate,
} from "../bank/parser.ts";
import { matchBankRow } from "../bank/matcher.ts";
import { resolveAttachmentPath, resolveUploadsDir } from "./bank-import.ts";
import {
  classifyUnmatchedBankRowsWithGemini,
  extractBankPdfWithGemini,
  extractBillWithGemini,
  GeminiUnavailableError,
  GeminiValidationError,
  getGeminiConfig,
} from "../ai/gemini.ts";
import { extractPdfText } from "../ai/pdf-text.ts";
import { matchExtractedItem, matchExtractedParty } from "../ai/fuzzy.ts";
import {
  extractedBillSchema,
  verifyAndRecomputeBill,
  type ExtractedBill,
} from "../ai/schemas.ts";
import {
  enqueueJob,
  getAiUsageSummary,
  logAiUsage,
  processPendingJobs,
} from "../jobs/worker.ts";

/**
 * Registers uploaded bill files (JPG/PNG/PDF) immediately into `./data/uploads/`,
 * checks file SHA-256 duplicate, creates `upload_batches` + `extracted_documents`
 * with status `uploaded`, and enqueues background extraction jobs.
 */
export function enqueueBillUploads(
  db: AppDb,
  input: {
    businessId: string;
    files: ReadonlyArray<{ fileName: string; mimeType: string; buffer: Buffer }>;
    actorName?: string;
  }
) {
  const uploadsDir = resolveUploadsDir();
  const createdBatches: Array<{ batchId: string; fileName: string; duplicateFile: boolean }> = [];

  for (const file of input.files) {
    const sha256Hash = crypto.createHash("sha256").update(file.buffer).digest("hex");
    const existingAtt = db
      .select()
      .from(attachments)
      .where(and(eq(attachments.businessId, input.businessId), eq(attachments.sha256Hash, sha256Hash)))
      .get();

    const safeName = file.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const storedFileName = `${Date.now()}_${sha256Hash.slice(0, 8)}_${safeName}`;
    const storagePath = path.join(uploadsDir, storedFileName);
    fs.writeFileSync(storagePath, file.buffer);

    const now = new Date().toISOString();
    const attachmentId = newId("att");
    const batchId = newId("ubt");
    const docId = newId("edc");

    db.insert(attachments)
      .values({
        id: attachmentId,
        businessId: input.businessId,
        originalName: file.fileName,
        mimeType: file.mimeType || "application/octet-stream",
        sizeBytes: file.buffer.length,
        sha256Hash,
        storagePath: storedFileName,
        category: "bill",
        isDemo: 0,
        uploadedBy: input.actorName ?? "Owner",
        createdAt: now,
      })
      .run();

    db.insert(uploadBatches)
      .values({
        id: batchId,
        businessId: input.businessId,
        attachmentId,
        detectedType: "bill",
        confirmedType: "bill",
        status: "uploaded",
        totalRows: 1,
        matchedRows: 0,
        postedRows: 0,
        errorMessage: existingAtt ? "Duplicate file hash detected (already uploaded earlier)." : null,
        isDemo: 0,
        uploadedBy: input.actorName ?? "Owner",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    db.insert(extractedDocuments)
      .values({
        id: docId,
        businessId: input.businessId,
        batchId,
        attachmentId,
        documentKind: "purchase_bill",
        hasTotalMismatch: 0,
        reviewStatus: "pending",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    enqueueJob(db, {
      businessId: input.businessId,
      type: "extract_bill",
      payload: { batchId, docId, attachmentId },
    });

    createdBatches.push({
      batchId,
      fileName: file.fileName,
      duplicateFile: Boolean(existingAtt),
    });
  }

  return createdBatches;
}

/**
 * Core processor for a single bill extraction job (callable directly in tests with mocked fetchImpl).
 */
export async function processBillExtraction(
  db: AppDb,
  params: {
    businessId: string;
    batchId: string;
    docId: string;
    password?: string; // in-memory ONLY, never stored
    fetchImpl?: typeof fetch;
  }
) {
  const batch = db
    .select()
    .from(uploadBatches)
    .where(and(eq(uploadBatches.id, params.batchId), eq(uploadBatches.businessId, params.businessId)))
    .get();
  if (!batch) throw new NotFoundError("Upload batch not found");

  const att = db.select().from(attachments).where(eq(attachments.id, batch.attachmentId)).get();
  const attPath = att ? resolveAttachmentPath(att.storagePath) : "";
  if (!att || !fs.existsSync(attPath)) {
    throw new NotFoundError("Uploaded bill file not found on disk");
  }

  const biz = db.select().from(businesses).where(eq(businesses.id, params.businessId)).get()!;
  const usage = getAiUsageSummary(db, params.businessId);
  if (usage.limitReached) {
    db.update(uploadBatches)
      .set({
        status: "failed_retry",
        errorMessage: `Daily AI document limit reached (${usage.docsUsedToday}/${usage.dailyLimit}).`,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(uploadBatches.id, batch.id))
      .run();
    return;
  }

  db.update(uploadBatches)
    .set({ status: "reading", updatedAt: new Date().toISOString() })
    .where(eq(uploadBatches.id, batch.id))
    .run();

  const buffer = fs.readFileSync(attPath);
  let extractedText: string | null = null;

  if (att.mimeType === "application/pdf" || att.originalName.toLowerCase().endsWith(".pdf")) {
    const pdfRes = await extractPdfText(buffer, params.password);
    if (pdfRes.needsPassword) {
      db.update(uploadBatches)
        .set({
          status: "failed_retry",
          errorMessage: pdfRes.invalidPassword
            ? "PASSWORD_INVALID: Incorrect PDF password. Please retry."
            : "PASSWORD_REQUIRED: This PDF is password-protected. Enter password to unlock.",
          updatedAt: new Date().toISOString(),
        })
        .where(eq(uploadBatches.id, batch.id))
        .run();
      return;
    }
    if (!pdfRes.isScanned && pdfRes.text.length >= 40) {
      extractedText = pdfRes.text;
    }
  }

  const { apiKey, model } = getGeminiConfig(db, params.businessId);
  try {
    const { data, meta } = await extractBillWithGemini({
      mimeType: att.mimeType || "image/jpeg",
      buffer,
      extractedText,
      fetchImpl: params.fetchImpl,
      apiKeyOverride: apiKey,
      modelOverride: model,
    });

    logAiUsage(db, {
      businessId: params.businessId,
      model: meta.model,
      batchId: batch.id,
      inputTokens: meta.inputTokens,
      outputTokens: meta.outputTokens,
      status: meta.retried ? "retry" : "success",
    });

    // Code ALWAYS recomputes every total and checks discrepancy
    const check = verifyAndRecomputeBill(data, biz.stateCode);

    // Fuzzy match party
    const allParties = db
      .select({ id: parties.id, name: parties.name, gstin: parties.gstin })
      .from(parties)
      .where(and(eq(parties.businessId, params.businessId), eq(parties.isActive, 1)))
      .all();
    const partyMatch = matchExtractedParty(
      { name: data.partyName, gstin: data.partyGstin },
      allParties
    );
    // A supplier the user picked by hand on an earlier bill is recognised from then on.
    if (!partyMatch.partyId) {
      const learnedPartyId = lookupLearnedSupplier(db, params.businessId, data.partyName, data.partyGstin);
      if (learnedPartyId) partyMatch.partyId = learnedPartyId;
    }

    // Duplicate check by (party + bill number)
    let duplicateOfVoucherId: string | null = null;
    if (partyMatch.partyId && data.billNumber) {
      const dupV = db
        .select({ id: vouchers.id })
        .from(vouchers)
        .where(
          and(
            eq(vouchers.businessId, params.businessId),
            eq(vouchers.partyId, partyMatch.partyId),
            eq(vouchers.partyBillNo, data.billNumber.trim())
          )
        )
        .get();
      if (dupV) duplicateOfVoucherId = dupV.id;
    }

    const now = new Date().toISOString();
    db.update(extractedDocuments)
      .set({
        documentKind: data.documentKind,
        aiModel: meta.model,
        aiRawJson: JSON.stringify(data),
        aiTotalPaise: check.aiTotalPaise,
        computedTotalPaise: check.computedTotalPaise,
        hasTotalMismatch: check.hasTotalMismatch ? 1 : 0,
        duplicateOfVoucherId,
        matchedPartyId: partyMatch.partyId,
        confidenceJson: JSON.stringify(data.confidence),
        reviewStatus: "pending",
        updatedAt: now,
      })
      .where(eq(extractedDocuments.id, params.docId))
      .run();

    db.update(uploadBatches)
      .set({
        status: "ready_to_review",
        matchedRows: partyMatch.partyId ? 1 : 0,
        errorMessage: null,
        updatedAt: now,
      })
      .where(eq(uploadBatches.id, batch.id))
      .run();
  } catch (err) {
    const now = new Date().toISOString();
    if (err instanceof GeminiValidationError) {
      logAiUsage(db, {
        businessId: params.businessId,
        model,
        batchId: batch.id,
        inputTokens: 0,
        outputTokens: 0,
        status: "failed",
        errorMessage: err.message,
      });
      db.update(extractedDocuments)
        .set({ reviewStatus: "needs_manual_entry", updatedAt: now })
        .where(eq(extractedDocuments.id, params.docId))
        .run();
      db.update(uploadBatches)
        .set({
          status: "needs_manual_entry",
          errorMessage: err.message,
          updatedAt: now,
        })
        .where(eq(uploadBatches.id, batch.id))
        .run();
      return;
    }

    const msg =
      err instanceof GeminiUnavailableError
        ? err.message
        : err instanceof Error
          ? err.message
          : "AI extraction failed";
    logAiUsage(db, {
      businessId: params.businessId,
      model,
      batchId: batch.id,
      inputTokens: 0,
      outputTokens: 0,
      status: "failed",
      errorMessage: msg,
    });
    db.update(uploadBatches)
      .set({
        status: "failed_retry",
        errorMessage: msg,
        updatedAt: now,
      })
      .where(eq(uploadBatches.id, batch.id))
      .run();
  }
}

/**
 * Extracts a bank statement PDF (text or scanned, with optional one-time password)
 * via Gemini and inserts parsed rows into `bank_rows` using the standard priority matcher!
 */
export async function processBankPdfUpload(
  db: AppDb,
  params: {
    businessId: string;
    bankAccountId: string;
    fileName: string;
    buffer: Buffer;
    password?: string; // NEVER stored
    existingBatchId?: string;
    fetchImpl?: typeof fetch;
  }
) {
  let batchId = params.existingBatchId;
  if (!batchId) {
    const sha256Hash = crypto.createHash("sha256").update(params.buffer).digest("hex");
    const safeName = params.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const storedFileName = `${Date.now()}_${sha256Hash.slice(0, 8)}_${safeName}`;
    const storagePath = path.join(resolveUploadsDir(), storedFileName);
    fs.writeFileSync(storagePath, params.buffer);
    const now = new Date().toISOString();
    const attId = newId("att");
    batchId = newId("ubt");

    db.insert(attachments)
      .values({
        id: attId,
        businessId: params.businessId,
        originalName: params.fileName,
        mimeType: "application/pdf",
        sizeBytes: params.buffer.length,
        sha256Hash,
        storagePath: storedFileName,
        category: "bank_statement",
        isDemo: 0,
        uploadedBy: "Owner",
        createdAt: now,
      })
      .run();

    db.insert(uploadBatches)
      .values({
        id: batchId,
        businessId: params.businessId,
        attachmentId: attId,
        detectedType: "bank_statement",
        confirmedType: "bank_statement",
        bankAccountId: params.bankAccountId,
        status: "reading",
        totalRows: 0,
        matchedRows: 0,
        postedRows: 0,
        isDemo: 0,
        uploadedBy: "Owner",
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  const pdfRes = await extractPdfText(params.buffer, params.password);
  if (pdfRes.needsPassword) {
    db.update(uploadBatches)
      .set({
        status: "failed_retry",
        errorMessage: pdfRes.invalidPassword
          ? "PASSWORD_INVALID: Incorrect PDF password."
          : "PASSWORD_REQUIRED: This PDF is password-protected.",
        updatedAt: new Date().toISOString(),
      })
      .where(eq(uploadBatches.id, batchId))
      .run();
    return { batchId, status: "failed_retry" as const };
  }

  // Stage 3: a typed (not scanned) statement is read here, without AI, whenever its running
  // balance proves that every line was read. Anything else goes to the AI reader as before.
  const localLines = pdfRes.isScanned ? null : await extractPdfLines(params.buffer, params.password);
  const local = localLines ? parsePdfStatementLines(localLines) : null;
  const useLocal = local !== null && local.balanceCheckPassed;

  if (!useLocal) {
    const usage = getAiUsageSummary(db, params.businessId);
    if (usage.limitReached) {
      db.update(uploadBatches)
        .set({
          status: "failed_retry",
          errorMessage: `Daily AI document limit reached (${usage.docsUsedToday}/${usage.dailyLimit}).`,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(uploadBatches.id, batchId))
        .run();
      return { batchId, status: "failed_retry" as const };
    }
  }

  try {
    let data: Awaited<ReturnType<typeof extractBankPdfWithGemini>>["data"];
    if (useLocal) {
      data = {
        rows: local.rows.map((r) => ({
          date: r.txnDate,
          narration: r.narration,
          referenceNo: null,
          debit: r.debitPaise / 100,
          credit: r.creditPaise / 100,
          balance: r.balancePaise / 100,
        })),
        openingBalance: local.openingBalancePaise !== null ? local.openingBalancePaise / 100 : null,
        closingBalance: local.closingBalancePaise !== null ? local.closingBalancePaise / 100 : null,
      } as typeof data;
    } else {
      const aiCfg = getGeminiConfig(db, params.businessId);
      const res = await extractBankPdfWithGemini({
        buffer: params.buffer,
        extractedText: pdfRes.isScanned ? null : pdfRes.text,
        fetchImpl: params.fetchImpl,
        apiKeyOverride: aiCfg.apiKey,
        modelOverride: aiCfg.model,
      });
      data = res.data;
      logAiUsage(db, {
        businessId: params.businessId,
        model: res.meta.model,
        batchId,
        inputTokens: res.meta.inputTokens,
        outputTokens: res.meta.outputTokens,
        status: res.meta.retried ? "retry" : "success",
      });
    }

    const suspenseAcc = getAccountByCode(db, params.businessId, "SUSPENSE");
    const findAccountId = (code: string): string | undefined =>
      db
        .select({ id: accounts.id })
        .from(accounts)
        .where(and(eq(accounts.businessId, params.businessId), eq(accounts.code, code)))
        .get()?.id;
    const activeRules = db
      .select()
      .from(bankRules)
      .where(and(eq(bankRules.businessId, params.businessId), eq(bankRules.isActive, 1)))
      .all()
      .map((r) => ({
        id: r.id,
        bankAccountId: r.bankAccountId,
        priority: r.priority,
        matchField: r.matchField as "narration" | "ref" | "both",
        matchType: r.matchType as "contains" | "starts_with" | "exact" | "regex",
        pattern: r.pattern,
        targetAccountId: r.targetAccountId,
        targetPartyId: r.targetPartyId,
        voucherType: r.voucherType as "receipt" | "payment" | "contra" | "journal",
        isActive: true,
      }));
    const partyList = db
      .select({ id: parties.id, name: parties.name, accountId: parties.accountId, type: parties.type })
      .from(parties)
      .where(and(eq(parties.businessId, params.businessId), eq(parties.isActive, 1)))
      .all()
      .map((p) => ({ ...p, type: p.type as "customer" | "supplier" | "both" }));

    const existingFps = new Set(
      db
        .select({ fp: bankRows.rowFingerprint })
        .from(bankRows)
        .where(
          and(
            eq(bankRows.businessId, params.businessId),
            eq(bankRows.bankAccountId, params.bankAccountId)
          )
        )
        .all()
        .map((r) => r.fp)
    );

    const now = new Date().toISOString();
    let totalDr = 0;
    let totalCr = 0;
    let matchedRows = 0;
    let rowIndex = 0;

    for (const r of data.rows) {
      const txnDate = parseBankDate(r.date) ?? r.date;
      const debitPaise = parseBankAmountPaise(String(r.debit ?? 0));
      const creditPaise = parseBankAmountPaise(String(r.credit ?? 0));
      const balancePaise =
        r.balance !== null && r.balance !== undefined ? parseBankAmountPaise(String(r.balance)) : null;
      const fp = computeRowFingerprint({ txnDate, debitPaise, creditPaise, narration: r.narration, balancePaise });
      const match = matchBankRow({
        bankAccountId: params.bankAccountId,
        narration: r.narration,
        referenceNo: r.referenceNo ?? null,
        debitPaise,
        creditPaise,
        rules: activeRules,
        parties: partyList,
        suspenseAccountId: suspenseAcc.id,
        // Bank charges, interest and cash withdrawals are suggested without AI, as for CSV and Excel.
        builtinAccounts: {
          bankChargesAccountId: findAccountId("BANK_CHARGES"),
          interestPaidAccountId: findAccountId("INTEREST_PAID"),
          interestReceivedAccountId: findAccountId("INTEREST_RECEIVED"),
          cashAccountId: findAccountId("CASH"),
        },
      });
      if (match.matchSource !== "suspense") matchedRows += 1;
      totalDr += debitPaise;
      totalCr += creditPaise;

      db.insert(bankRows)
        .values({
          id: newId("brw"),
          businessId: params.businessId,
          batchId,
          bankAccountId: params.bankAccountId,
          rowIndex: rowIndex++,
          txnDate,
          narration: r.narration,
          referenceNo: r.referenceNo ?? null,
          debitPaise,
          creditPaise,
          balancePaise,
          rowFingerprint: fp,
          isDuplicate: existingFps.has(fp) ? 1 : 0,
          matchSource: match.matchSource,
          matchedRuleId: match.matchedRuleId,
          suggestedAccountId: match.suggestedAccountId,
          suggestedPartyId: match.suggestedPartyId,
          suggestedVoucherType: match.suggestedVoucherType,
          confidenceBps: match.confidenceBps,
          reviewStatus: "pending",
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }

    const openingPaise =
      data.openingBalance !== null && data.openingBalance !== undefined
        ? parseBankAmountPaise(String(data.openingBalance))
        : null;
    const closingPaise =
      data.closingBalance !== null && data.closingBalance !== undefined
        ? parseBankAmountPaise(String(data.closingBalance))
        : null;
    const computedClosing = openingPaise !== null ? openingPaise + totalCr - totalDr : null;
    const checkPassed =
      computedClosing !== null && closingPaise !== null
        ? computedClosing === closingPaise ? 1 : 0
        : null;

    db.update(uploadBatches)
      .set({
        status: "ready_to_review",
        openingBalancePaise: openingPaise,
        closingBalancePaise: closingPaise,
        computedClosingPaise: computedClosing,
        balanceCheckPassed: checkPassed,
        totalRows: rowIndex,
        matchedRows,
        errorMessage: null,
        updatedAt: now,
      })
      .where(eq(uploadBatches.id, batchId))
      .run();

    return { batchId, status: "ready_to_review" as const };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to extract bank PDF";
    db.update(uploadBatches)
      .set({
        status: err instanceof GeminiValidationError ? "needs_manual_entry" : "failed_retry",
        errorMessage: msg,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(uploadBatches.id, batchId))
      .run();
    return {
      batchId,
      status: err instanceof GeminiValidationError ? ("needs_manual_entry" as const) : ("failed_retry" as const),
    };
  }
}

/**
 * Runs Gemini classification ONLY on unmatched `suspense` rows (Step 3 after rules & fuzzy party).
 */
export async function suggestUnmatchedBankRowsWithAi(
  db: AppDb,
  businessId: string,
  batchId: string,
  fetchImpl?: typeof fetch
) {
  const suspenseRows = db
    .select()
    .from(bankRows)
    .where(
      and(
        eq(bankRows.businessId, businessId),
        eq(bankRows.batchId, batchId),
        eq(bankRows.matchSource, "suspense"),
        eq(bankRows.reviewStatus, "pending")
      )
    )
    .all();

  if (suspenseRows.length === 0) return { updated: 0 };

  const allAccs = db
    .select({ id: accounts.id, name: accounts.name, code: accounts.code })
    .from(accounts)
    .where(and(eq(accounts.businessId, businessId), eq(accounts.isActive, 1)))
    .all();

  const aiCfg = getGeminiConfig(db, businessId);
  const { data, meta } = await classifyUnmatchedBankRowsWithGemini({
    rows: suspenseRows,
    accountNames: allAccs.map((a) => a.name),
    fetchImpl,
    apiKeyOverride: aiCfg.apiKey,
    modelOverride: aiCfg.model,
  });

  logAiUsage(db, {
    businessId,
    model: meta.model,
    batchId,
    inputTokens: meta.inputTokens,
    outputTokens: meta.outputTokens,
    status: meta.retried ? "retry" : "success",
  });

  let updated = 0;
  const now = new Date().toISOString();
  for (const sug of data.suggestions) {
    const row = suspenseRows.find((r) => r.id === sug.rowId);
    const acc = allAccs.find(
      (a) =>
        a.name.toLowerCase() === sug.accountCodeOrName.toLowerCase() ||
        a.code.toLowerCase() === sug.accountCodeOrName.toLowerCase()
    );
    if (!row || !acc) continue;
    db.update(bankRows)
      .set({
        suggestedAccountId: acc.id,
        suggestedVoucherType: sug.voucherType,
        matchSource: "ai",
        confidenceBps: Math.round(sug.confidence * 10000),
        updatedAt: now,
      })
      .where(eq(bankRows.id, row.id))
      .run();
    updated += 1;
  }

  return { updated };
}

export function getBillBatchDetail(db: AppDb, businessId: string, batchId: string) {
  const batch = db
    .select()
    .from(uploadBatches)
    .where(and(eq(uploadBatches.id, batchId), eq(uploadBatches.businessId, businessId)))
    .get();
  if (!batch) throw new NotFoundError("Upload batch not found");

  const att = db.select().from(attachments).where(eq(attachments.id, batch.attachmentId)).get()!;
  const doc = db
    .select()
    .from(extractedDocuments)
    .where(eq(extractedDocuments.batchId, batchId))
    .get();
  if (!doc) throw new NotFoundError("Extracted document record missing");

  const biz = db.select().from(businesses).where(eq(businesses.id, businessId)).get()!;
  const allItems = db
    .select({ id: items.id, name: items.name, hsnSac: items.hsnSac })
    .from(items)
    .where(and(eq(items.businessId, businessId), eq(items.isActive, 1)))
    .all();

  let parsedBill: ExtractedBill | null = null;
  if (doc.aiRawJson) {
    try {
      parsedBill = extractedBillSchema.parse(JSON.parse(doc.aiRawJson));
    } catch {
      parsedBill = null;
    }
  }

  const fuzzyMatches = parsedBill
    ? parsedBill.lines.map((l) => matchExtractedItem({ name: l.name, hsnSac: l.hsnSac }, allItems))
    : [];

  // Stage 3: what was corrected on this supplier's earlier bills is filled in first.
  const matchedPartyId =
    doc.matchedPartyId ??
    (parsedBill ? lookupLearnedSupplier(db, businessId, parsedBill.partyName, parsedBill.partyGstin) : null);
  const learned =
    parsedBill && matchedPartyId
      ? lookupLearnedLines(db, businessId, matchedPartyId, parsedBill.lines.map((l) => l.name))
      : [];
  const lineMatches = fuzzyMatches.map((m, i) => {
    const known = learned[i];
    if (known?.itemId) return { itemId: known.itemId, score: 1, accountId: null as string | null, learned: true };
    if (known?.accountId) return { itemId: null, score: 1, accountId: known.accountId as string | null, learned: true };
    return { ...m, accountId: null as string | null, learned: false };
  });

  // Names for anything pre-filled, so the screen can show them without another search.
  const refItemIds = [...new Set(lineMatches.map((m) => m.itemId).filter((x): x is string => Boolean(x)))];
  const refAccountIds = [...new Set(lineMatches.map((m) => m.accountId).filter((x): x is string => Boolean(x)))];
  const refs = {
    parties: matchedPartyId
      ? db
          .select({ id: parties.id, name: parties.name, stateCode: parties.stateCode })
          .from(parties)
          .where(eq(parties.id, matchedPartyId))
          .all()
      : [],
    items: refItemIds.length
      ? db
          .select({
            id: items.id,
            name: items.name,
            hsnSac: items.hsnSac,
            gstRateBps: items.gstRateBps,
            baseUnitId: items.baseUnitId,
            purchaseRateTenK: items.purchaseRateTenK,
            saleRateTenK: items.saleRateTenK,
          })
          .from(items)
          .where(and(eq(items.businessId, businessId), inArray(items.id, refItemIds)))
          .all()
      : [],
    accounts: refAccountIds.length
      ? db
          .select({ id: accounts.id, name: accounts.name })
          .from(accounts)
          .where(and(eq(accounts.businessId, businessId), inArray(accounts.id, refAccountIds)))
          .all()
          .map((a) => ({ ...a, groupName: "" }))
      : [],
  };

  return {
    batch: { ...batch, fileName: att.originalName, mimeType: att.mimeType },
    doc: {
      ...doc,
      matchedPartyId,
      hasTotalMismatch: doc.hasTotalMismatch === 1,
      parsedBill,
      lineMatches,
      learnedLineCount: lineMatches.filter((m) => m.learned).length,
      refs,
    },
    businessStateCode: biz.stateCode,
  };
}

export function confirmAndPostExtractedBill(
  db: AppDb,
  businessId: string,
  batchId: string,
  payload: {
    voucherType: "purchase" | "sales";
    partyId: string;
    voucherDate: string;
    partyBillNo?: string | null;
    placeOfSupplyStateCode?: string;
    isReverseCharge?: boolean;
    confirmUnusualDate?: boolean;
    lines: Array<{
      itemId?: string | null;
      accountId?: string | null;
      description?: string | null;
      hsnSac?: string | null;
      qtyMilli: number;
      rateTenK: number;
      discountPaise?: number;
      taxability?: "taxable" | "exempt" | "nil_rated" | "non_gst";
      gstRateBps: number;
      cessRateBps?: number;
      /** Which read line this posted line came from, so the correction can be remembered. */
      sourceLineIndex?: number | null;
      /** The business's own line fields (Settings > Customise), as on the entry form. */
      customValues?: Record<string, unknown> | null;
    }>;
    /** The business's own bill-top fields. */
    customValues?: Record<string, unknown> | null;
  }
) {
  const doc = db
    .select()
    .from(extractedDocuments)
    .where(and(eq(extractedDocuments.batchId, batchId), eq(extractedDocuments.businessId, businessId)))
    .get();
  if (!doc) throw new NotFoundError("Extracted document not found");
  if (doc.reviewStatus === "posted") {
    throw new ValidationError("This bill has already been posted.");
  }

  // N6: Refuse repeated supplier bill number for the same party (live posted vouchers only)
  const cleanBillNo = payload.partyBillNo?.trim();
  if (cleanBillNo) {
    const existing = db
      .select({ id: vouchers.id, voucherNumber: vouchers.voucherNumber, partyBillNo: vouchers.partyBillNo })
      .from(vouchers)
      .where(
        and(
          eq(vouchers.businessId, businessId),
          eq(vouchers.partyId, payload.partyId),
          eq(vouchers.voucherType, payload.voucherType),
          eq(vouchers.status, "posted")
        )
      )
      .all()
      .find((v) => (v.partyBillNo ?? "").trim().toLowerCase() === cleanBillNo.toLowerCase());
    if (existing) {
      throw new ValidationError(
        `A bill with number "${cleanBillNo}" already exists for this party (${existing.voucherNumber}). Duplicate supplier bill numbers are not allowed.`
      );
    }
  }

  // The same Customise settings as the entry form: required fields are checked, own fields are
  // saved, and the bill remembers the layout it was entered under.
  const customisation = resolveVoucherCustomisation(db, businessId, payload.voucherType, {
    customValues: payload.customValues ?? {},
    lineCustomValues: payload.lines.map((l) => l.customValues ?? {}),
    builtinHeader: { partyBillNo: payload.partyBillNo ?? null },
  });
  const result = createItemVoucher(db, {
    businessId,
    customisation,
    voucherType: payload.voucherType,
    voucherDate: payload.voucherDate,
    partyId: payload.partyId,
    partyBillNo: payload.partyBillNo ?? null,
    placeOfSupplyStateCode: payload.placeOfSupplyStateCode,
    isReverseCharge: payload.isReverseCharge,
    enforceDateGuard: true,
    confirmUnusualDate: payload.confirmUnusualDate,
    idempotencyKey: `billdoc_${doc.id}`,
    lines: payload.lines,
  });

  const now = new Date().toISOString();
  db.update(extractedDocuments)
    .set({
      reviewStatus: "posted",
      postedVoucherId: result.voucher.id,
      reviewedBy: "Owner",
      reviewedAt: now,
      updatedAt: now,
    })
    .where(eq(extractedDocuments.id, doc.id))
    .run();

  db.update(uploadBatches)
    .set({
      status: "posted",
      postedRows: 1,
      updatedAt: now,
    })
    .where(eq(uploadBatches.id, batchId))
    .run();

  writeAuditLog(db, {
    businessId,
    entityType: "extracted_document",
    entityId: doc.id,
    action: "import",
    newValue: { voucherId: result.voucher.id, voucherNumber: result.voucher.voucherNumber },
  });

  // Stage 3: remember the supplier, item and ledger choices for this supplier's next bill.
  try {
    const read = doc.aiRawJson ? extractedBillSchema.safeParse(JSON.parse(doc.aiRawJson)) : null;
    const readBill = read?.success ? read.data : null;
    learnFromPostedBill(db, businessId, {
      partyId: payload.partyId,
      printedPartyName: readBill?.partyName,
      printedGstin: readBill?.partyGstin,
      lines: payload.lines
        .filter((l) => typeof l.sourceLineIndex === "number" && readBill?.lines[l.sourceLineIndex!])
        .map((l) => ({
          printedName: readBill!.lines[l.sourceLineIndex!]!.name,
          itemId: l.itemId,
          accountId: l.accountId,
        })),
    });
  } catch {
    // Remembering is a convenience; it must never stop a bill that has been posted.
  }

  return result;
}

export async function runBillWorkerTick(db: AppDb) {
  return processPendingJobs(db, {
    extract_bill: async (jdb, job) => {
      await processBillExtraction(jdb, {
        businessId: job.businessId,
        batchId: String(job.payload.batchId),
        docId: String(job.payload.docId),
      });
    },
  });
}

export function listRecentBillBatches(db: AppDb, businessId: string) {
  return db
    .select({
      batch: uploadBatches,
      fileName: attachments.originalName,
    })
    .from(uploadBatches)
    .innerJoin(attachments, eq(uploadBatches.attachmentId, attachments.id))
    .where(and(eq(uploadBatches.businessId, businessId), eq(uploadBatches.confirmedType, "bill")))
    .orderBy(desc(uploadBatches.createdAt))
    .all()
    .map((r) => ({ ...r.batch, fileName: r.fileName }));
}

export type BillQueueState = "ready" | "attention" | "failed" | "reading" | "done";

/**
 * Sorts every uploaded bill into what the user has to do with it: ready to post as read, needs a
 * look (something unmatched, a total that does not add up, a repeat, or typing by hand), failed
 * to read, still being read, or already dealt with.
 */
export function getBillQueue(db: AppDb, businessId: string) {
  const states: Record<string, BillQueueState> = {};
  const counts = { ready: 0, attention: 0, failed: 0, reading: 0 };
  for (const b of listRecentBillBatches(db, businessId)) {
    let state: BillQueueState;
    if (b.status === "failed_retry") state = "failed";
    else if (b.status === "uploaded" || b.status === "reading") state = "reading";
    else if (b.status === "needs_manual_entry") state = "attention";
    else if (b.status === "ready_to_review") {
      try {
        const d = getBillBatchDetail(db, businessId, b.id).doc;
        const allLinesKnown =
          d.lineMatches.length > 0 && d.lineMatches.every((m) => Boolean(m.itemId) || Boolean(m.accountId));
        state =
          d.matchedPartyId && allLinesKnown && !d.hasTotalMismatch && !d.duplicateOfVoucherId ? "ready" : "attention";
      } catch {
        state = "attention";
      }
    } else state = "done";
    states[b.id] = state;
    if (state !== "done") counts[state] += 1;
  }
  return { states, counts };
}

// Re-export unused bankAccounts check cleanly
export { bankAccounts, parsePercentToBps, parseQtyToMilli, parseRateToTenK, parseRupeesToPaise };

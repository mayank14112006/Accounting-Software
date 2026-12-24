import { plainAiError } from "../ai/gemini.ts";
import { resolveVoucherCustomisation } from "./customisation.ts";
import crypto from "node:crypto";
import { extractPdfLines, parsePdfStatementLines } from "../bank/pdf-statement.ts";
import { learnFromPostedBill, lookupLearnedLines, lookupLearnedSupplier } from "./bill-learning.ts";
import fs from "node:fs";
import path from "node:path";
import { and, desc, eq, inArray } from "drizzle-orm";
import { sqliteOf, type AppDb } from "@/db/index.ts";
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
import { createItemVoucher, createReceiptOrPayment } from "./vouchers.ts";
import {
  computeRowFingerprint,
  parseBankAmountPaise,
  parseBankDate,
} from "../bank/parser.ts";
import { matchBankRow } from "../bank/matcher.ts";
import { recheckBatchBalance, resolveAttachmentPath, resolveUploadsDir } from "./bank-import.ts";
import {
  classifyUnmatchedBankRowsWithGemini,
  extractBankPdfWithGemini,
  extractBillWithGemini,
  GeminiUnavailableError,
  GeminiValidationError,
  getGeminiConfig,
} from "../ai/gemini.ts";
import { extractPdfText } from "../ai/pdf-text.ts";
import { matchExtractedItem } from "../ai/fuzzy.ts";
import { categoryByKey } from "../understand/categories.ts";
import { cleanBusinessName, cleanGstin } from "../understand/names.ts";
import { categoryOfLedger, decideBillKind, doubtfulParts, ensureCategoryLedger, findPartyForBill, guessLineKind, proposedPartyFromBill, type LineKind, type ProposedParty } from "./bill-understanding.ts";
import { aboutBusinessText } from "./about-business.ts";
import { createParty, updateParty } from "./parties.ts";
import { itemInputSchema, partyInputSchema } from "../accounting/validators.ts";
import { validateGstin } from "../accounting/gst.ts";
import { createItem } from "./items.ts";
import { units } from "@/db/schema/inventory.ts";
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

const MAX_BILLS_IN_FILE = 20;

/** Which bill of its file a review is for. A file with one bill has nothing saved, and is bill 1 of 1. */
function billFileInfo(raw: string | null | undefined): { billIndex: number; billsInFile: number } {
  try {
    const p = JSON.parse(raw ?? "{}") as { billIndex?: unknown; billsInFile?: unknown };
    const billIndex = typeof p.billIndex === "number" && p.billIndex >= 1 ? Math.round(p.billIndex) : 1;
    const billsInFile = typeof p.billsInFile === "number" && p.billsInFile >= 1 ? Math.round(p.billsInFile) : 1;
    return { billIndex, billsInFile: Math.max(billIndex, billsInFile) };
  } catch {
    return { billIndex: 1, billsInFile: 1 };
  }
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
  // D7: which bill of the file this review is for (a file may hold several).
  const infoOf = (batchId: string) => (sqliteOf(db).prepare("SELECT statement_info_json AS j FROM upload_batches WHERE id = ?").get(batchId) as { j: string | null } | undefined)?.j ?? null;
  const fileInfo = billFileInfo(infoOf(batch.id));
  try {
    const { data, meta } = await extractBillWithGemini({
      ourBusiness: { name: biz.name, gstin: biz.gstin, stateCode: biz.stateCode },
      aboutBusiness: aboutBusinessText(db, params.businessId),
      mimeType: att.mimeType || "image/jpeg",
      buffer,
      extractedText,
      billIndex: fileInfo.billIndex,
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

    // The code decides whose bill this is, and finds the other party by GSTIN, a name the user
    // confirmed before, or the exact cleaned name. A name that is only close is never filled in.
    const decided = decideBillKind(data, { name: biz.name, gstin: biz.gstin, stateCode: biz.stateCode });
    data.documentKind = decided.kind === "sales" ? "sales_bill" : "purchase_bill";
    const finding = findPartyForBill(db, params.businessId, decided.counterparty, decided.kind === "sales" ? "customer" : "supplier");
    const partyMatch = { partyId: finding.partyId };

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

    // D7: a file that holds several bills gets one review per bill. The others are queued to be
    // read on their own; the user is never asked to split the file and upload it again.
    const inFile = Math.min(MAX_BILLS_IN_FILE, Math.max(1, Math.round(data.billsInFile ?? 1)));
    const total = fileInfo.billIndex > 1 ? Math.max(fileInfo.billsInFile, fileInfo.billIndex) : inFile;
    if (fileInfo.billIndex === 1 && inFile > 1) {
      const siblings = sqliteOf(db).prepare("SELECT statement_info_json AS info FROM upload_batches WHERE business_id = ? AND attachment_id = ?").all(params.businessId, batch.attachmentId) as Array<{ info: string | null }>;
      const have = new Set(siblings.map((s) => billFileInfo(s.info).billIndex));
      for (let k = 2; k <= inFile; k += 1) {
        if (have.has(k)) continue;
        const siblingId = newId("ubt");
        const siblingDoc = newId("edc");
        db.insert(uploadBatches)
          .values({
            id: siblingId, businessId: params.businessId, attachmentId: batch.attachmentId, detectedType: "bill", confirmedType: "bill", status: "uploaded",
            totalRows: 1, matchedRows: 0, postedRows: 0, errorMessage: null, isDemo: 0, uploadedBy: batch.uploadedBy, createdAt: now, updatedAt: now,
          })
          .run();
        sqliteOf(db).prepare("UPDATE upload_batches SET statement_info_json = ? WHERE id = ?").run(JSON.stringify({ billIndex: k, billsInFile: inFile }), siblingId);
        db.insert(extractedDocuments)
          .values({ id: siblingDoc, businessId: params.businessId, batchId: siblingId, attachmentId: batch.attachmentId, documentKind: "purchase_bill", hasTotalMismatch: 0, reviewStatus: "pending", createdAt: now, updatedAt: now })
          .run();
        enqueueJob(db, { businessId: params.businessId, type: "extract_bill", payload: { batchId: siblingId, docId: siblingDoc, attachmentId: batch.attachmentId } });
      }
    }

    db.update(uploadBatches)
      .set({
        status: "ready_to_review",
        matchedRows: partyMatch.partyId ? 1 : 0,
        errorMessage: null,
        updatedAt: now,
      })
      .where(eq(uploadBatches.id, batch.id))
      .run();
    if (total > 1) sqliteOf(db).prepare("UPDATE upload_batches SET statement_info_json = ? WHERE id = ?").run(JSON.stringify({ billIndex: fileInfo.billIndex, billsInFile: total }), batch.id);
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
          errorMessage: plainAiError(err),
          updatedAt: now,
        })
        .where(eq(uploadBatches.id, batch.id))
        .run();
      return;
    }

    // The screen gets plain words; the technical reason is kept with the AI usage record.
    const rawMsg = err instanceof Error ? err.message : "AI reading failed";
    const msg = plainAiError(err);
    logAiUsage(db, {
      businessId: params.businessId,
      model,
      batchId: batch.id,
      inputTokens: 0,
      outputTokens: 0,
      status: "failed",
      errorMessage: rawMsg,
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
        aboutBusiness: aboutBusinessText(db, params.businessId),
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

    // Round 5: the closing balance from the last line when the summary was not read (or read as
    // zero), the first line that stops agreeing, and the bank named at the top of the statement.
    recheckBatchBalance(db, params.businessId, batchId, pdfRes.text);
    return { batchId, status: "ready_to_review" as const };
  } catch (err) {
    const msg = err instanceof Error && /^Gemini/.test(err.name) ? plainAiError(err) : err instanceof Error ? err.message : "This statement could not be read.";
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

/** D4: the due date a bill itself gives (a printed date, or credit days), else the party's usual credit days. */
function billDueDate(bill: ExtractedBill, partyDays: number): string | null {
  const date = bill.billDate && /^\d{4}-\d{2}-\d{2}$/.test(bill.billDate) ? bill.billDate : null;
  if (!date) return null;
  if (bill.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(bill.dueDate) && bill.dueDate >= date) return bill.dueDate;
  const days = bill.creditDays && bill.creditDays > 0 ? bill.creditDays : partyDays;
  if (!days) return null;
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function partyCreditDays(db: AppDb, partyId: string): number {
  return Number((sqliteOf(db).prepare("SELECT credit_days AS d FROM parties WHERE id = ?").get(partyId) as { d: number } | undefined)?.d ?? 0);
}

/** D5: what the bill prints about a party that the party's own record does not have. */
function missingPartyDetails(db: AppDb, businessId: string, partyId: string, printed: ProposedParty): Record<string, string> | null {
  const p = sqliteOf(db).prepare("SELECT gstin, billing_address AS billingAddress, city, pincode, phone, email, state_code AS stateCode FROM parties WHERE id = ? AND business_id = ?").get(partyId, businessId) as
    | { gstin: string | null; billingAddress: string | null; city: string | null; pincode: string | null; phone: string | null; email: string | null; stateCode: string }
    | undefined;
  if (!p) return null;
  const add: Record<string, string> = {};
  const holder = printed.gstin ? (sqliteOf(db).prepare("SELECT id FROM parties WHERE business_id = ? AND UPPER(gstin) = ? AND id <> ?").get(businessId, printed.gstin, partyId) as { id: string } | undefined) : undefined;
  if (!p.gstin && printed.gstin && !holder) {
    add.gstin = printed.gstin;
    add.gstRegistrationType = "regular";
  }
  // A state taken from a GSTIN, or printed on the bill, replaces one that was only ever a default.
  if (printed.stateCode && printed.stateCode !== p.stateCode && (printed.gstin || !p.gstin)) add.stateCode = printed.stateCode;
  for (const k of ["billingAddress", "city", "pincode", "phone", "email"] as const) if (!p[k] && printed[k]) add[k] = printed[k]!;
  return Object.keys(add).length > 0 ? add : null;
}

/** D6: amounts a party paid (or was paid) that are not set against any bill yet. */
export function listUnallocatedFor(db: AppDb, businessId: string, partyId: string, billDirection: "receivable" | "payable"): Array<{ allocationId: string; amountPaise: number; date: string; voucherNumber: string }> {
  return sqliteOf(db)
    .prepare(
      `SELECT ba.id AS allocationId, ba.amount_paise AS amountPaise, v.voucher_date AS date, v.voucher_number AS voucherNumber
       FROM bill_allocations ba JOIN vouchers v ON v.id = ba.voucher_id
       WHERE ba.business_id = ? AND ba.party_id = ? AND ba.allocation_type IN ('advance', 'on_account') AND ba.direction = ? AND v.status = 'posted'
         AND v.voucher_type IN ('receipt', 'payment')
       ORDER BY v.voucher_date, v.created_at`
    )
    .all(businessId, partyId, billDirection === "payable" ? "dr" : "cr") as Array<{ allocationId: string; amountPaise: number; date: string; voucherNumber: string }>;
}

/** D6: sets money already on account against the bill a voucher raised, oldest first, up to what the bill still needs. */
export function applyOnAccountToVoucherBill(db: AppDb, businessId: string, partyId: string, voucherId: string): { appliedPaise: number } {
  const sqlite = sqliteOf(db);
  const bill = sqlite
    .prepare("SELECT id, direction, original_amount_paise AS original, settled_amount_paise AS settled FROM bill_references WHERE voucher_id = ? AND business_id = ? AND party_id = ? AND status IN ('open', 'partial') LIMIT 1")
    .get(voucherId, businessId, partyId) as { id: string; direction: "receivable" | "payable"; original: number; settled: number } | undefined;
  if (!bill) return { appliedPaise: 0 };
  let pending = bill.original - bill.settled;
  let applied = 0;
  const now = new Date().toISOString();
  for (const a of listUnallocatedFor(db, businessId, partyId, bill.direction)) {
    if (pending <= 0) break;
    const take = Math.min(pending, a.amountPaise);
    if (take === a.amountPaise) {
      sqlite.prepare("UPDATE bill_allocations SET allocation_type = 'against_ref', bill_reference_id = ? WHERE id = ?").run(bill.id, a.allocationId);
    } else {
      // Part of the amount settles the bill; the rest stays on account.
      sqlite.prepare("UPDATE bill_allocations SET amount_paise = amount_paise - ? WHERE id = ?").run(take, a.allocationId);
      sqlite
        .prepare(
          `INSERT INTO bill_allocations (id, business_id, voucher_id, party_id, bill_reference_id, allocation_type, amount_paise, direction, created_at)
           SELECT ?, business_id, voucher_id, party_id, ?, 'against_ref', ?, direction, ? FROM bill_allocations WHERE id = ?`
        )
        .run(newId("bal"), bill.id, take, now, a.allocationId);
    }
    pending -= take;
    applied += take;
  }
  if (applied > 0) {
    const settled = bill.settled + applied;
    sqlite.prepare("UPDATE bill_references SET settled_amount_paise = ?, status = ?, updated_at = ? WHERE id = ?").run(settled, settled >= bill.original ? "settled" : "partial", now, bill.id);
  }
  return { appliedPaise: applied };
}

/** An item ready to be added with the bill. */
export interface ProposedItem {
  name: string;
  hsnSac?: string | null;
  unitId?: string | null;
  unitCode: string;
  gstRateBps: number;
  /** D7: what the business will sell the new item for, when the user says. */
  saleRateTenK?: number | null;
}

const UNIT_WORDS: Record<string, string> = {
  PC: "PCS", PCS: "PCS", PIECE: "PCS", PIECES: "PCS", NOS: "NOS", NO: "NOS", NUMBER: "NOS", UNIT: "NOS", UNITS: "NOS", EA: "NOS", EACH: "NOS",
  KG: "KG", KGS: "KG", KILO: "KG", KILOGRAM: "KG", G: "GM", GM: "GM", GMS: "GM", GRAM: "GM", L: "LTR", LTR: "LTR", LITRE: "LTR", LITER: "LTR",
  BOX: "BOX", BAG: "BAG", BAGS: "BAG", DOZ: "DOZ", DOZEN: "DOZ", MTR: "MTR", M: "MTR", METER: "MTR", METRE: "MTR", PKT: "PKT", PACK: "PKT", PAC: "PKT", PACKET: "PKT", SET: "SET", HR: "HR", HRS: "HR", HOUR: "HR",
};

/** The unit in the books for a unit as printed on a bill; pieces when the bill does not say. */
function unitIdForCode(printed: string | null | undefined, unitRows: ReadonlyArray<{ id: string; code: string }>): string {
  const raw = (printed ?? "").toUpperCase().replace(/[^A-Z]/g, "");
  const wanted = [raw, UNIT_WORDS[raw], "PCS", "NOS"].filter(Boolean) as string[];
  for (const code of wanted) {
    const hit = unitRows.find((u) => u.code.toUpperCase() === code);
    if (hit) return hit.id;
  }
  if (!unitRows[0]) throw new ValidationError("Add a unit (such as pieces) under Settings before adding items.");
  return unitRows[0].id;
}

function proposedItemFromLine(
  line: { name: string; hsnSac?: string | null; unit?: string | null; gstRatePercent: number },
  unitRows: ReadonlyArray<{ id: string; code: string }>
): ProposedItem {
  const unitId = unitIdForCode(line.unit, unitRows);
  const hsn = (line.hsnSac ?? "").replace(/\D/g, "");
  return {
    name: line.name.trim().slice(0, 160),
    hsnSac: /^\d{4}(\d{2}(\d{2})?)?$/.test(hsn) ? hsn : null,
    unitId,
    unitCode: unitRows.find((u) => u.id === unitId)?.code ?? "PCS",
    gstRateBps: Math.round((line.gstRatePercent ?? 0) * 100),
  };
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

  // An item is filled in only when its name is the same; a name that is merely similar is offered
  // as "same as ...?" and the line is otherwise ready to become a new item.
  const fuzzyMatches = parsedBill
    ? parsedBill.lines.map((l) => {
        const m = matchExtractedItem({ name: l.name, hsnSac: l.hsnSac }, allItems);
        return m.score >= 1 ? { ...m, suggestedItemId: null as string | null } : { itemId: null, score: m.score, suggestedItemId: m.itemId };
      })
    : [];

  // Whose bill it is and who the other party is, worked out afresh so it reflects the books as they are now.
  const decided = parsedBill ? decideBillKind(parsedBill, { name: biz.name, gstin: biz.gstin, stateCode: biz.stateCode }) : null;
  const partyRole = decided?.kind === "sales" ? ("customer" as const) : ("supplier" as const);
  const finding = decided ? findPartyForBill(db, businessId, decided.counterparty, partyRole) : null;
  const matchedPartyId = finding ? finding.partyId : doc.matchedPartyId;
  const learned =
    parsedBill && matchedPartyId
      ? lookupLearnedLines(db, businessId, matchedPartyId, parsedBill.lines.map((l) => l.name))
      : [];
  const lineMatches = fuzzyMatches.map((m, i) => {
    const known = learned[i];
    if (known?.itemId) return { itemId: known.itemId, score: 1, accountId: null as string | null, learned: true, suggestedItemId: null as string | null };
    if (known?.accountId) return { itemId: null, score: 1, accountId: known.accountId as string | null, learned: true, suggestedItemId: null as string | null };
    return { ...m, accountId: null as string | null, learned: false };
  });

  const unitRows = db.select({ id: units.id, code: units.code }).from(units).where(eq(units.businessId, businessId)).all();
  const counterName = decided?.counterparty?.name ?? null;
  // D2: is this an expense bill as a whole? Yes when the supplier is a utility or service by name,
  // when this supplier's earlier bills were all expenses, or when a line is recognised as an
  // expense and no line carries a goods HSN code. Every line without an item then takes that expense.
  let wholeBillExpense: string | null = null;
  if (parsedBill && decided && decided.kind !== "sales") {
    const perLine = parsedBill.lines.map((l) => guessLineKind(l.name, counterName, l.hsnSac));
    const hasGoodsCode = parsedBill.lines.some((l) => {
      const h = (l.hsnSac ?? "").replace(/\D/g, "");
      return h.length >= 4 && !h.startsWith("99");
    });
    const bySupplier = guessLineKind("", counterName).kind === "expense" ? guessLineKind("", counterName).categoryKey : null;
    const firstExpense = perLine.find((g) => g.kind === "expense")?.categoryKey ?? null;
    const before = matchedPartyId
      ? (sqliteOf(db)
          .prepare("SELECT account_id AS accountId, item_id AS itemId FROM bill_learned_mappings WHERE business_id = ? AND kind = 'line' AND party_id = ?")
          .all(businessId, matchedPartyId) as Array<{ accountId: string | null; itemId: string | null }>)
      : [];
    const learnedExpense = before.length > 0 && before.every((b) => b.accountId && !b.itemId) ? (categoryOfLedger(db, businessId, before[0]!.accountId!)?.categoryKey ?? "other_expense") : null;
    wholeBillExpense = bySupplier ?? learnedExpense ?? (!hasGoodsCode ? firstExpense : null);
  }
  const understood =
    parsedBill && decided && finding
      ? {
          kind: decided.kind,
          madeOutTo: decided.madeOutTo,
          party: finding,
          role: partyRole,
          // Ready to be added with the bill when nobody in the books is this party.
          newParty:
            !finding.partyId && decided.counterparty && (decided.counterparty.name ?? "").trim()
              ? proposedPartyFromBill(decided.counterparty, partyRole, biz.stateCode)
              : null,
          paymentMode: parsedBill.paymentMode ?? "unknown",
          // Read with little certainty (blurred, handwritten): the user must say they checked these.
          doubtful: doubtfulParts(parsedBill),
          // D1: the total printed on the bill, checked against what is about to be posted.
          printedTotalPaise: parsedBill.extractedTotal ? Math.round(parsedBill.extractedTotal * 100) : null,
          // D4: when the bill is to be paid, from its own terms or the party's usual credit days.
          dueDate: billDueDate(parsedBill, finding.partyId ? partyCreditDays(db, finding.partyId) : 0),
          // D5: details printed on the bill that the matched party does not have yet.
          partyDetailsToAdd: finding.partyId && decided.counterparty ? missingPartyDetails(db, businessId, finding.partyId, proposedPartyFromBill(decided.counterparty, partyRole, biz.stateCode)) : null,
          // D6: money this party already paid (or was paid) that is not yet set against any bill.
          onAccount: finding.partyId ? listUnallocatedFor(db, businessId, finding.partyId, decided.kind === "sales" ? "receivable" : "payable") : [],
          // D7: a file with several bills has one review per bill. A bill read before that was built has no place saved, and says so.
          ...((): { billsInFile: number; billIndex: number | null } => {
            const saved = (sqliteOf(db).prepare("SELECT statement_info_json AS j FROM upload_batches WHERE id = ?").get(batch.id) as { j: string | null } | undefined)?.j;
            const info = billFileInfo(saved);
            return saved && /billIndex/.test(saved) ? { billsInFile: info.billsInFile, billIndex: info.billIndex } : { billsInFile: parsedBill.billsInFile ?? 1, billIndex: null };
          })(),
          isReverseCharge: parsedBill.isReverseCharge === true,
          amountPaidPaise: parsedBill.amountPaid ? Math.round(parsedBill.amountPaid * 100) : 0,
          lines: parsedBill.lines.map((l, i) => {
            const m = lineMatches[i]!;
            if (m.itemId) return { kind: "goods" as LineKind, categoryKey: null as string | null, categoryLabel: null as string | null, itemId: m.itemId as string | null, accountId: null as string | null, suggestedItemId: null as string | null, newItem: null as ProposedItem | null, learned: m.learned };
            if (m.accountId) {
              const cat = categoryOfLedger(db, businessId, m.accountId);
              return { kind: (cat?.kind ?? "expense") as LineKind, categoryKey: cat?.categoryKey ?? null, categoryLabel: cat?.label ?? null, itemId: null, accountId: m.accountId as string | null, suggestedItemId: null, newItem: null, learned: m.learned };
            }
            // A sales bill of our own always lists things we sell.
            const own = decided.kind === "sales" ? { kind: "goods" as LineKind, categoryKey: null } : guessLineKind(l.name, counterName, l.hsnSac);
            // D2: an expense bill is an expense bill on every line ("Energy charges" and "Fixed charges" on an electricity bill).
            const guess = own.kind === "goods" && wholeBillExpense && !(l.hsnSac ?? "").replace(/\D/g, "") ? { kind: "expense" as LineKind, categoryKey: wholeBillExpense } : own;
            if (guess.kind !== "goods") {
              return { kind: guess.kind, categoryKey: guess.categoryKey, categoryLabel: categoryByKey(guess.categoryKey ?? "")?.label ?? null, itemId: null, accountId: null, suggestedItemId: null, newItem: null, learned: false };
            }
            return {
              kind: "goods" as LineKind,
              categoryKey: null,
              categoryLabel: null,
              itemId: null,
              accountId: null,
              suggestedItemId: m.suggestedItemId,
              newItem: proposedItemFromLine(l, unitRows),
              learned: false,
            };
          }),
        }
      : null;

  // Names for anything pre-filled, so the screen can show them without another search.
  const refItemIds = [...new Set(lineMatches.flatMap((m) => [m.itemId, m.suggestedItemId]).filter((x): x is string => Boolean(x)))];
  const refAccountIds = [...new Set(lineMatches.map((m) => m.accountId).filter((x): x is string => Boolean(x)))];
  const refs = {
    parties: [matchedPartyId, finding?.ask?.partyId].some(Boolean)
      ? db
          .select({ id: parties.id, name: parties.name, stateCode: parties.stateCode })
          .from(parties)
          .where(inArray(parties.id, [matchedPartyId, finding?.ask?.partyId].filter((x): x is string => Boolean(x))))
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
      understood,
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
    /** A party already in the books, or ... */
    partyId?: string | null;
    /** ... a party to add together with the bill. Nothing is left behind if the bill is not saved. */
    newParty?: (Pick<ProposedParty, "name" | "type" | "stateCode"> & Partial<ProposedParty>) | null;
    /** The user has checked the parts of the bill that were hard to read. */
    checkedDoubtful?: boolean;
    /** D1: the user has seen that the total differs from the one printed on the bill and wants it posted anyway. */
    confirmTotalDiffers?: boolean;
    /** D7: new items are priced this much over the buying price (2000 = 20%). */
    newItemMarginBps?: number | null;
    /** B2: the user's yes to Cash going below zero when the bill was paid in cash. */
    confirmCashBelowZero?: boolean;
    /** D4: when the bill is due (from its printed terms). */
    dueDate?: string | null;
    /** D5: add the details printed on the bill to the matched party where the party has none. */
    addPartyDetails?: boolean;
    /** D6: set money already paid on account against this bill. */
    applyOnAccount?: boolean;
    /** The user chose to enter a bill that is made out to someone else. */
    confirmNotOurs?: boolean;
    /** "Did you pay this bill already?" Cash or bank saves the payment against this bill in the same step. */
    payment?: { mode: "credit" | "cash" | "bank"; bankAccountId?: string | null; amountPaise?: number | null } | null;
    voucherDate: string;
    partyBillNo?: string | null;
    placeOfSupplyStateCode?: string;
    isReverseCharge?: boolean;
    confirmUnusualDate?: boolean;
    lines: Array<{
      itemId?: string | null;
      /** An item to add together with the bill. */
      newItem?: ProposedItem | null;
      /** Something used up (an expense) or equipment kept: the app picks the account from the plain category. */
      kind?: LineKind | null;
      categoryKey?: string | null;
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
      /** Batch, dates and serial numbers of the line, as read from the bill and checked by the user. */
      extras?: { batchNo?: string; expiryDate?: string; mfgDate?: string; serialNo?: string } | null;
      /** The business's own line fields (Settings > Customise), as on the entry form. */
      customValues?: Record<string, unknown> | null;
    }>;
    /** The business's own bill-top fields. */
    customValues?: Record<string, unknown> | null;
  }
) {
  // One save: the party, the items, the bill and its payment are written together or not at all.
  const { result, partyId: postedPartyId, doc, lines: postedLines } = db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const doc = tdb
      .select()
      .from(extractedDocuments)
      .where(and(eq(extractedDocuments.batchId, batchId), eq(extractedDocuments.businessId, businessId)))
      .get();
    if (!doc) throw new NotFoundError("This uploaded bill could not be found.");
    if (doc.reviewStatus === "posted") {
      throw new ValidationError("This bill has already been posted.");
    }

    const readForKind = doc.aiRawJson ? extractedBillSchema.safeParse(JSON.parse(doc.aiRawJson)) : null;
    if (readForKind?.success && !payload.confirmNotOurs) {
      const biz = tdb.select().from(businesses).where(eq(businesses.id, businessId)).get()!;
      const decided = decideBillKind(readForKind.data, { name: biz.name, gstin: biz.gstin, stateCode: biz.stateCode });
      if (decided.kind === "not_ours") {
        throw new ValidationError(`This bill is made out to ${decided.madeOutTo}, not to you. Confirm that you still want to enter it.`);
      }
    }

    if (readForKind?.success && !payload.checkedDoubtful) {
    const doubtful = doubtfulParts(readForKind.data);
    if (doubtful.length > 0) {
      throw new ValidationError(`Some of this bill was hard to read: ${doubtful.join(", ")}. Check them against the bill and tick that you have, then post.`);
    }
  }

  // The party: one already in the books, or a new one added in this same save.
    let partyId = payload.partyId ?? null;
    if (!partyId) {
      const np = payload.newParty;
      if (!np || !np.name.trim()) throw new ValidationError(payload.voucherType === "sales" ? "Choose the customer for this bill." : "Choose the supplier for this bill.");
      // A name that is already in the books is never added a second time from here.
      const clash = (sqliteOf(tdb).prepare("SELECT id, name, gstin FROM parties WHERE business_id = ? AND is_active = 1").all(businessId) as Array<{ id: string; name: string; gstin: string | null }>).find(
        (p) => cleanBusinessName(p.name) === cleanBusinessName(np.name) && !(cleanGstin(np.gstin) && cleanGstin(p.gstin) && cleanGstin(p.gstin) !== cleanGstin(np.gstin))
      );
      if (clash) throw new ValidationError(`"${clash.name}" is already in your books. Choose it for this bill, or change the new name if this is a different business.`);
      const typedGstin = (np.gstin ?? "").replace(/\s+/g, "").toUpperCase();
      if (typedGstin && !validateGstin(typedGstin).valid) {
        throw new ValidationError("The GSTIN does not look right. Check it against the bill, or leave it empty.");
      }
      const pin = (np.pincode ?? "").replace(/\D/g, "");
      const mail = (np.email ?? "").trim();
      const panTyped = (np.pan ?? "").trim().toUpperCase();
      partyId = createParty(
        tdb,
        businessId,
        partyInputSchema.parse({
          name: np.name.trim(),
          type: np.type,
          gstin: typedGstin || undefined,
          gstRegistrationType: typedGstin ? "regular" : "unregistered",
          pan: /^[A-Z]{5}\d{4}[A-Z]$/.test(panTyped) ? panTyped : undefined,
          stateCode: typedGstin ? typedGstin.slice(0, 2) : np.stateCode,
          billingAddress: np.billingAddress || undefined,
          city: np.city || undefined,
          pincode: /^\d{6}$/.test(pin) ? pin : undefined,
          phone: np.phone || undefined,
          email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail) ? mail : undefined,
          notes: np.notes || undefined,
        }),
        { allowDuplicateName: true }
      ).id;
    }

    // New items, and lines that are an expense or equipment rather than goods.
    const unitRows = tdb.select({ id: units.id, code: units.code }).from(units).where(eq(units.businessId, businessId)).all();
    const madeItems = new Map<string, string>();
    const lines = payload.lines.map((l) => {
      const { newItem, kind, categoryKey, ...rest } = l;
      if (!rest.itemId && newItem && (kind ?? "goods") === "goods") {
        const key = newItem.name.trim().toLowerCase();
        let itemId = madeItems.get(key);
        if (!itemId) {
          const same = (sqliteOf(tdb).prepare("SELECT id FROM items WHERE business_id = ? AND is_active = 1 AND LOWER(TRIM(name)) = ?").get(businessId, key) as { id: string } | undefined)?.id;
          itemId =
            same ??
            createItem(tdb, businessId, itemInputSchema.parse({
              name: newItem.name.trim(),
              hsnSac: /^\d{4}(\d{2}(\d{2})?)?$/.test(newItem.hsnSac ?? "") ? newItem.hsnSac : null,
              itemType: "goods",
              taxability: "taxable",
              gstRateBps: newItem.gstRateBps,
              cessRateBps: 0,
              baseUnitId: unitRows.find((u) => u.id === newItem.unitId)?.id ?? unitIdForCode(newItem.unitCode, unitRows),
              // D7: the price typed on the card, else the margin over the buying price, else left to be filled in.
              saleRateTenK:
                newItem.saleRateTenK && newItem.saleRateTenK > 0
                  ? newItem.saleRateTenK
                  : payload.voucherType === "purchase" && payload.newItemMarginBps && payload.newItemMarginBps > 0
                    ? Math.round((rest.rateTenK * (10_000 + payload.newItemMarginBps)) / 10_000)
                    : payload.voucherType === "sales"
                      ? rest.rateTenK
                      : 0,
              purchaseRateTenK: payload.voucherType === "purchase" ? rest.rateTenK : 0,
              isTaxInclusiveSale: false,
              isTaxInclusivePurchase: false,
              openingQtyMilli: 0,
              openingRateTenK: 0,
              lowStockMilli: 0,
              isActive: true,
            })).id;
          madeItems.set(key, itemId);
        }
        return { ...rest, itemId, accountId: null };
      }
      if (!rest.itemId && !rest.accountId && kind && kind !== "goods") {
        const ledger = ensureCategoryLedger(tdb, businessId, kind === "equipment" ? (categoryKey && categoryKey !== "equipment" ? categoryKey : "equipment") : (categoryKey ?? "other_expense"));
        return { ...rest, accountId: ledger.id };
      }
        // A line with neither goes to the usual purchase or sales account with its description, as on the entry form.
      return rest;
    });

    // N6: Refuse repeated supplier bill number for the same party (live posted vouchers only)
    const cleanBillNo = payload.partyBillNo?.trim();
    // The financial year (April to March) a date falls in. The same number in another year is a
    // different bill: suppliers restart their numbers every April.
    const yearOf = (iso: string) => Number(iso.slice(0, 4)) - (Number(iso.slice(5, 7)) >= 4 ? 0 : 1);
    if (cleanBillNo) {
      const existing = tdb
        .select({ id: vouchers.id, voucherNumber: vouchers.voucherNumber, partyBillNo: vouchers.partyBillNo, voucherDate: vouchers.voucherDate })
        .from(vouchers)
        .where(
          and(
            eq(vouchers.businessId, businessId),
            eq(vouchers.partyId, partyId),
            eq(vouchers.voucherType, payload.voucherType),
            eq(vouchers.status, "posted")
          )
        )
        .all()
        .find((v) => (v.partyBillNo ?? "").trim().toLowerCase() === cleanBillNo.toLowerCase() && yearOf(v.voucherDate) === yearOf(payload.voucherDate));
      if (existing) {
        throw new ValidationError(
          `A bill with number "${cleanBillNo}" is already entered for this party this year (${existing.voucherNumber}). The same bill cannot be entered twice.`
        );
      }
    }

    // The same Customise settings as the entry form: required fields are checked, own fields are
    // saved, and the bill remembers the layout it was entered under.
    const customisation = resolveVoucherCustomisation(tdb, businessId, payload.voucherType, {
      customValues: payload.customValues ?? {},
      lineCustomValues: payload.lines.map((l) => l.customValues ?? {}),
      builtinHeader: { partyBillNo: payload.partyBillNo ?? null },
    });
    const result = createItemVoucher(tdb, {
      businessId,
      customisation,
      voucherType: payload.voucherType,
      voucherDate: payload.voucherDate,
      partyId,
      partyBillNo: payload.partyBillNo ?? null,
      // Left out, the party's own state decides: a supplier in another state means IGST.
      placeOfSupplyStateCode:
        payload.placeOfSupplyStateCode ?? (sqliteOf(tdb).prepare("SELECT state_code AS s FROM parties WHERE id = ?").get(partyId) as { s: string } | undefined)?.s,
      isReverseCharge: payload.isReverseCharge,
      enforceDateGuard: true,
      confirmUnusualDate: payload.confirmUnusualDate,
      idempotencyKey: `billdoc_${doc.id}`,
      dueDate: payload.dueDate && payload.dueDate >= payload.voucherDate ? payload.dueDate : (readForKind?.success ? billDueDate(readForKind.data, partyCreditDays(tdb, partyId)) : undefined) ?? undefined,
      lines,
    });

    // D1: the total about to be posted must be the total printed on the bill (within Rs 1), unless the user has seen both.
    const printed = readForKind?.success && readForKind.data.extractedTotal ? Math.round(readForKind.data.extractedTotal * 100) : null;
    if (printed !== null && Math.abs(result.voucher.grandTotalPaise - printed) > 100 && !payload.confirmTotalDiffers) {
      const rs = (p: number) => `Rs ${(p / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;
      const err = new ValidationError(
        `The bill says ${rs(printed)} but this would be entered as ${rs(result.voucher.grandTotalPaise)}, a difference of ${rs(Math.abs(result.voucher.grandTotalPaise - printed))}. Check the rates and tax on each line, or confirm that this is right.`
      );
      (err as unknown as { code: string }).code = "TOTAL_DIFFERS";
      (err as unknown as { statusCode: number }).statusCode = 409;
      throw err;
    }

    // D5: fill in what the party is missing from what the bill prints.
    if (payload.addPartyDetails && payload.partyId && readForKind?.success) {
      const bizRow = tdb.select().from(businesses).where(eq(businesses.id, businessId)).get()!;
      const side = decideBillKind(readForKind.data, { name: bizRow.name, gstin: bizRow.gstin, stateCode: bizRow.stateCode }).counterparty;
      const add = side ? missingPartyDetails(tdb, businessId, partyId, proposedPartyFromBill(side, payload.voucherType === "sales" ? "customer" : "supplier", bizRow.stateCode)) : null;
      if (add && Object.keys(add).length > 0) updateParty(tdb, businessId, partyId, add as never);
    }

    // "Did you pay this bill already?" The payment is saved against this very bill.
    const pay = payload.payment;
    if (pay && pay.mode !== "credit") {
      const amountPaise = Math.min(result.voucher.grandTotalPaise, pay.amountPaise && pay.amountPaise > 0 ? pay.amountPaise : result.voucher.grandTotalPaise);
      const cashBankAccountId = pay.mode === "cash" ? getAccountByCode(tdb, businessId, "CASH").id : pay.bankAccountId;
      if (!cashBankAccountId) throw new ValidationError("Choose the bank account the bill was paid from.");
      const billRef = sqliteOf(tdb).prepare("SELECT id FROM bill_references WHERE voucher_id = ? LIMIT 1").get(result.voucher.id) as { id: string } | undefined;
      createReceiptOrPayment(tdb, {
        businessId,
        voucherType: payload.voucherType === "sales" ? "receipt" : "payment",
        voucherDate: payload.voucherDate,
        cashBankAccountId,
        partyId,
        amountPaise,
        narration: `${payload.voucherType === "sales" ? "Received" : "Paid"} against bill ${payload.partyBillNo?.trim() || result.voucher.voucherNumber}`,
        allocations: billRef ? [{ allocationType: "against_ref", billReferenceId: billRef.id, amountPaise }] : undefined,
        sourceType: "bill_import",
        idempotencyKey: `billpay_${doc.id}`,
        enforceDateGuard: true,
        confirmUnusualDate: payload.confirmUnusualDate,
        confirmCashBelowZero: payload.confirmCashBelowZero,
      });
    }

    const now = new Date().toISOString();
    tdb.update(extractedDocuments)
      .set({
        reviewStatus: "posted",
        postedVoucherId: result.voucher.id,
        reviewedBy: "Owner",
        reviewedAt: now,
        updatedAt: now,
      })
      .where(eq(extractedDocuments.id, doc.id))
      .run();

    tdb.update(uploadBatches)
      .set({
        status: "posted",
        postedRows: 1,
        updatedAt: now,
      })
      .where(eq(uploadBatches.id, batchId))
      .run();

    writeAuditLog(tdb, {
      businessId,
      entityType: "extracted_document",
      entityId: doc.id,
      action: "import",
      newValue: { voucherId: result.voucher.id, voucherNumber: result.voucher.voucherNumber },
    });
    // D6: money already paid on account is set against this bill, oldest first.
    if (payload.applyOnAccount) applyOnAccountToVoucherBill(tdb, businessId, partyId, result.voucher.id);

    return { result, partyId, doc, lines };
  });

  // Stage 3: remember the supplier, item and ledger choices for this supplier's next bill.
  try {
    const read = doc.aiRawJson ? extractedBillSchema.safeParse(JSON.parse(doc.aiRawJson)) : null;
    const readBill = read?.success ? read.data : null;
    learnFromPostedBill(db, businessId, {
      partyId: postedPartyId,
      printedPartyName: readBill?.seller?.name ?? readBill?.partyName,
      printedGstin: readBill?.seller?.gstin ?? readBill?.partyGstin,
      lines: postedLines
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

/**
 * Reads every uploaded bill that is waiting. D3: the worker used to take five bills and stop, so a
 * sixth bill uploaded together with them stayed unread until "Retry" was pressed. It now keeps
 * going until nothing is waiting, and also picks up a bill whose reading was cut off part-way.
 */
let billWorkerRunning = false;
export async function runBillWorkerTick(db: AppDb) {
  if (billWorkerRunning) return { processed: 0, failed: 0 };
  billWorkerRunning = true;
  const total = { processed: 0, failed: 0 };
  try {
    for (let round = 0; round < 60; round++) {
      const res = await processPendingJobs(
        db,
        {
          extract_bill: async (jdb, job) => {
            await processBillExtraction(jdb, {
              businessId: job.businessId,
              batchId: String(job.payload.batchId),
              docId: String(job.payload.docId),
            });
          },
        },
        5,
        { resumeStaleProcessing: true }
      );
      total.processed += res.processed;
      total.failed += res.failed;
      if (res.processed + res.failed === 0) break;
    }
  } finally {
    billWorkerRunning = false;
  }
  return total;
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

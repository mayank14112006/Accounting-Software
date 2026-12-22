import crypto from "node:crypto";
import { formatINR } from "../accounting/money.ts";
import fs from "node:fs";
import path from "node:path";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/db/index.ts";
import { attachments } from "@/db/schema/core.ts";
import { accountGroups, accounts, parties, vouchers } from "@/db/schema/accounting.ts";
import {
  bankAccounts,
  bankColumnMappings,
  bankRows,
  uploadBatches,
} from "@/db/schema/imports.ts";
import {
  getAccountByCode,
  newId,
  postJournalVoucher,
  writeAuditLog,
} from "../accounting/engine.ts";
import { NotFoundError, ValidationError } from "../accounting/errors.ts";
import { cancelVoucherWithSettlements, createReceiptOrPayment } from "./vouchers.ts";
import {
  autoDetectBankMapping,
  parseBankStatementGrid,
  readSpreadsheetGrid,
  type ColumnMappingSpec,
  type UnreadableBankRow,
} from "../bank/parser.ts";
import {
  matchBankRow,
  type BankRuleCandidate,
  type PartyCandidate,
} from "../bank/matcher.ts";

export function resolveUploadsDir(): string {
  const dir = process.env.UPLOADS_DIR ?? path.join(process.cwd(), "data", "uploads");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/**
 * Resolves an attachment path stored relative to the uploads folder (or a legacy absolute
 * path when opening a backup restored on another computer).
 */
export function resolveAttachmentPath(storagePath: string): string {
  const uploadsDir = resolveUploadsDir();
  if (!path.isAbsolute(storagePath)) {
    return path.join(uploadsDir, path.basename(storagePath));
  }
  if (fs.existsSync(storagePath)) {
    return storagePath;
  }
  return path.join(uploadsDir, path.basename(storagePath));
}

export function maskAccountNumber(raw: string): { masked: string; last4: string } {
  const digits = raw.replace(/\D/g, "");
  const last4 = digits.slice(-4) || raw.slice(-4);
  const masked = `${"X".repeat(Math.max(4, raw.length - 4))}${last4}`;
  return { masked, last4 };
}

export function listBankAccounts(db: AppDb, businessId: string) {
  return db
    .select({
      bank: bankAccounts,
      accountName: accounts.name,
      accountCode: accounts.code,
    })
    .from(bankAccounts)
    .innerJoin(accounts, eq(bankAccounts.accountId, accounts.id))
    .where(and(eq(bankAccounts.businessId, businessId), eq(bankAccounts.isActive, 1)))
    .orderBy(asc(bankAccounts.bankName))
    .all()
    .map((r) => ({ ...r.bank, accountName: r.accountName, accountCode: r.accountCode }));
}

export function createBankAccount(
  db: AppDb,
  businessId: string,
  input: {
    bankName: string;
    accountHolderName?: string | null;
    accountNumber?: string | null;
    ifsc?: string | null;
    branch?: string | null;
    openingBalancePaise?: number;
    openingBalanceDate?: string | null;
  }
) {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const bankGroup = tdb
      .select({ id: accountGroups.id })
      .from(accountGroups)
      .where(and(eq(accountGroups.businessId, businessId), eq(accountGroups.code, "BANK_ACCOUNTS")))
      .get();
    if (!bankGroup) throw new NotFoundError("Bank Accounts group missing");

    const now = new Date().toISOString();
    const accountId = newId("acc");
    const bankId = newId("bnk");
    const { masked, last4 } = input.accountNumber
      ? maskAccountNumber(input.accountNumber)
      : { masked: null, last4: null };

    const displayName = last4 ? `${input.bankName} (••${last4})` : input.bankName;

    tdb
      .insert(accounts)
      .values({
        id: accountId,
        businessId,
        groupId: bankGroup.id,
        code: `BANK_${bankId.toUpperCase()}`,
        name: displayName,
        isSystem: 0,
        isPartyLedger: 0,
        isBankAccount: 1,
        openingBalancePaise: input.openingBalancePaise ?? 0,
        openingBalanceSide: "dr",
        isActive: 1,
        isDemo: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    tdb
      .insert(bankAccounts)
      .values({
        id: bankId,
        businessId,
        accountId,
        bankName: input.bankName,
        accountHolderName: input.accountHolderName ?? null,
        accountNumberMasked: masked,
        accountNumberLast4: last4,
        ifsc: input.ifsc?.toUpperCase() ?? null,
        branch: input.branch ?? null,
        openingBalancePaise: input.openingBalancePaise ?? 0,
        openingBalanceDate: input.openingBalanceDate ?? null,
        isActive: 1,
        isDemo: 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    writeAuditLog(tdb, {
      businessId,
      entityType: "bank_account",
      entityId: bankId,
      action: "create",
      newValue: { bankName: input.bankName, accountNumberMasked: masked, ifsc: input.ifsc ?? null },
    });

    return tdb.select().from(bankAccounts).where(eq(bankAccounts.id, bankId)).get()!;
  });
}

// Re-import bankRules safely via schema
import { bankRules } from "@/db/schema/imports.ts";

export function listBankRules(db: AppDb, businessId: string) {
  return db
    .select({
      rule: bankRules,
      accountName: accounts.name,
      partyName: parties.name,
    })
    .from(bankRules)
    .innerJoin(accounts, eq(bankRules.targetAccountId, accounts.id))
    .leftJoin(parties, eq(bankRules.targetPartyId, parties.id))
    .where(eq(bankRules.businessId, businessId))
    .orderBy(asc(bankRules.priority), asc(bankRules.createdAt))
    .all()
    .map((r) => ({
      ...r.rule,
      isActive: r.rule.isActive === 1,
      targetAccountName: r.accountName,
      targetPartyName: r.partyName ?? null,
    }));
}

export function createBankRule(
  db: AppDb,
  businessId: string,
  input: {
    bankAccountId?: string | null;
    priority?: number;
    matchField?: "narration" | "ref" | "both";
    matchType?: "contains" | "starts_with" | "exact" | "regex";
    pattern: string;
    targetAccountId: string;
    targetPartyId?: string | null;
    voucherType: "receipt" | "payment" | "contra" | "journal";
  }
) {
  if (!input.pattern.trim()) throw new ValidationError("Rule pattern is required.");
  const id = newId("brl");
  const now = new Date().toISOString();
  db.insert(bankRules)
    .values({
      id,
      businessId,
      bankAccountId: input.bankAccountId ?? null,
      priority: input.priority ?? 100,
      matchField: input.matchField ?? "narration",
      matchType: input.matchType ?? "contains",
      pattern: input.pattern.trim(),
      targetAccountId: input.targetAccountId,
      targetPartyId: input.targetPartyId ?? null,
      voucherType: input.voucherType,
      hitCount: 0,
      isActive: 1,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  writeAuditLog(db, {
    businessId,
    entityType: "bank_rule",
    entityId: id,
    action: "create",
    newValue: input,
  });

  return db.select().from(bankRules).where(eq(bankRules.id, id)).get()!;
}

export function updateBankRule(
  db: AppDb,
  businessId: string,
  ruleId: string,
  patch: { priority?: number; isActive?: boolean; pattern?: string }
) {
  const existing = db
    .select()
    .from(bankRules)
    .where(and(eq(bankRules.id, ruleId), eq(bankRules.businessId, businessId)))
    .get();
  if (!existing) throw new NotFoundError("Rule not found");
  db.update(bankRules)
    .set({
      priority: patch.priority ?? existing.priority,
      pattern: patch.pattern?.trim() ?? existing.pattern,
      isActive: patch.isActive !== undefined ? (patch.isActive ? 1 : 0) : existing.isActive,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(bankRules.id, ruleId))
    .run();
  return db.select().from(bankRules).where(eq(bankRules.id, ruleId)).get()!;
}

export function deleteBankRule(db: AppDb, businessId: string, ruleId: string) {
  db.delete(bankRules)
    .where(and(eq(bankRules.id, ruleId), eq(bankRules.businessId, businessId)))
    .run();
  return { ok: true };
}

function unreadableSidecarPath(storagePath: string): string {
  return `${storagePath}.unreadable.json`;
}

function saveUnreadableRows(storagePath: string, rows: readonly UnreadableBankRow[]): void {
  try {
    const file = unreadableSidecarPath(storagePath);
    if (rows.length === 0) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } else {
      fs.writeFileSync(file, JSON.stringify(rows), "utf8");
    }
  } catch {
    // Non-fatal sidecar persistence failure
  }
}

function loadUnreadableRows(storagePath: string): UnreadableBankRow[] {
  try {
    const file = unreadableSidecarPath(storagePath);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? (parsed as UnreadableBankRow[]) : [];
  } catch {
    return [];
  }
}

function populateBatchRows(
  db: AppDb,
  businessId: string,
  batchId: string,
  bankAccountId: string,
  grid: readonly string[][],
  mapping: ColumnMappingSpec,
  attachmentStoragePath?: string
) {
  const parsed = parseBankStatementGrid(grid, mapping);
  if (attachmentStoragePath) {
    saveUnreadableRows(attachmentStoragePath, parsed.unreadableRows);
  }
  const suspenseAcc = getAccountByCode(db, businessId, "SUSPENSE");
  const safeGetAccId = (code: string): string | undefined => {
    try {
      return getAccountByCode(db, businessId, code).id;
    } catch {
      return undefined;
    }
  };
  const builtinAccounts = {
    bankChargesAccountId: safeGetAccId("BANK_CHARGES"),
    interestPaidAccountId: safeGetAccId("INTEREST_PAID"),
    interestReceivedAccountId: safeGetAccId("INTEREST_RECEIVED"),
    cashAccountId: safeGetAccId("CASH"),
  };

  const activeRules: BankRuleCandidate[] = db
    .select()
    .from(bankRules)
    .where(and(eq(bankRules.businessId, businessId), eq(bankRules.isActive, 1)))
    .all()
    .map((r) => ({
      id: r.id,
      bankAccountId: r.bankAccountId,
      priority: r.priority,
      matchField: r.matchField as BankRuleCandidate["matchField"],
      matchType: r.matchType as BankRuleCandidate["matchType"],
      pattern: r.pattern,
      targetAccountId: r.targetAccountId,
      targetPartyId: r.targetPartyId,
      voucherType: r.voucherType as BankRuleCandidate["voucherType"],
      isActive: r.isActive === 1,
    }));

  const partyList: PartyCandidate[] = db
    .select({
      id: parties.id,
      name: parties.name,
      accountId: parties.accountId,
      type: parties.type,
    })
    .from(parties)
    .where(and(eq(parties.businessId, businessId), eq(parties.isActive, 1)))
    .all()
    .map((p) => ({
      id: p.id,
      name: p.name,
      accountId: p.accountId,
      type: p.type as PartyCandidate["type"],
    }));

  // Existing fingerprints for duplicate detection: ONLY compare against currently POSTED rows
  // with a LIVE (non-cancelled) voucher — never skipped, pending, confirmed, or undone batches.
  const existingFingerprints = new Set(
    db
      .select({ fp: bankRows.rowFingerprint })
      .from(bankRows)
      .innerJoin(vouchers, eq(bankRows.postedVoucherId, vouchers.id))
      .where(
        and(
          eq(bankRows.businessId, businessId),
          eq(bankRows.bankAccountId, bankAccountId),
          eq(bankRows.reviewStatus, "posted"),
          eq(vouchers.status, "posted")
        )
      )
      .all()
      .map((r) => r.fp)
  );

  // Clear previous pending rows if remapping this batch
  db.delete(bankRows).where(eq(bankRows.batchId, batchId)).run();

  const seenInBatch = new Set<string>();
  const now = new Date().toISOString();
  let matchedRows = 0;

  for (const row of parsed.rows) {
    const isDuplicate =
      existingFingerprints.has(row.rowFingerprint) || seenInBatch.has(row.rowFingerprint);
    seenInBatch.add(row.rowFingerprint);

    const match = matchBankRow({
      bankAccountId,
      narration: row.narration,
      referenceNo: row.referenceNo,
      debitPaise: row.debitPaise,
      creditPaise: row.creditPaise,
      rules: activeRules,
      parties: partyList,
      suspenseAccountId: suspenseAcc.id,
      builtinAccounts,
    });

    if (match.matchSource !== "suspense") {
      matchedRows += 1;
    }

    db.insert(bankRows)
      .values({
        id: newId("brw"),
        businessId,
        batchId,
        bankAccountId,
        rowIndex: row.rowIndex,
        txnDate: row.txnDate,
        valueDate: row.valueDate,
        narration: row.narration,
        referenceNo: row.referenceNo,
        debitPaise: row.debitPaise,
        creditPaise: row.creditPaise,
        balancePaise: row.balancePaise,
        rowFingerprint: row.rowFingerprint,
        isDuplicate: isDuplicate ? 1 : 0,
        matchSource: match.matchSource,
        matchedRuleId: match.matchedRuleId,
        suggestedAccountId: match.suggestedAccountId,
        suggestedPartyId: match.suggestedPartyId,
        suggestedVoucherType: match.suggestedVoucherType,
        confidenceBps: match.confidenceBps,
        reviewStatus: "pending",
        postedVoucherId: null,
        rawJson: row.rawJson,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  db.update(uploadBatches)
    .set({
      status: "ready_to_review",
      openingBalancePaise: parsed.openingBalancePaise,
      closingBalancePaise: parsed.closingBalancePaise,
      computedClosingPaise: parsed.computedClosingPaise,
      balanceCheckPassed:
        parsed.balanceCheckPassed === null ? null : parsed.balanceCheckPassed ? 1 : 0,
      totalRows: parsed.rows.length,
      matchedRows,
      postedRows: 0,
      errorMessage: null,
      updatedAt: now,
    })
    .where(eq(uploadBatches.id, batchId))
    .run();
}

export async function uploadAndProcessBankStatement(
  db: AppDb,
  input: {
    businessId: string;
    bankAccountId: string;
    fileName: string;
    mimeType: string;
    buffer: Buffer;
    actorName?: string;
  }
) {
  const bank = db
    .select()
    .from(bankAccounts)
    .where(
      and(
        eq(bankAccounts.id, input.bankAccountId),
        eq(bankAccounts.businessId, input.businessId)
      )
    )
    .get();
  if (!bank) throw new NotFoundError("Bank account not found");

  const sha256Hash = crypto.createHash("sha256").update(input.buffer).digest("hex");
  const safeName = input.fileName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const uploadsDir = resolveUploadsDir();
  const storedFileName = `${Date.now()}_${sha256Hash.slice(0, 8)}_${safeName}`;
  const storagePath = path.join(uploadsDir, storedFileName);
  fs.writeFileSync(storagePath, input.buffer);

  const now = new Date().toISOString();
  const attachmentId = newId("att");
  const batchId = newId("ubt");

  db.insert(attachments)
    .values({
      id: attachmentId,
      businessId: input.businessId,
      originalName: input.fileName,
      mimeType: input.mimeType || "text/csv",
      sizeBytes: input.buffer.length,
      sha256Hash,
      storagePath: storedFileName,
      category: "bank_statement",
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
      detectedType: "bank_statement",
      confirmedType: "bank_statement",
      bankAccountId: bank.id,
      status: "uploaded",
      totalRows: 0,
      matchedRows: 0,
      postedRows: 0,
      isDemo: 0,
      uploadedBy: input.actorName ?? "Owner",
      createdAt: now,
      updatedAt: now,
    })
    .run();

  try {
    const grid = await readSpreadsheetGrid(input.buffer, input.fileName);
    if (grid.length < 2) {
      throw new ValidationError("File appears empty or has too few rows.");
    }

    const detected = autoDetectBankMapping(grid);

    // Check for saved user mapping matching this header signature
    const saved = db
      .select()
      .from(bankColumnMappings)
      .where(
        and(
          eq(bankColumnMappings.businessId, input.businessId),
          eq(bankColumnMappings.signature, detected.signature)
        )
      )
      .get();

    const mapping: ColumnMappingSpec | null = saved
      ? {
          bankName: saved.bankName,
          dateCol: saved.dateCol,
          narrationCol: saved.narrationCol,
          refCol: saved.refCol,
          debitCol: saved.debitCol,
          creditCol: saved.creditCol,
          amountCol: saved.amountCol,
          typeCol: saved.typeCol,
          balanceCol: saved.balanceCol,
          dateFormat: saved.dateFormat,
          headerRowIndex: saved.headerRowIndex,
        }
      : detected.mapping;

    if (mapping) {
      populateBatchRows(db, input.businessId, batchId, bank.id, grid, mapping, storagePath);
    }

    writeAuditLog(db, {
      businessId: input.businessId,
      entityType: "upload_batch",
      entityId: batchId,
      action: "import",
      actorName: input.actorName ?? "Owner",
      newValue: {
        fileName: input.fileName,
        bankAccountId: bank.id,
        autoMapped: Boolean(mapping),
      },
    });

    return getUploadBatchDetail(db, input.businessId, batchId);
  } catch (err) {
    db.update(uploadBatches)
      .set({
        status: "failed_retry",
        errorMessage: err instanceof Error ? err.message : "Failed to parse statement",
        updatedAt: new Date().toISOString(),
      })
      .where(eq(uploadBatches.id, batchId))
      .run();
    throw err;
  }
}

export async function applyManualMappingAndParse(
  db: AppDb,
  businessId: string,
  batchId: string,
  mapping: ColumnMappingSpec & { saveMapping?: boolean }
) {
  const batch = db
    .select()
    .from(uploadBatches)
    .where(and(eq(uploadBatches.id, batchId), eq(uploadBatches.businessId, businessId)))
    .get();
  if (!batch || !batch.bankAccountId) throw new NotFoundError("Upload batch not found");

  const att = db.select().from(attachments).where(eq(attachments.id, batch.attachmentId)).get();
  const attPath = att ? resolveAttachmentPath(att.storagePath) : "";
  if (!att || !fs.existsSync(attPath)) {
    throw new NotFoundError("Uploaded file not found on disk");
  }

  const buffer = fs.readFileSync(attPath);
  const grid = await readSpreadsheetGrid(buffer, att.originalName);
  const detected = autoDetectBankMapping(grid);

  if (mapping.saveMapping) {
    const now = new Date().toISOString();
    const existing = db
      .select()
      .from(bankColumnMappings)
      .where(
        and(
          eq(bankColumnMappings.businessId, businessId),
          eq(bankColumnMappings.signature, detected.signature)
        )
      )
      .get();
    if (existing) {
      db.update(bankColumnMappings)
        .set({
          bankName: mapping.bankName,
          dateCol: mapping.dateCol,
          narrationCol: mapping.narrationCol,
          refCol: mapping.refCol ?? null,
          debitCol: mapping.debitCol ?? null,
          creditCol: mapping.creditCol ?? null,
          amountCol: mapping.amountCol ?? null,
          typeCol: mapping.typeCol ?? null,
          balanceCol: mapping.balanceCol ?? null,
          headerRowIndex: mapping.headerRowIndex,
          updatedAt: now,
        })
        .where(eq(bankColumnMappings.id, existing.id))
        .run();
    } else {
      db.insert(bankColumnMappings)
        .values({
          id: newId("bmp"),
          businessId,
          bankName: mapping.bankName,
          signature: detected.signature,
          dateCol: mapping.dateCol,
          narrationCol: mapping.narrationCol,
          refCol: mapping.refCol ?? null,
          debitCol: mapping.debitCol ?? null,
          creditCol: mapping.creditCol ?? null,
          amountCol: mapping.amountCol ?? null,
          typeCol: mapping.typeCol ?? null,
          balanceCol: mapping.balanceCol ?? null,
          dateFormat: mapping.dateFormat ?? "DD/MM/YYYY",
          headerRowIndex: mapping.headerRowIndex,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
  }

  populateBatchRows(db, businessId, batchId, batch.bankAccountId, grid, mapping, attPath);
  return getUploadBatchDetail(db, businessId, batchId);
}

export function listUploadBatches(db: AppDb, businessId: string) {
  return db
    .select({
      batch: uploadBatches,
      fileName: attachments.originalName,
      bankName: bankAccounts.bankName,
      accountNumberMasked: bankAccounts.accountNumberMasked,
    })
    .from(uploadBatches)
    .innerJoin(attachments, eq(uploadBatches.attachmentId, attachments.id))
    .leftJoin(bankAccounts, eq(uploadBatches.bankAccountId, bankAccounts.id))
    .where(eq(uploadBatches.businessId, businessId))
    .orderBy(desc(uploadBatches.createdAt))
    .all()
    .map((r) => ({
      ...r.batch,
      fileName: r.fileName,
      bankName: r.bankName ?? null,
      accountNumberMasked: r.accountNumberMasked ?? null,
    }));
}

/** The kinds of voucher that posting a statement's confirmed lines will make. */
export function listBatchVoucherTypesToPost(db: AppDb, businessId: string, batchId: string): string[] {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const rows = sqlite
    .prepare("SELECT suggested_voucher_type AS t, debit_paise AS d, credit_paise AS c, raw_json AS m FROM bank_rows WHERE business_id = ? AND batch_id = ? AND review_status = 'confirmed'")
    .all(businessId, batchId) as Array<{ t: string | null; d: number; c: number; m: string | null }>;
  const kinds = new Set<string>();
  for (const r of rows) {
    const byDirection = r.c > 0 ? "receipt" : "payment";
    // A split line posts one receipt or payment for each part, whatever was suggested for the whole line.
    if ((parseBankRowMeta(r.m).splits ?? []).length > 0) {
      kinds.add(byDirection);
      continue;
    }
    kinds.add(r.t ?? byDirection);
  }
  return [...kinds];
}

/** The live vouchers a bank import posted (including each part of a split line). */
export function listBatchPostedVouchers(db: AppDb, businessId: string, batchId: string): Array<{ id: string; voucherType: string; voucherDate: string }> {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const rows = sqlite.prepare("SELECT posted_voucher_id AS v, raw_json AS m FROM bank_rows WHERE business_id = ? AND batch_id = ?").all(businessId, batchId) as Array<{ v: string | null; m: string | null }>;
  const ids = new Set<string>();
  for (const r of rows) {
    if (r.v) ids.add(r.v);
    const meta = parseBankRowMeta(r.m);
    for (const id of Array.isArray(meta.postedVoucherIds) ? meta.postedVoucherIds : []) ids.add(id);
  }
  const get = sqlite.prepare("SELECT id, voucher_type AS voucherType, voucher_date AS voucherDate FROM vouchers WHERE id = ? AND business_id = ? AND status = 'posted'");
  return [...ids].map((id) => get.get(id, businessId) as { id: string; voucherType: string; voucherDate: string } | undefined).filter((v): v is { id: string; voucherType: string; voucherDate: string } => Boolean(v));
}

/**
 * One page of the uploads list, newest first. `ids` narrows the list to chosen uploads (for
 * example the bills that need attention) while keeping the same order.
 */
export function listUploadBatchesPaged(db: AppDb, businessId: string, opts: { page?: number; pageSize?: number; ids?: string[] } = {}) {
  const pageSize = Math.min(200, Math.max(1, Math.floor(opts.pageSize ?? 50)));
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  let ids: string[];
  let totalCount: number;
  if (opts.ids) {
    totalCount = opts.ids.length;
    const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
    const page = Math.min(totalPages, Math.max(1, Math.floor(opts.page ?? 1)));
    ids = opts.ids.slice((page - 1) * pageSize, page * pageSize);
    return finishUploadPage(db, businessId, ids, totalCount, page, pageSize);
  }
  totalCount = (sqlite.prepare("SELECT COUNT(*) AS n FROM upload_batches WHERE business_id = ?").get(businessId) as { n: number }).n;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const page = Math.min(totalPages, Math.max(1, Math.floor(opts.page ?? 1)));
  ids = (
    sqlite.prepare("SELECT id FROM upload_batches WHERE business_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?").all(businessId, pageSize, (page - 1) * pageSize) as Array<{ id: string }>
  ).map((r) => r.id);
  return finishUploadPage(db, businessId, ids, totalCount, page, pageSize);
}

function finishUploadPage(db: AppDb, businessId: string, ids: string[], totalCount: number, page: number, pageSize: number) {
  const rows =
    ids.length === 0
      ? []
      : db
          .select({
            batch: uploadBatches,
            fileName: attachments.originalName,
            bankName: bankAccounts.bankName,
            accountNumberMasked: bankAccounts.accountNumberMasked,
          })
          .from(uploadBatches)
          .innerJoin(attachments, eq(uploadBatches.attachmentId, attachments.id))
          .leftJoin(bankAccounts, eq(uploadBatches.bankAccountId, bankAccounts.id))
          .where(and(eq(uploadBatches.businessId, businessId), inArray(uploadBatches.id, ids)))
          .all()
          .map((r) => ({ ...r.batch, fileName: r.fileName, bankName: r.bankName ?? null, accountNumberMasked: r.accountNumberMasked ?? null }));
  const order = new Map(ids.map((id, i) => [id, i]));
  rows.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  return { rows, totalCount, page, pageSize, totalPages: Math.max(1, Math.ceil(totalCount / pageSize)) };
}

export async function getUploadBatchDetail(
  db: AppDb,
  businessId: string,
  batchId: string
) {
  const batch = db
    .select()
    .from(uploadBatches)
    .where(and(eq(uploadBatches.id, batchId), eq(uploadBatches.businessId, businessId)))
    .get();
  if (!batch) throw new NotFoundError("Upload batch not found");

  const att = db.select().from(attachments).where(eq(attachments.id, batch.attachmentId)).get()!;
  const bank = batch.bankAccountId
    ? db.select().from(bankAccounts).where(eq(bankAccounts.id, batch.bankAccountId)).get() ?? null
    : null;

  const rows = db
    .select({
      row: bankRows,
      accountName: accounts.name,
      partyName: parties.name,
    })
    .from(bankRows)
    .leftJoin(accounts, eq(bankRows.suggestedAccountId, accounts.id))
    .leftJoin(parties, eq(bankRows.suggestedPartyId, parties.id))
    .where(eq(bankRows.batchId, batchId))
    .orderBy(asc(bankRows.rowIndex))
    .all()
    .map((r) => ({
      ...r.row,
      isDuplicate: r.row.isDuplicate === 1,
      suggestedAccountName: r.accountName ?? null,
      suggestedPartyName: r.partyName ?? null,
    }));

  let mappingPreview: {
    headers: string[];
    headerRowIndex: number;
    sampleRows: string[][];
  } | null = null;

  const resolvedAttPath = resolveAttachmentPath(att.storagePath);
  if (batch.status === "uploaded" && fs.existsSync(resolvedAttPath)) {
    const grid = await readSpreadsheetGrid(fs.readFileSync(resolvedAttPath), att.originalName);
    const detected = autoDetectBankMapping(grid);
    mappingPreview = {
      headers: detected.headers,
      headerRowIndex: detected.headerRowIndex,
      sampleRows: grid.slice(detected.headerRowIndex + 1, detected.headerRowIndex + 6),
    };
  }

  let totalDebitPaise = 0;
  let totalCreditPaise = 0;
  for (const r of rows) {
    totalDebitPaise += r.debitPaise;
    totalCreditPaise += r.creditPaise;
  }

  const unreadableRows = loadUnreadableRows(resolvedAttPath);

  return {
    batch: {
      ...batch,
      fileName: att.originalName,
      totalDebitPaise,
      totalCreditPaise,
    },
    bankAccount: bank,
    rows,
    unreadableRows,
    mappingPreview,
  };
}

/** One share of a bank line: either a party (optionally against one of its bills) or a ledger. */
export interface BankRowSplitPart {
  partyId?: string | null;
  billReferenceId?: string | null;
  accountId?: string | null;
  amountPaise: number;
}

export function parseBankRowMeta(rawJson: string | null | undefined): Record<string, unknown> & {
  splits?: BankRowSplitPart[];
  postedVoucherIds?: string[];
  reconcileBillId?: string | null;
} {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    return { raw: parsed };
  } catch {
    return {};
  }
}

function validateBankRowSplits(
  db: AppDb,
  businessId: string,
  parts: readonly BankRowSplitPart[],
  rowAmountPaise: number
): BankRowSplitPart[] {
  if (parts.length < 2) throw new ValidationError("A split needs at least two parts.");
  if (parts.length > 30) throw new ValidationError("A bank line can be split into at most 30 parts.");
  const clean: BankRowSplitPart[] = [];
  let sum = 0;
  for (const [i, part] of parts.entries()) {
    const n = i + 1;
    if (!Number.isInteger(part.amountPaise) || part.amountPaise <= 0) {
      throw new ValidationError(`Part ${n}: enter an amount greater than zero.`);
    }
    if (part.partyId) {
      const party = db
        .select({ id: parties.id })
        .from(parties)
        .where(and(eq(parties.id, part.partyId), eq(parties.businessId, businessId)))
        .get();
      if (!party) throw new ValidationError(`Part ${n}: that party no longer exists.`);
      clean.push({ partyId: part.partyId, billReferenceId: part.billReferenceId || null, amountPaise: part.amountPaise });
    } else if (part.accountId) {
      const acc = db
        .select({ id: accounts.id, isPartyLedger: accounts.isPartyLedger })
        .from(accounts)
        .where(and(eq(accounts.id, part.accountId), eq(accounts.businessId, businessId)))
        .get();
      if (!acc) throw new ValidationError(`Part ${n}: that ledger no longer exists.`);
      if (acc.isPartyLedger === 1) {
        throw new ValidationError(`Part ${n}: choose the party instead of the party's ledger.`);
      }
      clean.push({ accountId: part.accountId, amountPaise: part.amountPaise });
    } else {
      throw new ValidationError(`Part ${n}: choose a party or a ledger.`);
    }
    sum += part.amountPaise;
  }
  if (sum !== rowAmountPaise) {
    throw new ValidationError(
      `The parts add up to ${formatINR(sum)} but the bank line is ${formatINR(rowAmountPaise)}. They must be equal.`
    );
  }
  return clean;
}

export function updateBankRow(
  db: AppDb,
  businessId: string,
  batchId: string,
  rowId: string,
  patch: {
    suggestedAccountId?: string;
    suggestedPartyId?: string | null;
    suggestedVoucherType?: "receipt" | "payment" | "contra" | "journal";
    reviewStatus?: "pending" | "confirmed" | "skipped";
    saveRulePattern?: string | null;
    reconcileBillId?: string | null;
    /** Stage 3: one bank line shared between several bills or ledgers; null removes the split. */
    splits?: BankRowSplitPart[] | null;
  }
) {
  const row = db
    .select()
    .from(bankRows)
    .where(
      and(
        eq(bankRows.id, rowId),
        eq(bankRows.batchId, batchId),
        eq(bankRows.businessId, businessId)
      )
    )
    .get();
  if (!row) throw new NotFoundError("Bank row not found");
  if (row.reviewStatus === "posted") {
    throw new ValidationError("Cannot edit an already posted row. Undo import first.");
  }

  const nextAccountId = patch.suggestedAccountId ?? row.suggestedAccountId;
  const nextPartyId =
    patch.suggestedPartyId !== undefined ? patch.suggestedPartyId : row.suggestedPartyId;
  const nextVoucherType = (patch.suggestedVoucherType ??
    row.suggestedVoucherType ??
    (row.creditPaise > 0 ? "receipt" : "payment")) as "receipt" | "payment" | "contra" | "journal";

  const isManualEdit = patch.suggestedAccountId !== undefined || patch.suggestedPartyId !== undefined;

  let nextRawJson = row.rawJson;
  if (patch.reconcileBillId !== undefined) {
    let meta: Record<string, unknown> = {};
    if (row.rawJson) {
      try {
        const parsed = JSON.parse(row.rawJson);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          meta = parsed as Record<string, unknown>;
        } else {
          meta = { raw: parsed };
        }
      } catch {
        meta = {};
      }
    }
    meta.reconcileBillId = patch.reconcileBillId;
    nextRawJson = JSON.stringify(meta);
  }

  let nextStatus = patch.reviewStatus ?? row.reviewStatus;
  if (patch.splits !== undefined) {
    const meta = parseBankRowMeta(nextRawJson);
    if (patch.splits === null || patch.splits.length === 0) {
      delete meta.splits;
    } else {
      const rowAmount = row.creditPaise > 0 ? row.creditPaise : row.debitPaise;
      meta.splits = validateBankRowSplits(db, businessId, patch.splits, rowAmount);
      delete meta.reconcileBillId;
      nextStatus = patch.reviewStatus ?? "confirmed";
    }
    nextRawJson = JSON.stringify(meta);
  }

  db.update(bankRows)
    .set({
      suggestedAccountId: nextAccountId,
      suggestedPartyId: nextPartyId,
      suggestedVoucherType: nextVoucherType,
      reviewStatus: nextStatus,
      matchSource: isManualEdit || (patch.splits !== undefined && patch.splits !== null) ? "manual" : row.matchSource,
      confidenceBps: isManualEdit ? 10000 : row.confidenceBps,
      rawJson: nextRawJson,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(bankRows.id, rowId))
    .run();

  // Learn rule from user correction when requested
  if (patch.saveRulePattern && patch.saveRulePattern.trim() && nextAccountId) {
    createBankRule(db, businessId, {
      bankAccountId: row.bankAccountId,
      priority: 50,
      matchField: "narration",
      matchType: "contains",
      pattern: patch.saveRulePattern.trim(),
      targetAccountId: nextAccountId,
      targetPartyId: nextPartyId ?? null,
      voucherType: nextVoucherType,
    });
  }

  return db.select().from(bankRows).where(eq(bankRows.id, rowId)).get()!;
}

export function approveHighConfidenceRows(
  db: AppDb,
  businessId: string,
  batchId: string,
  minConfidenceBps = 8000
): { approvedCount: number } {
  const candidates = db
    .select()
    .from(bankRows)
    .where(
      and(
        eq(bankRows.businessId, businessId),
        eq(bankRows.batchId, batchId),
        eq(bankRows.reviewStatus, "pending"),
        eq(bankRows.isDuplicate, 0)
      )
    )
    .all()
    .filter((r) => r.matchSource !== "suspense" && r.confidenceBps >= minConfidenceBps);

  const now = new Date().toISOString();
  for (const c of candidates) {
    db.update(bankRows)
      .set({ reviewStatus: "confirmed", updatedAt: now })
      .where(eq(bankRows.id, c.id))
      .run();
  }
  return { approvedCount: candidates.length };
}

export interface SkippedBankRow {
  rowId: string;
  rowIndex: number;
  narration: string;
  reason: string;
}

export function postConfirmedBankRows(
  db: AppDb,
  businessId: string,
  batchId: string,
  options?: { actorName?: string }
): { postedCount: number; skippedCount: number; skipped: SkippedBankRow[] } {
  const batch = db
    .select()
    .from(uploadBatches)
    .where(and(eq(uploadBatches.id, batchId), eq(uploadBatches.businessId, businessId)))
    .get();
  if (!batch || !batch.bankAccountId) throw new NotFoundError("Upload batch not found");

  const bank = db
    .select()
    .from(bankAccounts)
    .where(eq(bankAccounts.id, batch.bankAccountId))
    .get();
  if (!bank) throw new NotFoundError("Bank account not found");

  const suspenseAcc = getAccountByCode(db, businessId, "SUSPENSE");
  const toPost = db
    .select()
    .from(bankRows)
    .where(
      and(
        eq(bankRows.batchId, batchId),
        eq(bankRows.businessId, businessId),
        eq(bankRows.reviewStatus, "confirmed")
      )
    )
    .orderBy(asc(bankRows.rowIndex))
    .all();

  if (toPost.length === 0) {
    throw new ValidationError("Confirm at least one row before posting.");
  }

  const now = new Date().toISOString();
  let postedCount = 0;
  const skipped: SkippedBankRow[] = [];

  for (const row of toPost) {
    const amountPaise = row.creditPaise > 0 ? row.creditPaise : row.debitPaise;
    if (amountPaise <= 0) continue;

    try {
      db.transaction((tx) => {
        const tdb = tx as unknown as AppDb;
        const targetAccId = row.suggestedAccountId ?? suspenseAcc.id;
        const voucherType = (row.suggestedVoucherType ??
          (row.creditPaise > 0 ? "receipt" : "payment")) as
          | "receipt"
          | "payment"
          | "contra"
          | "journal";

        const isInflow = row.creditPaise > 0;
        let reconcileBillId: string | null = null;
        if (row.rawJson) {
          try {
            const parsed = JSON.parse(row.rawJson) as { reconcileBillId?: string | null };
            if (parsed && !Array.isArray(parsed) && typeof parsed.reconcileBillId === "string") {
              reconcileBillId = parsed.reconcileBillId;
            }
          } catch {
            // ignore
          }
        }

        const rowMeta = parseBankRowMeta(row.rawJson);
        const splitParts = Array.isArray(rowMeta.splits) ? rowMeta.splits : [];
        const postedVoucherIds: string[] = [];
        let voucher;
        if (splitParts.length > 0) {
          // Stage 3: one bank line shared between several bills or ledgers. Each party gets its own
          // receipt or payment (so its bills are settled and any rest is kept on account), and all
          // ledger parts go into one further voucher. Together they equal the bank line.
          const partsTotal = splitParts.reduce((s, x) => s + x.amountPaise, 0);
          if (partsTotal !== amountPaise) {
            throw new ValidationError("The split parts no longer add up to the bank line. Split it again.");
          }
          const moneyType = isInflow ? "receipt" : "payment";
          const narration = `${row.narration}${row.referenceNo ? ` [Ref: ${row.referenceNo}]` : ""}`;
          const byParty = new Map<string, BankRowSplitPart[]>();
          const ledgerParts: BankRowSplitPart[] = [];
          for (const part of splitParts) {
            if (part.partyId) byParty.set(part.partyId, [...(byParty.get(part.partyId) ?? []), part]);
            else ledgerParts.push(part);
          }
          let n = 0;
          for (const [partyId, list] of byParty) {
            const v = createReceiptOrPayment(tdb, {
              businessId,
              voucherType: moneyType,
              voucherDate: row.txnDate,
              cashBankAccountId: bank.accountId,
              partyId,
              amountPaise: list.reduce((s, x) => s + x.amountPaise, 0),
              narration,
              sourceType: "bank_import",
              sourceBatchId: batchId,
              idempotencyKey: `bankrow_${row.id}_p${n++}`,
              actorName: options?.actorName ?? "Owner",
              allocations: list
                .filter((x) => x.billReferenceId)
                .map((x) => ({
                  allocationType: "against_ref" as const,
                  billReferenceId: x.billReferenceId!,
                  amountPaise: x.amountPaise,
                })),
            });
            postedVoucherIds.push(v.id);
            voucher = voucher ?? v;
          }
          if (ledgerParts.length > 0) {
            const ledgerTotal = ledgerParts.reduce((s, x) => s + x.amountPaise, 0);
            const v = postJournalVoucher(tdb, {
              businessId,
              voucherType: moneyType,
              voucherDate: row.txnDate,
              narration,
              sourceType: "bank_import",
              sourceBatchId: batchId,
              idempotencyKey: `bankrow_${row.id}_l`,
              actorName: options?.actorName ?? "Owner",
              lines: isInflow
                ? [
                    { accountId: bank.accountId, debitPaise: ledgerTotal, creditPaise: 0 },
                    ...ledgerParts.map((x) => ({ accountId: x.accountId!, debitPaise: 0, creditPaise: x.amountPaise })),
                  ]
                : [
                    ...ledgerParts.map((x) => ({ accountId: x.accountId!, debitPaise: x.amountPaise, creditPaise: 0 })),
                    { accountId: bank.accountId, debitPaise: 0, creditPaise: ledgerTotal },
                  ],
            });
            postedVoucherIds.push(v.id);
            voucher = voucher ?? v;
          }
          if (!voucher) throw new ValidationError("This split has no parts to post.");
        } else if (
          row.suggestedPartyId &&
          (voucherType === "receipt" || voucherType === "payment")
        ) {
          // P1: Every party receipt/payment imported from a bank statement goes through
          // createReceiptOrPayment so unlinked rows (or remainders) get an on_account allocation.
          const isValidBillRef =
            Boolean(reconcileBillId) && !reconcileBillId!.startsWith("unalloc_");
          voucher = createReceiptOrPayment(tdb, {
            businessId,
            voucherType,
            voucherDate: row.txnDate,
            cashBankAccountId: bank.accountId,
            partyId: row.suggestedPartyId,
            amountPaise,
            narration: `${row.narration}${row.referenceNo ? ` [Ref: ${row.referenceNo}]` : ""}`,
            sourceType: "bank_import",
            sourceBatchId: batchId,
            idempotencyKey: `bankrow_${row.id}`,
            actorName: options?.actorName ?? "Owner",
            allocations: isValidBillRef
              ? [
                  {
                    allocationType: "against_ref",
                    billReferenceId: reconcileBillId!,
                    amountPaise,
                  },
                ]
              : [],
          });
        } else {
          const lines = isInflow
            ? [
                { accountId: bank.accountId, debitPaise: amountPaise, creditPaise: 0 },
                {
                  accountId: targetAccId,
                  partyId: row.suggestedPartyId ?? null,
                  debitPaise: 0,
                  creditPaise: amountPaise,
                },
              ]
            : [
                {
                  accountId: targetAccId,
                  partyId: row.suggestedPartyId ?? null,
                  debitPaise: amountPaise,
                  creditPaise: 0,
                },
                { accountId: bank.accountId, debitPaise: 0, creditPaise: amountPaise },
              ];

          voucher = postJournalVoucher(tdb, {
            businessId,
            voucherType,
            voucherDate: row.txnDate,
            partyId: row.suggestedPartyId ?? null,
            narration: `${row.narration}${row.referenceNo ? ` [Ref: ${row.referenceNo}]` : ""}`,
            sourceType: "bank_import",
            sourceBatchId: batchId,
            idempotencyKey: `bankrow_${row.id}`,
            actorName: options?.actorName ?? "Owner",
            lines,
          });
        }

        if (row.matchedRuleId) {
          const rule = tdb
            .select({ hitCount: bankRules.hitCount })
            .from(bankRules)
            .where(eq(bankRules.id, row.matchedRuleId))
            .get();
          if (rule) {
            tdb
              .update(bankRules)
              .set({ hitCount: rule.hitCount + 1, updatedAt: now })
              .where(eq(bankRules.id, row.matchedRuleId))
              .run();
          }
        }

        tdb
          .update(bankRows)
          .set({
            reviewStatus: "posted",
            postedVoucherId: voucher.id,
            ...(postedVoucherIds.length > 1
              ? { rawJson: JSON.stringify({ ...rowMeta, postedVoucherIds }) }
              : {}),
            updatedAt: now,
          })
          .where(eq(bankRows.id, row.id))
          .run();
      });
      postedCount += 1;
    } catch (err) {
      // One invalid/over-allocated row must never roll back the rest of the batch.
      skipped.push({
        rowId: row.id,
        rowIndex: row.rowIndex,
        narration: row.narration,
        reason: err instanceof Error ? err.message : "Could not post this row.",
      });
    }
  }

  const remainingPending = db
    .select({ id: bankRows.id })
    .from(bankRows)
    .where(
      and(
        eq(bankRows.batchId, batchId),
        inArray(bankRows.reviewStatus, ["pending", "confirmed"])
      )
    )
    .all().length;

  const totalPosted = batch.postedRows + postedCount;
  db.update(uploadBatches)
    .set({
      postedRows: totalPosted,
      status: remainingPending === 0 ? "posted" : totalPosted > 0 ? "partial_posted" : "ready_to_review",
      updatedAt: now,
    })
    .where(eq(uploadBatches.id, batchId))
    .run();

  writeAuditLog(db, {
    businessId,
    entityType: "upload_batch",
    entityId: batchId,
    action: "import",
    actorName: options?.actorName ?? "Owner",
    newValue: { postedCount, skippedCount: skipped.length, totalPosted },
  });

  return { postedCount, skippedCount: skipped.length, skipped };
}

export function undoBankBatchImport(
  db: AppDb,
  businessId: string,
  batchId: string,
  options?: { actorName?: string }
): { cancelledCount: number } {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const batch = tdb
      .select()
      .from(uploadBatches)
      .where(and(eq(uploadBatches.id, batchId), eq(uploadBatches.businessId, businessId)))
      .get();
    if (!batch) throw new NotFoundError("Upload batch not found");

    const posted = tdb
      .select()
      .from(bankRows)
      .where(and(eq(bankRows.batchId, batchId), eq(bankRows.reviewStatus, "posted")))
      .all();

    const now = new Date().toISOString();
    let cancelledCount = 0;

    for (const r of posted) {
      // A split line posts more than one voucher; every one of them is cancelled.
      const meta = parseBankRowMeta(r.rawJson);
      const voucherIds = new Set<string>([
        ...(r.postedVoucherId ? [r.postedVoucherId] : []),
        ...(Array.isArray(meta.postedVoucherIds) ? meta.postedVoucherIds : []),
      ]);
      for (const voucherId of voucherIds) {
        // A voucher already cancelled (older data) is skipped, so the rest of the import can still be undone.
        const live = tdb.select({ status: vouchers.status }).from(vouchers).where(eq(vouchers.id, voucherId)).get();
        if (!live || live.status !== "posted") continue;
        cancelVoucherWithSettlements(tdb, {
          businessId,
          voucherId,
          reason: `Undo bank import batch ${batchId}`,
          actorName: options?.actorName ?? "Owner",
          fromBankUndo: true,
        });
      }
      if (voucherIds.size > 0) cancelledCount += 1;
      const hadExtra = Array.isArray(meta.postedVoucherIds);
      if (hadExtra) delete meta.postedVoucherIds;
      tdb
        .update(bankRows)
        .set({
          reviewStatus: "pending",
          postedVoucherId: null,
          ...(hadExtra ? { rawJson: JSON.stringify(meta) } : {}),
          updatedAt: now,
        })
        .where(eq(bankRows.id, r.id))
        .run();
    }

    tdb
      .update(uploadBatches)
      .set({ status: "undone", postedRows: 0, updatedAt: now })
      .where(eq(uploadBatches.id, batchId))
      .run();

    writeAuditLog(tdb, {
      businessId,
      entityType: "upload_batch",
      entityId: batchId,
      action: "undo",
      actorName: options?.actorName ?? "Owner",
      newValue: { cancelledCount },
    });

    return { cancelledCount };
  });
}

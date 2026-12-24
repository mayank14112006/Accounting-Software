import crypto from "node:crypto";
import { and, asc, desc, eq, gte, inArray, like, lt, lte, ne, or, sql } from "drizzle-orm";
import { hasAccountTotals, searchIndexTick, sqliteOf, type AppDb } from "@/db/index.ts";
import { accountTotalsSql } from "./totals.ts";
import { settleItem, settleVoucherNumbers } from "./tracked.ts";
import {
  auditLogs,
  businesses,
  financialYears,
  periodLocks,
  settings,
} from "@/db/schema/core.ts";
import {
  accountGroups,
  accounts,
  journalLines,
  vouchers,
  voucherSeries,
} from "@/db/schema/accounting.ts";
import { items, stockMovements } from "@/db/schema/inventory.ts";
import { voucherLines } from "@/db/schema/accounting.ts";
import {
  DEFAULT_BUSINESS_ID,
  getIndianFinancialYearDates,
  seedChartOfAccounts,
} from "@/db/seed/chart-of-accounts.ts";
import { assertSafeInt, splitDrCr, toSignedDrMinusCr } from "./money.ts";
import { assertAmountInRange } from "./limits.ts";
import { assertValidIsoDate, checkUnusualVoucherDate } from "./dates.ts";
import {
  recalculateStockTimeline,
  type StockMovementType,
} from "./stock.ts";
import {
  ConflictError,
  DuplicateError,
  NotFoundError,
  PeriodLockedError,
  UnbalancedJournalError,
  ValidationError,
} from "./errors.ts";

export type AuditAction =
  | "create"
  | "alter"
  | "cancel"
  | "delete"
  | "lock"
  | "unlock"
  | "import"
  | "undo";

export type VoucherType =
  | "sales"
  | "purchase"
  | "credit_note"
  | "debit_note"
  | "receipt"
  | "payment"
  | "journal"
  | "contra"
  | "bill_of_supply";

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

/**
 * Ensures the default workspace (business, owner user, current FY,
 * Tally-style CoA, units, voucher series) is seeded. Safe and idempotent.
 */
export function ensureDefaultWorkspace(db: AppDb, businessId = DEFAULT_BUSINESS_ID): {
  businessId: string;
  businessName: string;
  stateCode: string;
  fyId: string;
  fyLabel: string;
} {
  let biz = db
    .select()
    .from(businesses)
    .where(eq(businesses.id, businessId))
    .get();

  if (!biz) {
    seedChartOfAccounts(db, { businessId });
    biz = db
      .select()
      .from(businesses)
      .where(eq(businesses.id, businessId))
      .get();
  }
  if (!biz) {
    throw new Error(`Failed to initialize default business: ${businessId}`);
  }

  let fy = db
    .select()
    .from(financialYears)
    .where(and(eq(financialYears.businessId, businessId), eq(financialYears.isCurrent, 1)))
    .get();

  if (!fy) {
    const info = getIndianFinancialYearDates(new Date());
    const fyId = `fy_${businessId}_${info.label}`;
    db.insert(financialYears)
      .values({
        id: fyId,
        businessId,
        label: info.label,
        startDate: info.startDate,
        endDate: info.endDate,
        isCurrent: 1,
        isClosed: 0,
        createdAt: new Date().toISOString(),
      })
      .onConflictDoNothing()
      .run();
    fy = db
      .select()
      .from(financialYears)
      .where(eq(financialYears.id, fyId))
      .get();
  }

  return {
    businessId: biz.id,
    businessName: biz.name,
    stateCode: biz.stateCode,
    fyId: fy!.id,
    fyLabel: `FY ${fy!.label}`,
  };
}

/**
 * Resolve or lazily create the Indian financial year (Apr–Mar) matching `isoDate`.
 */
export function resolveFinancialYearForDate(
  db: AppDb,
  businessId: string,
  isoDate: string
): { id: string; label: string; startDate: string; endDate: string } {
  const existing = db
    .select()
    .from(financialYears)
    .where(
      and(
        eq(financialYears.businessId, businessId),
        lte(financialYears.startDate, isoDate),
        gte(financialYears.endDate, isoDate)
      )
    )
    .get();

  if (existing) return existing;

  const parsed = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError(`Invalid date: ${isoDate}`);
  }
  const info = getIndianFinancialYearDates(parsed);
  const id = `fy_${businessId}_${info.label}`;
  db.insert(financialYears)
    .values({
      id,
      businessId,
      label: info.label,
      startDate: info.startDate,
      endDate: info.endDate,
      isCurrent: 0,
      isClosed: 0,
      createdAt: new Date().toISOString(),
    })
    .onConflictDoNothing()
    .run();

  return { id, ...info };
}

/**
 * Fetch a system account by its Tally seed code (e.g. "CASH", "STOCK", "ROUND_OFF").
 * Lazily creates `OPENING_BALANCE_EQUITY` for pre-Fix-1 databases so existing DBs upgrade seamlessly.
 */
export function getAccountByCode(
  db: AppDb,
  businessId: string,
  code: string
) {
  let acc = db
    .select()
    .from(accounts)
    .where(and(eq(accounts.businessId, businessId), eq(accounts.code, code)))
    .get();

  if (!acc && code === "OPENING_BALANCE_EQUITY") {
    const capGrp = db
      .select()
      .from(accountGroups)
      .where(and(eq(accountGroups.businessId, businessId), eq(accountGroups.code, "CAPITAL")))
      .get();
    if (capGrp) {
      const now = new Date().toISOString();
      db.insert(accounts)
        .values({
          id: `acc_${businessId}_OPENING_BALANCE_EQUITY`,
          businessId,
          groupId: capGrp.id,
          code: "OPENING_BALANCE_EQUITY",
          name: "Opening Balance Equity",
          isSystem: 1,
          isPartyLedger: 0,
          isBankAccount: 0,
          openingBalancePaise: 0,
          openingBalanceSide: "cr",
          isActive: 1,
          isDemo: 0,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .run();
      acc = db
        .select()
        .from(accounts)
        .where(and(eq(accounts.businessId, businessId), eq(accounts.code, code)))
        .get();
    }
  }

  if (!acc) {
    throw new NotFoundError(`System account not found for code: ${code}`);
  }
  return acc;
}

/**
 * Write an immutable audit record. Always pass `tx` when inside a DB transaction
 * so audit and data commit atomically.
 */
export function writeAuditLog(
  db: AppDb,
  entry: {
    businessId: string;
    entityType: string;
    entityId: string;
    action: AuditAction;
    actorUserId?: string | null;
    actorName?: string;
    oldValue?: unknown;
    newValue?: unknown;
    reason?: string | null;
  }
): string {
  const id = newId("aud");
  db.insert(auditLogs)
    .values({
      id,
      businessId: entry.businessId,
      entityType: entry.entityType,
      entityId: entry.entityId,
      action: entry.action,
      actorUserId: entry.actorUserId ?? null,
      // Inside the running app the signed-in person is always recorded, whatever the caller passed.
      actorName: globalThis.__currentActorNameHook?.() ?? entry.actorName ?? "Owner",
      oldValueJson: entry.oldValue !== undefined ? JSON.stringify(entry.oldValue) : null,
      newValueJson: entry.newValue !== undefined ? JSON.stringify(entry.newValue) : null,
      reason: entry.reason ?? null,
      createdAt: new Date().toISOString(),
    })
    .run();
  return id;
}

/**
 * Throws PeriodLockedError if `isoDate` falls within any active period lock.
 */
export function assertPeriodOpen(db: AppDb, businessId: string, isoDate: string): void {
  const lock = db
    .select()
    .from(periodLocks)
    .where(
      and(
        eq(periodLocks.businessId, businessId),
        eq(periodLocks.isLocked, 1),
        lte(periodLocks.fromDate, isoDate),
        gte(periodLocks.toDate, isoDate)
      )
    )
    .get();

  if (lock) {
    throw new PeriodLockedError(isoDate, lock.fromDate, lock.toDate);
  }
}

/**
 * Enforces P5 date guards:
 * 1) Never allows dates earlier than the business's "books begin from" date.
 * 2) When `enforceUnusualDate` is true and `confirmUnusualDate` is false, requires explicit confirmation
 *    for dates outside the current financial year or more than 60 days ahead of today.
 */
export function assertVoucherDateAllowed(
  db: AppDb,
  businessId: string,
  isoDate: string,
  options?: { enforceUnusualDate?: boolean; confirmUnusualDate?: boolean }
): void {
  const row = db
    .select({ valueJson: settings.valueJson })
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, "books_begin_from")))
    .get();
  if (row) {
    try {
      const parsed = JSON.parse(row.valueJson) as { date?: string | null };
      if (parsed?.date && isoDate < parsed.date) {
        const dd = `${parsed.date.slice(8, 10)}/${parsed.date.slice(5, 7)}/${parsed.date.slice(0, 4)}`;
        throw new ValidationError(`Date cannot be earlier than your books begin from date (${dd}).`);
      }
    } catch (err) {
      if (err instanceof ValidationError) throw err;
    }
  }

  if (options?.enforceUnusualDate && !options?.confirmUnusualDate) {
    const check = checkUnusualVoucherDate(isoDate);
    if (check.unusual) {
      const err = new ConflictError(
        check.reason ?? "This date is outside the normal range. Confirm to save with this date."
      );
      (err as unknown as { code: string }).code = "DATE_CONFIRM_REQUIRED";
      throw err;
    }
  }
}

export function lockPeriod(
  db: AppDb,
  input: {
    businessId: string;
    fromDate: string;
    toDate: string;
    reason?: string;
    actorName?: string;
  }
) {
  if (input.fromDate > input.toDate) {
    throw new ValidationError("Lock fromDate cannot be after toDate");
  }
  return db.transaction((tx) => {
    const id = newId("lock");
    const now = new Date().toISOString();
    tx.insert(periodLocks)
      .values({
        id,
        businessId: input.businessId,
        fromDate: input.fromDate,
        toDate: input.toDate,
        isLocked: 1,
        reason: input.reason ?? null,
        lockedBy: input.actorName ?? "Owner",
        lockedAt: now,
      })
      .run();

    writeAuditLog(tx as unknown as AppDb, {
      businessId: input.businessId,
      entityType: "period_lock",
      entityId: id,
      action: "lock",
      actorName: input.actorName ?? "Owner",
      newValue: { fromDate: input.fromDate, toDate: input.toDate, reason: input.reason ?? null },
      reason: input.reason ?? null,
    });
    return tx.select().from(periodLocks).where(eq(periodLocks.id, id)).get()!;
  });
}

export function unlockPeriod(
  db: AppDb,
  input: { businessId: string; lockId: string; reason?: string; actorName?: string }
) {
  return db.transaction((tx) => {
    const existing = tx
      .select()
      .from(periodLocks)
      .where(and(eq(periodLocks.id, input.lockId), eq(periodLocks.businessId, input.businessId)))
      .get();
    if (!existing) {
      throw new NotFoundError("Period lock not found");
    }
    tx.update(periodLocks)
      .set({ isLocked: 0 })
      .where(eq(periodLocks.id, existing.id))
      .run();

    writeAuditLog(tx as unknown as AppDb, {
      businessId: input.businessId,
      entityType: "period_lock",
      entityId: existing.id,
      action: "unlock",
      actorName: input.actorName ?? "Owner",
      oldValue: { isLocked: existing.isLocked, fromDate: existing.fromDate, toDate: existing.toDate },
      newValue: { isLocked: 0 },
      reason: input.reason ?? null,
    });
    return tx.select().from(periodLocks).where(eq(periodLocks.id, existing.id)).get()!;
  });
}

/**
 * Validate double-entry journal lines and return total debit/credit in paise.
 * Throws ValidationError or UnbalancedJournalError if any invariant fails.
 */
export interface JournalLineInput {
  accountId: string;
  partyId?: string | null;
  debitPaise: number;
  creditPaise: number;
  narration?: string | null;
}

export function validateBalancedJournal(lines: readonly JournalLineInput[]): {
  totalDebitPaise: number;
  totalCreditPaise: number;
} {
  if (lines.length < 2) {
    throw new ValidationError("A posting voucher must have at least two journal lines.");
  }

  let totalDebitPaise = 0;
  let totalCreditPaise = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    assertAmountInRange(line.debitPaise, `Line ${i + 1} debit`);
    assertAmountInRange(line.creditPaise, `Line ${i + 1} credit`);

    if (line.debitPaise < 0 || line.creditPaise < 0) {
      throw new ValidationError("Journal debit and credit amounts must be non-negative.");
    }
    if (line.debitPaise > 0 && line.creditPaise > 0) {
      throw new ValidationError("A single journal line cannot have both debit and credit > 0.");
    }
    if (line.debitPaise === 0 && line.creditPaise === 0) {
      throw new ValidationError("Journal line must have a non-zero debit or credit amount.");
    }
    totalDebitPaise += line.debitPaise;
    totalCreditPaise += line.creditPaise;
  }
  assertAmountInRange(totalDebitPaise, "Voucher total");

  if (totalDebitPaise !== totalCreditPaise) {
    throw new UnbalancedJournalError(totalDebitPaise, totalCreditPaise);
  }
  if (totalDebitPaise === 0) {
    throw new ValidationError("Total voucher amount must be greater than zero.");
  }

  return { totalDebitPaise, totalCreditPaise };
}

/**
 * Reserve the next voucher number from a series (inside an active transaction).
 */
export function allocateNextVoucherNumber(
  db: AppDb,
  businessId: string,
  voucherType: VoucherType,
  financialYearId: string,
  seriesId?: string | null
): { seriesId: string; voucherNumber: string } {
  const series = db
    .select()
    .from(voucherSeries)
    .where(
      and(
        eq(voucherSeries.businessId, businessId),
        eq(voucherSeries.voucherType, voucherType),
        seriesId ? eq(voucherSeries.id, seriesId) : eq(voucherSeries.isDefault, 1),
        eq(voucherSeries.isActive, 1)
      )
    )
    .get();

  if (!series) {
    throw new NotFoundError(`Default voucher series missing for type: ${voucherType}`);
  }

  let candidateNum = series.nextNumber;
  if (series.resetPolicy === "fy") {
    // P4: restart numbering per financial year, per voucher type and series (O(1) SQL lookup, works on both db & tx)
    const prefix = series.prefix;
    const suffix = series.suffix;
    // The highest number of this series in this year, read as a number. Only numbers that start
    // with the series' prefix, end with its suffix and have digits in between are counted, so a
    // number typed by hand with extra zeros (INV/000001), a longer number (INV/12345) and another
    // series' numbers are all handled the same way.
    // B4: that search reads every voucher of the kind, so it grew with the books. The last number
    // given out is kept in one row and trusted while the voucher carrying it is still there; the
    // search runs only the first time in a year, or after that voucher was removed.
    const counter = sqliteOf(db).prepare("SELECT last_number AS n FROM voucher_counters WHERE series_id = ? AND financial_year_id = ?").get(series.id, financialYearId) as { n: number } | undefined;
    const counterHolds =
      counter !== undefined &&
      Boolean(
        sqliteOf(db)
          .prepare("SELECT 1 FROM vouchers WHERE business_id = ? AND voucher_number = ? AND voucher_type = ? AND financial_year_id = ? LIMIT 1")
          .get(businessId, `${prefix}${String(counter.n).padStart(series.padding, "0")}${suffix}`, voucherType, financialYearId)
      );
    const inner = sql`substr(${vouchers.voucherNumber}, ${prefix.length + 1}, length(${vouchers.voucherNumber}) - ${prefix.length + suffix.length})`;
    const top = counterHolds ? { n: counter!.n } : db
      .select({ n: sql<number | null>`MAX(CAST(${inner} AS INTEGER))` })
      .from(vouchers)
      .where(
        and(
          eq(vouchers.businessId, businessId),
          eq(vouchers.voucherType, voucherType),
          eq(vouchers.financialYearId, financialYearId),
          sql`length(${vouchers.voucherNumber}) > ${prefix.length + suffix.length}`,
          sql`substr(${vouchers.voucherNumber}, 1, ${prefix.length}) = ${prefix}`,
          sql`substr(${vouchers.voucherNumber}, length(${vouchers.voucherNumber}) - ${suffix.length} + 1) = ${suffix}`,
          sql`${inner} NOT GLOB '*[^0-9]*'`,
          sql`length(${inner}) <= 12`
        )
      )
      .get();
    const maxNum = Number(top?.n ?? 0);
    // With yearly restart, the series' saved number is where each year starts from
    candidateNum = Math.max(maxNum + 1, series.nextNumber);
  }

  let formatted = "";
  // Loop defensively to avoid collision with manually entered numbers
  for (let attempt = 0; attempt < 10000; attempt++) {
    formatted = `${series.prefix}${String(candidateNum).padStart(series.padding, "0")}${series.suffix}`;
    const clash = db
      .select({ id: vouchers.id })
      .from(vouchers)
      .where(
        and(
          eq(vouchers.businessId, businessId),
          eq(vouchers.voucherType, voucherType),
          eq(vouchers.financialYearId, financialYearId),
          eq(vouchers.voucherNumber, formatted)
        )
      )
      .get();
    if (!clash) break;
    candidateNum += 1;
  }

  if (series.resetPolicy === "never") {
    db.update(voucherSeries)
      .set({ nextNumber: candidateNum + 1 })
      .where(eq(voucherSeries.id, series.id))
      .run();
  } else {
    sqliteOf(db)
      .prepare("INSERT INTO voucher_counters (series_id, financial_year_id, last_number) VALUES (?, ?, ?) ON CONFLICT (series_id, financial_year_id) DO UPDATE SET last_number = excluded.last_number")
      .run(series.id, financialYearId, candidateNum);
  }

  return { seriesId: series.id, voucherNumber: formatted };
}

/**
 * A number typed by hand that fits a series moves that series on, so the next automatic number
 * follows it (as it did when the highest number was searched for on every save).
 */
export function noteTypedVoucherNumber(db: AppDb, businessId: string, voucherType: VoucherType, financialYearId: string, voucherNumber: string): void {
  const sqlite = sqliteOf(db);
  const all = sqlite.prepare("SELECT id, prefix, suffix, padding FROM voucher_series WHERE business_id = ? AND voucher_type = ? AND reset_policy = 'fy'").all(businessId, voucherType) as Array<{ id: string; prefix: string; suffix: string; padding: number }>;
  for (const s of all) {
    if (voucherNumber.length <= s.prefix.length + s.suffix.length || !voucherNumber.startsWith(s.prefix) || !voucherNumber.endsWith(s.suffix)) continue;
    const inner = voucherNumber.slice(s.prefix.length, voucherNumber.length - s.suffix.length);
    if (!/^\d{1,12}$/.test(inner)) continue;
    // Only where it is written the way the series writes it: then the counter still names a real voucher.
    if (`${s.prefix}${String(Number(inner)).padStart(s.padding, "0")}${s.suffix}` !== voucherNumber) {
      sqlite.prepare("DELETE FROM voucher_counters WHERE series_id = ? AND financial_year_id = ?").run(s.id, financialYearId);
      continue;
    }
    sqlite.prepare("UPDATE voucher_counters SET last_number = ? WHERE series_id = ? AND financial_year_id = ? AND last_number < ?").run(Number(inner), s.id, financialYearId, Number(inner));
  }
}

export interface PostJournalVoucherInput {
  businessId: string;
  voucherType: VoucherType;
  voucherDate: string; // YYYY-MM-DD
  voucherNumber?: string;
  /** Numbering series to take the next number from; the default series when not given. */
  seriesId?: string | null;
  partyId?: string | null;
  narration?: string | null;
  sourceType?: "manual" | "bank_import" | "bill_import" | "opening";
  sourceBatchId?: string | null;
  idempotencyKey?: string | null;
  actorName?: string;
  isDemo?: boolean;
  enforceDateGuard?: boolean;
  confirmUnusualDate?: boolean;
  /** When set, an entry that takes Cash below zero is asked about or refused (B2). */
  cashGuard?: { confirm?: boolean; check: (db: AppDb, businessId: string, voucherDate: string, lines: readonly JournalLineInput[], confirm?: boolean) => void };
  lines: readonly JournalLineInput[];
}

/**
 * Atomically posts a balanced journal voucher with period-lock enforcement,
 * idempotency protection, unique voucher numbering, and audit log entry.
 */
export function postJournalVoucher(db: AppDb, input: PostJournalVoucherInput) {
  const { totalDebitPaise } = validateBalancedJournal(input.lines);

  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;

    // Idempotency return if already posted (cancelled vouchers never satisfy an idempotency key)
    if (input.idempotencyKey) {
      const existingByKey = tdb
        .select()
        .from(vouchers)
        .where(
          and(
            eq(vouchers.idempotencyKey, input.idempotencyKey),
            ne(vouchers.status, "cancelled")
          )
        )
        .get();
      if (existingByKey) return existingByKey;
    }

    assertValidIsoDate(input.voucherDate, "Voucher date");
    assertVoucherDateAllowed(tdb, input.businessId, input.voucherDate, {
      enforceUnusualDate: input.enforceDateGuard,
      confirmUnusualDate: input.confirmUnusualDate,
    });
    assertPeriodOpen(tdb, input.businessId, input.voucherDate);
    const fy = resolveFinancialYearForDate(tdb, input.businessId, input.voucherDate);

    let seriesId: string | null = null;
    let voucherNumber = input.voucherNumber?.trim();
    if (!voucherNumber) {
      const allocated = allocateNextVoucherNumber(
        tdb,
        input.businessId,
        input.voucherType,
        fy.id,
        input.seriesId
      );
      seriesId = allocated.seriesId;
      voucherNumber = allocated.voucherNumber;
    } else {
      const dup = tdb
        .select({ id: vouchers.id })
        .from(vouchers)
        .where(
          and(
            eq(vouchers.businessId, input.businessId),
            eq(vouchers.voucherType, input.voucherType),
            eq(vouchers.financialYearId, fy.id),
            eq(vouchers.voucherNumber, voucherNumber)
          )
        )
        .get();
      if (dup) {
        throw new DuplicateError(`Voucher number "${voucherNumber}" already exists in FY ${fy.label}.`);
      }
      noteTypedVoucherNumber(tdb, input.businessId, input.voucherType, fy.id, voucherNumber);
    }

    const now = new Date().toISOString();
    const voucherId = newId("vch");

    tdb
      .insert(vouchers)
      .values({
        id: voucherId,
        businessId: input.businessId,
        financialYearId: fy.id,
        seriesId,
        voucherType: input.voucherType,
        voucherNumber,
        voucherDate: input.voucherDate,
        partyId: input.partyId ?? null,
        subtotalPaise: totalDebitPaise,
        taxableTotalPaise: totalDebitPaise,
        grandTotalPaise: totalDebitPaise,
        status: "posted",
        narration: input.narration ?? null,
        sourceType: input.sourceType ?? "manual",
        sourceBatchId: input.sourceBatchId ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        isDemo: input.isDemo ? 1 : 0,
        createdBy: input.actorName ?? "Owner",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    for (const line of input.lines) {
      tdb
        .insert(journalLines)
        .values({
          id: newId("jnl"),
          businessId: input.businessId,
          voucherId,
          accountId: line.accountId,
          partyId: line.partyId ?? null,
          lineDate: input.voucherDate,
          debitPaise: line.debitPaise,
          creditPaise: line.creditPaise,
          narration: line.narration ?? input.narration ?? null,
          isReversal: 0,
          createdAt: now,
        })
        .run();
    }

    input.cashGuard?.check(tdb, input.businessId, input.voucherDate, input.lines, input.cashGuard.confirm);
    searchIndexTick(sqliteOf(tdb));

    const created = tdb
      .select()
      .from(vouchers)
      .where(eq(vouchers.id, voucherId))
      .get()!;

    writeAuditLog(tdb, {
      businessId: input.businessId,
      entityType: "voucher",
      entityId: voucherId,
      action: "create",
      actorName: input.actorName ?? "Owner",
      newValue: {
        voucherNumber,
        voucherType: input.voucherType,
        voucherDate: input.voucherDate,
        grandTotalPaise: totalDebitPaise,
        lines: input.lines,
      },
    });

    return created;
  });
}

/**
 * Cancels a posted voucher WITHOUT deleting it:
 * - Retains its voucher number (cannot be silently reused)
 * - Posts reversing journal lines (Dr/Cr swapped, `isReversal = 1`)
 * - Reverses any linked stock movements and recalculates affected items
 * - Writes an audit log record
 */
export function cancelVoucher(
  db: AppDb,
  input: {
    businessId: string;
    voucherId: string;
    reason?: string;
    actorName?: string;
    confirmNegativeStock?: boolean;
  }
) {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const voucher = tdb
      .select()
      .from(vouchers)
      .where(and(eq(vouchers.id, input.voucherId), eq(vouchers.businessId, input.businessId)))
      .get();

    if (!voucher) {
      throw new NotFoundError("Voucher not found");
    }
    if (voucher.status === "cancelled") {
      throw new ConflictError(`Voucher ${voucher.voucherNumber} is already cancelled.`);
    }

    assertPeriodOpen(tdb, input.businessId, voucher.voucherDate);

    const now = new Date().toISOString();
    const existingJournal = tdb
      .select()
      .from(journalLines)
      .where(and(eq(journalLines.voucherId, voucher.id), eq(journalLines.isReversal, 0)))
      .all();

    // Reverse every non-reversal journal line inside the same voucher
    for (const jl of existingJournal) {
      tdb
        .insert(journalLines)
        .values({
          id: newId("jnl"),
          businessId: input.businessId,
          voucherId: voucher.id,
          accountId: jl.accountId,
          partyId: jl.partyId,
          lineDate: jl.lineDate,
          debitPaise: jl.creditPaise,
          creditPaise: jl.debitPaise,
          narration: `Reversal of cancelled ${voucher.voucherNumber}${input.reason ? `: ${input.reason}` : ""}`,
          isReversal: 1,
          createdAt: now,
        })
        .run();
    }

    // Mark any stock movements from this voucher as reversed and recalc affected items
    const affectedMovements = tdb
      .select()
      .from(stockMovements)
      .where(eq(stockMovements.voucherId, voucher.id))
      .all();

    if (affectedMovements.length > 0) {
      tdb
        .update(stockMovements)
        .set({ isReversed: 1 })
        .where(eq(stockMovements.voucherId, voucher.id))
        .run();

      const itemIds = new Set(affectedMovements.map((m) => m.itemId));
      const minDateByItem = new Map<string, string>();
      for (const m of affectedMovements) {
        const cur = minDateByItem.get(m.itemId);
        if (!cur || m.movementDate < cur) minDateByItem.set(m.itemId, m.movementDate);
      }
      for (const itemId of itemIds) {
        const recalc = recalculateAndPersistItemStock(tdb, input.businessId, itemId, {
          fromDate: minDateByItem.get(itemId),
          confirmNegativeStock: input.confirmNegativeStock,
        });
        syncStockJournalLinesForItem(tdb, input.businessId, itemId, recalc.changedVoucherIds);
      }
    }

    tdb
      .update(vouchers)
      .set({
        status: "cancelled",
        // Release the unique idempotency key so re-posting after undo/cancel creates a live voucher
        idempotencyKey: null,
        cancelledBy: input.actorName ?? "Owner",
        cancelledAt: now,
        cancelReason: input.reason ?? null,
        updatedAt: now,
      })
      .where(eq(vouchers.id, voucher.id))
      .run();
    // Use once / issue then use: a cancelled bill frees the document numbers it used.
    settleVoucherNumbers(sqliteOf(tdb), input.businessId, voucher.id);

    writeAuditLog(tdb, {
      businessId: input.businessId,
      entityType: "voucher",
      entityId: voucher.id,
      action: "cancel",
      actorName: input.actorName ?? "Owner",
      oldValue: {
        status: voucher.status,
        voucherNumber: voucher.voucherNumber,
        idempotencyKey: voucher.idempotencyKey,
      },
      newValue: { status: "cancelled", voucherNumber: voucher.voucherNumber },
      reason: input.reason ?? null,
    });

    return tdb.select().from(vouchers).where(eq(vouchers.id, voucher.id)).get()!;
  });
}

/**
 * Replays an item's stock movement history in deterministic order (incrementally from
 * `options.fromDate` when supplied), persists ONLY changed rows, and returns the
 * voucher IDs whose computed value or COGS actually changed.
 *
 * For `sales_return` movements whose voucher does NOT reference a specific sale
 * invoice, `unitRateTenK` is passed as `0` so the return always re-enters at the
 * current recalculated weighted-average cost (never selling price).
 */
export function recalculateAndPersistItemStock(
  db: AppDb,
  businessId: string,
  itemId: string,
  options?: {
    fromDate?: string;
    /** The user's "yes, go negative", for a business whose policy is Warn. */
    confirmNegativeStock?: boolean;
    /** The lowest stock this item reached before the change, when rows were removed before this call (an edit). */
    priorFloorMilli?: number;
    /** The user's yes to selling a lot past its expiry date, or buying one that had already expired. */
    allowExpired?: boolean;
  }
): {
  finalQtyMilli: number;
  finalValuePaise: number;
  finalAvgCostTenK: number;
  hasNegativeStock: boolean;
  changedVoucherIds: string[];
} {
  // Tracked fields: every change of stock passes here, so the item's stock by lot, number, kind
  // and place is brought in step, and what the fields' jobs do not allow is refused, in the same
  // save. It runs first, so a shortage is reported for the lot or place that is short.
  settleItem(sqliteOf(db), businessId, itemId, { confirmNegativeStock: options?.confirmNegativeStock, allowExpired: options?.allowExpired });

  let initialState:
    | {
        runningQtyMilli: number;
        runningValuePaise: number;
        runningAvgCostTenK: number;
        hasNegativeStock: boolean;
      }
    | undefined;

  if (options?.fromDate) {
    const prev = db
      .select({
        runningQtyMilli: stockMovements.runningQtyMilli,
        runningValuePaise: stockMovements.runningValuePaise,
        runningAvgCostTenK: stockMovements.runningAvgCostTenK,
      })
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.businessId, businessId),
          eq(stockMovements.itemId, itemId),
          lt(stockMovements.movementDate, options.fromDate)
        )
      )
      .orderBy(
        desc(stockMovements.movementDate),
        desc(stockMovements.movementSeq),
        desc(stockMovements.id)
      )
      .limit(1)
      .get();

    if (prev) {
      initialState = {
        runningQtyMilli: prev.runningQtyMilli,
        runningValuePaise: prev.runningValuePaise,
        runningAvgCostTenK: prev.runningAvgCostTenK,
        hasNegativeStock: prev.runningQtyMilli < 0,
      };
    }
  }

  const rows = db
    .select()
    .from(stockMovements)
    .where(
      options?.fromDate
        ? and(
            eq(stockMovements.businessId, businessId),
            eq(stockMovements.itemId, itemId),
            gte(stockMovements.movementDate, options.fromDate)
          )
        : and(eq(stockMovements.businessId, businessId), eq(stockMovements.itemId, itemId))
    )
    .orderBy(
      asc(stockMovements.movementDate),
      asc(stockMovements.movementSeq),
      asc(stockMovements.id)
    )
    .all();

  const rowById = new Map(rows.map((r) => [r.id, r]));
  const refVoucherById = new Map<string, string | null>();
  for (const r of rows) {
    if (r.movementType === "sales_return" && r.voucherId && !refVoucherById.has(r.voucherId)) {
      const v = db
        .select({ ref: vouchers.referenceVoucherId })
        .from(vouchers)
        .where(eq(vouchers.id, r.voucherId))
        .get();
      refVoucherById.set(r.voucherId, v?.ref ?? null);
    }
  }

  const recalc = recalculateStockTimeline(
    rows.map((r) => {
      const isSalesReturn = r.movementType === "sales_return";
      const hasRefCost = isSalesReturn && Boolean(r.voucherId && refVoucherById.get(r.voucherId));
      return {
        id: r.id,
        movementType: r.movementType as StockMovementType,
        movementDate: r.movementDate,
        movementSeq: r.movementSeq,
        qtyMilli: r.qtyMilli,
        unitRateTenK: isSalesReturn && !hasRefCost ? 0 : r.unitRateTenK,
        valuePaise: r.valuePaise,
        hasRefCost,
        isReversed: r.isReversed === 1,
      };
    }),
    initialState
  );

  // Round 6 A2: the one place that decides whether stock may go below zero. Every route that moves
  // stock ends here, inside its own save, so the server decides and not the screen. The lowest
  // point the item reaches from the entry's date onward is compared with the lowest point it
  // reached before: a save that takes stock further below zero is refused (Block), or needs the
  // user's "yes, go negative" (Warn). Books that were already negative can still be corrected.
  const floorBefore = Math.min(options?.priorFloorMilli ?? 0, initialState?.runningQtyMilli ?? 0, ...rows.map((r) => r.runningQtyMilli));
  const floorAfter = Math.min(initialState?.runningQtyMilli ?? 0, ...recalc.timeline.map((t) => t.runningQtyMilli));
  if (floorAfter < 0 && floorAfter < floorBefore) {
    const biz = db.select({ policy: businesses.negativeStockPolicy }).from(businesses).where(eq(businesses.id, businessId)).get();
    const policy = biz?.policy ?? "warn";
    if (policy !== "allow" && !(policy === "warn" && options?.confirmNegativeStock)) {
      const item = db.select({ name: items.name, qty: items.currentQtyMilli }).from(items).where(eq(items.id, itemId)).get();
      const fmt = (milli: number) => String(Math.round(milli) / 1000);
      const available = Math.max(0, item?.qty ?? 0);
      const text = `Not enough stock of ${item?.name ?? "this item"}: ${fmt(available)} in stock, and this would leave it ${fmt(-floorAfter)} short${options?.fromDate ? " on or after the date of this entry" : ""}.`;
      if (policy === "block") throw new ValidationError(`${text} Selling or returning more than you have is blocked in Settings.`);
      const err = new ConflictError(`${text} Confirm to save anyway.`);
      (err as unknown as { code: string }).code = "NEGATIVE_STOCK_CONFIRM";
      throw err;
    }
  }

  const changedVoucherIdSet = new Set<string>();
  for (const snap of recalc.timeline) {
    const prev = rowById.get(snap.id);
    if (
      prev &&
      prev.unitRateTenK === snap.unitRateTenK &&
      prev.valuePaise === snap.valuePaise &&
      prev.runningQtyMilli === snap.runningQtyMilli &&
      prev.runningValuePaise === snap.runningValuePaise &&
      prev.runningAvgCostTenK === snap.runningAvgCostTenK &&
      prev.cogsPaise === snap.cogsPaise
    ) {
      continue;
    }

    if (
      prev &&
      prev.voucherId &&
      prev.isReversed === 0 &&
      (prev.cogsPaise !== snap.cogsPaise || prev.valuePaise !== snap.valuePaise)
    ) {
      changedVoucherIdSet.add(prev.voucherId);
    }

    db.update(stockMovements)
      .set({
        unitRateTenK: snap.unitRateTenK,
        valuePaise: snap.valuePaise,
        runningQtyMilli: snap.runningQtyMilli,
        runningValuePaise: snap.runningValuePaise,
        runningAvgCostTenK: snap.runningAvgCostTenK,
        cogsPaise: snap.cogsPaise,
      })
      .where(eq(stockMovements.id, snap.id))
      .run();
  }

  db.update(items)
    .set({
      currentQtyMilli: recalc.finalQtyMilli,
      avgCostTenK: recalc.finalAvgCostTenK,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(items.id, itemId))
    .run();

  return {
    finalQtyMilli: recalc.finalQtyMilli,
    finalValuePaise: recalc.finalValuePaise,
    finalAvgCostTenK: recalc.finalAvgCostTenK,
    hasNegativeStock: recalc.hasNegativeStock,
    changedVoucherIds: [...changedVoucherIdSet],
  };
}

/** The lowest stock an item has reached (0 when it never went below). Read before an edit removes its old rows. */
export function stockFloorMilli(db: AppDb, businessId: string, itemId: string): number {
  const row = db
    .select({ floor: sql<number>`COALESCE(MIN(${stockMovements.runningQtyMilli}), 0)` })
    .from(stockMovements)
    .where(and(eq(stockMovements.businessId, businessId), eq(stockMovements.itemId, itemId)))
    .get();
  return Math.min(0, Number(row?.floor ?? 0));
}

/**
 * Synchronizes COGS / Stock-in-Hand journal lines for live (posted) vouchers
 * touched by an item's stock movements (`sales`, `credit_note`, `adjustment_out`)
 * whenever a back-dated entry or cancellation changes weighted-average cost.
 *
 * When `onlyVoucherIds` is provided, only those vouchers are inspected and updated
 * (O(changed) instead of O(history)).
 */
export function syncStockJournalLinesForItem(
  db: AppDb,
  businessId: string,
  itemId: string,
  onlyVoucherIds?: readonly string[]
): void {
  let voucherIds: string[];
  if (onlyVoucherIds !== undefined) {
    voucherIds = [...new Set(onlyVoucherIds.filter(Boolean))];
    if (voucherIds.length === 0) return;
  } else {
    const activeMovs = db
      .select({ voucherId: stockMovements.voucherId })
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.businessId, businessId),
          eq(stockMovements.itemId, itemId),
          eq(stockMovements.isReversed, 0)
        )
      )
      .all();

    voucherIds = [
      ...new Set(activeMovs.map((m) => m.voucherId).filter((id): id is string => Boolean(id))),
    ];
    if (voucherIds.length === 0) return;
  }

  const cogsAcc = getAccountByCode(db, businessId, "COGS");
  const stockAcc = getAccountByCode(db, businessId, "STOCK");
  const adjAcc = getAccountByCode(db, businessId, "STOCK_ADJ");

  for (const vId of voucherIds) {
    const voucher = db
      .select({ id: vouchers.id, voucherType: vouchers.voucherType, voucherDate: vouchers.voucherDate, voucherNumber: vouchers.voucherNumber, status: vouchers.status })
      .from(vouchers)
      .where(eq(vouchers.id, vId))
      .get();
    if (!voucher || voucher.status !== "posted") continue;

    const vMovs = db
      .select()
      .from(stockMovements)
      .where(and(eq(stockMovements.voucherId, vId), eq(stockMovements.isReversed, 0)))
      .all();

    const now = new Date().toISOString();

    if (voucher.voucherType === "sales" || voucher.voucherType === "bill_of_supply") {
      const saleMovs = vMovs.filter((m) => m.movementType === "sale");
      const newTotalCogs = saleMovs.reduce((sum, m) => sum + m.cogsPaise, 0);

      for (const m of saleMovs) {
        if (m.voucherLineId) {
          db.update(voucherLines)
            .set({ cogsPaise: m.cogsPaise })
            .where(eq(voucherLines.id, m.voucherLineId))
            .run();
        }
      }

      const existingJl = db
        .select()
        .from(journalLines)
        .where(and(eq(journalLines.voucherId, vId), eq(journalLines.isReversal, 0)))
        .all();
      const cogsDrLine = existingJl.find((l) => l.accountId === cogsAcc.id && l.debitPaise > 0);
      const stockCrLine = existingJl.find((l) => l.accountId === stockAcc.id && l.creditPaise > 0);

      if (cogsDrLine && stockCrLine) {
        if (cogsDrLine.debitPaise !== newTotalCogs) {
          db.update(journalLines)
            .set({ debitPaise: newTotalCogs })
            .where(eq(journalLines.id, cogsDrLine.id))
            .run();
          db.update(journalLines)
            .set({ creditPaise: newTotalCogs })
            .where(eq(journalLines.id, stockCrLine.id))
            .run();
        }
      } else if (newTotalCogs > 0) {
        db.insert(journalLines)
          .values({
            id: newId("jnl"),
            businessId,
            voucherId: vId,
            accountId: cogsAcc.id,
            partyId: null,
            lineDate: voucher.voucherDate,
            debitPaise: newTotalCogs,
            creditPaise: 0,
            narration: `COGS ${voucher.voucherNumber}`,
            isReversal: 0,
            createdAt: now,
          })
          .run();
        db.insert(journalLines)
          .values({
            id: newId("jnl"),
            businessId,
            voucherId: vId,
            accountId: stockAcc.id,
            partyId: null,
            lineDate: voucher.voucherDate,
            debitPaise: 0,
            creditPaise: newTotalCogs,
            narration: `Stock out ${voucher.voucherNumber}`,
            isReversal: 0,
            createdAt: now,
          })
          .run();
      }
    } else if (voucher.voucherType === "credit_note") {
      const retMovs = vMovs.filter((m) => m.movementType === "sales_return");
      const newReturnVal = retMovs.reduce((sum, m) => sum + m.valuePaise, 0);

      const existingJl = db
        .select()
        .from(journalLines)
        .where(and(eq(journalLines.voucherId, vId), eq(journalLines.isReversal, 0)))
        .all();
      const stockDrLine = existingJl.find((l) => l.accountId === stockAcc.id && l.debitPaise > 0);
      const cogsCrLine = existingJl.find((l) => l.accountId === cogsAcc.id && l.creditPaise > 0);

      if (stockDrLine && cogsCrLine) {
        if (stockDrLine.debitPaise !== newReturnVal) {
          db.update(journalLines)
            .set({ debitPaise: newReturnVal })
            .where(eq(journalLines.id, stockDrLine.id))
            .run();
          db.update(journalLines)
            .set({ creditPaise: newReturnVal })
            .where(eq(journalLines.id, cogsCrLine.id))
            .run();
        }
      } else if (newReturnVal > 0) {
        db.insert(journalLines)
          .values({
            id: newId("jnl"),
            businessId,
            voucherId: vId,
            accountId: stockAcc.id,
            partyId: null,
            lineDate: voucher.voucherDate,
            debitPaise: newReturnVal,
            creditPaise: 0,
            narration: `Sales return stock in ${voucher.voucherNumber}`,
            isReversal: 0,
            createdAt: now,
          })
          .run();
        db.insert(journalLines)
          .values({
            id: newId("jnl"),
            businessId,
            voucherId: vId,
            accountId: cogsAcc.id,
            partyId: null,
            lineDate: voucher.voucherDate,
            debitPaise: 0,
            creditPaise: newReturnVal,
            narration: `COGS reversal ${voucher.voucherNumber}`,
            isReversal: 0,
            createdAt: now,
          })
          .run();
      }
    } else if (voucher.voucherType === "journal") {
      // Sync manual decrease stock adjustment vouchers if avg cost changed
      const adjOutMovs = vMovs.filter((m) => m.movementType === "adjustment_out");
      if (adjOutMovs.length > 0) {
        const newVal = adjOutMovs.reduce((sum, m) => sum + m.valuePaise, 0);
        const existingJl = db
          .select()
          .from(journalLines)
          .where(and(eq(journalLines.voucherId, vId), eq(journalLines.isReversal, 0)))
          .all();
        const adjDrLine = existingJl.find((l) => l.accountId === adjAcc.id && l.debitPaise > 0);
        const stockCrLine = existingJl.find((l) => l.accountId === stockAcc.id && l.creditPaise > 0);
        if (adjDrLine && stockCrLine && adjDrLine.debitPaise !== newVal) {
          db.update(journalLines)
            .set({ debitPaise: newVal })
            .where(eq(journalLines.id, adjDrLine.id))
            .run();
          db.update(journalLines)
            .set({ creditPaise: newVal })
            .where(eq(journalLines.id, stockCrLine.id))
            .run();
        }
      }
    }
  }
}

export interface LedgerEntryRow {
  id: string;
  date: string;
  voucherId: string;
  voucherType: string;
  voucherNumber: string;
  voucherStatus: string;
  narration: string;
  debitPaise: number;
  creditPaise: number;
  runningBalancePaise: number;
  runningBalanceSide: "dr" | "cr";
  isReversal: boolean;
}

export interface AccountLedgerResult {
  accountId: string;
  accountName: string;
  accountCode: string;
  openingBalancePaise: number;
  openingBalanceSide: "dr" | "cr";
  totalDebitPaise: number;
  totalCreditPaise: number;
  closingBalancePaise: number;
  closingBalanceSide: "dr" | "cr";
  totalCount: number;
  page: number;
  pageSize: number;
  entries: LedgerEntryRow[];
}

/**
 * Computes a Tally-style ledger for any account (including party and bank ledgers)
 * using SQL aggregates for opening and period totals, with optional server-side paging.
 */
export function getAccountLedger(
  db: AppDb,
  input: {
    businessId: string;
    accountId: string;
    fromDate?: string;
    toDate?: string;
    page?: number;
    pageSize?: number;
  }
): AccountLedgerResult {
  const account = db
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, input.accountId), eq(accounts.businessId, input.businessId)))
    .get();
  if (!account) {
    throw new NotFoundError("Account ledger not found");
  }

  let openingSigned = toSignedDrMinusCr(
    account.openingBalancePaise,
    account.openingBalanceSide as "dr" | "cr"
  );

  // SQL sum of all transactions strictly before fromDate
  if (input.fromDate) {
    const preSum = db
      .select({
        net: sql<number>`COALESCE(SUM(${journalLines.debitPaise} - ${journalLines.creditPaise}), 0)`,
      })
      .from(journalLines)
      .where(
        and(
          eq(journalLines.businessId, input.businessId),
          eq(journalLines.accountId, input.accountId),
          lt(journalLines.lineDate, input.fromDate)
        )
      )
      .get();
    openingSigned += Number(preSum?.net ?? 0);
  }

  const periodWhere = [
    eq(journalLines.businessId, input.businessId),
    eq(journalLines.accountId, input.accountId),
  ];
  if (input.fromDate) periodWhere.push(gte(journalLines.lineDate, input.fromDate));
  if (input.toDate) periodWhere.push(lte(journalLines.lineDate, input.toDate));

  // SQL aggregate for total debit, credit, and row count in period
  const periodAgg = db
    .select({
      cnt: sql<number>`COUNT(*)`,
      dr: sql<number>`COALESCE(SUM(${journalLines.debitPaise}), 0)`,
      cr: sql<number>`COALESCE(SUM(${journalLines.creditPaise}), 0)`,
    })
    .from(journalLines)
    .where(and(...periodWhere))
    .get();

  const totalCount = Number(periodAgg?.cnt ?? 0);
  const periodDebit = Number(periodAgg?.dr ?? 0);
  const periodCredit = Number(periodAgg?.cr ?? 0);
  const closingSigned = openingSigned + periodDebit - periodCredit;

  const pageSize = input.pageSize ? Math.max(1, Math.min(200, input.pageSize)) : totalCount || 1;
  const page = input.page ? Math.max(1, input.page) : 1;
  const offset = input.pageSize ? (page - 1) * pageSize : 0;

  let runningSigned = openingSigned;
  if (offset > 0 && totalCount > 0) {
    // Sum net debit - credit for rows strictly before the requested page slice
    const prePageRows = db
      .select({
        debitPaise: journalLines.debitPaise,
        creditPaise: journalLines.creditPaise,
      })
      .from(journalLines)
      .innerJoin(vouchers, eq(journalLines.voucherId, vouchers.id))
      .where(and(...periodWhere))
      .orderBy(asc(journalLines.lineDate), asc(vouchers.createdAt), asc(journalLines.id))
      .limit(offset)
      .all();
    for (const r of prePageRows) {
      runningSigned += r.debitPaise - r.creditPaise;
    }
  }

  const pageQuery = db
    .select({
      id: journalLines.id,
      lineDate: journalLines.lineDate,
      debitPaise: journalLines.debitPaise,
      creditPaise: journalLines.creditPaise,
      narration: journalLines.narration,
      isReversal: journalLines.isReversal,
      voucherId: vouchers.id,
      voucherType: vouchers.voucherType,
      voucherNumber: vouchers.voucherNumber,
      voucherStatus: vouchers.status,
      voucherNarration: vouchers.narration,
    })
    .from(journalLines)
    .innerJoin(vouchers, eq(journalLines.voucherId, vouchers.id))
    .where(and(...periodWhere))
    .orderBy(asc(journalLines.lineDate), asc(vouchers.createdAt), asc(journalLines.id));

  const rows = input.pageSize
    ? pageQuery.limit(pageSize).offset(offset).all()
    : pageQuery.all();

  const entries: LedgerEntryRow[] = rows.map((row) => {
    runningSigned += row.debitPaise - row.creditPaise;
    const split = splitDrCr(runningSigned);
    return {
      id: row.id,
      date: row.lineDate,
      voucherId: row.voucherId,
      voucherType: row.voucherType,
      voucherNumber: row.voucherNumber,
      voucherStatus: row.voucherStatus,
      narration: row.narration ?? row.voucherNarration ?? "",
      debitPaise: row.debitPaise,
      creditPaise: row.creditPaise,
      runningBalancePaise: split.amountPaise,
      runningBalanceSide: split.side,
      isReversal: row.isReversal === 1,
    };
  });

  const openingSplit = splitDrCr(openingSigned);
  const closingSplit = splitDrCr(closingSigned);

  return {
    accountId: account.id,
    accountName: account.name,
    accountCode: account.code,
    openingBalancePaise: openingSplit.amountPaise,
    openingBalanceSide: openingSplit.side,
    totalDebitPaise: periodDebit,
    totalCreditPaise: periodCredit,
    closingBalancePaise: closingSplit.amountPaise,
    closingBalanceSide: closingSplit.side,
    totalCount,
    page,
    pageSize: input.pageSize ? pageSize : totalCount,
    entries,
  };
}

export interface TrialBalanceRow {
  accountId: string;
  accountCode: string;
  accountName: string;
  groupCode: string;
  groupName: string;
  nature: string;
  isPartyLedger?: boolean;
  debitPaise: number;
  creditPaise: number;
}

/**
 * Computes Trial Balance across all accounts using a single SQL GROUP BY sum.
 */
export function getTrialBalance(
  db: AppDb,
  input: { businessId: string; asOfDate?: string }
): {
  rows: TrialBalanceRow[];
  totalDebitPaise: number;
  totalCreditPaise: number;
  differencePaise: number;
  isBalanced: boolean;
} {
  const allAccounts = db
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      openingBalancePaise: accounts.openingBalancePaise,
      openingBalanceSide: accounts.openingBalanceSide,
      groupCode: accountGroups.code,
      groupName: accountGroups.name,
      nature: accountGroups.nature,
      isPartyLedger: accounts.isPartyLedger,
    })
    .from(accounts)
    .innerJoin(accountGroups, eq(accounts.groupId, accountGroups.id))
    .where(eq(accounts.businessId, input.businessId))
    .orderBy(asc(accountGroups.sortOrder), asc(accounts.name))
    .all();

  // B4: whole months come from the kept month totals; only the last part-month is read entry by entry.
  const totals = hasAccountTotals(sqliteOf(db)) ? accountTotalsSql(input.businessId, null, input.asOfDate ?? null) : null;
  const sums = totals
    ? (sqliteOf(db).prepare(`SELECT account_id AS accountId, debit_paise - credit_paise AS net FROM ${totals.sql} AS x`).all(...totals.params) as Array<{ accountId: string; net: number }>)
    : db
    .select({
      accountId: journalLines.accountId,
      net: sql<number>`COALESCE(SUM(${journalLines.debitPaise} - ${journalLines.creditPaise}), 0)`,
    })
    .from(journalLines)
    .where(
      input.asOfDate
        ? and(
            eq(journalLines.businessId, input.businessId),
            lte(journalLines.lineDate, input.asOfDate)
          )
        : eq(journalLines.businessId, input.businessId)
    )
    .groupBy(journalLines.accountId)
    .all();

  const netByAccount = new Map<string, number>();
  for (const s of sums) {
    netByAccount.set(s.accountId, Number(s.net));
  }

  const rows: TrialBalanceRow[] = [];
  let totalDebitPaise = 0;
  let totalCreditPaise = 0;

  for (const acc of allAccounts) {
    const opening = toSignedDrMinusCr(
      acc.openingBalancePaise,
      acc.openingBalanceSide as "dr" | "cr"
    );
    const net = opening + (netByAccount.get(acc.id) ?? 0);
    if (net === 0) continue;
    const debitPaise = net > 0 ? net : 0;
    const creditPaise = net < 0 ? -net : 0;
    totalDebitPaise += debitPaise;
    totalCreditPaise += creditPaise;
    rows.push({
      accountId: acc.id,
      accountCode: acc.code,
      accountName: acc.name,
      groupCode: acc.groupCode,
      groupName: acc.groupName,
      nature: acc.nature,
      isPartyLedger: acc.isPartyLedger === 1,
      debitPaise,
      creditPaise,
    });
  }

  const differencePaise = totalDebitPaise - totalCreditPaise;
  return {
    rows,
    totalDebitPaise,
    totalCreditPaise,
    differencePaise,
    isBalanced: differencePaise === 0,
  };
}

/**
 * Helper to fetch account IDs for group codes (e.g. CASH_IN_HAND + BANK_ACCOUNTS).
 */
export function getAccountsByGroupCodes(
  db: AppDb,
  businessId: string,
  groupCodes: readonly string[]
) {
  if (groupCodes.length === 0) return [];
  const clauses = groupCodes.map((c) => eq(accountGroups.code, c));
  return db
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      groupCode: accountGroups.code,
      openingBalancePaise: accounts.openingBalancePaise,
      openingBalanceSide: accounts.openingBalanceSide,
    })
    .from(accounts)
    .innerJoin(accountGroups, eq(accounts.groupId, accountGroups.id))
    .where(and(eq(accounts.businessId, businessId), or(...clauses)))
    .all();
}

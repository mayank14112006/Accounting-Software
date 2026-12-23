import { cleanBusinessName } from "../understand/names.ts";
import { INDIAN_STATES } from "../constants/gst.ts";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { financialYears } from "@/db/schema/core.ts";
import {
  accountGroups,
  accounts,
  billAllocations,
  billReferences,
  journalLines,
  parties,
  vouchers,
} from "@/db/schema/accounting.ts";
import { getIndianFinancialYearDates } from "@/db/seed/chart-of-accounts.ts";
import {
  cancelVoucher,
  getAccountByCode,
  getAccountLedger,
  newId,
  postJournalVoucher,
  writeAuditLog,
  type AccountLedgerResult,
} from "../accounting/engine.ts";
import { splitDrCr, toSignedDrMinusCr } from "../accounting/money.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import type { PartyInput } from "../accounting/validators.ts";
import { parseCustomValues, prepareMasterCustomValues } from "./customisation.ts";

export interface PartyWithBalance {
  id: string;
  businessId: string;
  accountId: string;
  type: "customer" | "supplier" | "both";
  name: string;
  tradeName: string | null;
  gstin: string | null;
  pan: string | null;
  gstRegistrationType: "regular" | "composition" | "unregistered" | "consumer";
  stateCode: string;
  phone: string | null;
  email: string | null;
  billingAddress: string | null;
  shippingAddress: string | null;
  city: string | null;
  pincode: string | null;
  creditLimitPaise: number;
  creditDays: number;
  openingBalancePaise: number;
  openingBalanceSide: "dr" | "cr";
  balancePaise: number;
  balanceSide: "dr" | "cr";
  notes: string | null;
  customValues: Record<string, unknown>;
  isActive: boolean;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
}

function resolvePartyGroupCode(type: "customer" | "supplier" | "both"): string {
  return type === "supplier" ? "SUNDRY_CREDITORS" : "SUNDRY_DEBTORS";
}

function getGroupIdByCode(db: AppDb, businessId: string, code: string): string {
  const grp = db
    .select({ id: accountGroups.id })
    .from(accountGroups)
    .where(and(eq(accountGroups.businessId, businessId), eq(accountGroups.code, code)))
    .get();
  if (!grp) {
    throw new NotFoundError(`Account group not found: ${code}`);
  }
  return grp.id;
}

function getCurrentFyStartDate(db: AppDb, businessId: string): string {
  const fy = db
    .select({ startDate: financialYears.startDate })
    .from(financialYears)
    .where(and(eq(financialYears.businessId, businessId), eq(financialYears.isCurrent, 1)))
    .get();
  return fy?.startDate ?? getIndianFinancialYearDates(new Date()).startDate;
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Synchronizes a party's opening balance as a balanced `opening` journal voucher
 * against `Opening Balance Equity` PLUS an opening bill reference so that:
 * - Trial Balance stays strictly balanced (even for a single party opening balance)
 * - Opening balance appears in receivables, payables, and ageing reports
 * - Invariant 3 holds for the party
 */
export function syncPartyOpeningBalanceAndBill(
  tdb: AppDb,
  businessId: string,
  party: { id: string; accountId: string; name: string; creditDays: number },
  amountPaise: number,
  side: "dr" | "cr",
  options?: { actorName?: string; isDemo?: boolean; openingDate?: string }
): void {
  const now = new Date().toISOString();

  // Keep account-level openingBalancePaise = 0 so the journal voucher is never double-counted
  tdb
    .update(accounts)
    .set({ openingBalancePaise: 0, openingBalanceSide: side, updatedAt: now })
    .where(eq(accounts.id, party.accountId))
    .run();

  // Cancel any existing live opening voucher/bill for this party before replacing
  const existingOpeningRefs = tdb
    .select()
    .from(billReferences)
    .where(
      and(
        eq(billReferences.businessId, businessId),
        eq(billReferences.partyId, party.id),
        eq(billReferences.isOpening, 1),
        inArray(billReferences.status, ["open", "partial", "settled"])
      )
    )
    .all();

  for (const ref of existingOpeningRefs) {
    if (ref.settledAmountPaise > 0) {
      throw new ConflictError(
        `Cannot change opening balance for ${party.name} because receipts or notes are already settled against opening bill ${ref.refNumber}.`
      );
    }
    tdb
      .update(billReferences)
      .set({ status: "cancelled", updatedAt: now })
      .where(eq(billReferences.id, ref.id))
      .run();
    if (ref.voucherId) {
      const ov = tdb.select().from(vouchers).where(eq(vouchers.id, ref.voucherId)).get();
      if (ov && ov.status === "posted") {
        cancelVoucher(tdb, {
          businessId,
          voucherId: ov.id,
          reason: "Opening balance updated",
          actorName: options?.actorName ?? "Owner",
        });
      }
    }
  }

  if (amountPaise <= 0) return;

  const openingDate = options?.openingDate ?? getCurrentFyStartDate(tdb, businessId);
  const dueDate = party.creditDays > 0 ? addDaysIso(openingDate, party.creditDays) : openingDate;
  const openingEqAcc = getAccountByCode(tdb, businessId, "OPENING_BALANCE_EQUITY");
  const direction = side === "dr" ? "receivable" : "payable";
  const refNumber = `OPB/${party.id.slice(-6).toUpperCase()}`;

  const voucher = postJournalVoucher(tdb, {
    businessId,
    voucherType: "journal",
    voucherDate: openingDate,
    partyId: party.id,
    sourceType: "opening",
    narration: `Opening balance (${party.name})`,
    actorName: options?.actorName ?? "Owner",
    isDemo: options?.isDemo,
    lines:
      side === "dr"
        ? [
            { accountId: party.accountId, partyId: party.id, debitPaise: amountPaise, creditPaise: 0 },
            { accountId: openingEqAcc.id, debitPaise: 0, creditPaise: amountPaise },
          ]
        : [
            { accountId: openingEqAcc.id, debitPaise: amountPaise, creditPaise: 0 },
            { accountId: party.accountId, partyId: party.id, debitPaise: 0, creditPaise: amountPaise },
          ],
  });

  const billRefId = newId("bref");
  tdb
    .insert(billReferences)
    .values({
      id: billRefId,
      businessId,
      partyId: party.id,
      voucherId: voucher.id,
      refNumber,
      refDate: openingDate,
      dueDate,
      direction,
      originalAmountPaise: amountPaise,
      settledAmountPaise: 0,
      status: "open",
      isOpening: 1,
      isDemo: options?.isDemo ? 1 : 0,
      createdAt: now,
      updatedAt: now,
    })
    .run();

  tdb
    .insert(billAllocations)
    .values({
      id: newId("bal"),
      businessId,
      voucherId: voucher.id,
      partyId: party.id,
      billReferenceId: billRefId,
      allocationType: "new_ref",
      amountPaise,
      direction: side,
      createdAt: now,
    })
    .run();
}

export interface PagedResult<T> {
  rows: T[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export function listParties(
  db: AppDb,
  businessId: string,
  filters?: {
    type?: "customer" | "supplier" | "both";
    search?: string;
    includeInactive?: boolean;
    limit?: number;
  }
): PartyWithBalance[] {
  const res = listPartiesPaged(db, businessId, {
    type: filters?.type,
    search: filters?.search,
    includeInactive: filters?.includeInactive,
    page: 1,
    pageSize: filters?.limit ?? 10_000,
  });
  return res.rows;
}

export function listPartiesPaged(
  db: AppDb,
  businessId: string,
  filters?: {
    type?: "customer" | "supplier" | "both";
    search?: string;
    includeInactive?: boolean;
    page?: number;
    pageSize?: number;
    sort?: "name_asc" | "name_desc" | "balance_desc" | "balance_asc";
  }
): PagedResult<PartyWithBalance> {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const page = Math.max(1, filters?.page ?? 1);
  const pageSize = Math.max(1, Math.min(10_000, filters?.pageSize ?? 50));
  const offset = (page - 1) * pageSize;

  const whereParts: string[] = ["p.business_id = ?"];
  const params: unknown[] = [businessId];

  if (!filters?.includeInactive) {
    whereParts.push("p.is_active = 1");
  }
  if (filters?.type && filters.type !== "both") {
    whereParts.push("p.type IN (?, 'both')");
    params.push(filters.type);
  }
  const query = filters?.search?.trim().toLowerCase() ?? "";
  if (query) {
    const like = `%${query}%`;
    whereParts.push(
      "(LOWER(p.name) LIKE ? OR LOWER(COALESCE(p.trade_name, '')) LIKE ? OR LOWER(COALESCE(p.gstin, '')) LIKE ? OR LOWER(COALESCE(p.phone, '')) LIKE ? OR LOWER(COALESCE(p.city, '')) LIKE ? OR COALESCE(p.custom_search_text, '') LIKE ?)"
    );
    params.push(like, like, like, like, like, like);
  }

  const whereSql = whereParts.join(" AND ");
  const countRow = sqlite
    .prepare(`SELECT COUNT(*) AS cnt FROM parties p WHERE ${whereSql}`)
    .get(...params) as { cnt: number };
  const totalCount = Number(countRow?.cnt ?? 0);

  let orderSql = "p.name COLLATE NOCASE ASC";
  if (filters?.sort === "name_desc") orderSql = "p.name COLLATE NOCASE DESC";
  else if (filters?.sort === "balance_desc") orderSql = "ABS(net_paise) DESC, p.name COLLATE NOCASE ASC";
  else if (filters?.sort === "balance_asc") orderSql = "ABS(net_paise) ASC, p.name COLLATE NOCASE ASC";

  const rows = sqlite
    .prepare(
      `
      SELECT
        p.*,
        (CASE WHEN a.opening_balance_side = 'dr' THEN a.opening_balance_paise ELSE -a.opening_balance_paise END)
          + COALESCE(jl.net_paise, 0) AS net_paise
      FROM parties p
      INNER JOIN accounts a ON a.id = p.account_id
      LEFT JOIN (
        SELECT account_id, SUM(debit_paise - credit_paise) AS net_paise
        FROM journal_lines
        WHERE business_id = ?
        GROUP BY account_id
      ) jl ON jl.account_id = p.account_id
      WHERE ${whereSql}
      ORDER BY ${orderSql}
      LIMIT ? OFFSET ?
      `
    )
    .all(businessId, ...params, pageSize, offset) as Array<Record<string, unknown>>;

  const mapped: PartyWithBalance[] = rows.map((r) => {
    const bal = splitDrCr(Number(r.net_paise ?? 0));
    return {
      id: String(r.id),
      businessId: String(r.business_id),
      accountId: String(r.account_id),
      type: r.type as "customer" | "supplier" | "both",
      name: String(r.name),
      tradeName: (r.trade_name as string | null) ?? null,
      gstin: (r.gstin as string | null) ?? null,
      pan: (r.pan as string | null) ?? null,
      gstRegistrationType: r.gst_registration_type as
        | "regular"
        | "composition"
        | "unregistered"
        | "consumer",
      stateCode: String(r.state_code),
      phone: (r.phone as string | null) ?? null,
      email: (r.email as string | null) ?? null,
      billingAddress: (r.billing_address as string | null) ?? null,
      shippingAddress: (r.shipping_address as string | null) ?? null,
      city: (r.city as string | null) ?? null,
      pincode: (r.pincode as string | null) ?? null,
      creditLimitPaise: Number(r.credit_limit_paise ?? 0),
      creditDays: Number(r.credit_days ?? 0),
      openingBalancePaise: Number(r.opening_balance_paise ?? 0),
      openingBalanceSide: r.opening_balance_side as "dr" | "cr",
      balancePaise: bal.amountPaise,
      balanceSide: bal.side,
      notes: (r.notes as string | null) ?? null,
      customValues: parseCustomValues(r.custom_values_json as string | null),
      isActive: Number(r.is_active) === 1,
      isDemo: Number(r.is_demo) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  });

  void asc;
  void desc;
  void sql;
  void journalLines;
  void toSignedDrMinusCr;

  return {
    rows: mapped,
    totalCount,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

export function getPartyById(
  db: AppDb,
  businessId: string,
  partyId: string
): PartyWithBalance {
  const row = db
    .select()
    .from(parties)
    .where(and(eq(parties.id, partyId), eq(parties.businessId, businessId)))
    .get();
  if (!row) {
    throw new NotFoundError("Party not found");
  }
  const ledger = getAccountLedger(db, { businessId, accountId: row.accountId, page: 1, pageSize: 1 });
  return {
    ...row,
    type: row.type as "customer" | "supplier" | "both",
    gstRegistrationType: row.gstRegistrationType as
      | "regular"
      | "composition"
      | "unregistered"
      | "consumer",
    openingBalanceSide: row.openingBalanceSide as "dr" | "cr",
    balancePaise: ledger.closingBalancePaise,
    balanceSide: ledger.closingBalanceSide,
    customValues: parseCustomValues(row.customValuesJson),
    isActive: row.isActive === 1,
    isDemo: row.isDemo === 1,
  };
}

/**
 * One GSTIN is one party. A second party with a GSTIN that is already in the books is refused,
 * naming the first, so the same business is never kept as two accounts.
 */
function assertGstinFree(db: AppDb, businessId: string, gstin: string | null | undefined, exceptPartyId: string | null): void {
  const wanted = (gstin ?? "").replace(/\s+/g, "").toUpperCase();
  if (!wanted) return;
  const holder = db
    .select({ id: parties.id, name: parties.name, gstin: parties.gstin })
    .from(parties)
    .where(eq(parties.businessId, businessId))
    .all()
    .find((p) => p.id !== exceptPartyId && (p.gstin ?? "").replace(/\s+/g, "").toUpperCase() === wanted);
  if (holder) {
    throw new ConflictError(`"${holder.name}" already has this GSTIN (${wanted}). One GSTIN is one party: open "${holder.name}" instead of adding it again.`);
  }
}

const VALID_STATES = new Set(INDIAN_STATES.map((st) => st.code));

/** B10: details that make no sense are refused in plain words. Undefined means "not being changed". */
function assertPartyDetails(d: { phone?: string | null; stateCode?: string | null; gstin?: string | null; gstRegistrationType?: string | null }): void {
  const phone = (d.phone ?? "").trim();
  if (phone) {
    const digits = phone.replace(/\D/g, "");
    if (!/^[0-9+()\-\s]+$/.test(phone) || digits.length < 7 || digits.length > 15) {
      throw new ValidationError("Enter the phone number in digits, for example 98110 00001 or 011-2345 6789.");
    }
  }
  if (d.stateCode !== undefined && d.stateCode !== null && !VALID_STATES.has(d.stateCode)) throw new ValidationError("Choose the state from the list.");
  if ((d.gstRegistrationType === "regular" || d.gstRegistrationType === "composition") && !(d.gstin ?? "").trim()) {
    throw new ValidationError(`A party registered for GST (${d.gstRegistrationType === "regular" ? "Regular" : "Composition"}) needs its GSTIN. Enter the GSTIN, or choose "Unregistered".`);
  }
}

function assertPartyNameFree(db: AppDb, businessId: string, name: string, exceptPartyId: string | null): void {
  const norm = cleanBusinessName(name);
  const dup = db
    .select({ id: parties.id, name: parties.name })
    .from(parties)
    .where(and(eq(parties.businessId, businessId), eq(parties.isActive, 1)))
    .all()
    .find((p) => p.id !== exceptPartyId && cleanBusinessName(p.name) === norm);
  if (dup) throw new ConflictError(`A party named "${dup.name}" already exists.`);
}

export function createParty(
  db: AppDb,
  businessId: string,
  input: PartyInput,
  options?: { actorName?: string; isDemo?: boolean; allowDuplicateName?: boolean }
): PartyWithBalance {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    if (!options?.allowDuplicateName) {
      // B10: "M/s Asha Stores" and "Asha Stores" are the same name (the round 5 name cleaning).
      const norm = cleanBusinessName(input.name);
      const dup = tdb
        .select({ id: parties.id, name: parties.name })
        .from(parties)
        .where(and(eq(parties.businessId, businessId), eq(parties.isActive, 1)))
        .all()
        .find((p) => cleanBusinessName(p.name) === norm);
      if (dup) {
        throw new ConflictError(
          `A party named "${dup.name}" already exists. Confirm to create anyway.`
        );
      }
    }
    assertGstinFree(tdb, businessId, input.gstin, null);
    assertPartyDetails({ phone: input.phone, stateCode: input.gstin ? input.gstin.slice(0, 2) : input.stateCode, gstin: input.gstin, gstRegistrationType: input.gstRegistrationType });
    const now = new Date().toISOString();
    const custom =
      input.customValues !== undefined
        ? prepareMasterCustomValues(tdb, businessId, "party", input.customValues)
        : { json: null, searchText: null };
    const partyId = newId("pty");
    const accountId = newId("acc");
    const groupCode = resolvePartyGroupCode(input.type);
    const groupId = getGroupIdByCode(tdb, businessId, groupCode);

    // Derive PAN/state code from GSTIN when provided
    const stateCode = input.gstin ? input.gstin.slice(0, 2) : input.stateCode;
    const pan = input.pan ?? (input.gstin ? input.gstin.slice(2, 12) : null);

    // 1. Create dedicated 1:1 ledger account under Sundry Debtors / Sundry Creditors
    // Opening balance is posted as a balanced journal voucher + opening bill (not single-sided)
    tdb
      .insert(accounts)
      .values({
        id: accountId,
        businessId,
        groupId,
        code: `PTY_${partyId.toUpperCase()}`,
        name: input.name,
        isSystem: 0,
        isPartyLedger: 1,
        isBankAccount: 0,
        openingBalancePaise: 0,
        openingBalanceSide: input.openingBalanceSide,
        isActive: input.isActive ? 1 : 0,
        isDemo: options?.isDemo ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // 2. Create party record
    tdb
      .insert(parties)
      .values({
        id: partyId,
        businessId,
        accountId,
        type: input.type,
        name: input.name,
        tradeName: input.tradeName ?? null,
        gstin: input.gstin ?? null,
        pan,
        gstRegistrationType: input.gstRegistrationType,
        stateCode,
        phone: input.phone ?? null,
        email: input.email ?? null,
        billingAddress: input.billingAddress ?? null,
        shippingAddress: input.shippingAddress ?? null,
        city: input.city ?? null,
        pincode: input.pincode ?? null,
        creditLimitPaise: input.creditLimitPaise,
        creditDays: input.creditDays,
        openingBalancePaise: input.openingBalancePaise,
        openingBalanceSide: input.openingBalanceSide,
        notes: input.notes ?? null,
        customValuesJson: custom.json,
        customSearchText: custom.searchText,
        isActive: input.isActive ? 1 : 0,
        isDemo: options?.isDemo ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    if (input.openingBalancePaise > 0) {
      syncPartyOpeningBalanceAndBill(
        tdb,
        businessId,
        { id: partyId, accountId, name: input.name, creditDays: input.creditDays },
        input.openingBalancePaise,
        input.openingBalanceSide,
        { actorName: options?.actorName, isDemo: options?.isDemo }
      );
    }

    writeAuditLog(tdb, {
      businessId,
      entityType: "party",
      entityId: partyId,
      action: "create",
      actorName: options?.actorName ?? "Owner",
      newValue: { ...input, stateCode, pan, accountId },
    });

    return getPartyById(tdb, businessId, partyId);
  });
}

export function updateParty(
  db: AppDb,
  businessId: string,
  partyId: string,
  input: Partial<PartyInput>,
  options?: { actorName?: string }
): PartyWithBalance {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const existing = tdb
      .select()
      .from(parties)
      .where(and(eq(parties.id, partyId), eq(parties.businessId, businessId)))
      .get();

    if (!existing) {
      throw new NotFoundError("Party not found");
    }

    const nextType = (input.type ?? existing.type) as "customer" | "supplier" | "both";
    assertPartyDetails({
      phone: input.phone !== undefined ? input.phone : undefined,
      stateCode: input.stateCode,
      gstin: input.gstin !== undefined ? input.gstin : existing.gstin,
      gstRegistrationType: input.gstRegistrationType !== undefined || input.gstin !== undefined ? (input.gstRegistrationType ?? existing.gstRegistrationType) : undefined,
    });
    // B10: a party with unpaid bills keeps the side those bills are on, and a party that owes or is owed money is not switched off.
    const open = (sqliteOf(tdb).prepare("SELECT direction, COUNT(*) AS n FROM bill_references WHERE business_id = ? AND party_id = ? AND status IN ('open', 'partial') GROUP BY direction").all(businessId, partyId) as Array<{ direction: string; n: number }>);
    if (nextType !== existing.type && nextType !== "both") {
      const blocked = open.find((o) => (o.direction === "receivable" && nextType === "supplier") || (o.direction === "payable" && nextType === "customer"));
      if (blocked) throw new ValidationError(`${existing.name} has ${blocked.n} unpaid ${blocked.direction === "receivable" ? "sales" : "purchase"} bill${blocked.n === 1 ? "" : "s"}. Choose "Both" instead, or settle the bills first.`);
    }
    if (input.isActive === false && existing.isActive === 1) {
      const balance = sqliteOf(tdb).prepare("SELECT COALESCE(SUM(debit_paise - credit_paise), 0) AS b FROM journal_lines WHERE business_id = ? AND account_id = ?").get(businessId, existing.accountId) as { b: number };
      if (Number(balance.b) !== 0 || open.length > 0) {
        throw new ValidationError(`${existing.name} still has a balance of Rs ${(Math.abs(Number(balance.b)) / 100).toFixed(2)}. Settle it before switching the party off.`);
      }
    }
    if (input.name !== undefined && cleanBusinessName(input.name) !== cleanBusinessName(existing.name)) assertPartyNameFree(tdb, businessId, input.name, partyId);
    const nextGstin = input.gstin !== undefined ? input.gstin : existing.gstin;
    if (input.gstin !== undefined) assertGstinFree(tdb, businessId, input.gstin, partyId);
    const nextStateCode = input.stateCode ?? (nextGstin ? nextGstin.slice(0, 2) : existing.stateCode);
    const nextPan = input.pan !== undefined ? input.pan : existing.pan ?? (nextGstin ? nextGstin.slice(2, 12) : null);
    const now = new Date().toISOString();

    if (input.name !== undefined && input.name.trim() === "") {
      throw new ValidationError("Party name cannot be empty");
    }

    const nextValues = {
      type: nextType,
      name: input.name ?? existing.name,
      tradeName: input.tradeName !== undefined ? input.tradeName : existing.tradeName,
      gstin: nextGstin,
      pan: nextPan,
      gstRegistrationType: input.gstRegistrationType ?? existing.gstRegistrationType,
      stateCode: nextStateCode,
      phone: input.phone !== undefined ? input.phone : existing.phone,
      email: input.email !== undefined ? input.email : existing.email,
      billingAddress:
        input.billingAddress !== undefined ? input.billingAddress : existing.billingAddress,
      shippingAddress:
        input.shippingAddress !== undefined ? input.shippingAddress : existing.shippingAddress,
      city: input.city !== undefined ? input.city : existing.city,
      pincode: input.pincode !== undefined ? input.pincode : existing.pincode,
      creditLimitPaise: input.creditLimitPaise ?? existing.creditLimitPaise,
      creditDays: input.creditDays ?? existing.creditDays,
      openingBalancePaise: input.openingBalancePaise ?? existing.openingBalancePaise,
      openingBalanceSide: input.openingBalanceSide ?? existing.openingBalanceSide,
      notes: input.notes !== undefined ? input.notes : existing.notes,
      ...(input.customValues !== undefined
        ? (() => {
            const c = prepareMasterCustomValues(tdb, businessId, "party", input.customValues);
            return { customValuesJson: c.json, customSearchText: c.searchText };
          })()
        : {}),
      isActive: input.isActive !== undefined ? (input.isActive ? 1 : 0) : existing.isActive,
      updatedAt: now,
    };

    tdb.update(parties).set(nextValues).where(eq(parties.id, partyId)).run();

    // Keep linked ledger account synchronized (party opening balance uses balanced journal + opening bill)
    const nextGroupId = getGroupIdByCode(tdb, businessId, resolvePartyGroupCode(nextType));
    tdb
      .update(accounts)
      .set({
        name: nextValues.name,
        groupId: nextGroupId,
        openingBalanceSide: nextValues.openingBalanceSide,
        isActive: nextValues.isActive,
        updatedAt: now,
      })
      .where(eq(accounts.id, existing.accountId))
      .run();

    const openingChanged =
      nextValues.openingBalancePaise !== existing.openingBalancePaise ||
      nextValues.openingBalanceSide !== existing.openingBalanceSide;
    if (openingChanged) {
      syncPartyOpeningBalanceAndBill(
        tdb,
        businessId,
        {
          id: partyId,
          accountId: existing.accountId,
          name: nextValues.name,
          creditDays: nextValues.creditDays,
        },
        nextValues.openingBalancePaise,
        nextValues.openingBalanceSide as "dr" | "cr",
        { actorName: options?.actorName }
      );
    }

    writeAuditLog(tdb, {
      businessId,
      entityType: "party",
      entityId: partyId,
      action: "alter",
      actorName: options?.actorName ?? "Owner",
      oldValue: existing,
      newValue: nextValues,
    });

    return getPartyById(tdb, businessId, partyId);
  });
}

export function getPartyLedger(
  db: AppDb,
  businessId: string,
  partyId: string,
  range?: { fromDate?: string; toDate?: string; page?: number; pageSize?: number }
): { party: PartyWithBalance; ledger: AccountLedgerResult } {
  const party = getPartyById(db, businessId, partyId);
  const ledger = getAccountLedger(db, {
    businessId,
    accountId: party.accountId,
    fromDate: range?.fromDate,
    toDate: range?.toDate,
    page: range?.page,
    pageSize: range?.pageSize,
  });
  return { party, ledger };
}

/**
 * Generates a WhatsApp wa.me reminder link (no API integration, safe plain link).
 */
export function buildWhatsAppReminderUrl(
  phone: string | null | undefined,
  message: string
): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 10) return null;
  const indian = digits.length === 10 ? `91${digits}` : digits;
  return `https://wa.me/${indian}?text=${encodeURIComponent(message)}`;
}

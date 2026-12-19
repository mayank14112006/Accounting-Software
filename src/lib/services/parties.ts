import { and, asc, eq } from "drizzle-orm";
import type { AppDb } from "@/db/index.ts";
import { accountGroups, accounts, journalLines, parties } from "@/db/schema/accounting.ts";
import {
  getAccountLedger,
  newId,
  writeAuditLog,
  type AccountLedgerResult,
} from "../accounting/engine.ts";
import { splitDrCr, toSignedDrMinusCr } from "../accounting/money.ts";
import { NotFoundError, ValidationError } from "../accounting/errors.ts";
import type { PartyInput } from "../accounting/validators.ts";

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

export function listParties(
  db: AppDb,
  businessId: string,
  filters?: { type?: "customer" | "supplier" | "both"; search?: string; includeInactive?: boolean }
): PartyWithBalance[] {
  const rows = db
    .select()
    .from(parties)
    .where(eq(parties.businessId, businessId))
    .orderBy(asc(parties.name))
    .all();

  // Compute live ledger balance map in one query
  const allJournal = db
    .select({
      accountId: journalLines.accountId,
      debitPaise: journalLines.debitPaise,
      creditPaise: journalLines.creditPaise,
    })
    .from(journalLines)
    .where(eq(journalLines.businessId, businessId))
    .all();

  const txnNetByAccount = new Map<string, number>();
  for (const jl of allJournal) {
    txnNetByAccount.set(
      jl.accountId,
      (txnNetByAccount.get(jl.accountId) ?? 0) + jl.debitPaise - jl.creditPaise
    );
  }

  const query = filters?.search?.trim().toLowerCase() ?? "";

  return rows
    .filter((p) => {
      if (!filters?.includeInactive && p.isActive === 0) return false;
      if (filters?.type && filters.type !== "both") {
        if (p.type !== filters.type && p.type !== "both") return false;
      }
      if (query) {
        const hay = `${p.name} ${p.tradeName ?? ""} ${p.gstin ?? ""} ${p.phone ?? ""} ${p.city ?? ""}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    })
    .map((p) => {
      const signed =
        toSignedDrMinusCr(p.openingBalancePaise, p.openingBalanceSide as "dr" | "cr") +
        (txnNetByAccount.get(p.accountId) ?? 0);
      const bal = splitDrCr(signed);
      return {
        ...p,
        type: p.type as "customer" | "supplier" | "both",
        gstRegistrationType: p.gstRegistrationType as
          | "regular"
          | "composition"
          | "unregistered"
          | "consumer",
        openingBalanceSide: p.openingBalanceSide as "dr" | "cr",
        balancePaise: bal.amountPaise,
        balanceSide: bal.side,
        isActive: p.isActive === 1,
        isDemo: p.isDemo === 1,
      };
    });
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
  const ledger = getAccountLedger(db, { businessId, accountId: row.accountId });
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
    isActive: row.isActive === 1,
    isDemo: row.isDemo === 1,
  };
}

export function createParty(
  db: AppDb,
  businessId: string,
  input: PartyInput,
  options?: { actorName?: string; isDemo?: boolean }
): PartyWithBalance {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const now = new Date().toISOString();
    const partyId = newId("pty");
    const accountId = newId("acc");
    const groupCode = resolvePartyGroupCode(input.type);
    const groupId = getGroupIdByCode(tdb, businessId, groupCode);

    // Derive PAN/state code from GSTIN when provided
    const stateCode = input.gstin ? input.gstin.slice(0, 2) : input.stateCode;
    const pan = input.pan ?? (input.gstin ? input.gstin.slice(2, 12) : null);

    // 1. Create dedicated 1:1 ledger account under Sundry Debtors / Sundry Creditors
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
        openingBalancePaise: input.openingBalancePaise,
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
        isActive: input.isActive ? 1 : 0,
        isDemo: options?.isDemo ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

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
    const nextGstin = input.gstin !== undefined ? input.gstin : existing.gstin;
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
      isActive: input.isActive !== undefined ? (input.isActive ? 1 : 0) : existing.isActive,
      updatedAt: now,
    };

    tdb.update(parties).set(nextValues).where(eq(parties.id, partyId)).run();

    // Keep linked ledger account synchronized
    const nextGroupId = getGroupIdByCode(tdb, businessId, resolvePartyGroupCode(nextType));
    tdb
      .update(accounts)
      .set({
        name: nextValues.name,
        groupId: nextGroupId,
        openingBalancePaise: nextValues.openingBalancePaise,
        openingBalanceSide: nextValues.openingBalanceSide,
        isActive: nextValues.isActive,
        updatedAt: now,
      })
      .where(eq(accounts.id, existing.accountId))
      .run();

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
  range?: { fromDate?: string; toDate?: string }
): { party: PartyWithBalance; ledger: AccountLedgerResult } {
  const party = getPartyById(db, businessId, partyId);
  const ledger = getAccountLedger(db, {
    businessId,
    accountId: party.accountId,
    fromDate: range?.fromDate,
    toDate: range?.toDate,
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

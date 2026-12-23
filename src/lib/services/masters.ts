import { syncOpeningBalanceEquity } from "../accounting/opening.ts";
import { and, asc, eq } from "drizzle-orm";
import type { AppDb } from "@/db/index.ts";
import { accountGroups, accounts } from "@/db/schema/accounting.ts";
import { units } from "@/db/schema/inventory.ts";
import { newId, writeAuditLog } from "../accounting/engine.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";

export function listAccountGroups(db: AppDb, businessId: string) {
  return db
    .select()
    .from(accountGroups)
    .where(eq(accountGroups.businessId, businessId))
    .orderBy(asc(accountGroups.sortOrder), asc(accountGroups.name))
    .all();
}

export function createAccountGroup(
  db: AppDb,
  businessId: string,
  input: {
    name: string;
    nature: "asset" | "liability" | "equity" | "income" | "expense";
    parentId?: string | null;
    affectsGrossProfit?: boolean;
  }
) {
  const cleanName = input.name.trim();
  if (!cleanName) throw new ValidationError("Group name is required.");
  const code = `GRP_${cleanName.toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 24)}_${Math.random()
    .toString(36)
    .slice(2, 6)
    .toUpperCase()}`;

  const id = newId("grp");
  const now = new Date().toISOString();
  db.insert(accountGroups)
    .values({
      id,
      businessId,
      code,
      name: cleanName,
      parentId: input.parentId ?? null,
      nature: input.nature,
      affectsGrossProfit: input.affectsGrossProfit ? 1 : 0,
      isSystem: 0,
      sortOrder: 200,
      createdAt: now,
    })
    .run();

  writeAuditLog(db, {
    businessId,
    entityType: "account_group",
    entityId: id,
    action: "create",
    newValue: { name: cleanName, nature: input.nature, parentId: input.parentId ?? null },
  });
  return db.select().from(accountGroups).where(eq(accountGroups.id, id)).get()!;
}

export function updateAccountGroup(
  db: AppDb,
  businessId: string,
  groupId: string,
  input: { name?: string; nature?: "asset" | "liability" | "equity" | "income" | "expense"; affectsGrossProfit?: boolean }
) {
  const existing = db
    .select()
    .from(accountGroups)
    .where(and(eq(accountGroups.id, groupId), eq(accountGroups.businessId, businessId)))
    .get();
  if (!existing) throw new NotFoundError("Account group not found.");

  const nextName = input.name?.trim() || existing.name;
  const nextValues = {
    name: nextName,
    nature: existing.isSystem === 1 ? existing.nature : (input.nature ?? existing.nature),
    affectsGrossProfit:
      input.affectsGrossProfit !== undefined
        ? input.affectsGrossProfit
          ? 1
          : 0
        : existing.affectsGrossProfit,
  };
  db.update(accountGroups).set(nextValues).where(eq(accountGroups.id, groupId)).run();
  writeAuditLog(db, {
    businessId,
    entityType: "account_group",
    entityId: groupId,
    action: "alter",
    oldValue: existing,
    newValue: nextValues,
  });
  return db.select().from(accountGroups).where(eq(accountGroups.id, groupId)).get()!;
}

export function listAllLedgers(db: AppDb, businessId: string) {
  return db
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      groupId: accounts.groupId,
      groupName: accountGroups.name,
      nature: accountGroups.nature,
      openingBalancePaise: accounts.openingBalancePaise,
      openingBalanceSide: accounts.openingBalanceSide,
      isSystem: accounts.isSystem,
      isPartyLedger: accounts.isPartyLedger,
      isBankAccount: accounts.isBankAccount,
      isActive: accounts.isActive,
    })
    .from(accounts)
    .innerJoin(accountGroups, eq(accounts.groupId, accountGroups.id))
    .where(eq(accounts.businessId, businessId))
    .orderBy(asc(accountGroups.sortOrder), asc(accounts.name))
    .all();
}

export function createLedgerAccount(
  db: AppDb,
  businessId: string,
  input: {
    name: string;
    groupId: string;
    openingBalancePaise?: number;
    openingBalanceSide?: "dr" | "cr";
  }
) {
  const cleanName = input.name.trim();
  if (!cleanName) throw new ValidationError("Ledger name is required.");
  const norm = cleanName.toLowerCase().replace(/\s+/g, " ");
  const existingLedger = db
    .select({ id: accounts.id, name: accounts.name })
    .from(accounts)
    .where(eq(accounts.businessId, businessId))
    .all()
    .find((a) => a.name.trim().toLowerCase().replace(/\s+/g, " ") === norm);
  if (existingLedger) {
    throw new ConflictError(`A ledger named "${existingLedger.name}" already exists.`);
  }
  const grp = db
    .select()
    .from(accountGroups)
    .where(and(eq(accountGroups.id, input.groupId), eq(accountGroups.businessId, businessId)))
    .get();
  if (!grp) throw new NotFoundError("Selected group not found.");

  const code = `LDG_${cleanName.toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 20)}_${Math.random()
    .toString(36)
    .slice(2, 6)
    .toUpperCase()}`;
  const id = newId("acc");
  const now = new Date().toISOString();
  db.insert(accounts)
    .values({
      id,
      businessId,
      groupId: grp.id,
      code,
      name: cleanName,
      isSystem: 0,
      isPartyLedger: 0,
      isBankAccount: grp.code === "BANK_ACCOUNTS" ? 1 : 0,
      openingBalancePaise: input.openingBalancePaise ?? 0,
      openingBalanceSide: input.openingBalanceSide ?? "dr",
      isActive: 1,
      isDemo: 0,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  if ((input.openingBalancePaise ?? 0) !== 0) syncOpeningBalanceEquity(db, businessId);

  writeAuditLog(db, {
    businessId,
    entityType: "account",
    entityId: id,
    action: "create",
    newValue: { name: cleanName, groupId: grp.id },
  });
  return db.select().from(accounts).where(eq(accounts.id, id)).get()!;
}

export function updateLedgerAccount(
  db: AppDb,
  businessId: string,
  accountId: string,
  input: {
    name?: string;
    groupId?: string;
    openingBalancePaise?: number;
    openingBalanceSide?: "dr" | "cr";
    isActive?: boolean;
  }
) {
  const existing = db
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, accountId), eq(accounts.businessId, businessId)))
    .get();
  // A party's opening balance is a journal with a bill behind it; it is changed on the party, never here.
  if (existing && existing.isPartyLedger === 1 && (input.openingBalancePaise !== undefined || input.openingBalanceSide !== undefined)) {
    throw new ValidationError("This ledger belongs to a party. Change its opening balance on the party's own screen.");
  }
  if (!existing) throw new NotFoundError("Ledger not found.");

  const nextName = input.name?.trim() || existing.name;
  const norm = nextName.toLowerCase().replace(/\s+/g, " ");
  const dup = db
    .select({ id: accounts.id, name: accounts.name })
    .from(accounts)
    .where(eq(accounts.businessId, businessId))
    .all()
    .find((a) => a.id !== accountId && a.name.trim().toLowerCase().replace(/\s+/g, " ") === norm);
  if (dup) {
    throw new ConflictError(`A ledger named "${dup.name}" already exists.`);
  }
  const nextValues = {
    name: nextName,
    groupId: input.groupId ?? existing.groupId,
    openingBalancePaise: input.openingBalancePaise ?? existing.openingBalancePaise,
    openingBalanceSide: input.openingBalanceSide ?? existing.openingBalanceSide,
    isActive: input.isActive !== undefined ? (input.isActive ? 1 : 0) : existing.isActive,
    updatedAt: new Date().toISOString(),
  };
  db.update(accounts).set(nextValues).where(eq(accounts.id, accountId)).run();
  // A1: the other side of a changed opening balance is Opening Balance Equity, in the same save.
  if (nextValues.openingBalancePaise !== existing.openingBalancePaise || nextValues.openingBalanceSide !== existing.openingBalanceSide) syncOpeningBalanceEquity(db, businessId);
  writeAuditLog(db, {
    businessId,
    entityType: "account",
    entityId: accountId,
    action: "alter",
    oldValue: existing,
    newValue: nextValues,
  });
  return db.select().from(accounts).where(eq(accounts.id, accountId)).get()!;
}

export function createUnit(
  db: AppDb,
  businessId: string,
  input: { code: string; name: string; decimalPlaces?: number }
) {
  const cleanCode = input.code.trim().toUpperCase();
  const cleanName = input.name.trim();
  if (!cleanCode || !cleanName) throw new ValidationError("Unit code and name are required.");

  const dup = db
    .select({ id: units.id })
    .from(units)
    .where(and(eq(units.businessId, businessId), eq(units.code, cleanCode)))
    .get();
  if (dup) throw new ConflictError(`Unit "${cleanCode}" already exists.`);

  const id = newId("unt");
  const now = new Date().toISOString();
  db.insert(units)
    .values({
      id,
      businessId,
      code: cleanCode,
      name: cleanName,
      decimalPlaces: Math.max(0, Math.min(3, input.decimalPlaces ?? 0)),
      createdAt: now,
    })
    .run();

  writeAuditLog(db, {
    businessId,
    entityType: "unit",
    entityId: id,
    action: "create",
    newValue: { code: cleanCode, name: cleanName },
  });
  return db.select().from(units).where(eq(units.id, id)).get()!;
}

export function updateUnit(
  db: AppDb,
  businessId: string,
  unitId: string,
  input: { code?: string; name?: string; decimalPlaces?: number }
) {
  const existing = db
    .select()
    .from(units)
    .where(and(eq(units.id, unitId), eq(units.businessId, businessId)))
    .get();
  if (!existing) throw new NotFoundError("Unit not found.");

  const nextValues = {
    code: input.code?.trim().toUpperCase() || existing.code,
    name: input.name?.trim() || existing.name,
    decimalPlaces:
      input.decimalPlaces !== undefined
        ? Math.max(0, Math.min(3, input.decimalPlaces))
        : existing.decimalPlaces,
  };
  db.update(units).set(nextValues).where(eq(units.id, unitId)).run();
  writeAuditLog(db, {
    businessId,
    entityType: "unit",
    entityId: unitId,
    action: "alter",
    oldValue: existing,
    newValue: nextValues,
  });
  return db.select().from(units).where(eq(units.id, unitId)).get()!;
}

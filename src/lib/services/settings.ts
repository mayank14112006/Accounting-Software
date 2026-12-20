import Papa from "papaparse";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDb } from "@/db/index.ts";
import { auditLogs, businesses, periodLocks, users } from "@/db/schema/core.ts";
import { accounts, parties, vouchers } from "@/db/schema/accounting.ts";
import { items } from "@/db/schema/inventory.ts";
import { writeAuditLog } from "../accounting/engine.ts";
import { validateGstin, validatePan } from "../accounting/gst.ts";
import { parseRupeesToPaise } from "../accounting/money.ts";
import { NotFoundError, ValidationError } from "../accounting/errors.ts";
import { syncPartyOpeningBalanceAndBill } from "./parties.ts";

export interface GlobalSearchResult {
  parties: Array<{ id: string; name: string; subtitle: string; href: string }>;
  items: Array<{ id: string; name: string; subtitle: string; href: string }>;
  vouchers: Array<{ id: string; name: string; subtitle: string; href: string }>;
  accounts: Array<{ id: string; name: string; subtitle: string; href: string }>;
}

export function globalSearch(
  db: AppDb,
  businessId: string,
  rawQuery: string
): GlobalSearchResult {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    return { parties: [], items: [], vouchers: [], accounts: [] };
  }

  const partyHits = db
    .select({ id: parties.id, name: parties.name, type: parties.type, city: parties.city, gstin: parties.gstin })
    .from(parties)
    .where(eq(parties.businessId, businessId))
    .all()
    .filter((p) => `${p.name} ${p.gstin ?? ""} ${p.city ?? ""}`.toLowerCase().includes(q))
    .slice(0, 6)
    .map((p) => ({
      id: p.id,
      name: p.name,
      subtitle: `${p.type}${p.city ? ` · ${p.city}` : ""}`,
      href: `/parties/${p.id}`,
    }));

  const itemHits = db
    .select({ id: items.id, name: items.name, sku: items.sku, hsnSac: items.hsnSac })
    .from(items)
    .where(eq(items.businessId, businessId))
    .all()
    .filter((i) => `${i.name} ${i.sku ?? ""} ${i.hsnSac ?? ""}`.toLowerCase().includes(q))
    .slice(0, 6)
    .map((i) => ({
      id: i.id,
      name: i.name,
      subtitle: i.hsnSac ? `HSN ${i.hsnSac}` : (i.sku ?? "Item"),
      href: `/items/${i.id}`,
    }));

  const voucherHits = db
    .select({
      id: vouchers.id,
      voucherNumber: vouchers.voucherNumber,
      voucherType: vouchers.voucherType,
      voucherDate: vouchers.voucherDate,
      narration: vouchers.narration,
    })
    .from(vouchers)
    .where(eq(vouchers.businessId, businessId))
    .orderBy(desc(vouchers.voucherDate))
    .all()
    .filter((v) => `${v.voucherNumber} ${v.narration ?? ""}`.toLowerCase().includes(q))
    .slice(0, 6)
    .map((v) => ({
      id: v.id,
      name: v.voucherNumber,
      subtitle: `${v.voucherType.replace("_", " ")} · ${v.voucherDate}`,
      href: `/vouchers/${v.id}`,
    }));

  const accountHits = db
    .select({ id: accounts.id, name: accounts.name, code: accounts.code })
    .from(accounts)
    .where(and(eq(accounts.businessId, businessId), eq(accounts.isPartyLedger, 0)))
    .all()
    .filter((a) => `${a.name} ${a.code}`.toLowerCase().includes(q))
    .slice(0, 5)
    .map((a) => ({
      id: a.id,
      name: a.name,
      subtitle: "Ledger",
      href: `/reports/ledger/${a.id}`,
    }));

  return { parties: partyHits, items: itemHits, vouchers: voucherHits, accounts: accountHits };
}

export const businessProfilePatchSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  legalName: z.string().trim().max(160).optional().nullable(),
  gstin: z
    .string()
    .trim()
    .optional()
    .nullable()
    .transform((v) => (v ? v.toUpperCase() : null))
    .refine(
      (v) => v === null || validateGstin(v).valid,
      (v) => ({ message: v ? (validateGstin(v).error ?? "Invalid GSTIN") : "Invalid GSTIN" })
    ),
  pan: z
    .string()
    .trim()
    .optional()
    .nullable()
    .transform((v) => (v ? v.toUpperCase() : null))
    .refine((v) => v === null || validatePan(v), "Invalid PAN format"),
  stateCode: z.string().regex(/^\d{2}$/).optional(),
  gstRegistrationType: z.enum(["regular", "composition", "unregistered"]).optional(),
  address: z.string().trim().max(400).optional().nullable(),
  city: z.string().trim().max(80).optional().nullable(),
  pincode: z.string().trim().max(10).optional().nullable(),
  phone: z.string().trim().max(24).optional().nullable(),
  email: z.string().trim().max(120).optional().nullable(),
  bankName: z.string().trim().max(100).optional().nullable(),
  bankAccountNo: z.string().trim().max(32).optional().nullable(),
  bankIfsc: z.string().trim().max(16).optional().nullable(),
  bankBranch: z.string().trim().max(100).optional().nullable(),
  upiId: z.string().trim().max(80).optional().nullable(),
  defaultTemplate: z.enum(["a4_classic", "a4_modern", "thermal_80mm"]).optional(),
  invoiceHeaderText: z.string().trim().max(200).optional().nullable(),
  invoiceFooterText: z.string().trim().max(300).optional().nullable(),
  invoiceWatermark: z.string().trim().max(60).optional().nullable(),
  negativeStockPolicy: z.enum(["warn", "block", "allow"]).optional(),
});

export function getBusinessProfile(db: AppDb, businessId: string) {
  const biz = db.select().from(businesses).where(eq(businesses.id, businessId)).get();
  if (!biz) throw new NotFoundError("Business not found");
  return biz;
}

export function updateBusinessProfile(
  db: AppDb,
  businessId: string,
  patch: z.infer<typeof businessProfilePatchSchema>
) {
  const existing = getBusinessProfile(db, businessId);
  const next = {
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  db.update(businesses).set(next).where(eq(businesses.id, businessId)).run();
  writeAuditLog(db, {
    businessId,
    entityType: "business",
    entityId: businessId,
    action: "alter",
    oldValue: { name: existing.name, gstin: existing.gstin, stateCode: existing.stateCode },
    newValue: patch,
  });
  return getBusinessProfile(db, businessId);
}

export function listRecentAuditLogs(db: AppDb, businessId: string, limit = 100) {
  return db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.businessId, businessId))
    .orderBy(desc(auditLogs.createdAt))
    .limit(limit)
    .all();
}

export function listPeriodLocks(db: AppDb, businessId: string) {
  return db
    .select()
    .from(periodLocks)
    .where(eq(periodLocks.businessId, businessId))
    .orderBy(desc(periodLocks.lockedAt))
    .all();
}

export function listUsers(db: AppDb, businessId: string) {
  return db.select().from(users).where(eq(users.businessId, businessId)).all();
}

/**
 * Imports opening balances from CSV with columns: `name,amount,side` (side = dr/cr).
 * Matches existing ledger accounts (case-insensitive) and logs every change in audit_logs.
 */
export function importOpeningBalancesCsv(
  db: AppDb,
  businessId: string,
  csvText: string
): { updated: number; unmatched: string[] } {
  const parsed = Papa.parse<Record<string, string>>(csvText.replace(/^\uFEFF/, ""), {
    header: true,
    skipEmptyLines: "greedy",
  });
  if (parsed.data.length === 0) {
    throw new ValidationError("CSV file contains no rows.");
  }

  const allAccs = db.select().from(accounts).where(eq(accounts.businessId, businessId)).all();
  const byName = new Map(allAccs.map((a) => [a.name.trim().toLowerCase(), a]));
  const byCode = new Map(allAccs.map((a) => [a.code.trim().toLowerCase(), a]));

  let updated = 0;
  const unmatched: string[] = [];
  const now = new Date().toISOString();

  db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    for (const row of parsed.data) {
      const nameRaw = (row.name ?? row.ledger ?? row.account ?? row.Name ?? "").trim();
      const amtRaw = (row.amount ?? row.balance ?? row.Amount ?? "").trim();
      const sideRaw = (row.side ?? row.dr_cr ?? row.Side ?? "dr").trim().toLowerCase();
      if (!nameRaw || !amtRaw) continue;

      const acc = byName.get(nameRaw.toLowerCase()) ?? byCode.get(nameRaw.toLowerCase());
      if (!acc) {
        unmatched.push(nameRaw);
        continue;
      }

      const paise = Math.abs(parseRupeesToPaise(amtRaw));
      const side: "dr" | "cr" = sideRaw.startsWith("c") ? "cr" : "dr";

      if (acc.isPartyLedger === 1) {
        const partyRow = tdb
          .select()
          .from(parties)
          .where(eq(parties.accountId, acc.id))
          .get();
        if (partyRow) {
          tdb
            .update(parties)
            .set({ openingBalancePaise: paise, openingBalanceSide: side, updatedAt: now })
            .where(eq(parties.id, partyRow.id))
            .run();
          syncPartyOpeningBalanceAndBill(
            tdb,
            businessId,
            {
              id: partyRow.id,
              accountId: partyRow.accountId,
              name: partyRow.name,
              creditDays: partyRow.creditDays,
            },
            paise,
            side
          );
        }
      } else {
        tdb
          .update(accounts)
          .set({ openingBalancePaise: paise, openingBalanceSide: side, updatedAt: now })
          .where(eq(accounts.id, acc.id))
          .run();
      }
      updated += 1;
    }

    writeAuditLog(tdb, {
      businessId,
      entityType: "opening_balances",
      entityId: "csv_import",
      action: "import",
      newValue: { updated, unmatchedCount: unmatched.length },
    });
  });

  return { updated, unmatched };
}

import { searchTrackedValues } from "./tracked-fields.ts";
import { getCashBelowZeroPolicy, setCashBelowZeroPolicy } from "./cash-guard.ts";
import { getCreditLimitPolicy, setCreditLimitPolicy } from "./role-limits.ts";
import { syncOpeningBalanceEquity } from "../accounting/opening.ts";
import Papa from "papaparse";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { hasSearchIndex, searchIds, searchPhrase, sqliteOf, type AppDb } from "@/db/index.ts";
import { auditLogs, businesses, periodLocks, settings, users } from "@/db/schema/core.ts";
import { accounts, parties, vouchers } from "@/db/schema/accounting.ts";
import { items } from "@/db/schema/inventory.ts";
import { newId, writeAuditLog } from "../accounting/engine.ts";
import { DEFAULT_ACTIVE_GST_RATE_BPS, LEGACY_GST_RATE_BPS } from "../constants/gst.ts";
import { validateGstin, validatePan } from "../accounting/gst.ts";
import { isValidIsoDate } from "../accounting/dates.ts";
import { parseRupeesToPaise } from "../accounting/money.ts";
import { NotFoundError, ValidationError } from "../accounting/errors.ts";
import { syncPartyOpeningBalanceAndBill } from "./parties.ts";

const VOUCHER_KIND_WORDS: Record<string, string> = {
  sales: "Sales invoice",
  bill_of_supply: "Bill of supply",
  credit_note: "Credit note",
  purchase: "Purchase bill",
  debit_note: "Debit note",
  receipt: "Receipt",
  payment: "Payment",
  journal: "Journal",
  contra: "Contra",
};

export interface GlobalSearchResult {
  parties: Array<{ id: string; name: string; subtitle: string; href: string }>;
  items: Array<{ id: string; name: string; subtitle: string; href: string }>;
  vouchers: Array<{ id: string; name: string; subtitle: string; href: string }>;
  accounts: Array<{ id: string; name: string; subtitle: string; href: string }>;
  /** Tracked values: a serial number, IMEI, lot or document number, opening its history. */
  tracked?: Array<{ id: string; name: string; subtitle: string; href: string }>;
}

export function globalSearch(
  db: AppDb,
  businessId: string,
  rawQuery: string,
  /** What the person searching may see. Left out, everything is searched. */
  scope?: { voucherTypes?: readonly string[] | null; items?: boolean; accounts?: boolean }
): GlobalSearchResult {
  const q = rawQuery.trim().toLowerCase();
  if (!q) {
    return { parties: [], items: [], vouchers: [], accounts: [] };
  }

  // B4: answered from the search index, so it does not read every record. One or two letters
  // (too short for the index) are looked for in the records themselves, stopping at the first few found.
  const sqlite = sqliteOf(db);
  const phrase = hasSearchIndex(sqlite) ? searchPhrase(q) : null;
  const like = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const marks = (n: number) => Array.from({ length: n }, () => "?").join(", ");

  const partyIds = phrase ? searchIds(sqlite, "p", phrase, 6) : null;
  const partyRows = (
    partyIds
      ? partyIds.length === 0
        ? []
        : sqlite.prepare(`SELECT id, name, type, city FROM parties WHERE id IN (${marks(partyIds.length)}) AND +business_id = ?`).all(...partyIds, businessId)
      : sqlite
          .prepare("SELECT id, name, type, city FROM parties WHERE business_id = ? AND (name LIKE ? ESCAPE '\\' OR gstin LIKE ? ESCAPE '\\' OR city LIKE ? ESCAPE '\\' OR custom_search_text LIKE ? ESCAPE '\\') LIMIT 6")
          .all(businessId, like, like, like, like)
  ) as Array<{ id: string; name: string; type: string; city: string | null }>;
  const partyHits = partyRows.map((p) => ({
    id: p.id,
    name: p.name,
    subtitle: `${p.type}${p.city ? ` · ${p.city}` : ""}`,
    href: `/parties/${p.id}`,
  }));

  const itemIds = phrase ? searchIds(sqlite, "i", phrase, 6) : null;
  const itemRows = (
    itemIds
      ? itemIds.length === 0
        ? []
        : sqlite.prepare(`SELECT id, name, sku, hsn_sac AS hsnSac FROM items WHERE id IN (${marks(itemIds.length)}) AND +business_id = ?`).all(...itemIds, businessId)
      : sqlite
          .prepare("SELECT id, name, sku, hsn_sac AS hsnSac FROM items WHERE business_id = ? AND (name LIKE ? ESCAPE '\\' OR sku LIKE ? ESCAPE '\\' OR hsn_sac LIKE ? ESCAPE '\\' OR custom_search_text LIKE ? ESCAPE '\\') LIMIT 6")
          .all(businessId, like, like, like, like)
  ) as Array<{ id: string; name: string; sku: string | null; hsnSac: string | null }>;
  const itemHits = itemRows.map((i) => ({
    id: i.id,
    name: i.name,
    subtitle: i.hsnSac ? `HSN ${i.hsnSac}` : (i.sku ?? "Item"),
    href: `/items/${i.id}`,
  }));

  // A person limited to some kinds of voucher is shown only those; more are fetched so six of theirs can be found.
  const allowedTypes = scope?.voucherTypes ?? null;
  const voucherIds = phrase ? searchIds(sqlite, "v", phrase, allowedTypes ? 300 : 6) : null;
  const typeSql = allowedTypes ? (allowedTypes.length > 0 ? ` AND voucher_type IN (${marks(allowedTypes.length)})` : " AND 0") : "";
  const voucherRows = (
    voucherIds
      ? voucherIds.length === 0
        ? []
        : sqlite
            // Looked up by their ids (the "+" keeps the database from walking every voucher of the business), and sorted here.
            .prepare(`SELECT id, voucher_number AS voucherNumber, voucher_type AS voucherType, voucher_date AS voucherDate, created_at AS createdAt FROM vouchers WHERE id IN (${marks(voucherIds.length)}) AND +business_id = ?${typeSql}`)
            .all(...voucherIds, businessId, ...(allowedTypes ?? []))
            .sort((x, y) => {
              const a = x as { voucherDate: string; createdAt: string };
              const b = y as { voucherDate: string; createdAt: string };
              return a.voucherDate === b.voucherDate ? b.createdAt.localeCompare(a.createdAt) : b.voucherDate.localeCompare(a.voucherDate);
            })
            .slice(0, 6)
      : // One or two letters: vouchers whose number starts with them (read straight from the index on numbers).
        // Looking inside every narration for two letters would read every voucher in the books.
        sqlite
          .prepare(
            `SELECT id, voucher_number AS voucherNumber, voucher_type AS voucherType, voucher_date AS voucherDate FROM vouchers
             WHERE business_id = ? AND voucher_number >= ? AND voucher_number < ?${typeSql}
             ORDER BY voucher_number DESC LIMIT 6`
          )
          .all(businessId, q.toUpperCase(), `${q.toUpperCase()}\uffff`, ...(allowedTypes ?? []))
  ) as Array<{ id: string; voucherNumber: string; voucherType: string; voucherDate: string }>;
  const voucherHits = voucherRows.map((v) => ({
    id: v.id,
    name: v.voucherNumber,
    subtitle: `${VOUCHER_KIND_WORDS[v.voucherType] ?? "Voucher"} · ${v.voucherDate.slice(8, 10)}/${v.voucherDate.slice(5, 7)}/${v.voucherDate.slice(0, 4)}`,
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

  return {
    parties: partyHits,
    items: scope?.items === false ? [] : itemHits,
    vouchers: voucherHits,
    accounts: scope?.accounts === false ? [] : accountHits,
    // A number or lot is stock: shown to those who may see items.
    tracked: scope?.items === false ? [] : searchTrackedValues(db, businessId, q, 6),
  };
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
  cashBelowZeroPolicy: z.enum(["ask", "block", "allow"]).optional(),
  creditLimitPolicy: z.enum(["warn", "block"]).optional(),
  booksBeginFrom: z
    .string()
    .trim()
    .optional()
    .nullable()
    .refine((v) => !v || isValidIsoDate(v), "Books begin from date is not valid."),
});

const BOOKS_BEGIN_FROM_KEY = "books_begin_from";

export function getBooksBeginFrom(db: AppDb, businessId: string): string | null {
  const row = db
    .select({ valueJson: settings.valueJson })
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, BOOKS_BEGIN_FROM_KEY)))
    .get();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.valueJson) as { date?: string | null };
    return typeof parsed?.date === "string" && parsed.date ? parsed.date : null;
  } catch {
    return null;
  }
}

export function getBusinessProfile(db: AppDb, businessId: string) {
  const biz = db.select().from(businesses).where(eq(businesses.id, businessId)).get();
  if (!biz) throw new NotFoundError("Business not found");
  return { ...biz, booksBeginFrom: getBooksBeginFrom(db, businessId), cashBelowZeroPolicy: getCashBelowZeroPolicy(db, businessId), creditLimitPolicy: getCreditLimitPolicy(db, businessId) };
}

export function updateBusinessProfile(
  db: AppDb,
  businessId: string,
  patch: z.infer<typeof businessProfilePatchSchema>
) {
  const existing = getBusinessProfile(db, businessId);
  const { booksBeginFrom, cashBelowZeroPolicy, creditLimitPolicy, ...bizPatch } = patch;
  if (creditLimitPolicy) setCreditLimitPolicy(db, businessId, creditLimitPolicy);
  if (cashBelowZeroPolicy) setCashBelowZeroPolicy(db, businessId, cashBelowZeroPolicy);
  const now = new Date().toISOString();
  if (Object.keys(bizPatch).length > 0) {
    db.update(businesses).set({ ...bizPatch, updatedAt: now }).where(eq(businesses.id, businessId)).run();
  }
  if (booksBeginFrom !== undefined) {
    const existingSetting = db
      .select({ id: settings.id })
      .from(settings)
      .where(and(eq(settings.businessId, businessId), eq(settings.key, BOOKS_BEGIN_FROM_KEY)))
      .get();
    const val = JSON.stringify({ date: booksBeginFrom || null });
    if (existingSetting) {
      db.update(settings).set({ valueJson: val, updatedAt: now }).where(eq(settings.id, existingSetting.id)).run();
    } else {
      db.insert(settings)
        .values({ id: newId("set"), businessId, key: BOOKS_BEGIN_FROM_KEY, valueJson: val, updatedAt: now })
        .run();
    }
  }
  writeAuditLog(db, {
    businessId,
    entityType: "business",
    entityId: businessId,
    action: "alter",
    oldValue: { name: existing.name, gstin: existing.gstin, stateCode: existing.stateCode, booksBeginFrom: existing.booksBeginFrom },
    newValue: patch,
  });
  return getBusinessProfile(db, businessId);
}

export interface PrintPreferences {
  template: "a4_classic" | "a4_modern" | "thermal_80mm";
  showHsn: boolean;
  showDiscount: boolean;
  showTaxBreakup: boolean;
  showBankQr: boolean;
  headerText: string;
  footerText: string;
  watermark: string;
}

export function getPrintPrefs(
  db: AppDb,
  businessId: string,
  voucherType: string
): PrintPreferences {
  const biz = getBusinessProfile(db, businessId);
  const fallback: PrintPreferences = {
    template: (biz.defaultTemplate as PrintPreferences["template"]) || "a4_classic",
    showHsn: true,
    showDiscount: true,
    showTaxBreakup: true,
    showBankQr: true,
    headerText: biz.invoiceHeaderText ?? "",
    footerText: biz.invoiceFooterText ?? "Subject to local jurisdiction. Thank you for your business.",
    watermark: biz.invoiceWatermark ?? "",
  };
  const key = `print_prefs_${voucherType}`;
  const row = db
    .select({ valueJson: settings.valueJson })
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, key)))
    .get();
  if (!row) return fallback;
  try {
    const parsed = JSON.parse(row.valueJson) as Partial<PrintPreferences>;
    return {
      template:
        parsed.template === "a4_classic" ||
        parsed.template === "a4_modern" ||
        parsed.template === "thermal_80mm"
          ? parsed.template
          : fallback.template,
      showHsn: typeof parsed.showHsn === "boolean" ? parsed.showHsn : fallback.showHsn,
      showDiscount: typeof parsed.showDiscount === "boolean" ? parsed.showDiscount : fallback.showDiscount,
      showTaxBreakup: typeof parsed.showTaxBreakup === "boolean" ? parsed.showTaxBreakup : fallback.showTaxBreakup,
      showBankQr: typeof parsed.showBankQr === "boolean" ? parsed.showBankQr : fallback.showBankQr,
      headerText: typeof parsed.headerText === "string" ? parsed.headerText : fallback.headerText,
      footerText: typeof parsed.footerText === "string" ? parsed.footerText : fallback.footerText,
      watermark: typeof parsed.watermark === "string" ? parsed.watermark : fallback.watermark,
    };
  } catch {
    return fallback;
  }
}

export function savePrintPrefs(
  db: AppDb,
  businessId: string,
  voucherType: string,
  prefs: PrintPreferences
): PrintPreferences {
  const key = `print_prefs_${voucherType}`;
  const now = new Date().toISOString();
  const existing = db
    .select({ id: settings.id })
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, key)))
    .get();
  if (existing) {
    db.update(settings)
      .set({ valueJson: JSON.stringify(prefs), updatedAt: now })
      .where(eq(settings.id, existing.id))
      .run();
  } else {
    db.insert(settings)
      .values({ id: newId("set"), businessId, key, valueJson: JSON.stringify(prefs), updatedAt: now })
      .run();
  }
  return prefs;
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

    // A1: ledger openings set by the import have their other side in Opening Balance Equity.
    syncOpeningBalanceEquity(tdb, businessId);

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

const GST_RATES_KEY = "gst_rates";

export interface GstRateSettings {
  activeRatesBps: number[];
  legacyRatesBps: number[];
}

export function getGstRateSettings(db: AppDb, businessId: string): GstRateSettings {
  const row = db
    .select()
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, GST_RATES_KEY)))
    .get();
  if (!row) {
    return {
      activeRatesBps: [...DEFAULT_ACTIVE_GST_RATE_BPS],
      legacyRatesBps: [...LEGACY_GST_RATE_BPS],
    };
  }
  try {
    const parsed = JSON.parse(row.valueJson) as Partial<GstRateSettings>;
    return {
      activeRatesBps: Array.isArray(parsed.activeRatesBps) && parsed.activeRatesBps.length > 0
        ? parsed.activeRatesBps
        : [...DEFAULT_ACTIVE_GST_RATE_BPS],
      legacyRatesBps: Array.isArray(parsed.legacyRatesBps)
        ? parsed.legacyRatesBps
        : [...LEGACY_GST_RATE_BPS],
    };
  } catch {
    return {
      activeRatesBps: [...DEFAULT_ACTIVE_GST_RATE_BPS],
      legacyRatesBps: [...LEGACY_GST_RATE_BPS],
    };
  }
}

export function saveGstRateSettings(
  db: AppDb,
  businessId: string,
  input: { activeRatesBps: number[]; legacyRatesBps?: number[] }
): GstRateSettings {
  const cleanActive = [...new Set(input.activeRatesBps.filter((n) => Number.isInteger(n) && n >= 0 && n <= 10000))].sort(
    (a, b) => a - b
  );
  if (cleanActive.length === 0) {
    throw new ValidationError("Keep at least one active GST rate.");
  }
  const cleanLegacy = [
    ...new Set(
      (input.legacyRatesBps ?? [...LEGACY_GST_RATE_BPS]).filter(
        (n) => Number.isInteger(n) && n >= 0 && n <= 10000 && !cleanActive.includes(n)
      )
    ),
  ].sort((a, b) => a - b);

  const next: GstRateSettings = { activeRatesBps: cleanActive, legacyRatesBps: cleanLegacy };
  const now = new Date().toISOString();
  const existing = db
    .select({ id: settings.id })
    .from(settings)
    .where(and(eq(settings.businessId, businessId), eq(settings.key, GST_RATES_KEY)))
    .get();
  if (existing) {
    db.update(settings)
      .set({ valueJson: JSON.stringify(next), updatedAt: now })
      .where(eq(settings.id, existing.id))
      .run();
  } else {
    db.insert(settings)
      .values({
        id: newId("set"),
        businessId,
        key: GST_RATES_KEY,
        valueJson: JSON.stringify(next),
        updatedAt: now,
      })
      .run();
  }

  writeAuditLog(db, {
    businessId,
    entityType: "settings",
    entityId: GST_RATES_KEY,
    action: "alter",
    newValue: next,
  });

  return next;
}

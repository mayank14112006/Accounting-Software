import { eq, and } from "drizzle-orm";
import type { AppDb } from "../index.ts";
import {
  businesses,
  financialYears,
  users,
} from "../schema/core.ts";
import {
  accountGroups,
  accounts,
  voucherSeries,
} from "../schema/accounting.ts";
import { units } from "../schema/inventory.ts";
import { DEFAULT_UNITS } from "../../lib/constants/gst.ts";

export const DEFAULT_BUSINESS_ID = "biz_default";

interface GroupSeed {
  code: string;
  name: string;
  parentCode: string | null;
  nature: "asset" | "liability" | "equity" | "income" | "expense";
  affectsGrossProfit: boolean;
  sortOrder: number;
}

interface AccountSeed {
  code: string;
  name: string;
  groupCode: string;
  openingBalanceSide: "dr" | "cr";
  isBankAccount?: boolean;
}

interface SeriesSeed {
  voucherType:
    | "sales"
    | "purchase"
    | "credit_note"
    | "debit_note"
    | "receipt"
    | "payment"
    | "journal"
    | "contra"
    | "bill_of_supply";
  name: string;
  prefix: string;
  padding: number;
}

/** Tally-style Indian Chart of Accounts groups */
export const TALLY_ACCOUNT_GROUPS: readonly GroupSeed[] = [
  // Primary groups
  { code: "CAPITAL", name: "Capital Account", parentCode: null, nature: "equity", affectsGrossProfit: false, sortOrder: 10 },
  { code: "LOANS_LIAB", name: "Loans (Liability)", parentCode: null, nature: "liability", affectsGrossProfit: false, sortOrder: 20 },
  { code: "CURR_LIAB", name: "Current Liabilities", parentCode: null, nature: "liability", affectsGrossProfit: false, sortOrder: 30 },
  { code: "FIXED_ASSETS", name: "Fixed Assets", parentCode: null, nature: "asset", affectsGrossProfit: false, sortOrder: 40 },
  { code: "CURR_ASSETS", name: "Current Assets", parentCode: null, nature: "asset", affectsGrossProfit: false, sortOrder: 50 },
  { code: "SALES", name: "Sales Accounts", parentCode: null, nature: "income", affectsGrossProfit: true, sortOrder: 60 },
  { code: "PURCHASES", name: "Purchase Accounts", parentCode: null, nature: "expense", affectsGrossProfit: true, sortOrder: 70 },
  { code: "DIRECT_INCOME", name: "Direct Incomes", parentCode: null, nature: "income", affectsGrossProfit: true, sortOrder: 80 },
  { code: "DIRECT_EXP", name: "Direct Expenses", parentCode: null, nature: "expense", affectsGrossProfit: true, sortOrder: 90 },
  { code: "INDIRECT_INCOME", name: "Indirect Incomes", parentCode: null, nature: "income", affectsGrossProfit: false, sortOrder: 100 },
  { code: "INDIRECT_EXP", name: "Indirect Expenses", parentCode: null, nature: "expense", affectsGrossProfit: false, sortOrder: 110 },
  { code: "SUSPENSE", name: "Suspense A/c", parentCode: null, nature: "asset", affectsGrossProfit: false, sortOrder: 120 },

  // Sub-groups under Current Liabilities
  { code: "SUNDRY_CREDITORS", name: "Sundry Creditors", parentCode: "CURR_LIAB", nature: "liability", affectsGrossProfit: false, sortOrder: 31 },
  { code: "DUTIES_TAXES", name: "Duties & Taxes", parentCode: "CURR_LIAB", nature: "liability", affectsGrossProfit: false, sortOrder: 32 },
  { code: "OTHER_CURR_LIAB", name: "Other Current Liabilities", parentCode: "CURR_LIAB", nature: "liability", affectsGrossProfit: false, sortOrder: 33 },

  // Sub-groups under Current Assets
  { code: "CASH_IN_HAND", name: "Cash-in-Hand", parentCode: "CURR_ASSETS", nature: "asset", affectsGrossProfit: false, sortOrder: 51 },
  { code: "BANK_ACCOUNTS", name: "Bank Accounts", parentCode: "CURR_ASSETS", nature: "asset", affectsGrossProfit: false, sortOrder: 52 },
  { code: "SUNDRY_DEBTORS", name: "Sundry Debtors", parentCode: "CURR_ASSETS", nature: "asset", affectsGrossProfit: false, sortOrder: 53 },
  { code: "STOCK_IN_HAND", name: "Stock-in-Hand", parentCode: "CURR_ASSETS", nature: "asset", affectsGrossProfit: false, sortOrder: 54 },
  { code: "TAX_CREDITS", name: "GST Input & Tax Credits", parentCode: "CURR_ASSETS", nature: "asset", affectsGrossProfit: false, sortOrder: 55 },
  { code: "DEPOSITS_ADV", name: "Loans & Advances (Asset)", parentCode: "CURR_ASSETS", nature: "asset", affectsGrossProfit: false, sortOrder: 56 },
] as const;

/** Default system ledgers seeded under the Tally-style groups */
export const DEFAULT_SYSTEM_ACCOUNTS: readonly AccountSeed[] = [
  // Equity
  { code: "OWNERS_CAPITAL", name: "Owner's Capital", groupCode: "CAPITAL", openingBalanceSide: "cr" },
  { code: "DRAWINGS", name: "Drawings", groupCode: "CAPITAL", openingBalanceSide: "dr" },
  { code: "OPENING_BALANCE_EQUITY", name: "Opening Balance Equity", groupCode: "CAPITAL", openingBalanceSide: "cr" },

  // Loans
  { code: "SECURED_LOAN", name: "Secured Loans", groupCode: "LOANS_LIAB", openingBalanceSide: "cr" },
  { code: "UNSECURED_LOAN", name: "Unsecured Loans", groupCode: "LOANS_LIAB", openingBalanceSide: "cr" },

  // Current Assets
  { code: "CASH", name: "Cash", groupCode: "CASH_IN_HAND", openingBalanceSide: "dr" },
  { code: "STOCK", name: "Stock-in-Hand", groupCode: "STOCK_IN_HAND", openingBalanceSide: "dr" },
  { code: "GST_IN_CGST", name: "GST Input CGST", groupCode: "TAX_CREDITS", openingBalanceSide: "dr" },
  { code: "GST_IN_SGST", name: "GST Input SGST", groupCode: "TAX_CREDITS", openingBalanceSide: "dr" },
  { code: "GST_IN_IGST", name: "GST Input IGST", groupCode: "TAX_CREDITS", openingBalanceSide: "dr" },
  { code: "GST_IN_CESS", name: "GST Input Cess", groupCode: "TAX_CREDITS", openingBalanceSide: "dr" },
  { code: "TDS_RECEIVABLE", name: "TDS Receivable", groupCode: "TAX_CREDITS", openingBalanceSide: "dr" },

  // Current Liabilities & Duties & Taxes
  { code: "GST_OUT_CGST", name: "GST Output CGST", groupCode: "DUTIES_TAXES", openingBalanceSide: "cr" },
  { code: "GST_OUT_SGST", name: "GST Output SGST", groupCode: "DUTIES_TAXES", openingBalanceSide: "cr" },
  { code: "GST_OUT_IGST", name: "GST Output IGST", groupCode: "DUTIES_TAXES", openingBalanceSide: "cr" },
  { code: "GST_OUT_CESS", name: "GST Output Cess", groupCode: "DUTIES_TAXES", openingBalanceSide: "cr" },
  { code: "TDS_PAYABLE", name: "TDS Payable", groupCode: "DUTIES_TAXES", openingBalanceSide: "cr" },

  // Fixed Assets
  { code: "FURNITURE", name: "Furniture & Fixtures", groupCode: "FIXED_ASSETS", openingBalanceSide: "dr" },
  { code: "COMPUTERS", name: "Computers & Peripherals", groupCode: "FIXED_ASSETS", openingBalanceSide: "dr" },
  { code: "OFFICE_EQUIP", name: "Office Equipment", groupCode: "FIXED_ASSETS", openingBalanceSide: "dr" },
  { code: "VEHICLES", name: "Vehicles", groupCode: "FIXED_ASSETS", openingBalanceSide: "dr" },

  // Sales & Purchases
  { code: "SALES_TAXABLE", name: "Sales", groupCode: "SALES", openingBalanceSide: "cr" },
  { code: "SALES_EXEMPT", name: "Sales - Exempt / Nil-rated", groupCode: "SALES", openingBalanceSide: "cr" },
  { code: "SALES_RETURN", name: "Sales Returns", groupCode: "SALES", openingBalanceSide: "dr" },
  { code: "PURCHASE_TAXABLE", name: "Purchases", groupCode: "PURCHASES", openingBalanceSide: "dr" },
  { code: "PURCHASE_EXEMPT", name: "Purchases - Exempt / Nil-rated", groupCode: "PURCHASES", openingBalanceSide: "dr" },
  { code: "PURCHASE_RETURN", name: "Purchase Returns", groupCode: "PURCHASES", openingBalanceSide: "cr" },

  // Direct Income / Expenses
  { code: "FREIGHT_COLLECTED", name: "Freight Collected", groupCode: "DIRECT_INCOME", openingBalanceSide: "cr" },
  { code: "SERVICE_INCOME", name: "Service Income", groupCode: "DIRECT_INCOME", openingBalanceSide: "cr" },
  { code: "FREIGHT_INWARD", name: "Freight Inward", groupCode: "DIRECT_EXP", openingBalanceSide: "dr" },
  { code: "COGS", name: "Cost of Goods Sold", groupCode: "DIRECT_EXP", openingBalanceSide: "dr" },

  // Indirect Income
  { code: "DISCOUNT_RECEIVED", name: "Discount Received", groupCode: "INDIRECT_INCOME", openingBalanceSide: "cr" },
  { code: "INTEREST_RECEIVED", name: "Interest Received", groupCode: "INDIRECT_INCOME", openingBalanceSide: "cr" },
  { code: "MISC_INCOME", name: "Miscellaneous Income", groupCode: "INDIRECT_INCOME", openingBalanceSide: "cr" },

  // Indirect Expenses
  { code: "BANK_CHARGES", name: "Bank Charges", groupCode: "INDIRECT_EXP", openingBalanceSide: "dr" },
  { code: "INTEREST_PAID", name: "Interest Paid", groupCode: "INDIRECT_EXP", openingBalanceSide: "dr" },
  { code: "DISCOUNT_ALLOWED", name: "Discount Allowed", groupCode: "INDIRECT_EXP", openingBalanceSide: "dr" },
  { code: "ROUND_OFF", name: "Round-off", groupCode: "INDIRECT_EXP", openingBalanceSide: "dr" },
  { code: "RENT", name: "Rent", groupCode: "INDIRECT_EXP", openingBalanceSide: "dr" },
  { code: "SALARIES", name: "Salaries & Wages", groupCode: "INDIRECT_EXP", openingBalanceSide: "dr" },
  { code: "ELECTRICITY", name: "Electricity & Utilities", groupCode: "INDIRECT_EXP", openingBalanceSide: "dr" },
  { code: "OFFICE_EXP", name: "Office & General Expenses", groupCode: "INDIRECT_EXP", openingBalanceSide: "dr" },
  { code: "FREIGHT_OUTWARD", name: "Freight Outward", groupCode: "INDIRECT_EXP", openingBalanceSide: "dr" },
  { code: "STOCK_ADJ", name: "Inventory Adjustment", groupCode: "INDIRECT_EXP", openingBalanceSide: "dr" },

  // Suspense
  { code: "SUSPENSE", name: "Suspense A/c", groupCode: "SUSPENSE", openingBalanceSide: "dr" },
] as const;

export const DEFAULT_VOUCHER_SERIES: readonly SeriesSeed[] = [
  { voucherType: "sales", name: "Default", prefix: "INV/", padding: 4 },
  { voucherType: "bill_of_supply", name: "Default", prefix: "BOS/", padding: 4 },
  { voucherType: "purchase", name: "Default", prefix: "PUR/", padding: 4 },
  { voucherType: "credit_note", name: "Default", prefix: "CN/", padding: 4 },
  { voucherType: "debit_note", name: "Default", prefix: "DN/", padding: 4 },
  { voucherType: "receipt", name: "Default", prefix: "RCP/", padding: 4 },
  { voucherType: "payment", name: "Default", prefix: "PMT/", padding: 4 },
  { voucherType: "journal", name: "Default", prefix: "JRN/", padding: 4 },
  { voucherType: "contra", name: "Default", prefix: "CNT/", padding: 4 },
] as const;

export function getIndianFinancialYearDates(date: Date): {
  label: string;
  startDate: string;
  endDate: string;
} {
  const year = date.getFullYear();
  const month = date.getMonth() + 1; // 1..12
  const startYear = month >= 4 ? year : year - 1;
  const endYear = startYear + 1;
  const shortEnd = String(endYear).slice(-2);
  return {
    label: `${startYear}-${shortEnd}`,
    startDate: `${startYear}-04-01`,
    endDate: `${endYear}-03-31`,
  };
}

/**
 * Idempotently seeds the default business, owner user, current Indian FY,
 * Tally-style Chart of Accounts, default GST/stock units, and voucher series.
 */
export function seedChartOfAccounts(
  db: AppDb,
  options?: { businessId?: string; businessName?: string; referenceDate?: Date }
): { businessId: string; financialYearId: string; groupCount: number; accountCount: number } {
  const now = new Date().toISOString();
  const businessId = options?.businessId ?? DEFAULT_BUSINESS_ID;
  const fy = getIndianFinancialYearDates(options?.referenceDate ?? new Date());
  const financialYearId = `fy_${businessId}_${fy.label}`;

  // 1. Default Business
  db.insert(businesses)
    .values({
      id: businessId,
      name: options?.businessName ?? "My Business",
      stateCode: "07", // Delhi default; editable in Settings / Wizard
      gstRegistrationType: "regular",
      defaultTemplate: "a4_classic",
      negativeStockPolicy: "warn",
      uiMode: "simple",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();

  // 2. Default Owner User (roles groundwork)
  db.insert(users)
    .values({
      id: `usr_${businessId}_owner`,
      businessId,
      name: "Owner",
      email: null,
      role: "owner",
      isActive: 1,
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();

  // 3. Current Indian Financial Year (April–March)
  db.insert(financialYears)
    .values({
      id: financialYearId,
      businessId,
      label: fy.label,
      startDate: fy.startDate,
      endDate: fy.endDate,
      isCurrent: 1,
      isClosed: 0,
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();

  // 4. Account Groups (primary first, then sub-groups)
  const groupIdByCode = new Map<string, string>();
  const primaries = TALLY_ACCOUNT_GROUPS.filter((g) => g.parentCode === null);
  const children = TALLY_ACCOUNT_GROUPS.filter((g) => g.parentCode !== null);

  for (const g of primaries) {
    const id = `grp_${businessId}_${g.code}`;
    db.insert(accountGroups)
      .values({
        id,
        businessId,
        code: g.code,
        name: g.name,
        parentId: null,
        nature: g.nature,
        affectsGrossProfit: g.affectsGrossProfit ? 1 : 0,
        isSystem: 1,
        sortOrder: g.sortOrder,
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
    groupIdByCode.set(g.code, id);
  }

  for (const g of children) {
    const id = `grp_${businessId}_${g.code}`;
    const parentId = g.parentCode ? (groupIdByCode.get(g.parentCode) ?? null) : null;
    db.insert(accountGroups)
      .values({
        id,
        businessId,
        code: g.code,
        name: g.name,
        parentId,
        nature: g.nature,
        affectsGrossProfit: g.affectsGrossProfit ? 1 : 0,
        isSystem: 1,
        sortOrder: g.sortOrder,
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
    groupIdByCode.set(g.code, id);
  }

  // 5. System Accounts / Ledgers
  for (const a of DEFAULT_SYSTEM_ACCOUNTS) {
    const groupId = groupIdByCode.get(a.groupCode);
    if (!groupId) {
      throw new Error(`Missing account group code: ${a.groupCode}`);
    }
    const existing = db
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.businessId, businessId), eq(accounts.code, a.code)))
      .get();

    if (!existing) {
      db.insert(accounts)
        .values({
          id: `acc_${businessId}_${a.code}`,
          businessId,
          groupId,
          code: a.code,
          name: a.name,
          isSystem: 1,
          isPartyLedger: 0,
          isBankAccount: a.isBankAccount ? 1 : 0,
          openingBalancePaise: 0,
          openingBalanceSide: a.openingBalanceSide,
          isActive: 1,
          isDemo: 0,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .run();
    }
  }

  // 6. Default Units of Measure
  for (const u of DEFAULT_UNITS) {
    db.insert(units)
      .values({
        id: `unit_${businessId}_${u.code}`,
        businessId,
        code: u.code,
        name: u.name,
        decimalPlaces: u.decimalPlaces,
        isSystem: 1,
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
  }

  // 7. Default Voucher Numbering Series
  for (const s of DEFAULT_VOUCHER_SERIES) {
    db.insert(voucherSeries)
      .values({
        id: `ser_${businessId}_${s.voucherType}`,
        businessId,
        voucherType: s.voucherType,
        name: s.name,
        prefix: s.prefix,
        suffix: "",
        padding: s.padding,
        nextNumber: 1,
        resetPolicy: "fy",
        isDefault: 1,
        isActive: 1,
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
  }

  return {
    businessId,
    financialYearId,
    groupCount: TALLY_ACCOUNT_GROUPS.length,
    accountCount: DEFAULT_SYSTEM_ACCOUNTS.length,
  };
}

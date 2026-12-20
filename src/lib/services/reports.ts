import ExcelJS from "exceljs";
import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";
import type { AppDb } from "@/db/index.ts";
import { businesses } from "@/db/schema/core.ts";
import {
  accountGroups,
  accounts,
  billReferences,
  journalLines,
  parties,
  voucherLines,
  vouchers,
} from "@/db/schema/accounting.ts";
import { getAccountsByGroupCodes, getTrialBalance } from "../accounting/engine.ts";
import { formatDateDDMMYYYY, formatINR, toSignedDrMinusCr } from "../accounting/money.ts";
import { getTodayIST } from "../accounting/dates.ts";
import { listItems } from "./items.ts";
import { getAgingBucket } from "./vouchers.ts";

export interface ReportTableData {
  key: string;
  title: string;
  subtitle?: string;
  columns: Array<{ key: string; label: string; align?: "left" | "right" }>;
  rows: Array<Record<string, string | number | null>>;
  summary?: Array<{ label: string; value: string; tone?: "success" | "danger" | "neutral" }>;
}

/** 1. Day Book */
export function getDayBook(db: AppDb, businessId: string, fromDate: string, toDate: string) {
  return db
    .select({
      id: vouchers.id,
      date: vouchers.voucherDate,
      voucherNumber: vouchers.voucherNumber,
      voucherType: vouchers.voucherType,
      partyName: parties.name,
      narration: vouchers.narration,
      grandTotalPaise: vouchers.grandTotalPaise,
      status: vouchers.status,
    })
    .from(vouchers)
    .leftJoin(parties, eq(vouchers.partyId, parties.id))
    .where(
      and(
        eq(vouchers.businessId, businessId),
        gte(vouchers.voucherDate, fromDate),
        lte(vouchers.voucherDate, toDate)
      )
    )
    .orderBy(asc(vouchers.voucherDate), asc(vouchers.createdAt))
    .all();
}

/** 2. Cash / Bank Book */
export function getCashBankBook(db: AppDb, businessId: string, fromDate: string, toDate: string) {
  const cbAccounts = getAccountsByGroupCodes(db, businessId, ["CASH_IN_HAND", "BANK_ACCOUNTS"]);
  const cbIds = cbAccounts.map((a) => a.id);
  if (cbIds.length === 0) return { accounts: [], entries: [] };

  const openingByAcc = new Map<string, number>();
  for (const a of cbAccounts) {
    openingByAcc.set(a.id, toSignedDrMinusCr(a.openingBalancePaise, a.openingBalanceSide as "dr" | "cr"));
  }

  const allLines = db
    .select({
      id: journalLines.id,
      accountId: journalLines.accountId,
      accountName: accounts.name,
      date: journalLines.lineDate,
      debitPaise: journalLines.debitPaise,
      creditPaise: journalLines.creditPaise,
      narration: journalLines.narration,
      voucherId: vouchers.id,
      voucherNumber: vouchers.voucherNumber,
      voucherType: vouchers.voucherType,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(journalLines.accountId, accounts.id))
    .innerJoin(vouchers, eq(journalLines.voucherId, vouchers.id))
    .where(and(eq(journalLines.businessId, businessId), inArray(journalLines.accountId, cbIds)))
    .orderBy(asc(journalLines.lineDate), asc(vouchers.createdAt))
    .all();

  let openingTotal = [...openingByAcc.values()].reduce((s, v) => s + v, 0);
  const entries = [];
  let periodIn = 0;
  let periodOut = 0;

  for (const l of allLines) {
    if (l.date < fromDate) {
      openingTotal += l.debitPaise - l.creditPaise;
      continue;
    }
    if (l.date > toDate) continue;
    periodIn += l.debitPaise;
    periodOut += l.creditPaise;
    entries.push(l);
  }

  return {
    openingPaise: openingTotal,
    totalInPaise: periodIn,
    totalOutPaise: periodOut,
    closingPaise: openingTotal + periodIn - periodOut,
    entries,
  };
}

/** 3. Profit & Loss */
export function getProfitAndLoss(db: AppDb, businessId: string, fromDate: string, toDate: string) {
  const rows = db
    .select({
      accountId: accounts.id,
      accountName: accounts.name,
      groupName: accountGroups.name,
      nature: accountGroups.nature,
      affectsGrossProfit: accountGroups.affectsGrossProfit,
      debitPaise: journalLines.debitPaise,
      creditPaise: journalLines.creditPaise,
    })
    .from(journalLines)
    .innerJoin(accounts, eq(journalLines.accountId, accounts.id))
    .innerJoin(accountGroups, eq(accounts.groupId, accountGroups.id))
    .where(
      and(
        eq(journalLines.businessId, businessId),
        gte(journalLines.lineDate, fromDate),
        lte(journalLines.lineDate, toDate),
        inArray(accountGroups.nature, ["income", "expense"])
      )
    )
    .all();

  const agg = new Map<
    string,
    { accountId: string; accountName: string; groupName: string; nature: string; affectsGross: boolean; amountPaise: number }
  >();

  for (const r of rows) {
    const cur = agg.get(r.accountId) ?? {
      accountId: r.accountId,
      accountName: r.accountName,
      groupName: r.groupName,
      nature: r.nature,
      affectsGross: r.affectsGrossProfit === 1,
      amountPaise: 0,
    };
    // Income: credit - debit; Expense: debit - credit
    cur.amountPaise +=
      r.nature === "income" ? r.creditPaise - r.debitPaise : r.debitPaise - r.creditPaise;
    agg.set(r.accountId, cur);
  }

  const all = [...agg.values()].filter((x) => x.amountPaise !== 0);
  const directIncome = all.filter((x) => x.nature === "income" && x.affectsGross);
  const directExpense = all.filter((x) => x.nature === "expense" && x.affectsGross);
  const indirectIncome = all.filter((x) => x.nature === "income" && !x.affectsGross);
  const indirectExpense = all.filter((x) => x.nature === "expense" && !x.affectsGross);

  const sum = (xs: typeof all) => xs.reduce((s, r) => s + r.amountPaise, 0);
  const totalDirectIncome = sum(directIncome);
  const totalDirectExpense = sum(directExpense);
  const grossProfitPaise = totalDirectIncome - totalDirectExpense;
  const totalIndirectIncome = sum(indirectIncome);
  const totalIndirectExpense = sum(indirectExpense);
  const netProfitPaise = grossProfitPaise + totalIndirectIncome - totalIndirectExpense;

  return {
    directIncome,
    directExpense,
    indirectIncome,
    indirectExpense,
    totalIncomePaise: totalDirectIncome + totalIndirectIncome,
    totalExpensePaise: totalDirectExpense + totalIndirectExpense,
    grossProfitPaise,
    netProfitPaise,
  };
}

/** 4. Balance Sheet (reconciles Assets === Liabilities + Equity + Net Profit) */
export function getBalanceSheet(db: AppDb, businessId: string, asOfDate: string) {
  const tb = getTrialBalance(db, { businessId, asOfDate });
  const assets: typeof tb.rows = [];
  const liabilitiesAndEquity: typeof tb.rows = [];
  let totalAssetsPaise = 0;
  let totalLiabEquityPaise = 0;
  let netIncomeExpensePaise = 0; // Cr - Dr for income/expense = profit

  for (const r of tb.rows) {
    const drMinusCr = r.debitPaise - r.creditPaise;
    if (r.nature === "asset") {
      assets.push(r);
      totalAssetsPaise += drMinusCr;
    } else if (r.nature === "liability" || r.nature === "equity") {
      liabilitiesAndEquity.push(r);
      totalLiabEquityPaise += -drMinusCr;
    } else {
      netIncomeExpensePaise += -drMinusCr;
    }
  }

  const totalLiabEqWithProfit = totalLiabEquityPaise + netIncomeExpensePaise;
  const differencePaise = totalAssetsPaise - totalLiabEqWithProfit;

  return {
    assets,
    liabilitiesAndEquity,
    currentProfitPaise: netIncomeExpensePaise,
    totalAssetsPaise,
    totalLiabilitiesAndEquityPaise: totalLiabEqWithProfit,
    differencePaise,
    isBalanced: differencePaise === 0,
  };
}

/** 5. Outstanding & Aging (0–30, 31–60, 61–90, 90+) */
export function getOutstandingAging(
  db: AppDb,
  businessId: string,
  direction: "receivable" | "payable",
  asOfDate = getTodayIST()
) {
  const refs = db
    .select({
      ref: billReferences,
      partyName: parties.name,
      partyPhone: parties.phone,
    })
    .from(billReferences)
    .innerJoin(parties, eq(billReferences.partyId, parties.id))
    .where(
      and(
        eq(billReferences.businessId, businessId),
        eq(billReferences.direction, direction),
        inArray(billReferences.status, ["open", "partial"])
      )
    )
    .orderBy(asc(billReferences.dueDate))
    .all();

  const buckets = {
    not_due: 0,
    "0_30": 0,
    "31_60": 0,
    "61_90": 0,
    "90_plus": 0,
  };
  let totalPendingPaise = 0;

  const rows = refs.map(({ ref, partyName, partyPhone }) => {
    const pending = ref.originalAmountPaise - ref.settledAmountPaise;
    const aging = getAgingBucket(ref.dueDate, asOfDate);
    buckets[aging.agingBucket] += pending;
    totalPendingPaise += pending;
    return {
      id: ref.id,
      voucherId: ref.voucherId,
      partyId: ref.partyId,
      partyName,
      partyPhone,
      refNumber: ref.refNumber,
      refDate: ref.refDate,
      dueDate: ref.dueDate,
      originalAmountPaise: ref.originalAmountPaise,
      settledAmountPaise: ref.settledAmountPaise,
      pendingAmountPaise: pending,
      overdueDays: aging.overdueDays,
      agingBucket: aging.agingBucket,
    };
  });

  return { rows, buckets, totalPendingPaise };
}

/** 6. Sales / Purchase Register */
export function getSalesPurchaseRegister(
  db: AppDb,
  businessId: string,
  side: "sales" | "purchase",
  fromDate: string,
  toDate: string
) {
  const types =
    side === "sales" ? ["sales", "bill_of_supply", "credit_note"] : ["purchase", "debit_note"];

  return db
    .select({
      id: vouchers.id,
      date: vouchers.voucherDate,
      voucherNumber: vouchers.voucherNumber,
      voucherType: vouchers.voucherType,
      partyName: parties.name,
      partyGstin: parties.gstin,
      taxablePaise: vouchers.taxableTotalPaise,
      cgstPaise: vouchers.cgstTotalPaise,
      sgstPaise: vouchers.sgstTotalPaise,
      igstPaise: vouchers.igstTotalPaise,
      cessPaise: vouchers.cessTotalPaise,
      roundOffPaise: vouchers.roundOffPaise,
      grandTotalPaise: vouchers.grandTotalPaise,
      status: vouchers.status,
    })
    .from(vouchers)
    .leftJoin(parties, eq(vouchers.partyId, parties.id))
    .where(
      and(
        eq(vouchers.businessId, businessId),
        inArray(vouchers.voucherType, types as Array<"sales" | "bill_of_supply" | "credit_note" | "purchase" | "debit_note">),
        gte(vouchers.voucherDate, fromDate),
        lte(vouchers.voucherDate, toDate),
        eq(vouchers.status, "posted")
      )
    )
    .orderBy(asc(vouchers.voucherDate), asc(vouchers.voucherNumber))
    .all();
}

/** 7. GST Summary (GSTR-1 style, GSTR-3B style, HSN summary) */
export function getGstSummary(
  db: AppDb,
  businessId: string,
  fromDate: string,
  toDate: string
) {
  const salesRows = getSalesPurchaseRegister(db, businessId, "sales", fromDate, toDate);
  const purchaseRows = getSalesPurchaseRegister(db, businessId, "purchase", fromDate, toDate);

  const zeroTax = () => ({ taxable: 0, cgst: 0, sgst: 0, igst: 0, cess: 0, total: 0 });
  const b2b = zeroTax();
  const b2c = zeroTax();
  const creditNotes = zeroTax();
  const itc = zeroTax();

  for (const r of salesRows) {
    const target =
      r.voucherType === "credit_note"
        ? creditNotes
        : r.partyGstin
          ? b2b
          : b2c;
    target.taxable += r.taxablePaise;
    target.cgst += r.cgstPaise;
    target.sgst += r.sgstPaise;
    target.igst += r.igstPaise;
    target.cess += r.cessPaise;
    target.total += r.grandTotalPaise;
  }

  for (const r of purchaseRows) {
    const sign = r.voucherType === "debit_note" ? -1 : 1;
    itc.taxable += sign * r.taxablePaise;
    itc.cgst += sign * r.cgstPaise;
    itc.sgst += sign * r.sgstPaise;
    itc.igst += sign * r.igstPaise;
    itc.cess += sign * r.cessPaise;
    itc.total += sign * r.grandTotalPaise;
  }

  const outward = {
    taxable: b2b.taxable + b2c.taxable - creditNotes.taxable,
    cgst: b2b.cgst + b2c.cgst - creditNotes.cgst,
    sgst: b2b.sgst + b2c.sgst - creditNotes.sgst,
    igst: b2b.igst + b2c.igst - creditNotes.igst,
    cess: b2b.cess + b2c.cess - creditNotes.cess,
  };

  const netPayable = {
    cgst: outward.cgst - itc.cgst,
    sgst: outward.sgst - itc.sgst,
    igst: outward.igst - itc.igst,
    cess: outward.cess - itc.cess,
  };

  // HSN Summary across outward sales
  const lineRows = db
    .select({
      hsnSac: voucherLines.hsnSac,
      qtyMilli: voucherLines.qtyMilli,
      taxablePaise: voucherLines.taxableValuePaise,
      cgstPaise: voucherLines.cgstPaise,
      sgstPaise: voucherLines.sgstPaise,
      igstPaise: voucherLines.igstPaise,
      cessPaise: voucherLines.cessPaise,
      voucherType: vouchers.voucherType,
    })
    .from(voucherLines)
    .innerJoin(vouchers, eq(voucherLines.voucherId, vouchers.id))
    .where(
      and(
        eq(vouchers.businessId, businessId),
        inArray(vouchers.voucherType, ["sales", "bill_of_supply", "credit_note"]),
        eq(vouchers.status, "posted"),
        gte(vouchers.voucherDate, fromDate),
        lte(vouchers.voucherDate, toDate)
      )
    )
    .all();

  const hsnMap = new Map<
    string,
    { hsnSac: string; qtyMilli: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; cessPaise: number }
  >();
  for (const lr of lineRows) {
    const key = lr.hsnSac?.trim() || "UNSPECIFIED";
    const sign = lr.voucherType === "credit_note" ? -1 : 1;
    const cur = hsnMap.get(key) ?? {
      hsnSac: key,
      qtyMilli: 0,
      taxablePaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
      cessPaise: 0,
    };
    cur.qtyMilli += sign * lr.qtyMilli;
    cur.taxablePaise += sign * lr.taxablePaise;
    cur.cgstPaise += sign * lr.cgstPaise;
    cur.sgstPaise += sign * lr.sgstPaise;
    cur.igstPaise += sign * lr.igstPaise;
    cur.cessPaise += sign * lr.cessPaise;
    hsnMap.set(key, cur);
  }

  return {
    gstr1: { b2b, b2c, creditNotes },
    gstr3b: { outward, itc, netPayable },
    hsnSummary: [...hsnMap.values()].sort((a, b) => a.hsnSac.localeCompare(b.hsnSac)),
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function tallyVoucherType(vType: string): string {
  switch (vType) {
    case "sales":
    case "bill_of_supply":
      return "Sales";
    case "purchase":
      return "Purchase";
    case "credit_note":
      return "Credit Note";
    case "debit_note":
      return "Debit Note";
    case "receipt":
      return "Receipt";
    case "payment":
      return "Payment";
    case "contra":
      return "Contra";
    default:
      return "Journal";
  }
}

/**
 * Generates Tally Prime / Tally.ERP 9 importable XML for posted vouchers in range.
 */
export function buildTallyXmlExport(
  db: AppDb,
  businessId: string,
  fromDate: string,
  toDate: string
): string {
  const biz = db.select().from(businesses).where(eq(businesses.id, businessId)).get()!;
  const postedVouchers = db
    .select()
    .from(vouchers)
    .where(
      and(
        eq(vouchers.businessId, businessId),
        eq(vouchers.status, "posted"),
        gte(vouchers.voucherDate, fromDate),
        lte(vouchers.voucherDate, toDate)
      )
    )
    .orderBy(asc(vouchers.voucherDate), asc(vouchers.voucherNumber))
    .all();

  const voucherXmlParts: string[] = [];
  for (const v of postedVouchers) {
    const jl = db
      .select({
        debitPaise: journalLines.debitPaise,
        creditPaise: journalLines.creditPaise,
        accountName: accounts.name,
      })
      .from(journalLines)
      .innerJoin(accounts, eq(journalLines.accountId, accounts.id))
      .where(and(eq(journalLines.voucherId, v.id), eq(journalLines.isReversal, 0)))
      .all();

    if (jl.length === 0) continue;
    const tDate = v.voucherDate.replace(/-/g, "");
    const tType = tallyVoucherType(v.voucherType);

    const ledgerEntries = jl
      .map((l) => {
        const isDeemedPositive = l.debitPaise > 0;
        const amtRupees = ((isDeemedPositive ? -l.debitPaise : l.creditPaise) / 100).toFixed(2);
        return `          <ALLLEDGERENTRIES.LIST>
            <LEDGERNAME>${escapeXml(l.accountName)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${isDeemedPositive ? "Yes" : "No"}</ISDEEMEDPOSITIVE>
            <AMOUNT>${amtRupees}</AMOUNT>
          </ALLLEDGERENTRIES.LIST>`;
      })
      .join("\n");

    voucherXmlParts.push(`      <TALLYMESSAGE xmlns:UDF="TallyUDF">
        <VOUCHER VCHTYPE="${escapeXml(tType)}" ACTION="Create">
          <DATE>${tDate}</DATE>
          <VOUCHERTYPENAME>${escapeXml(tType)}</VOUCHERTYPENAME>
          <VOUCHERNUMBER>${escapeXml(v.voucherNumber)}</VOUCHERNUMBER>
          <NARRATION>${escapeXml(v.narration ?? "")}</NARRATION>
${ledgerEntries}
        </VOUCHER>
      </TALLYMESSAGE>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
        <STATICVARIABLES>
          <SVCURRENTCOMPANY>${escapeXml(biz.name)}</SVCURRENTCOMPANY>
        </STATICVARIABLES>
      </REQUESTDESC>
      <REQUESTDATA>
${voucherXmlParts.join("\n")}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>`;
}

/**
 * Generates an Excel (.xlsx) workbook buffer via ExcelJS for any tabular report.
 */
export async function buildExcelBuffer(
  title: string,
  columns: ReadonlyArray<{ header: string; key: string; width?: number }>,
  rows: ReadonlyArray<Record<string, string | number | null>>
): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet(title.slice(0, 31));
  sheet.columns = columns.map((c) => ({
    header: c.header,
    key: c.key,
    width: c.width ?? 18,
  }));
  sheet.getRow(1).font = { bold: true };
  for (const r of rows) {
    sheet.addRow(r);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export function getRecentUploadsForDashboard(db: AppDb, businessId: string, limit = 5) {
  return db
    .select({
      id: uploadBatches.id,
      confirmedType: uploadBatches.confirmedType,
      status: uploadBatches.status,
      totalRows: uploadBatches.totalRows,
      createdAt: uploadBatches.createdAt,
      fileName: attachments.originalName,
    })
    .from(uploadBatches)
    .innerJoin(attachments, eq(uploadBatches.attachmentId, attachments.id))
    .where(eq(uploadBatches.businessId, businessId))
    .orderBy(desc(uploadBatches.createdAt))
    .limit(limit)
    .all();
}

import { attachments } from "@/db/schema/core.ts";
import { uploadBatches } from "@/db/schema/imports.ts";

export { listItems, formatDateDDMMYYYY, formatINR };

import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, getTrialBalance } from "@/lib/accounting/engine.ts";
import { listItems } from "@/lib/services/items.ts";
import {
  buildExcelBuffer,
  buildTallyXmlExport,
  getBalanceSheet,
  getCashBankBook,
  getDayBook,
  getGstSummary,
  getOutstandingAging,
  getProfitAndLoss,
  getRegisterLayout,
  getSalesPurchaseRegister,
  registerCustomValue,
} from "@/lib/services/reports.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import { getCurrentFyDatesIST, getTodayIST } from "@/lib/accounting/dates.ts";

export async function GET(req: NextRequest,
  context: { params: Promise<{ key: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { key } = await context.params;
    const fy = getCurrentFyDatesIST();
    const isAging = key === "outstanding-receivable" || key === "outstanding-payable";
    const fromDate = req.nextUrl.searchParams.get("fromDate") || fy.startDate;
    const toDate = req.nextUrl.searchParams.get("toDate") || (isAging ? getTodayIST() : fy.endDate);

    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    // A switched-off feature takes its exports with it, as it does its screens.
    const switches = getFeatureSwitches(db, businessId);
    if ((key === "stock-summary" && !switches.stock) || (key === "gst-summary" && !switches.gst)) {
      return NextResponse.json({ error: "This report is switched off in Settings > Customise > Features." }, { status: 404 });
    }

    // The whole-books export is reached only by its own address, which has its own rule.
    if (key === "tally-xml") {
      const xml = buildTallyXmlExport(db, businessId, fromDate, toDate);
      return new NextResponse(xml, {
        status: 200,
        headers: {
          "Content-Type": "application/xml; charset=utf-8",
          "Content-Disposition": `attachment; filename="tally-export-${fromDate}-to-${toDate}.xml"`,
        },
      });
    }

    let title = key;
    let columns: Array<{ header: string; key: string; width?: number }> = [];
    let rows: Array<Record<string, string | number | null>> = [];

    if (key === "trial-balance") {
      const tb = getTrialBalance(db, { businessId, asOfDate: toDate });
      title = "Trial Balance";
      columns = [
        { header: "Group", key: "group", width: 22 },
        { header: "Ledger", key: "account", width: 30 },
        { header: "Debit (INR)", key: "dr", width: 16 },
        { header: "Credit (INR)", key: "cr", width: 16 },
      ];
      rows = tb.rows.map((r) => ({
        group: r.groupName,
        account: r.accountName,
        dr: r.debitPaise / 100,
        cr: r.creditPaise / 100,
      }));
    } else if (key === "day-book") {
      const data = getDayBook(db, businessId, fromDate, toDate);
      title = "Day Book";
      columns = [
        { header: "Date", key: "date", width: 14 },
        { header: "Voucher No", key: "voucherNumber", width: 16 },
        { header: "Type", key: "voucherType", width: 14 },
        { header: "Party", key: "party", width: 26 },
        { header: "Amount (INR)", key: "amount", width: 16 },
        { header: "Status", key: "status", width: 12 },
      ];
      rows = data.map((r) => ({
        date: r.date,
        voucherNumber: r.voucherNumber,
        voucherType: r.voucherType,
        party: r.partyName ?? r.narration ?? "",
        amount: r.grandTotalPaise / 100,
        status: r.status,
      }));
    } else if (key === "cash-bank") {
      const data = getCashBankBook(db, businessId, fromDate, toDate);
      title = "Cash & Bank Book";
      columns = [
        { header: "Date", key: "date", width: 14 },
        { header: "Account", key: "account", width: 24 },
        { header: "Voucher No", key: "voucherNumber", width: 16 },
        { header: "Debit (In)", key: "dr", width: 14 },
        { header: "Credit (Out)", key: "cr", width: 14 },
        { header: "Narration", key: "narration", width: 32 },
      ];
      rows = data.entries.map((r) => ({
        date: r.date,
        account: r.accountName,
        voucherNumber: r.voucherNumber,
        dr: r.debitPaise / 100,
        cr: r.creditPaise / 100,
        narration: r.narration ?? "",
      }));
    } else if (key === "profit-loss") {
      const pnl = getProfitAndLoss(db, businessId, fromDate, toDate);
      title = "Profit and Loss";
      columns = [
        { header: "Category", key: "cat", width: 22 },
        { header: "Account", key: "account", width: 30 },
        { header: "Amount (INR)", key: "amt", width: 16 },
      ];
      rows = [
        ...pnl.directIncome.map((r) => ({ cat: "Direct Income", account: r.accountName, amt: r.amountPaise / 100 })),
        ...pnl.directExpense.map((r) => ({ cat: "Direct Expense", account: r.accountName, amt: r.amountPaise / 100 })),
        ...pnl.indirectIncome.map((r) => ({ cat: "Indirect Income", account: r.accountName, amt: r.amountPaise / 100 })),
        ...pnl.indirectExpense.map((r) => ({ cat: "Indirect Expense", account: r.accountName, amt: r.amountPaise / 100 })),
        { cat: "SUMMARY", account: "Gross Profit", amt: pnl.grossProfitPaise / 100 },
        { cat: "SUMMARY", account: "Net Profit", amt: pnl.netProfitPaise / 100 },
      ];
    } else if (key === "balance-sheet") {
      const bs = getBalanceSheet(db, businessId, toDate);
      title = "Balance Sheet";
      columns = [
        { header: "Side", key: "side", width: 22 },
        { header: "Ledger", key: "account", width: 30 },
        { header: "Amount (INR)", key: "amt", width: 16 },
      ];
      rows = [
        ...bs.assets.map((r) => ({ side: "Asset", account: r.accountName, amt: (r.debitPaise - r.creditPaise) / 100 })),
        ...bs.liabilitiesAndEquity.map((r) => ({ side: "Liability / Equity", account: r.accountName, amt: (r.creditPaise - r.debitPaise) / 100 })),
        { side: "Equity", account: "Current Period Profit/Loss", amt: bs.currentProfitPaise / 100 },
      ];
    } else if (key === "outstanding-receivable" || key === "outstanding-payable") {
      const dir = key === "outstanding-receivable" ? "receivable" : "payable";
      const data = getOutstandingAging(db, businessId, dir, toDate);
      title = dir === "receivable" ? "Receivables Aging" : "Payables Aging";
      columns = [
        { header: "Party", key: "party", width: 26 },
        { header: "Bill Ref", key: "ref", width: 16 },
        { header: "Due Date", key: "due", width: 14 },
        { header: "Overdue Days", key: "days", width: 14 },
        { header: "Bucket", key: "bucket", width: 12 },
        { header: "Pending (INR)", key: "pending", width: 16 },
      ];
      rows = data.rows.map((r) => ({
        party: r.partyName,
        ref: r.refNumber,
        due: r.dueDate,
        days: r.overdueDays,
        bucket: r.agingBucket,
        pending: r.pendingAmountPaise / 100,
      }));
    } else if (key === "sales-register" || key === "purchase-register") {
      const side = key === "sales-register" ? "sales" : "purchase";
      const data = getSalesPurchaseRegister(db, businessId, side, fromDate, toDate);
      title = side === "sales" ? "Sales Register" : "Purchase Register";
      const layout = getRegisterLayout(db, businessId, side);
      columns = [
        { header: "Date", key: "date", width: 14 },
        { header: "Voucher No", key: "no", width: 16 },
        { header: "Party", key: "party", width: 26 },
        ...(layout.showGst ? [{ header: "GSTIN", key: "gstin", width: 18 }] : []),
        ...layout.customColumns.map((c) => ({ header: c.label, key: `own_${c.key}`, width: 18 })),
        { header: layout.showGst ? "Taxable" : "Amount", key: "taxable", width: 14 },
        ...(layout.showGst
          ? [
              { header: "CGST", key: "cgst", width: 12 },
              { header: "SGST", key: "sgst", width: 12 },
              { header: "IGST", key: "igst", width: 12 },
            ]
          : []),
        { header: "Total", key: "total", width: 15 },
      ];
      rows = data.map((r) => ({
        ...Object.fromEntries(
          layout.customColumns.map((c) => [`own_${c.key}`, registerCustomValue(r.metadataJson, c)])
        ),
        date: r.date,
        no: r.voucherNumber,
        party: r.partyName ?? "",
        gstin: r.partyGstin ?? "",
        taxable: r.taxablePaise / 100,
        cgst: r.cgstPaise / 100,
        sgst: r.sgstPaise / 100,
        igst: r.igstPaise / 100,
        total: r.grandTotalPaise / 100,
      }));
    } else if (key === "stock-summary") {
      const list = listItems(db, businessId).filter((i) => i.itemType === "goods");
      title = "Stock Summary";
      columns = [
        { header: "Item", key: "name", width: 28 },
        { header: "HSN", key: "hsn", width: 12 },
        { header: "Qty", key: "qty", width: 12 },
        { header: "Unit", key: "unit", width: 8 },
        { header: "Avg Cost", key: "cost", width: 14 },
        { header: "Stock Value", key: "val", width: 16 },
      ];
      rows = list.map((i) => ({
        name: i.name,
        hsn: i.hsnSac ?? "",
        qty: i.currentQtyMilli / 1000,
        unit: i.unitCode,
        cost: i.avgCostTenK / 10000,
        val: i.stockValuePaise / 100,
      }));
    } else if (key === "gst-summary") {
      const gst = getGstSummary(db, businessId, fromDate, toDate);
      title = "GST HSN Summary";
      columns = [
        { header: "HSN/SAC", key: "hsn", width: 16 },
        { header: "Qty", key: "qty", width: 12 },
        { header: "Taxable", key: "taxable", width: 15 },
        { header: "CGST", key: "cgst", width: 13 },
        { header: "SGST", key: "sgst", width: 13 },
        { header: "IGST", key: "igst", width: 13 },
        { header: "Cess", key: "cess", width: 12 },
      ];
      rows = gst.hsnSummary.map((h) => ({
        hsn: h.hsnSac,
        qty: h.qtyMilli / 1000,
        taxable: h.taxablePaise / 100,
        cgst: h.cgstPaise / 100,
        sgst: h.sgstPaise / 100,
        igst: h.igstPaise / 100,
        cess: h.cessPaise / 100,
      }));
    } else {
      return NextResponse.json({ error: "Unknown report key" }, { status: 404 });
    }

    const buf = await buildExcelBuffer(title, columns, rows);
    return new NextResponse(new Uint8Array(buf), {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${key}-${fromDate}-to-${toDate}.xlsx"`,
      },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

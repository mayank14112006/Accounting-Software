import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { DEFAULT_FEATURE_SWITCHES, FEATURE_SWITCH_META } from "../customisation/defaults.ts";
import { listOpenReceivableBills, listReminders, saveReminderSchedule } from "./collect.ts";
import { createCostCentre, getBudgetVsActual, getCostCentreSummary, getVoucherCostCentre, listBudgetLedgers, listCostCentres, saveBudget, setVoucherCostCentre, updateCostCentre } from "./cost-centres.ts";
import { getFeatureSwitches, saveFeatureSwitches } from "./customisation.ts";
import { getDashboardSummary } from "./dashboard.ts";
import {
  createRule,
  deleteRule,
  ensureDailyRuleRun,
  getAlertSummary,
  getCashPosition,
  getSalesPurchaseTrend,
  getTodoCards,
  getTopCustomers,
  getTopItems,
  listAlerts,
  listRules,
  runRules,
  setRuleActive,
} from "./insights.ts";
import { comparisonPeriod, deleteView, getBuilderOptions, listSavedViews, normaliseDefinition, reportToSheet, runReport, saveView } from "./report-builder.ts";
import { buildExcelBuffer, getOutstandingAging, getProfitAndLoss } from "./reports.ts";
import { createVoucherSchema, postVoucherBody, withVoucherCostCentre } from "./voucher-api.ts";
import { createItemVoucher, createReceiptOrPayment, editPostedVoucher, getMonthSalesAndPurchases, getVoucherDetail } from "./vouchers.ts";
import { BIZ, assertAllInvariants, makeGoods, makeParty, runMixedOperations, setupTempDb, type TestDb, type TestSqlite } from "./test-kit.ts";

const TODAY = "2026-12-22";

function sale(db: TestDb, partyId: string, itemId: string, date: string, qtyMilli = 10_000, rateTenK = 1_000_000) {
  return createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: date, partyId, lines: [{ itemId, qtyMilli, rateTenK, gstRateBps: 1800 }] }).voucher;
}
function purchase(db: TestDb, partyId: string, itemId: string, date: string, billNo: string, qtyMilli = 10_000, rateTenK = 600_000) {
  return createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: date, partyId, partyBillNo: billNo, lines: [{ itemId, qtyMilli, rateTenK, gstRateBps: 1800 }] }).voucher;
}
const features = (db: TestDb) => getFeatureSwitches(db, BIZ);
const reminderCount = (sqlite: TestSqlite) => (sqlite.prepare("SELECT COUNT(*) AS n FROM reminder_log").get() as { n: number }).n;
const cashAccount = (sqlite: TestSqlite) => (sqlite.prepare("SELECT a.id FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE g.code = 'CASH_IN_HAND' LIMIT 1").get() as { id: string }).id;

describe("Stage 9 switches", () => {
  it("insight and cost centres are off for existing data, and both are now offered", () => {
    const { db, cleanup } = setupTempDb();
    try {
      expect(DEFAULT_FEATURE_SWITCHES.insights).toBe(false);
      expect(DEFAULT_FEATURE_SWITCHES.costCentres).toBe(false);
      expect(features(db).insights).toBe(false);
      expect(features(db).costCentres).toBe(false);
      expect(FEATURE_SWITCH_META.map((m) => m.key)).toEqual(expect.arrayContaining(["insights", "costCentres"]));
      // While off, the rules do nothing at all.
      expect(runRules(db, BIZ, TODAY)).toEqual({ ran: false, queued: 0, note: null });
    } finally {
      cleanup();
    }
  });
});

describe("Stage 9 home screen", () => {
  it("12-month trend, top customers and items, cash position and to-do cards agree with the books", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    sqlite.prepare("UPDATE businesses SET negative_stock_policy = 'allow'").run();
    try {
      const big = makeParty(db, "Big Buyer", "customer");
      const small = makeParty(db, "Small Buyer", "customer");
      const supplier = makeParty(db, "Main Supplier", "supplier");
      const widget = makeGoods(db, "Widget");
      const gadget = makeGoods(db, "Gadget");
      // Sales: ₹1,180 each (10 x 100 + 18%).
      sale(db, big.id, widget.id, "2026-12-05");
      sale(db, big.id, widget.id, "2026-12-06");
      sale(db, big.id, gadget.id, "2026-11-10", 5_000); // ₹590
      const s4 = sale(db, small.id, gadget.id, "2026-12-07");
      sale(db, small.id, widget.id, "2025-12-31"); // 12 months and more ago: outside the trend
      // A return of half of s4: ₹590.
      createItemVoucher(db, { businessId: BIZ, voucherType: "credit_note", voucherDate: "2026-12-08", partyId: small.id, referenceVoucherId: s4.id, lines: [{ itemId: gadget.id, qtyMilli: 5_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      purchase(db, supplier.id, widget.id, "2026-12-03", "SUP-1"); // ₹708

      const trend = getSalesPurchaseTrend(db, BIZ, TODAY);
      expect(trend).toHaveLength(12);
      expect(trend[0]!.month).toBe("2026-01");
      expect(trend[11]!.month).toBe("2026-12");
      expect(trend[11]!.label).toBe("Dec 26");
      // December: 1,180 + 1,180 + 1,180 - 590 = ₹2,950 sales; ₹708 purchases.
      expect(trend[11]!.salesPaise).toBe(295_000);
      expect(trend[11]!.purchasesPaise).toBe(70_800);
      expect(trend[10]!.salesPaise).toBe(59_000);
      expect(trend.slice(0, 10).every((m) => m.salesPaise === 0 && m.purchasesPaise === 0)).toBe(true);
      // The current month is the same figure the home-screen tile shows.
      const tile = getMonthSalesAndPurchases(db, BIZ, "2026-12");
      expect(trend[11]!.salesPaise).toBe(tile.monthSalesPaise);
      expect(trend[11]!.purchasesPaise).toBe(tile.monthPurchasesPaise);

      // Big Buyer: 1,180 + 1,180 + 590 = ₹2,950. Small Buyer: 1,180 - 590 = ₹590 (the old sale is outside the 12 months).
      expect(getTopCustomers(db, BIZ, TODAY)).toEqual([
        { id: big.id, name: "Big Buyer", amountPaise: 295_000 },
        { id: small.id, name: "Small Buyer", amountPaise: 59_000 },
      ]);
      // Before tax. Widget: 1,000 + 1,000 = ₹2,000. Gadget: 500 + 1,000 - 500 = ₹1,000.
      expect(getTopItems(db, BIZ, TODAY)).toEqual([
        { id: widget.id, name: "Widget", amountPaise: 200_000 },
        { id: gadget.id, name: "Gadget", amountPaise: 100_000 },
      ]);
      expect(getTopCustomers(db, BIZ, TODAY, 1)).toHaveLength(1);

      // Cash position: a receipt of ₹500 in cash.
      createReceiptOrPayment(db, { businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-10", cashBankAccountId: cashAccount(sqlite), partyId: big.id, amountPaise: 50_000 });
      const cash = getCashPosition(db, BIZ);
      expect(cash.accounts.find((a) => a.id === cashAccount(sqlite))?.balancePaise).toBe(50_000);
      expect(cash.totalPaise).toBe(getDashboardSummary(db, BIZ).cashAndBankPaise);

      // To-do: overdue customer bills are exactly the ones the ageing report calls overdue.
      const overdue = getOutstandingAging(db, BIZ, "receivable", TODAY).rows.filter((r) => r.overdueDays > 0 && !r.id.startsWith("unalloc_"));
      const todo = getTodoCards(db, BIZ, TODAY);
      const card = todo.find((c) => c.key === "overdue_receivable")!;
      expect(card.count).toBe(overdue.length);
      expect(card.amountPaise).toBe(overdue.reduce((s, r) => s + r.pendingAmountPaise, 0));
      expect(card.count).toBeGreaterThan(0);
      // Nothing is waiting for approval or review, so those cards are not shown.
      expect(todo.some((c) => c.key === "approvals" || c.key === "uploads" || c.key === "reminders")).toBe(false);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Stage 9 alerts and rules", () => {
  it("alerts for a crossed credit limit, low stock and overdue bills; a rule switched off hides its alert", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { insights: true });
      const over = makeParty(db, "Over Limit", "customer");
      const within = makeParty(db, "Within Limit", "customer");
      const item = makeGoods(db, "Alert Item", 1800, 12_000);
      sqlite.prepare("UPDATE parties SET credit_limit_paise = ? WHERE id = ?").run(100_000, over.id); // limit ₹1,000
      sqlite.prepare("UPDATE parties SET credit_limit_paise = ? WHERE id = ?").run(500_000, within.id); // limit ₹5,000
      sqlite.prepare("UPDATE items SET low_stock_milli = 5000 WHERE id = ?").run(item.id);
      sale(db, over.id, item.id, "2026-12-01", 5_000); // ₹590: within the limit, stock 7 left
      let summary = getAlertSummary(db, BIZ, TODAY);
      expect(summary.find((s) => s.kind === "credit_limit")?.count).toBe(0);
      expect(summary.find((s) => s.kind === "stock_low")?.count).toBe(0);

      sale(db, over.id, item.id, "2026-12-02", 5_000); // owes ₹1,180: ₹180 over; stock 2 left: low
      sale(db, within.id, item.id, "2026-12-20", 1_000); // ₹118
      summary = getAlertSummary(db, BIZ, TODAY);
      expect(summary.find((s) => s.kind === "credit_limit")).toMatchObject({ count: 1, amountPaise: 18_000 });
      expect(summary.find((s) => s.kind === "stock_low")?.count).toBe(1);
      const credit = listAlerts(db, BIZ, TODAY, { kind: "credit_limit" });
      expect(credit.rows).toHaveLength(1);
      expect(credit.rows[0]).toMatchObject({ title: "Over Limit", detail: "Owes ₹1,180.00 against a limit of ₹1,000.00", amountPaise: 18_000, href: `/parties/${over.id}` });
      expect(listAlerts(db, BIZ, TODAY, { kind: "stock_low" }).rows[0]).toMatchObject({ title: "Alert Item", detail: "In stock 1, low-stock level 5" });

      // Overdue: the default rule shows bills 1 day or more overdue, the same bills as ageing.
      const ageingOverdue = getOutstandingAging(db, BIZ, "receivable", TODAY).rows.filter((r) => r.overdueDays > 0 && !r.id.startsWith("unalloc_"));
      const overdueSummary = summary.find((s) => s.kind === "bill_overdue")!;
      expect(overdueSummary.count).toBe(ageingOverdue.length);
      expect(overdueSummary.amountPaise).toBe(ageingOverdue.reduce((s, r) => s + r.pendingAmountPaise, 0));
      const listed = listAlerts(db, BIZ, TODAY, { kind: "bill_overdue" });
      expect(listed.totalCount).toBe(ageingOverdue.length);
      expect(listed.rows.map((r) => r.id).sort()).toEqual(ageingOverdue.map((r) => r.id).sort());
      expect(listed.rows[0]!.detail).toMatch(/^Due \d{2}\/\d{2}\/\d{4}, \d+ days? overdue$/);

      // Paying the bill clears the credit alert.
      createReceiptOrPayment(db, { businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-21", cashBankAccountId: cashAccount(sqlite), partyId: over.id, amountPaise: 60_000 });
      expect(getAlertSummary(db, BIZ, TODAY).find((s) => s.kind === "credit_limit")?.count).toBe(0);

      // Switching a rule off removes that kind of alert altogether.
      const stockRule = listRules(db, BIZ).find((r) => r.trigger === "stock_low")!;
      setRuleActive(db, BIZ, stockRule.id, false);
      expect(getAlertSummary(db, BIZ, TODAY).some((s) => s.kind === "stock_low")).toBe(false);
      expect(listAlerts(db, BIZ, TODAY, { kind: "stock_low" })).toMatchObject({ rows: [], totalCount: 0 });
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("when a bill is 7 days overdue, a reminder is queued once, and nothing is sent", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { insights: true });
      const cust = makeParty(db, "Slow Payer", "customer");
      const item = makeGoods(db, "Rule Item");
      const bill = sale(db, cust.id, item.id, "2026-12-01");
      const billRow = listOpenReceivableBills(db, BIZ, "2026-12-01")[0]!;
      const due = billRow.dueDate;
      const plus = (n: number) => {
        const d = new Date(`${due}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + n);
        return d.toISOString().slice(0, 10);
      };

      const rules = listRules(db, BIZ);
      expect(rules.map((r) => r.sentence)).toEqual(
        expect.arrayContaining([
          "When a customer's bill is 1 day or more overdue, show an alert.",
          "When a customer owes more than their credit limit, show an alert.",
          "When an item is at or below its low-stock level, show an alert.",
          "When a customer's bill is 7 days or more overdue, queue a payment reminder.",
        ])
      );
      const reminderRule = rules.find((r) => r.action === "queue_reminder")!;
      // The reminder rule starts switched off: nothing is queued until the user switches it on.
      expect(reminderRule.isActive).toBe(false);
      expect(runRules(db, BIZ, plus(30))).toMatchObject({ ran: true, queued: 0, note: null });
      expect(reminderCount(sqlite)).toBe(0);

      setRuleActive(db, BIZ, reminderRule.id, true);
      // Reminder rules need "Getting paid": said plainly, and nothing is queued.
      const blocked = runRules(db, BIZ, plus(30));
      expect(blocked.queued).toBe(0);
      expect(blocked.note).toMatch(/Getting paid/);
      expect(reminderCount(sqlite)).toBe(0);

      saveFeatureSwitches(db, BIZ, { gettingPaid: true });
      // 6 days overdue: not yet.
      expect(runRules(db, BIZ, plus(6)).queued).toBe(0);
      // 7 days overdue: queued, waiting for the user.
      expect(runRules(db, BIZ, plus(7)).queued).toBe(1);
      const queued = listReminders(db, BIZ, { status: "queued" }).rows;
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ refNumber: bill.voucherNumber, status: "queued", pendingPaise: 118_000 });
      expect(queued[0]!.message).toContain("Slow Payer");
      // Run again the same day, the next day, and after the bill is edited: still one.
      expect(runRules(db, BIZ, plus(7)).queued).toBe(0);
      expect(runRules(db, BIZ, plus(8)).queued).toBe(0);
      editPostedVoucher(db, BIZ, bill.id, { voucherDate: "2026-12-01", partyId: cust.id, reason: "note", narration: "note added", lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      expect(runRules(db, BIZ, plus(9)).queued).toBe(0);
      expect(reminderCount(sqlite)).toBe(1);
      expect(listRules(db, BIZ).find((r) => r.id === reminderRule.id)?.lastRunDate).toBe(plus(9));

      // A second rule at 30 days picks the bill up once more, on its own.
      const second = createRule(db, BIZ, { trigger: "bill_overdue", days: 30, action: "queue_reminder" });
      expect(second.sentence).toBe("When a customer's bill is 30 days or more overdue, queue a payment reminder.");
      expect(runRules(db, BIZ, plus(29)).queued).toBe(0);
      expect(runRules(db, BIZ, plus(30)).queued).toBe(1);
      expect(runRules(db, BIZ, plus(31)).queued).toBe(0);

      // The daily run happens once a day.
      const third = sale(db, cust.id, item.id, plus(20));
      void third;
      ensureDailyRuleRun(db, BIZ, plus(40));
      const after = reminderCount(sqlite);
      ensureDailyRuleRun(db, BIZ, plus(40));
      expect(reminderCount(sqlite)).toBe(after);
      // No reminder is ever marked sent by a rule.
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM reminder_log WHERE status <> 'queued'").get() as { n: number }).n).toBe(0);

      // Plain refusals.
      expect(() => createRule(db, BIZ, { trigger: "bill_overdue", days: 30, action: "queue_reminder" })).toThrow(/already exists/);
      expect(() => createRule(db, BIZ, { trigger: "stock_low", days: 0, action: "queue_reminder" })).toThrow(/only for an overdue bill/);
      expect(() => createRule(db, BIZ, { trigger: "bill_overdue", days: 0, action: "alert" })).toThrow(/1 to 365/);
      expect(() => createRule(db, BIZ, { trigger: "made_up", days: 1, action: "alert" })).toThrow(/watches for/);
      deleteRule(db, BIZ, second.id);
      expect(listRules(db, BIZ).some((r) => r.id === second.id)).toBe(false);
      // The schedule of Stage 7 is untouched by rules.
      expect(saveReminderSchedule(db, BIZ, {}).enabled).toBe(false);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Stage 9 report builder", () => {
  it("a custom report is built, saved, reopened and exported without code", async () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { insights: true });
      const north = makeParty(db, "North Stores", "customer");
      const south = makeParty(db, "South Stores", "customer");
      const supplier = makeParty(db, "Builder Supplier", "supplier");
      const tea = makeGoods(db, "Tea");
      const rice = makeGoods(db, "Rice");
      // This quarter (Oct to Dec 2026).
      sale(db, north.id, tea.id, "2026-10-05", 10_000); // ₹1,000 + 180
      sale(db, north.id, rice.id, "2026-11-12", 20_000); // ₹2,000 + 360
      const s3 = sale(db, south.id, tea.id, "2026-12-01", 5_000); // ₹500 + 90
      createItemVoucher(db, { businessId: BIZ, voucherType: "credit_note", voucherDate: "2026-12-03", partyId: south.id, referenceVoucherId: s3.id, lines: [{ itemId: tea.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] }); // -₹100 - 18
      purchase(db, supplier.id, tea.id, "2026-10-02", "B-1");
      // The quarter before (Jul to Sep 2026).
      sale(db, north.id, tea.id, "2026-07-10", 5_000); // ₹500 + 90
      sale(db, south.id, rice.id, "2026-09-20", 30_000); // ₹3,000 + 540

      const f = features(db);
      const options = getBuilderOptions(f);
      expect(options.map((o) => o.key)).toEqual(["lines", "vouchers"]);
      // Cost centre is not offered while that feature is off.
      expect(options[0]!.fields.some((x) => x.key === "costCentre")).toBe(false);
      expect(options[0]!.fields.some((x) => x.key === "gst")).toBe(true);
      expect(getBuilderOptions({ ...f, gst: false })[0]!.fields.some((x) => x.key === "gst" || x.key === "hsn" || x.key === "gstin")).toBe(false);

      // Built: sales by party for the quarter, compared with the quarter before.
      const built = {
        dataset: "lines",
        columns: ["qty", "taxable", "gst", "total", "bills"],
        groupBy: "party",
        filters: { fromDate: "2026-10-01", toDate: "2026-12-31", voucherTypes: ["sales", "bill_of_supply", "credit_note"] },
        compare: "previous_period",
      };
      const result = runReport(db, BIZ, built, f);
      expect(result.columns.map((c) => c.label)).toEqual(["Party", "Quantity", "Value before tax", "GST", "Total", "Bills", "Quantity, earlier period", "Change", "Change %"]);
      expect(result.comparePeriod).toEqual({ fromDate: "2026-07-01", toDate: "2026-09-30" });
      // Sorted by the first figure, largest first. North: 30 units, ₹3,000 + ₹540. South: 5 - 1 = 4 units, ₹400 + ₹72.
      expect(result.rows).toEqual([
        { group: "North Stores", qty: 30_000, taxable: 300_000, gst: 54_000, total: 354_000, bills: 2, previous: 5_000, change: 25_000, changePct: 50_000 },
        { group: "South Stores", qty: 4_000, taxable: 40_000, gst: 7_200, total: 47_200, bills: 2, previous: 30_000, change: -26_000, changePct: -8_667 },
      ]);
      expect(result.totals).toMatchObject({ qty: 34_000, taxable: 340_000, gst: 61_200, total: 401_200, bills: 4, previous: 35_000, change: -1_000 });

      // Saved, then reopened: the saved view gives the same report.
      const saved = saveView(db, BIZ, { name: "Quarter by party", definition: built }, f, "Asha");
      expect(() => saveView(db, BIZ, { name: "quarter by PARTY", definition: built }, f)).toThrow(/already exists/);
      expect(() => saveView(db, BIZ, { name: "  ", definition: built }, f)).toThrow(/Enter a name/);
      const reopened = listSavedViews(db, BIZ);
      expect(reopened.map((v) => v.name)).toEqual(["Quarter by party"]);
      expect(reopened[0]!.id).toBe(saved.id);
      const again = runReport(db, BIZ, reopened[0]!.definition, f);
      expect(again.rows).toEqual(result.rows);
      expect(again.totals).toEqual(result.totals);

      // Exported: the Excel file holds the same figures in rupees.
      const sheet = reportToSheet(runReport(db, BIZ, reopened[0]!.definition, f, { all: true }));
      const buf = await buildExcelBuffer("Quarter by party", sheet.columns, sheet.rows);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf as unknown as ArrayBuffer);
      const ws = wb.worksheets[0]!;
      const cells = (row: number) => (ws.getRow(row).values as unknown[]).slice(1);
      expect(cells(1)).toEqual(["Party", "Quantity", "Value before tax", "GST", "Total", "Bills", "Quantity, earlier period", "Change", "Change %"]);
      expect(cells(2)).toEqual(["North Stores", 30, 3000, 540, 3540, 2, 5, 25, 500]);
      expect(cells(3)).toEqual(["South Stores", 4, 400, 72, 472, 2, 30, -26, -86.67]);
      expect(cells(4).slice(0, 6)).toEqual(["Total", 34, 3400, 612, 4012, 4]);

      // Replacing a view needs saying so; then it holds the new choices.
      const changed = { ...built, groupBy: "item", compare: "none", columns: ["total"] };
      const replaced = saveView(db, BIZ, { name: "Quarter by party", definition: changed, replace: true }, f);
      expect(replaced.id).toBe(saved.id);
      expect(runReport(db, BIZ, listSavedViews(db, BIZ)[0]!.definition, f).rows).toEqual([
        { group: "Rice", total: 236_000 },
        { group: "Tea", total: 165_200 },
      ]);

      // Every row, with filters: only bills of ₹2,000 or more, for one party.
      const detail = runReport(db, BIZ, { dataset: "lines", columns: ["date", "number", "party", "item", "qty", "total"], groupBy: null, filters: { fromDate: "2026-04-01", toDate: "2027-03-31", voucherTypes: ["sales"], partyId: north.id, minTotalPaise: 200_000 }, compare: "none" }, f);
      expect(detail.totalCount).toBe(1);
      expect(detail.rows[0]).toMatchObject({ date: "2026-11-12", party: "North Stores", item: "Rice", qty: 20_000, total: 236_000 });
      expect(detail.totals).toEqual({ qty: 20_000, total: 236_000 });
      const byItem = runReport(db, BIZ, { dataset: "lines", columns: ["total"], groupBy: null, filters: { fromDate: "2026-04-01", toDate: "2027-03-31", voucherTypes: ["sales"], itemId: rice.id }, compare: "none" }, f);
      expect(byItem.totalCount).toBe(2);

      // By month against the same months last year; purchases as their own report.
      const byMonth = runReport(db, BIZ, { dataset: "vouchers", columns: ["total", "bills"], groupBy: "month", filters: { fromDate: "2026-10-01", toDate: "2026-12-31", voucherTypes: ["sales", "credit_note"] }, compare: "previous_year" }, f);
      expect(byMonth.rows.map((r) => [r.group, r.total, r.previous])).toEqual([
        ["2026-10", 118_000, 0],
        ["2026-11", 236_000, 0],
        ["2026-12", 47_200, 0],
      ]);
      expect(byMonth.rows[0]!.changePct).toBeNull();
      const dec = runReport(db, BIZ, { dataset: "vouchers", columns: ["total"], groupBy: "type", filters: { fromDate: "2026-12-01", toDate: "2026-12-31", voucherTypes: ["sales", "bill_of_supply", "credit_note"] }, compare: "none" }, f);
      // The builder's December sales total is the home-screen tile's figure.
      expect(dec.totals.total).toBe(getMonthSalesAndPurchases(db, BIZ, "2026-12").monthSalesPaise);
      const bought = runReport(db, BIZ, { dataset: "vouchers", columns: ["number", "party", "total"], groupBy: null, filters: { fromDate: "2026-04-01", toDate: "2027-03-31", voucherTypes: ["purchase"] }, compare: "none" }, f);
      expect(bought.rows).toHaveLength(1);
      expect(bought.rows[0]).toMatchObject({ party: "Builder Supplier", total: 70_800 });

      // Sorting and paging.
      const sorted = runReport(db, BIZ, { ...built, compare: "none", sort: { key: "group", dir: "desc" } }, f, { page: 1, pageSize: 1 });
      expect(sorted.rows.map((r) => r.group)).toEqual(["South Stores"]);
      expect(sorted.totalCount).toBe(2);
      expect(sorted.totalPages).toBe(2);

      // Choices that do not fit are refused in plain words.
      const base = { dataset: "lines", filters: { fromDate: "2026-04-01", toDate: "2027-03-31" } };
      expect(() => normaliseDefinition({ ...base, columns: ["made_up"] }, f)).toThrow(/Choose columns from the list/);
      expect(() => normaliseDefinition({ ...base, groupBy: "number" }, f)).toThrow(/Choose a grouping/);
      expect(() => normaliseDefinition({ ...base, compare: "previous_year" }, f)).toThrow(/group the report first/);
      expect(() => normaliseDefinition({ ...base, groupBy: "month", compare: "previous_period" }, f)).toThrow(/same months of the previous year/);
      expect(() => normaliseDefinition({ ...base, filters: { fromDate: "2027-01-01", toDate: "2026-01-01" } }, f)).toThrow(/must not be after/);
      expect(() => normaliseDefinition({ ...base, filters: { ...base.filters, voucherTypes: ["receipt"] } }, f)).toThrow(/kinds of entry/);
      expect(() => normaliseDefinition({ ...base, filters: { ...base.filters, minTotalPaise: 99_99_99_999_01 } }, f)).toThrow(/maximum is ₹99,99,99,999/);
      expect(() => normaliseDefinition({ dataset: "tables" }, f)).toThrow(/what to report on/);
      // Something typed into a filter can never become part of the query.
      const odd = runReport(db, BIZ, { ...base, columns: ["party", "total"], filters: { ...base.filters, partyId: "x' OR '1'='1" } }, f);
      expect(odd.totalCount).toBe(0);
      // A cost-centre choice is ignored while the feature is off.
      expect(normaliseDefinition({ ...base, filters: { ...base.filters, costCentreId: "cc_1" } }, f).filters.costCentreId).toBeNull();
      expect(comparisonPeriod(normaliseDefinition({ ...base, groupBy: "party", compare: "previous_year", filters: { fromDate: "2024-02-29", toDate: "2024-03-31" } }, f))).toEqual({ fromDate: "2023-02-28", toDate: "2023-03-31" });

      deleteView(db, BIZ, saved.id);
      expect(listSavedViews(db, BIZ)).toEqual([]);
      expect(() => deleteView(db, BIZ, saved.id)).toThrow(/no longer exists/);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Stage 9 cost centres and budgets", () => {
  it("a cost centre is a label only: totals by centre add up to Profit & Loss, and budgets compare with actuals", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Centre Customer", "customer");
      const item = makeGoods(db, "Centre Item");
      // While the feature is off, a cost centre sent with a voucher leaves no trace.
      const off = postVoucherBody(db, BIZ, createVoucherSchema.parse({ voucherType: "sales", voucherDate: "2026-12-01", partyId: cust.id, costCentreId: "anything", lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] }));
      const offId = (off.json.voucher as { id: string }).id;
      expect(getVoucherCostCentre(db, offId)).toBeNull();

      saveFeatureSwitches(db, BIZ, { costCentres: true, insights: true });
      const delhi = createCostCentre(db, BIZ, "Delhi Branch");
      const mumbai = createCostCentre(db, BIZ, "Mumbai Branch");
      expect(() => createCostCentre(db, BIZ, "delhi branch")).toThrow(/already exists/);
      expect(() => createCostCentre(db, BIZ, " ")).toThrow(/Enter a name/);

      const post = (date: string, qty: number, centreId: string | null) =>
        (postVoucherBody(db, BIZ, createVoucherSchema.parse({ voucherType: "sales", voucherDate: date, partyId: cust.id, costCentreId: centreId, lines: [{ itemId: item.id, qtyMilli: qty, rateTenK: 1_000_000, gstRateBps: 1800 }] })).json.voucher as { id: string }).id;
      const before = getProfitAndLoss(db, BIZ, "2026-04-01", "2027-03-31").netProfitPaise;
      const v1 = post("2026-12-02", 10_000, delhi.id); // ₹1,000 income
      post("2026-12-03", 20_000, mumbai.id); // ₹2,000
      post("2026-12-04", 5_000, null); // ₹500, not assigned
      expect(getVoucherCostCentre(db, v1)?.name).toBe("Delhi Branch");
      // A cost centre that does not exist is refused and the voucher is not saved.
      const count = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;
      expect(() => post("2026-12-05", 1_000, "cc_missing")).toThrow(/from the list/);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n).toBe(count);

      const summary = getCostCentreSummary(db, BIZ, "2026-04-01", "2027-03-31");
      const row = (name: string) => summary.rows.find((r) => r.name === name)!;
      expect(row("Delhi Branch").incomePaise).toBe(100_000);
      expect(row("Mumbai Branch").incomePaise).toBe(200_000);
      // Each centre carries the cost of the goods it sold, so what is left is its own profit.
      expect(row("Delhi Branch").netPaise).toBe(row("Delhi Branch").incomePaise - row("Delhi Branch").expensePaise);
      expect(row("Mumbai Branch").expensePaise).toBe(row("Delhi Branch").expensePaise * 2);
      expect(summary.rows[summary.rows.length - 1]!.name).toBe("Not assigned");
      // The rows add up to the Profit & Loss net profit, to the paisa.
      const pl = getProfitAndLoss(db, BIZ, "2026-04-01", "2027-03-31");
      expect(summary.total.netPaise).toBe(pl.netProfitPaise);
      expect(pl.netProfitPaise).toBeGreaterThan(before);

      // Marking and clearing a cost centre never touches the books.
      const tb = sqlite.prepare("SELECT SUM(debit_paise) AS d, SUM(credit_paise) AS c, COUNT(*) AS n FROM journal_lines").get();
      setVoucherCostCentre(db, BIZ, v1, mumbai.id);
      expect(getCostCentreSummary(db, BIZ, "2026-04-01", "2027-03-31").rows.find((r) => r.name === "Mumbai Branch")!.incomePaise).toBe(300_000);
      setVoucherCostCentre(db, BIZ, v1, null);
      expect(getVoucherCostCentre(db, v1)).toBeNull();
      setVoucherCostCentre(db, BIZ, v1, delhi.id);
      expect(sqlite.prepare("SELECT SUM(debit_paise) AS d, SUM(credit_paise) AS c, COUNT(*) AS n FROM journal_lines").get()).toEqual(tb);
      expect(getCostCentreSummary(db, BIZ, "2026-04-01", "2027-03-31").total.netPaise).toBe(pl.netProfitPaise);

      // A centre no longer offered stays on its vouchers but cannot be newly chosen.
      updateCostCentre(db, BIZ, mumbai.id, { isActive: false });
      expect(listCostCentres(db, BIZ).map((c) => c.name)).toEqual(["Delhi Branch"]);
      expect(listCostCentres(db, BIZ, { includeInactive: true })).toHaveLength(2);
      expect(() => setVoucherCostCentre(db, BIZ, v1, mumbai.id)).toThrow(/no longer offered/);
      expect(getCostCentreSummary(db, BIZ, "2026-04-01", "2027-03-31").rows.some((r) => r.name === "Mumbai Branch")).toBe(true);
      updateCostCentre(db, BIZ, delhi.id, { name: "Delhi HQ" });
      expect(getVoucherCostCentre(db, v1)?.name).toBe("Delhi HQ");

      // The report builder can now group and filter by cost centre.
      const f = features(db);
      expect(getBuilderOptions(f)[0]!.fields.some((x) => x.key === "costCentre")).toBe(true);
      const byCentre = runReport(db, BIZ, { dataset: "lines", columns: ["taxable"], groupBy: "costCentre", filters: { fromDate: "2026-12-02", toDate: "2026-12-31", voucherTypes: ["sales"] }, compare: "none" }, f);
      expect(byCentre.rows).toEqual([
        { group: "Mumbai Branch", taxable: 200_000 },
        { group: "Delhi HQ", taxable: 100_000 },
        { group: "Not assigned", taxable: 50_000 },
      ]);
      expect(runReport(db, BIZ, { dataset: "vouchers", columns: ["number", "total"], groupBy: null, filters: { fromDate: "2026-04-01", toDate: "2027-03-31", voucherTypes: ["sales"], costCentreId: delhi.id }, compare: "none" }, f).totalCount).toBe(1);

      // Budgets: Sales budget ₹5,000 for the year; an expense budget of ₹100 that is exceeded.
      const ledgers = listBudgetLedgers(db, BIZ);
      const salesLedger = (sqlite.prepare("SELECT account_id AS id FROM journal_lines j JOIN accounts a ON a.id = j.account_id JOIN account_groups g ON g.id = a.group_id WHERE g.nature = 'income' AND j.voucher_id = ? LIMIT 1").get(v1) as { id: string }).id;
      const expenseLedger = (sqlite.prepare("SELECT account_id AS id FROM journal_lines j JOIN accounts a ON a.id = j.account_id JOIN account_groups g ON g.id = a.group_id WHERE g.nature = 'expense' AND j.voucher_id = ? LIMIT 1").get(v1) as { id: string }).id;
      expect(ledgers.some((l) => l.id === salesLedger && l.nature === "income")).toBe(true);
      saveBudget(db, BIZ, { fyStart: "2026-04-01", accountId: salesLedger, amountPaise: 500_000 });
      saveBudget(db, BIZ, { fyStart: "2026-04-01", accountId: salesLedger, costCentreId: delhi.id, amountPaise: 80_000 });
      saveBudget(db, BIZ, { fyStart: "2026-04-01", accountId: expenseLedger, amountPaise: 10_000 });
      const rows = getBudgetVsActual(db, BIZ, "2026-04-01", TODAY);
      const whole = rows.find((r) => r.accountId === salesLedger && r.costCentreId === null)!;
      // Sales so far: ₹100 (the first bill) + 1,000 + 2,000 + 500 = ₹3,600 of ₹5,000: 72%.
      expect(whole).toMatchObject({ nature: "income", budgetPaise: 500_000, actualPaise: 360_000, remainingPaise: 140_000, usedBps: 7_200, isOver: false });
      // Delhi alone: ₹1,000 against ₹800: 125%.
      expect(rows.find((r) => r.costCentreId === delhi.id)).toMatchObject({ costCentreName: "Delhi HQ", actualPaise: 100_000, usedBps: 12_500, isOver: false });
      const spent = rows.find((r) => r.accountId === expenseLedger)!;
      expect(spent.nature).toBe("expense");
      expect(spent.actualPaise).toBeGreaterThan(10_000);
      expect(spent.isOver).toBe(true);
      expect(spent.remainingPaise).toBe(10_000 - spent.actualPaise);
      // Up to a date before any sale, nothing has been used.
      expect(getBudgetVsActual(db, BIZ, "2026-04-01", "2026-11-30").find((r) => r.accountId === salesLedger && r.costCentreId === null)!.actualPaise).toBe(0);
      // Saving again replaces; 0 removes.
      saveBudget(db, BIZ, { fyStart: "2026-04-01", accountId: salesLedger, amountPaise: 720_000 });
      expect(getBudgetVsActual(db, BIZ, "2026-04-01", TODAY).find((r) => r.accountId === salesLedger && r.costCentreId === null)!.usedBps).toBe(5_000);
      saveBudget(db, BIZ, { fyStart: "2026-04-01", accountId: expenseLedger, amountPaise: 0 });
      expect(getBudgetVsActual(db, BIZ, "2026-04-01", TODAY).some((r) => r.accountId === expenseLedger)).toBe(false);
      // Plain refusals.
      const cashId = cashAccount(sqlite);
      expect(() => saveBudget(db, BIZ, { fyStart: "2026-04-01", accountId: cashId, amountPaise: 100 })).toThrow(/income or expense ledger/);
      expect(() => saveBudget(db, BIZ, { fyStart: "2026-05-01", accountId: salesLedger, amountPaise: 100 })).toThrow(/financial year/);
      expect(() => saveBudget(db, BIZ, { fyStart: "2026-04-01", accountId: salesLedger, amountPaise: 99_99_99_999_01 })).toThrow(/maximum is ₹99,99,99,999/);
      expect(() => saveBudget(db, BIZ, { fyStart: "2026-04-01", accountId: salesLedger, amountPaise: -5 })).toThrow(/0 or more/);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });
});

describe("Stage 9 gate", () => {
  it("the five invariants hold through 500+ mixed operations with cost centres, rule runs, alerts and reports", () => {
    let centres: Array<{ id: string }> = [];
    let tagged = 0;
    let ruleRuns = 0;
    let reportsRun = 0;
    let lastDate = "2026-04-01";
    const run = runMixedOperations({
      seed: 90909,
      count: 650,
      extraShare: 0.25,
      setup: (ctx) => {
        saveFeatureSwitches(ctx.db, BIZ, { insights: true, costCentres: true, gettingPaid: true });
        centres = [createCostCentre(ctx.db, BIZ, "Gate North"), createCostCentre(ctx.db, BIZ, "Gate South")];
        const rule = listRules(ctx.db, BIZ).find((r) => r.action === "queue_reminder")!;
        setRuleActive(ctx.db, BIZ, rule.id, true);
        for (const c of ctx.customers) ctx.sqlite.prepare("UPDATE parties SET credit_limit_paise = 500000 WHERE id = ?").run(c.id);
        for (const g of ctx.goods) ctx.sqlite.prepare("UPDATE items SET low_stock_milli = 20000 WHERE id = ?").run(g.id);
      },
      extraOp: (ctx, _i, date) => {
        const { db, rnd, pick } = ctx;
        if (date > lastDate) lastDate = date;
        const r = rnd();
        if (r < 0.4) {
          // A sale marked with a cost centre, saved the way the app saves it.
          const body = createVoucherSchema.parse({
            voucherType: "sales",
            voucherDate: date,
            partyId: pick(ctx.customers).id,
            costCentreId: pick(centres).id,
            lines: [{ itemId: pick(ctx.goods).id, qtyMilli: 1_000 * (1 + Math.floor(rnd() * 2)), rateTenK: 1_100_000, gstRateBps: 1800 }],
          });
          try {
            postVoucherBody(db, BIZ, body);
          } catch {
            return false;
          }
          tagged += 1;
          return true;
        }
        if (r < 0.55) {
          // Move or clear the cost centre of a live voucher.
          const live = ctx.live.length ? pick(ctx.live) : null;
          if (!live) return false;
          setVoucherCostCentre(db, BIZ, live.id, rnd() < 0.3 ? null : pick(centres).id);
          return true;
        }
        if (r < 0.8) {
          runRules(db, BIZ, lastDate);
          getAlertSummary(db, BIZ, lastDate);
          ruleRuns += 1;
          return true;
        }
        const f = getFeatureSwitches(db, BIZ);
        runReport(db, BIZ, { dataset: "lines", columns: ["qty", "total"], groupBy: pick(["party", "item", "month", "costCentre"]), filters: { fromDate: "2026-04-01", toDate: "2027-03-31", voucherTypes: ["sales", "credit_note"] }, compare: "none" }, f);
        reportsRun += 1;
        return true;
      },
    });
    try {
      const { db, sqlite } = run;
      expect(run.stats.created + run.stats.edited + run.stats.cancelled + run.stats.bankRows + run.stats.extra).toBeGreaterThanOrEqual(500);
      expect(run.stats.edited).toBeGreaterThan(8);
      expect(run.stats.cancelled).toBeGreaterThan(4);
      expect(run.stats.bankRows).toBeGreaterThan(12);
      expect(tagged).toBeGreaterThan(30);
      expect(ruleRuns).toBeGreaterThan(10);
      expect(reportsRun).toBeGreaterThan(5);
      assertAllInvariants(db, sqlite);

      // Cost centres add up to Profit & Loss, whatever was tagged, edited or cancelled.
      const summary = getCostCentreSummary(db, BIZ, "2026-04-01", "2027-03-31");
      expect(summary.total.netPaise).toBe(getProfitAndLoss(db, BIZ, "2026-04-01", "2027-03-31").netProfitPaise);
      // The report builder's grand total equals the books' own total of posted sales less returns.
      const f = getFeatureSwitches(db, BIZ);
      const report = runReport(db, BIZ, { dataset: "vouchers", columns: ["total", "bills"], groupBy: "costCentre", filters: { fromDate: "2026-04-01", toDate: "2027-03-31", voucherTypes: ["sales", "bill_of_supply", "credit_note"] }, compare: "none" }, f);
      const books = sqlite
        .prepare("SELECT COALESCE(SUM(CASE WHEN voucher_type = 'credit_note' THEN -grand_total_paise ELSE grand_total_paise END), 0) AS t, COUNT(*) AS n FROM vouchers WHERE status = 'posted' AND voucher_type IN ('sales', 'bill_of_supply', 'credit_note') AND voucher_date BETWEEN '2026-04-01' AND '2027-03-31'")
        .get() as { t: number; n: number };
      expect(report.totals.total).toBe(books.t);
      expect(report.totals.bills).toBe(books.n);
      // The trend's 12 months add up to the same books for those months.
      const trend = getSalesPurchaseTrend(db, BIZ, "2027-03-31");
      expect(trend.reduce((s, m) => s + m.salesPaise, 0)).toBe(books.t);
      // Overdue alerts are exactly the overdue bills of the ageing report.
      const overdue = getOutstandingAging(db, BIZ, "receivable", lastDate).rows.filter((r) => r.overdueDays > 0 && !r.id.startsWith("unalloc_"));
      expect(getAlertSummary(db, BIZ, lastDate).find((s) => s.kind === "bill_overdue")?.count).toBe(overdue.length);
      // Every reminder a rule queued is still only waiting, and no bill was queued twice by the rule.
      const hits = sqlite.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT subject_id) AS d FROM rule_hits").get() as { n: number; d: number };
      expect(hits.n).toBe(hits.d);
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM reminder_log WHERE status <> 'queued'").get() as { n: number }).n).toBe(0);
    } finally {
      run.cleanup();
    }
  }, 240_000);
});

describe("Stage 9 review pass 1: faults found by an independent review", () => {
  it("a saved view still opens after a feature it used is switched off", () => {
    const { db, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { insights: true, costCentres: true });
      const cust = makeParty(db, "View Customer", "customer");
      const item = makeGoods(db, "View Item");
      sale(db, cust.id, item.id, "2026-12-05");
      const on = features(db);
      saveView(db, BIZ, { name: "With GST", definition: { dataset: "lines", columns: ["party", "gst", "total"], groupBy: null, filters: { fromDate: "2026-04-01", toDate: "2027-03-31" } } }, on);
      saveView(db, BIZ, { name: "By centre", definition: { dataset: "lines", columns: ["total"], groupBy: "costCentre", filters: { fromDate: "2026-04-01", toDate: "2027-03-31" } } }, on);
      saveFeatureSwitches(db, BIZ, { gst: false, costCentres: false });
      const off = features(db);
      const views = listSavedViews(db, BIZ);
      const withGst = runReport(db, BIZ, views.find((v) => v.name === "With GST")!.definition, off);
      // The hidden column is simply left out; the rest of the view works.
      expect(withGst.columns.map((c) => c.key)).toEqual(["party", "total"]);
      const byCentre = runReport(db, BIZ, views.find((v) => v.name === "By centre")!.definition, off);
      // Its grouping is gone with the feature, so every row is shown instead.
      expect(byCentre.columns.some((c) => c.key === "group")).toBe(false);
      expect(byCentre.totalCount).toBe(1);
      // A name that was never a field is still refused.
      expect(() => normaliseDefinition({ dataset: "lines", columns: ["made_up"], filters: { fromDate: "2026-04-01", toDate: "2027-03-31" } }, off)).toThrow(/Choose columns from the list/);
    } finally {
      cleanup();
    }
  });

  it("comparing with last year keeps 29 February, and the Bills total agrees with itself", () => {
    const { db, cleanup } = setupTempDb();
    (db as unknown as { $client: { prepare: (q: string) => { run: () => unknown } } }).$client.prepare("UPDATE businesses SET negative_stock_policy = 'allow'").run();
    try {
      saveFeatureSwitches(db, BIZ, { insights: true });
      const f = features(db);
      const feb = normaliseDefinition({ dataset: "lines", columns: ["total"], groupBy: "party", compare: "previous_year", filters: { fromDate: "2025-02-01", toDate: "2025-02-28" } }, f);
      expect(comparisonPeriod(feb)).toEqual({ fromDate: "2024-02-01", toDate: "2024-02-29" });
      const leap = normaliseDefinition({ dataset: "lines", columns: ["total"], groupBy: "party", compare: "previous_year", filters: { fromDate: "2024-02-01", toDate: "2024-02-29" } }, f);
      expect(comparisonPeriod(leap)).toEqual({ fromDate: "2023-02-01", toDate: "2023-02-28" });
      // A mid-month date is not stretched.
      const mid = normaliseDefinition({ dataset: "lines", columns: ["total"], groupBy: "party", compare: "previous_year", filters: { fromDate: "2025-02-10", toDate: "2025-02-20" } }, f);
      expect(comparisonPeriod(mid)).toEqual({ fromDate: "2024-02-10", toDate: "2024-02-20" });

      // One two-item bill in each year: grouped by item, each item row counts the bill, the total counts it once.
      const cust = makeParty(db, "Two Item Customer", "customer");
      const a = makeGoods(db, "Item A");
      const b = makeGoods(db, "Item B");
      const twoLines = (date: string) =>
        createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: date, partyId: cust.id, confirmUnusualDate: true, lines: [{ itemId: a.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }, { itemId: b.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      twoLines("2026-12-05");
      twoLines("2025-12-05");
      const r = runReport(db, BIZ, { dataset: "lines", columns: ["bills"], groupBy: "item", compare: "previous_year", filters: { fromDate: "2026-12-01", toDate: "2026-12-31", voucherTypes: ["sales"] } }, f);
      expect(r.rows.map((x) => [x.group, x.bills, x.previous, x.change])).toEqual([["Item A", 1, 1, 0], ["Item B", 1, 1, 0]]);
      expect(r.totals).toMatchObject({ bills: 1, previous: 1, change: 0 });

      // A month is written as a month, on screen and in Excel, never as 2026-12.
      const months = reportToSheet(runReport(db, BIZ, { dataset: "lines", columns: ["month", "total"], groupBy: null, filters: { fromDate: "2026-12-01", toDate: "2026-12-31", voucherTypes: ["sales"] } }, f));
      expect(months.rows[0]!.month).toBe("Dec 2026");
      const byMonth = reportToSheet(runReport(db, BIZ, { dataset: "lines", columns: ["total"], groupBy: "month", filters: { fromDate: "2026-12-01", toDate: "2026-12-31", voucherTypes: ["sales"] } }, f));
      expect(byMonth.rows[0]!.group).toBe("Dec 2026");
    } finally {
      cleanup();
    }
  });

  it("an edit that names a withdrawn cost centre changes nothing at all", () => {
    const { db, cleanup } = setupTempDb();
    try {
      saveFeatureSwitches(db, BIZ, { costCentres: true });
      const cust = makeParty(db, "Edit Customer", "customer");
      const item = makeGoods(db, "Edit Item");
      const gone = createCostCentre(db, BIZ, "Withdrawn");
      updateCostCentre(db, BIZ, gone.id, { isActive: false });
      const v = sale(db, cust.id, item.id, "2026-12-05");
      const edit = () =>
        withVoucherCostCentre(db, BIZ, gone.id, (t) =>
          editPostedVoucher(t, BIZ, v.id, { voucherDate: "2026-12-05", partyId: cust.id, reason: "test", narration: "should not be saved", lines: [{ itemId: item.id, qtyMilli: 20_000, rateTenK: 1_000_000, gstRateBps: 1800 }] }).id
        );
      expect(edit).toThrow(/no longer offered/);
      const after = getVoucherDetail(db, BIZ, v.id);
      expect(after.voucher.narration ?? null).not.toBe("should not be saved");
      expect(after.lines[0]!.qtyMilli).toBe(10_000);
    } finally {
      cleanup();
    }
  });
});

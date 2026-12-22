import { describe, expect, it } from "vitest";
import { getAccountByCode, lockPeriod } from "../accounting/engine.ts";
import { extractPdfText } from "../ai/pdf-text.ts";
import { buildBillPdf, buildStatementPdf } from "../print/bill-pdf.ts";
import { PdfDoc, fitText, pdfSafeText, textWidth, wrapText } from "../print/pdf.ts";
import { getFeatureSwitches } from "./customisation.ts";
import { getPartyLedger } from "./parties.ts";
import { getOutstandingAging } from "./reports.ts";
import { getVoucherSettlement } from "./print-templates.ts";
import { cancelVoucherWithSettlements, createItemVoucher, createReceiptOrPayment, editPostedVoucher, getVoucherDetail, listOpenBillsForParty } from "./vouchers.ts";
import {
  DEFAULT_REMINDER_SCHEDULE,
  chargeInterest,
  computeInterestPaise,
  createCustomerLink,
  createRecurringInvoice,
  ensureDailyReminderRun,
  getCustomerLinkToken,
  getCustomerView,
  getInterestDue,
  getReminderSchedule,
  listRecurringInvoices,
  listReminders,
  markReminder,
  recurringDate,
  revokeCustomerLink,
  runRecurringInvoices,
  runReminders,
  saveInterestSettings,
  saveReminderSchedule,
  setRecurringActive,
} from "./collect.ts";
import { BIZ, assertAllInvariants, ledgerNetCredit, makeGoods, makeParty, runMixedOperations, setupTempDb, type TestDb, type TestSqlite } from "./test-kit.ts";

const reminderCount = (sqlite: TestSqlite) => (sqlite.prepare("SELECT COUNT(*) AS n FROM reminder_log").get() as { n: number }).n;

/** The bills the receivables ageing report shows as overdue on a day. */
function overdueInAgeing(db: TestDb, today: string): string[] {
  return getOutstandingAging(db, BIZ, "receivable", today)
    .rows.filter((r) => r.overdueDays > 0 && !r.id.startsWith("unalloc_"))
    .map((r) => r.id)
    .sort();
}

function sale(db: TestDb, partyId: string, itemId: string, date: string, qtyMilli = 10_000) {
  return createItemVoucher(db, {
    businessId: BIZ, voucherType: "sales", voucherDate: date, partyId,
    lines: [{ itemId, qtyMilli, rateTenK: 1_000_000, gstRateBps: 1800 }],
  }).voucher;
}

const billOf = (sqlite: TestSqlite, voucherId: string) => (sqlite.prepare("SELECT id FROM bill_references WHERE voucher_id = ?").get(voucherId) as { id: string }).id;

describe("Stage 7 getting paid", () => {
  it("everything is off to begin with, and nothing is prepared or sent while the schedule is off", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      expect(getFeatureSwitches(db, BIZ).gettingPaid).toBe(false);
      expect(getReminderSchedule(db, BIZ)).toEqual(DEFAULT_REMINDER_SCHEDULE);
      expect(DEFAULT_REMINDER_SCHEDULE.enabled).toBe(false);
      const cust = makeParty(db, "Late Payer", "customer");
      const item = makeGoods(db, "Reminder Item");
      sale(db, cust.id, item.id, "2026-10-01");
      expect(overdueInAgeing(db, "2026-12-22")).toHaveLength(1);

      expect(runReminders(db, BIZ, "2026-12-22")).toEqual({ ran: false, queued: 0 });
      ensureDailyReminderRun(db, BIZ, "2026-12-22");
      expect(reminderCount(sqlite)).toBe(0);
      // Changing the days does not switch it on
      saveReminderSchedule(db, BIZ, { afterEveryDays: 5 });
      expect(runReminders(db, BIZ, "2026-12-22")).toEqual({ ran: false, queued: 0 });
      expect(reminderCount(sqlite)).toBe(0);
      expect(listReminders(db, BIZ).totalCount).toBe(0);
    } finally {
      cleanup();
    }
  });

  it("a reminder run lists exactly the bills that are overdue in ageing, plus those due today and due soon", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      sqlite.prepare("UPDATE businesses SET name = 'Goyal Traders', upi_id = 'goyal@upi' WHERE id = ?").run(BIZ);
      const TODAY = "2026-12-22";
      const a = makeParty(db, "Customer A", "customer");
      const b = makeParty(db, "Customer B", "customer");
      const sup = makeParty(db, "A Supplier", "supplier");
      sqlite.prepare("UPDATE parties SET phone = '9876543210', email = 'a@example.com' WHERE id = ?").run(a.id);
      const item = makeGoods(db, "Reminder Item", 1800, 1_000_000);
      // Bills fall due 15 days after their date
      const overdue1 = sale(db, a.id, item.id, "2026-11-01"); // due 16/11: 36 days overdue
      const overdue2 = sale(db, b.id, item.id, "2026-12-06"); // due 21/12: 1 day overdue
      const dueToday = sale(db, a.id, item.id, "2026-12-07"); // due 22/12
      const dueSoon = sale(db, b.id, item.id, "2026-12-10"); // due 25/12: in 3 days
      const dueLater = sale(db, a.id, item.id, "2026-12-17"); // due 01/01
      const paid = sale(db, b.id, item.id, "2026-10-01"); // overdue but paid in full
      const part = sale(db, b.id, item.id, "2026-10-05"); // overdue, part paid
      const cash = getAccountByCode(db, BIZ, "CASH").id;
      const receive = (voucherId: string, amountPaise: number, partyId: string) =>
        createReceiptOrPayment(db, {
          businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-01", cashBankAccountId: cash, partyId, amountPaise,
          allocations: [{ allocationType: "against_ref", billReferenceId: billOf(sqlite, voucherId), amountPaise }],
        });
      receive(paid.id, paid.grandTotalPaise, b.id);
      receive(part.id, 50_000, b.id);
      // An overdue purchase bill is money we owe, never a reminder to a customer
      createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: "2026-10-01", partyId: sup.id, partyBillNo: "S1", lines: [{ itemId: item.id, qtyMilli: 5_000, rateTenK: 600_000, gstRateBps: 1800 }] });
      // An advance on account is in ageing as a credit, not as a bill
      createReceiptOrPayment(db, { businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-02", cashBankAccountId: cash, partyId: a.id, amountPaise: 10_000 });

      saveReminderSchedule(db, BIZ, { enabled: true });
      const run = runReminders(db, BIZ, TODAY, { baseUrl: "http://shop.local:3000/" });
      expect(run).toEqual({ ran: true, queued: 5 });

      const queued = listReminders(db, BIZ, { status: "queued" }).rows;
      const byKind = (k: string) => queued.filter((r) => r.kind === k).map((r) => r.billId).sort();
      // The check from the plan: the overdue reminders are exactly the overdue bills in ageing
      expect(byKind("after_due")).toEqual(overdueInAgeing(db, TODAY));
      expect(byKind("after_due")).toEqual([billOf(sqlite, overdue1.id), billOf(sqlite, overdue2.id), billOf(sqlite, part.id)].sort());
      expect(byKind("on_due")).toEqual([billOf(sqlite, dueToday.id)]);
      expect(byKind("before_due")).toEqual([billOf(sqlite, dueSoon.id)]);
      expect(queued.some((r) => r.billId === billOf(sqlite, dueLater.id))).toBe(false);
      expect(queued.some((r) => r.billId === billOf(sqlite, paid.id))).toBe(false);

      const first = queued.find((r) => r.billId === billOf(sqlite, overdue1.id))!;
      expect(first).toMatchObject({ partyName: "Customer A", partyPhone: "9876543210", partyEmail: "a@example.com", pendingPaise: 118_000, dueDate: "2026-11-16", status: "queued" });
      expect(first.message).toBe(
        [
          "Dear Customer A,",
          `Bill ${overdue1.voucherNumber} dated 01/11/2026 for ₹1,180.00 was due on 16/11/2026 and is overdue by 36 days.`,
          "Kindly arrange the payment at the earliest.",
          "You can pay by UPI to goyal@upi.",
          "Thank you, Goyal Traders",
        ].join("\n")
      );
      // The part-paid bill is reminded for what is still to come
      expect(queued.find((r) => r.billId === billOf(sqlite, part.id))!.pendingPaise).toBe(118_000 - 50_000);
      expect(queued.find((r) => r.kind === "on_due")!.message).toContain("is due today");
      expect(queued.find((r) => r.kind === "before_due")!.message).toContain("is due on 25/12/2026");

      // The same day again adds nothing; the daily run does not repeat either
      expect(runReminders(db, BIZ, TODAY)).toEqual({ ran: true, queued: 0 });
      ensureDailyReminderRun(db, BIZ, TODAY);
      expect(reminderCount(sqlite)).toBe(5);

      // The user sends one by WhatsApp and skips one; nothing else changes
      markReminder(db, BIZ, first.id, "sent", "whatsapp");
      markReminder(db, BIZ, queued.find((r) => r.kind === "before_due")!.id, "skipped");
      expect(listReminders(db, BIZ, { status: "queued" }).totalCount).toBe(3);
      expect(listReminders(db, BIZ, { status: "sent" }).rows[0]).toMatchObject({ id: first.id, channel: "whatsapp" });
      expect(() => markReminder(db, BIZ, "nope", "sent")).toThrow(/no longer in the list/);

      // Three days later: the overdue bills are not chased again yet (every 7 days), the new overdue ones are
      const later = runReminders(db, BIZ, "2026-12-25");
      const all = listReminders(db, BIZ, { status: "all", pageSize: 200 }).rows;
      const on25 = all.filter((r) => r.runDate === "2026-12-25");
      expect(later.queued).toBe(on25.length);
      expect(on25.map((r) => [r.billId, r.kind]).sort()).toEqual(
        [
          [billOf(sqlite, dueToday.id), "after_due"], // fell due on the 22nd, now overdue for the first time
          [billOf(sqlite, dueSoon.id), "on_due"],
        ].sort()
      );
      // A week after the first run every bill still overdue is reminded again, and once more matches ageing
      receive(overdue2.id, overdue2.grandTotalPaise, b.id);
      runReminders(db, BIZ, "2026-12-29");
      const on29 = listReminders(db, BIZ, { status: "all", pageSize: 200 }).rows.filter((r) => r.runDate === "2026-12-29" && r.kind === "after_due");
      // The two reminded on the 22nd are due again after 7 days; the bill that fell due on the 25th is overdue for the
      // first time; the one first chased on the 25th waits for its own 7 days.
      expect(on29.map((r) => r.billId).sort()).toEqual([overdue1.id, part.id, dueSoon.id].map((id) => billOf(sqlite, id)).sort());
      expect(overdueInAgeing(db, "2026-12-29")).toEqual(
        [overdue1.id, part.id, dueToday.id, dueSoon.id].map((id) => billOf(sqlite, id)).sort()
      );
      // With a view-only link, the message carries it
      const token = createCustomerLink(db, BIZ, a.id);
      runReminders(db, BIZ, "2027-01-05", { baseUrl: "http://shop.local:3000/" });
      const withLink = listReminders(db, BIZ, { status: "all", pageSize: 200 }).rows.find((r) => r.runDate === "2027-01-05" && r.partyId === a.id)!;
      expect(withLink.message).toContain(`Your account and bills: http://shop.local:3000/p/${token}`);
      expect(() => saveReminderSchedule(db, BIZ, { afterEveryDays: 0 })).toThrow(/between 1 and 90/);
      // Reminders never post anything
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("recurring invoices are created on their own due dates, once each, and only when the user asks", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      // Month ends are kept from the first date, with no drift
      expect([0, 1, 2, 3, 4].map((n) => recurringDate("2026-10-31", "monthly", n))).toEqual(["2026-10-31", "2026-11-30", "2026-12-31", "2027-01-31", "2027-02-28"]);
      expect(recurringDate("2026-12-22", "weekly", 2)).toBe("2027-01-05");
      expect(recurringDate("2026-11-30", "quarterly", 1)).toBe("2027-02-28");
      expect(recurringDate("2028-02-29", "yearly", 1)).toBe("2029-02-28");

      const tenant = makeParty(db, "Tenant", "customer");
      const rent = makeGoods(db, "Shop Rent", 1800, 0);
      sqlite.prepare("UPDATE items SET item_type = 'service' WHERE id = ?").run(rent.id);
      const id = createRecurringInvoice(db, BIZ, {
        name: "Monthly rent", partyId: tenant.id, frequency: "monthly", startDate: "2026-10-31",
        lines: [{ itemId: rent.id, description: "Shop rent", qtyMilli: 1_000, rateTenK: 250_000_000, gstRateBps: 1800 }],
      });
      const TODAY = "2027-01-15";
      const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n;
      const listed = listRecurringInvoices(db, BIZ, TODAY)[0]!;
      expect(listed).toMatchObject({ name: "Monthly rent", partyName: "Tenant", dueCount: 3, nextDate: "2026-10-31", createdCount: 0, amountPaise: 2_950_000 });
      // Listing what is due creates nothing
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM vouchers").get() as { n: number }).n).toBe(before);

      const run = runRecurringInvoices(db, BIZ, TODAY);
      expect(run.problems).toEqual([]);
      expect(run.created.map((c) => c.date)).toEqual(["2026-10-31", "2026-11-30", "2026-12-31"]);
      const made = run.created.map((c) => getVoucherDetail(db, BIZ, c.voucherId).voucher);
      expect(made.map((v) => [v.voucherDate, v.grandTotalPaise, v.status])).toEqual([
        ["2026-10-31", 2_950_000, "posted"], ["2026-11-30", 2_950_000, "posted"], ["2026-12-31", 2_950_000, "posted"],
      ]);
      expect(listRecurringInvoices(db, BIZ, TODAY)[0]).toMatchObject({ dueCount: 0, createdCount: 3, nextDate: "2027-01-31", lastVoucherId: made[2]!.id });
      // Asking again creates nothing more
      expect(runRecurringInvoices(db, BIZ, TODAY).created).toEqual([]);
      expect(runRecurringInvoices(db, BIZ, "2027-01-31").created.map((c) => c.date)).toEqual(["2027-01-31"]);

      // Switched off, or past its last date, it stops
      setRecurringActive(db, BIZ, id, false);
      expect(runRecurringInvoices(db, BIZ, "2027-06-30").created).toEqual([]);
      const ending = createRecurringInvoice(db, BIZ, {
        name: "Three weeks", partyId: tenant.id, frequency: "weekly", startDate: "2027-01-01", endDate: "2027-01-15",
        lines: [{ itemId: rent.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }],
      });
      expect(runRecurringInvoices(db, BIZ, "2027-03-01", { ids: [ending] }).created.map((c) => c.date)).toEqual(["2027-01-01", "2027-01-08", "2027-01-15"]);

      // A date in a locked period is reported in plain words and the others carry on
      lockPeriod(db, { businessId: BIZ, fromDate: "2027-02-01", toDate: "2027-02-28" });
      const blocked = createRecurringInvoice(db, BIZ, { name: "Locked month", partyId: tenant.id, frequency: "monthly", startDate: "2027-02-10", lines: [{ itemId: rent.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      const open = createRecurringInvoice(db, BIZ, { name: "Open month", partyId: tenant.id, frequency: "monthly", startDate: "2027-03-10", lines: [{ itemId: rent.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      const mixed = runRecurringInvoices(db, BIZ, "2027-03-15", { ids: [blocked, open] });
      expect(mixed.created.map((c) => c.name)).toEqual(["Open month"]);
      expect(mixed.problems).toEqual([
        { recurringId: blocked, name: "Locked month", date: "2027-02-10", reason: "Entries dated 10/02/2027 cannot be added, changed or cancelled: the period 01/02/2027 to 28/02/2027 is locked." },
      ]);
      expect(() => createRecurringInvoice(db, BIZ, { name: "", partyId: tenant.id, frequency: "monthly", startDate: "2027-01-01", lines: [] })).toThrow(/Give the recurring invoice a name/);
      expect(() => createRecurringInvoice(db, BIZ, { name: "X", partyId: tenant.id, frequency: "monthly", startDate: "2027-01-01", lines: [{ qtyMilli: 1000, rateTenK: 1, gstRateBps: 0 }] })).toThrow(/choose an item or a ledger/);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("interest on overdue bills is worked out by the day, invoiced once, and never charged twice", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      // ₹10,000 for 30 days at 18% a year = ₹147.95
      expect(computeInterestPaise(1_000_000, 1800, 30)).toBe(14_795);
      expect(computeInterestPaise(1_000_000, 1800, 0)).toBe(0);
      expect(computeInterestPaise(0, 1800, 30)).toBe(0);

      const cust = makeParty(db, "Slow Customer", "customer");
      const other = makeParty(db, "Prompt Customer", "customer");
      const item = makeGoods(db, "Interest Item", 0, 1_000_000);
      const bill = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-10-17", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 100_000, rateTenK: 1_000_000, gstRateBps: 0 }] }).voucher; // ₹10,000 due 01/11
      createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-11-25", partyId: other.id, lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 1_000_000, gstRateBps: 0 }] }); // due 10/12, not overdue on 01/12
      expect(getInterestDue(db, BIZ, "2026-11-01").rows).toEqual([]);

      const due = getInterestDue(db, BIZ, "2026-12-01");
      expect(due.rows).toHaveLength(1);
      expect(due.rows[0]).toMatchObject({ partyName: "Slow Customer", refNumber: bill.voucherNumber, pendingPaise: 1_000_000, fromDate: "2026-11-01", days: 30, interestPaise: 14_795 });
      expect(due.totalPaise).toBe(14_795);

      const charged = chargeInterest(db, BIZ, { asOfDate: "2026-12-01" });
      expect(charged.totalPaise).toBe(14_795);
      const inv = getVoucherDetail(db, BIZ, charged.vouchers[0]!.voucherId);
      expect(inv.voucher).toMatchObject({ voucherType: "sales", voucherDate: "2026-12-01", grandTotalPaise: 14_795, cgstTotalPaise: 0, igstTotalPaise: 0 });
      expect(inv.lines[0]!.description).toBe(`Interest on ${bill.voucherNumber}: ₹10,000.00 for 30 days at 18% a year`);
      expect(ledgerNetCredit(sqlite, getAccountByCode(db, BIZ, "INTEREST_RECEIVED").id)).toBe(14_795);
      // The customer now owes the bill and the interest, and both are open bills
      expect(listOpenBillsForParty(db, BIZ, cust.id, "2026-12-01", { direction: "receivable", excludeCredits: true }).map((b) => b.pendingAmountPaise).sort((x, y) => x - y)).toEqual([14_795, 1_000_000]);

      // The same day there is nothing more to charge
      expect(() => chargeInterest(db, BIZ, { asOfDate: "2026-12-01" })).toThrow("There is no interest to charge.");
      // Ten days on: ten more days on the bill, and no interest on the interest invoice even once it is overdue
      const next = getInterestDue(db, BIZ, "2026-12-31");
      expect(next.rows.map((r) => [r.refNumber, r.fromDate, r.days, r.interestPaise])).toEqual([
        [bill.voucherNumber, "2026-12-01", 30, 14_795],
        // the other customer's bill fell due on 10/12: 21 days on ₹1,000
        [expect.any(String), "2026-12-10", 21, computeInterestPaise(100_000, 1800, 21)],
      ]);
      expect(next.rows.some((r) => r.refNumber === inv.voucher.voucherNumber)).toBe(false);

      // Editing the bill does not lose what was already charged: interest still runs from 1 December, not from the due date
      editPostedVoucher(db, BIZ, bill.id, { voucherDate: "2026-10-17", lines: [{ itemId: item.id, qtyMilli: 100_000, rateTenK: 1_000_000, gstRateBps: 0 }] });
      expect(getInterestDue(db, BIZ, "2026-12-31").rows.find((r) => r.refNumber === bill.voucherNumber)).toMatchObject({ fromDate: "2026-12-01", days: 30, interestPaise: 14_795 });

      // After a part payment interest runs on what is left
      createReceiptOrPayment(db, {
        businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-05", cashBankAccountId: getAccountByCode(db, BIZ, "CASH").id, partyId: cust.id, amountPaise: 600_000,
        allocations: [{ allocationType: "against_ref", billReferenceId: billOf(sqlite, bill.id), amountPaise: 600_000 }],
      });
      expect(getInterestDue(db, BIZ, "2026-12-31").rows[0]).toMatchObject({ pendingPaise: 400_000, days: 30, interestPaise: computeInterestPaise(400_000, 1800, 30) });

      // Days allowed without interest, and the rate, are the business's to set
      saveInterestSettings(db, BIZ, { annualRateBps: 1200, graceDays: 25 });
      const withGrace = getInterestDue(db, BIZ, "2026-12-31");
      expect(withGrace.rows.map((r) => r.partyName)).toEqual(["Slow Customer"]);
      expect(withGrace.rows[0]!.interestPaise).toBe(computeInterestPaise(400_000, 1200, 30));
      expect(() => saveInterestSettings(db, BIZ, { annualRateBps: 20_000, graceDays: 0 })).toThrow(/between 0 and 100 percent/);

      // If the interest invoice is cancelled, that interest can be charged again
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: inv.voucher.id, reason: "Waived" });
      expect(getInterestDue(db, BIZ, "2026-12-31").rows[0]).toMatchObject({ fromDate: "2026-11-01", days: 60 });
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("a view-only link shows a customer their own account and nothing else, until it is stopped", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      sqlite.prepare("UPDATE businesses SET name = 'Goyal Traders', upi_id = 'goyal@upi', phone = '011-5550000' WHERE id = ?").run(BIZ);
      const mine = makeParty(db, "Link Customer", "customer");
      const theirs = makeParty(db, "Someone Else", "customer");
      const item = makeGoods(db, "Link Item", 1800, 1_000_000);
      const v1 = sale(db, mine.id, item.id, "2026-11-01");
      const v2 = sale(db, mine.id, item.id, "2026-12-20", 2_000);
      const secret = sale(db, theirs.id, item.id, "2026-11-05", 7_000);
      createReceiptOrPayment(db, {
        businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-01", cashBankAccountId: getAccountByCode(db, BIZ, "CASH").id, partyId: mine.id, amountPaise: 30_000,
        allocations: [{ allocationType: "against_ref", billReferenceId: billOf(sqlite, v1.id), amountPaise: 30_000 }],
      });

      expect(getCustomerLinkToken(db, BIZ, mine.id)).toBeNull();
      const token = createCustomerLink(db, BIZ, mine.id);
      expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(getCustomerLinkToken(db, BIZ, mine.id)).toBe(token);

      const view = getCustomerView(db, token, "2026-12-22")!;
      expect(view).toMatchObject({ businessName: "Goyal Traders", businessPhone: "011-5550000", partyName: "Link Customer", upiId: "goyal@upi" });
      // Balance = the party's own ledger
      const ledger = getPartyLedger(db, BIZ, mine.id).ledger;
      expect(view.balancePaise).toBe(ledger.closingBalancePaise);
      expect(view.balancePaise).toBe(118_000 - 30_000 + 23_600);
      expect(view.openBills).toEqual([
        { refNumber: v1.voucherNumber, refDate: "2026-11-01", dueDate: "2026-11-16", pendingPaise: 88_000, overdueDays: 36 },
        { refNumber: v2.voucherNumber, refDate: "2026-12-20", dueDate: "2027-01-04", pendingPaise: 23_600, overdueDays: 0 },
      ]);
      expect(view.entries).toHaveLength(3);
      expect(view.upiUri).toContain("upi://pay?pa=goyal%40upi");
      expect(view.upiUri).toContain("am=1116.00");
      // Nothing of anyone else's appears anywhere in it
      const text = JSON.stringify(view);
      expect(text).not.toContain(secret.voucherNumber);
      expect(text).not.toContain("Someone Else");

      // Unknown, malformed and stopped links show nothing
      expect(getCustomerView(db, "x".repeat(32), "2026-12-22")).toBeNull();
      expect(getCustomerView(db, "' OR 1=1 --", "2026-12-22")).toBeNull();
      expect(getCustomerView(db, "", "2026-12-22")).toBeNull();
      const fresh = createCustomerLink(db, BIZ, mine.id);
      expect(fresh).not.toBe(token);
      expect(getCustomerView(db, token, "2026-12-22")).toBeNull();
      expect(getCustomerView(db, fresh, "2026-12-22")?.partyName).toBe("Link Customer");
      revokeCustomerLink(db, BIZ, mine.id);
      expect(getCustomerView(db, fresh, "2026-12-22")).toBeNull();
      expect(() => createCustomerLink(db, BIZ, "no-such-party")).toThrow(/no longer exists/);
    } finally {
      cleanup();
    }
  });

  it("a bill and a statement come out as real PDF files with the right figures, a UPI code and a payment link", async () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      sqlite.prepare("UPDATE businesses SET name = 'Goyal Traders', upi_id = 'goyal@upi', address = '12 Market Road', city = 'Delhi' WHERE id = ?").run(BIZ);
      const cust = makeParty(db, "PDF Customer", "customer");
      const item = makeGoods(db, "PDF Item", 1800, 1_000_000);
      const v = sale(db, cust.id, item.id, "2026-12-10");
      const d = getVoucherDetail(db, BIZ, v.id);
      const pdf = buildBillPdf({ voucher: d.voucher, business: d.business, party: d.party, lines: d.lines, pendingPaise: getVoucherSettlement(db, v.id)?.pendingPaise ?? null });
      expect(pdf.subarray(0, 8).toString("latin1")).toBe("%PDF-1.4");
      expect(pdf.toString("latin1")).toContain("/URI (upi://pay?pa=goyal%40upi");
      const read = await extractPdfText(pdf);
      expect(read.needsPassword).toBe(false);
      expect(read.pageCount).toBe(1);
      for (const expected of ["Goyal Traders", "TAX INVOICE", v.voucherNumber, "Date: 10/12/2026", "PDF Customer", "PDF Item", "1,000.00", "Rs. 1,180.00", "Balance to pay", "Pay by UPI", "UPI ID: goyal@upi", "Rupees One Thousand One Hundred Eighty Only"]) {
        expect(read.text, expected).toContain(expected);
      }

      // A 60-line bill runs on to a second page, with every line there
      const many = createItemVoucher(db, {
        businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-11", partyId: cust.id,
        lines: Array.from({ length: 60 }, (_, i) => ({ itemId: item.id, description: `Line item number ${i + 1}`, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 })),
      }).voucher;
      const md = getVoucherDetail(db, BIZ, many.id);
      const longPdf = await extractPdfText(buildBillPdf({ voucher: md.voucher, business: md.business, party: md.party, lines: md.lines, pendingPaise: null }));
      expect(longPdf.pageCount).toBeGreaterThan(1);
      expect(longPdf.text).toContain("Line item number 1 ");
      expect(longPdf.text).toContain("Line item number 60");
      expect(longPdf.text).toContain("(continued)");
      expect(longPdf.text).toContain("Rs. 7,080.00");

      // Statement
      createReceiptOrPayment(db, { businessId: BIZ, voucherType: "receipt", voucherDate: "2026-12-12", cashBankAccountId: getAccountByCode(db, BIZ, "CASH").id, partyId: cust.id, amountPaise: 500_000 });
      const { party, ledger } = getPartyLedger(db, BIZ, cust.id, { fromDate: "2026-12-01", toDate: "2026-12-31" });
      const st = await extractPdfText(
        buildStatementPdf({
          business: d.business, party, fromDate: "2026-12-01", toDate: "2026-12-31",
          openingPaise: ledger.openingBalancePaise, openingSide: ledger.openingBalanceSide,
          closingPaise: ledger.closingBalancePaise, closingSide: ledger.closingBalanceSide, entries: ledger.entries,
          openBills: listOpenBillsForParty(db, BIZ, cust.id, "2026-12-31", { direction: "receivable", excludeCredits: true }),
        })
      );
      for (const expected of ["STATEMENT OF ACCOUNT", "01/12/2026 to 31/12/2026", "PDF Customer", "Opening balance", v.voucherNumber, many.voucherNumber, "5,000.00", "Closing balance", "Rs. 3,260.00 Dr", "BILLS STILL OPEN", "Pay by UPI"]) {
        expect(st.text, expected).toContain(expected);
      }

      // The PDF writer itself
      expect(pdfSafeText("₹1,200 – “Śrī” ठीक")).toBe('Rs. 1,200 - "?r?" ???');
      expect(textWidth("0123456789", 10)).toBeCloseTo(55.6, 5);
      expect(textWidth("1,234.50", 10)).toBeCloseTo((556 * 6 + 278 * 2) / 100, 5);
      expect(fitText("A very long item description that cannot fit", 60, 9).endsWith("...")).toBe(true);
      expect(wrapText("one two three four five six", 40, 9).length).toBeGreaterThan(1);
      const doc = new PdfDoc();
      doc.text(40, 40, "Page one");
      doc.addPage();
      doc.text(40, 40, "Page two");
      const two = await extractPdfText(doc.toBuffer());
      expect(two.pageCount).toBe(2);
      expect(two.text).toContain("Page two");
    } finally {
      cleanup();
    }
  }, 60_000);

  it("Gate: 500 random operations with reminder runs, recurring invoices, interest charges, edits and cancels keep all 5 invariants, and reminders still match ageing", () => {
    let interestRuns = 0;
    let recurringMade = 0;
    let reminderRuns = 0;
    let lastDate = "2026-04-01";
    const run = runMixedOperations({
      seed: 70707,
      extraShare: 0.25,
      setup: (ctx) => {
        saveReminderSchedule(ctx.db, BIZ, { enabled: true, afterEveryDays: 3 });
        saveInterestSettings(ctx.db, BIZ, { annualRateBps: 2400, graceDays: 0 });
        for (const [i, c] of ctx.customers.entries()) {
          createRecurringInvoice(ctx.db, BIZ, {
            name: `Gate recurring ${i}`, partyId: c.id, frequency: i === 0 ? "weekly" : "monthly", startDate: "2026-04-05",
            lines: [{ itemId: ctx.goods[i % 2]!.id, qtyMilli: 1_000, rateTenK: 1_500_000, gstRateBps: ctx.goods[i % 2]!.gstRateBps }],
          });
          createCustomerLink(ctx.db, BIZ, c.id);
        }
      },
      extraOp: (ctx, _i, date) => {
        const { db, rnd } = ctx;
        // The mix walks through the months more than once; these three follow the calendar forwards only.
        if (date > lastDate) lastDate = date;
        const r = rnd();
        if (r < 0.4) {
          const res = runReminders(db, BIZ, lastDate);
          if (res.queued > 0) {
            const first = listReminders(db, BIZ, { status: "queued", pageSize: 1 }).rows[0];
            if (first) markReminder(db, BIZ, first.id, rnd() < 0.5 ? "sent" : "skipped", "whatsapp");
          }
          reminderRuns++;
          return true;
        }
        if (r < 0.7) {
          const res = runRecurringInvoices(db, BIZ, lastDate);
          recurringMade += res.created.length;
          for (const c of res.created) ctx.live.push({ id: c.voucherId, type: "sales", partyId: getVoucherDetail(db, BIZ, c.voucherId).voucher.partyId! });
          return true;
        }
        if (getInterestDue(db, BIZ, lastDate).rows.length === 0) return false;
        const res = chargeInterest(db, BIZ, { asOfDate: lastDate });
        interestRuns += res.vouchers.length;
        return true;
      },
    });
    try {
      expect(run.stats.created).toBeGreaterThan(120);
      expect(run.stats.edited).toBeGreaterThan(8);
      expect(run.stats.cancelled).toBeGreaterThan(4);
      expect(run.stats.bankRows).toBeGreaterThan(12);
      expect(reminderRuns).toBeGreaterThan(25);
      expect(recurringMade).toBeGreaterThan(30);
      expect(interestRuns).toBeGreaterThan(10);
      assertAllInvariants(run.db, run.sqlite);

      // After all of that, a fresh run long after still chases exactly the overdue bills in ageing
      const FINAL = "2027-06-30";
      runReminders(run.db, BIZ, FINAL);
      const chased = listReminders(run.db, BIZ, { status: "all", pageSize: 200 }).rows.filter((r) => r.runDate === FINAL);
      const overdue = overdueInAgeing(run.db, FINAL);
      expect(overdue.length).toBeGreaterThan(10);
      expect(chased.every((r) => r.kind === "after_due")).toBe(true);
      const allChased = (run.sqlite.prepare("SELECT bill_reference_id AS id FROM reminder_log WHERE run_date = ?").all(FINAL) as Array<{ id: string }>).map((r) => r.id).sort();
      expect(allChased).toEqual(overdue);

      // Interest Received holds exactly the interest of the invoices that are still live
      const liveInterest = run.sqlite
        .prepare("SELECT COALESCE(SUM(ic.interest_paise), 0) AS n FROM interest_charges ic JOIN vouchers v ON v.id = ic.voucher_id WHERE v.status = 'posted'")
        .get() as { n: number };
      const interestLines = run.sqlite
        .prepare(
          `SELECT COALESCE(SUM(vl.taxable_value_paise), 0) AS n FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id
           WHERE v.status = 'posted' AND vl.account_id = ? AND v.id IN (SELECT voucher_id FROM interest_charges)`
        )
        .get(getAccountByCode(run.db, BIZ, "INTEREST_RECEIVED").id) as { n: number };
      expect(Number(interestLines.n)).toBeGreaterThan(0);
      expect(Number(interestLines.n)).toBe(Number(liveInterest.n));
      // Every customer's link still shows that customer's own ledger balance
      for (const c of run.ctx.customers) {
        const view = getCustomerView(run.db, getCustomerLinkToken(run.db, BIZ, c.id)!, FINAL)!;
        const led = getPartyLedger(run.db, BIZ, c.id).ledger;
        expect(view.balancePaise).toBe(led.closingBalanceSide === "dr" ? led.closingBalancePaise : -led.closingBalancePaise);
      }
    } finally {
      run.cleanup();
    }
  }, 240_000);
});

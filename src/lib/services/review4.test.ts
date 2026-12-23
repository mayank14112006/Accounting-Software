import { describe, expect, it } from "vitest";
import { getAccountByCode } from "../accounting/engine.ts";
import { companiesMissingFiles } from "../companies.ts";
import type { Actor } from "../permissions.ts";
import { billCarriesOf } from "../print/template.ts";
import { postingRefusal, saveApprovalSettings } from "./approvals.ts";
import { getEntryColumns, getVoucherBehaviour, saveEntryColumns, saveFeatureSwitches, saveVoucherBehaviour } from "./customisation.ts";
import { createItemVoucher, editPostedVoucher } from "./vouchers.ts";
import { BIZ, assertAllInvariants, makeGoods, makeParty, setupTempDb } from "./test-kit.ts";

const person = (role: Actor["role"], permissions: Actor["permissions"]): Actor => ({ userId: "u1", name: "Test", role, permissions });

describe("Review pass 4", () => {
  it("the next number follows the highest number even when numbers have outgrown their usual length", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Outgrown Customer", "customer");
      const item = makeGoods(db, "Outgrown Item");
      const post = (n?: string) => createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cust.id, voucherNumber: n, lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] }).voucher.voucherNumber;
      post("INV/12345"); // longer than the usual four digits
      post("INV/000001"); // typed by hand with extra zeros: the longest, but not the highest
      post("INV/0007");
      expect(post()).toBe("INV/12346");
    } finally {
      cleanup();
    }
  });

  it("a usual ledger saved before the rule existed is read as none, and an old bill that carries one can still be edited", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const stock = sqlite.prepare("SELECT a.id FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE g.code = 'STOCK_IN_HAND' LIMIT 1").get() as { id: string };
      const cash = sqlite.prepare("SELECT a.id FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE g.code = 'CASH_IN_HAND' LIMIT 1").get() as { id: string };
      saveVoucherBehaviour(db, BIZ, "sales", { title: "Tax Invoice" });
      sqlite.prepare("UPDATE voucher_behaviour_configs SET default_ledger_id = ? WHERE business_id = ? AND voucher_type = 'sales'").run(stock.id, BIZ);
      const read = getVoucherBehaviour(db, BIZ, "sales");
      expect(read.defaultLedgerId).toBeNull();
      // The settings can be saved again as the screen sends them back.
      expect(saveVoucherBehaviour(db, BIZ, "sales", { defaultLedgerId: read.defaultLedgerId, printAfterSave: true }).printAfterSave).toBe(true);

      // An old purchase line that already posts to a ledger the rule would refuse today.
      const supplier = makeParty(db, "Old Ledger Supplier", "supplier");
      const office = getAccountByCode(db, BIZ, "OFFICE_EXP");
      const sales = sqlite.prepare("SELECT a.id FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE g.nature = 'income' AND a.is_party_ledger = 0 LIMIT 1").get() as { id: string };
      const line = { accountId: office.id, description: "Old service", qtyMilli: 1_000, rateTenK: 5_000_000, gstRateBps: 0 };
      const v = createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: "2026-12-10", partyId: supplier.id, partyBillNo: "OL/1", lines: [line] }).voucher;
      sqlite.prepare("UPDATE voucher_lines SET account_id = ? WHERE voucher_id = ?").run(sales.id, v.id);
      // Editing the date with the line as it was entered is allowed...
      expect(() => editPostedVoucher(db, BIZ, v.id, { voucherDate: "2026-12-11", partyId: supplier.id, partyBillNo: "OL/1", lines: [{ ...line, accountId: sales.id }] })).not.toThrow();
      // ...but a different ledger that is not allowed is still refused.
      expect(() => editPostedVoucher(db, BIZ, v.id, { voucherDate: "2026-12-11", partyId: supplier.id, partyBillNo: "OL/1", lines: [{ ...line, accountId: cash.id }] })).toThrow(/cannot be used on a purchase bill line/);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("a bill counts as a GST bill only when it carries GST, not because its items have an HSN", () => {
    const zero = { cgstTotalPaise: 0, sgstTotalPaise: 0, igstTotalPaise: 0, cessTotalPaise: 0 };
    const plain = { hsnSac: "6109", gstRateBps: 0, discountPaise: 0, customValuesJson: null };
    expect(billCarriesOf(zero, [plain]).gst).toBe(false);
    expect(billCarriesOf(zero, [{ ...plain, gstRateBps: 1200 }]).gst).toBe(true);
    expect(billCarriesOf({ ...zero, igstTotalPaise: 500 }, [plain]).gst).toBe(true);
    expect(billCarriesOf(zero, [{ ...plain, discountPaise: 100, customValuesJson: '{"batchNo":"B1","godown":"Main"}' }])).toEqual({ gst: false, batches: true, godowns: true, discounts: true });
  });

  it("a posting button is offered exactly when the posting would be accepted, and the reason is the real one", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const billing = person("billing", ["sales"]);
      const money = person("accountant", ["money"]);
      const approver = person("accountant", ["sales", "money", "journals", "approve"]);
      expect(postingRefusal(db, BIZ, billing, ["sales", "bill_of_supply"])).toBeNull();
      expect(postingRefusal(db, BIZ, person("viewer", ["sales"]), ["sales"])).toMatch(/view/);
      expect(postingRefusal(db, BIZ, billing, ["payment"])).toMatch(/access to receipts and payments/);
      // A journal line in a bank statement needs access to journals as well.
      expect(postingRefusal(db, BIZ, money, ["payment", "journal"])).toMatch(/access to journals/);
      // Approval on bills of supply only: recurring invoices (which may be either) are held back, interest (a sales invoice) is not.
      saveApprovalSettings(db, BIZ, { voucherTypes: ["bill_of_supply", "receipt"] });
      expect(postingRefusal(db, BIZ, billing, ["sales", "bill_of_supply"])).toMatch(/Bills of supply need approval/);
      expect(postingRefusal(db, BIZ, billing, ["sales"])).toBeNull();
      // Approval on receipts only: TDS we deducted (a payment) can still be recorded; TDS a customer deducted cannot.
      expect(postingRefusal(db, BIZ, money, ["payment"])).toBeNull();
      expect(postingRefusal(db, BIZ, money, ["receipt"])).toMatch(/Receipts need approval/);
      expect(postingRefusal(db, BIZ, approver, ["receipt", "bill_of_supply"])).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("a saved column layout keeps its GST columns through GST being switched off and the layout saved again", () => {
    const { db, cleanup } = setupTempDb();
    try {
      // A layout of the business's own, with one more GST column switched on.
      const own = getEntryColumns(db, BIZ, "sales").map((c) => (c.key === "taxable_value" ? { ...c, visible: true } : c));
      saveEntryColumns(db, BIZ, "sales", own);
      const before = getEntryColumns(db, BIZ, "sales").filter((c) => c.visible).map((c) => c.key);
      expect(before).toContain("taxable_value");
      expect(before).toContain("gst_pct");
      saveFeatureSwitches(db, BIZ, { gst: false });
      const masked = getEntryColumns(db, BIZ, "sales");
      expect(masked.filter((c) => c.visible).map((c) => c.key)).not.toContain("gst_pct");
      saveEntryColumns(db, BIZ, "sales", masked);
      saveFeatureSwitches(db, BIZ, { gst: true });
      expect(getEntryColumns(db, BIZ, "sales").filter((c) => c.visible).map((c) => c.key)).toEqual(before);
    } finally {
      cleanup();
    }
  });

  it("a backup names the companies whose data file is missing and still takes the others", () => {
    const files = [
      { id: "a", name: "Alpha Traders", fileName: "a.db", fullPath: "/x/a.db" },
      { id: "b", name: "Beta Stores", fileName: "b.db", fullPath: "/x/b.db" },
    ];
    const split = companiesMissingFiles(files, (p) => p === "/x/a.db");
    expect(split.present.map((c) => c.id)).toEqual(["a"]);
    expect(split.missingNames).toEqual(["Beta Stores"]);
  });
});

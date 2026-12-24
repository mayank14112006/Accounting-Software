import { describe, expect, it } from "vitest";
import { getAccountByCode } from "../accounting/engine.ts";
import {
  B2CL_LIMIT_PAISE,
  buildGstr1,
  buildGstr3b,
  getGstDocs,
  getGstReturnChecks,
  monthRange,
  totalTax,
} from "../compliance/gst-returns.ts";
import { buildEInvoiceJson, buildEwayBillJson } from "../compliance/einvoice.ts";
import { cancelVoucherWithSettlements, createItemVoucher } from "./vouchers.ts";
import { getFeatureSwitches, resolveVoucherCustomisation, saveFeatureSwitches } from "./customisation.ts";
import { FEATURE_SWITCH_META } from "../customisation/defaults.ts";
import { getSalesPurchaseRegister } from "./reports.ts";
import { computeTdsPaise, getTcsReport, getTdsReport, listTdsSections, recordTds, saveTdsSection, setupTcsCharge } from "./tds.ts";
import {
  closeFinancialYear,
  listEditLogPaged,
  listFinancialYears,
  reopenFinancialYear,
  stockLedgerAsOf,
  stockValueAsOf,
} from "./year-end.ts";
import { BIZ, assertAllInvariants, makeGoods, makeParty, runMixedOperations, setupTempDb, type TestDb, type TestSqlite } from "./test-kit.ts";

function setBusiness(sqlite: TestSqlite) {
  sqlite
    .prepare("UPDATE businesses SET gstin = ?, address = ?, city = ?, pincode = ?, state_code = '07' WHERE id = ?")
    .run("07AAACG1234A1Z5", "12 Market Road", "Delhi", "110001", BIZ);
}

function setPartyAddress(sqlite: TestSqlite, partyId: string, city = "Delhi", pincode = "110002") {
  sqlite.prepare("UPDATE parties SET billing_address = ?, city = ?, pincode = ? WHERE id = ?").run("45 Trade Street", city, pincode, partyId);
}

function freightCharge(db: TestDb) {
  return {
    name: "Freight", accountId: getAccountByCode(db, BIZ, "FREIGHT_OUTWARD").id, calcType: "fixed" as const, rateOrAmount: 50_000,
    effect: "add" as const, timing: "before_tax" as const, applyGst: true, gstRateBps: 1800,
  };
}

describe("Stage 6 compliance", () => {
  it("e-invoice files and TDS are switched off until the business turns them on; the edit log has no switch", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const f = getFeatureSwitches(db, BIZ);
      expect(f.eInvoice).toBe(false);
      expect(f.tds).toBe(false);
      expect(saveFeatureSwitches(db, BIZ, { eInvoice: true, tds: true })).toMatchObject({ eInvoice: true, tds: true });
      expect(FEATURE_SWITCH_META.map((m) => m.key)).toEqual(expect.arrayContaining(["eInvoice", "tds"]));
      expect(FEATURE_SWITCH_META.some((m) => /log/i.test(m.label))).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("GSTR-1 and GSTR-3B equal the sales and purchase registers and the GST ledgers to the paisa", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      setBusiness(sqlite);
      const regLocal = makeParty(db, "Registered Local", "customer", { gstin: "07AAACR1111R1Z1" });
      const regOther = makeParty(db, "Registered Mumbai", "customer", { gstin: "27AAACM2222M1Z2", stateCode: "27" });
      const walkIn = makeParty(db, "Unregistered Local", "customer");
      const farBuyer = makeParty(db, "Unregistered Chennai", "customer", { stateCode: "33" });
      const supplier = makeParty(db, "Registered Supplier", "supplier", { gstin: "07AAACS3333S1Z3" });
      const g18 = makeGoods(db, "Goods 18", 1800, 1_000_000);
      const g5 = makeGoods(db, "Goods 5", 500, 1_000_000);
      const P = "2026-11";
      const sale = (partyId: string, lines: Array<[string, number, number, number]>, extra: Record<string, unknown> = {}) =>
        createItemVoucher(db, {
          businessId: BIZ, voucherType: "sales", voucherDate: "2026-11-10", partyId,
          lines: lines.map(([itemId, qty, rate, gst]) => ({ itemId, qtyMilli: qty, rateTenK: rate, gstRateBps: gst })),
          ...extra,
        }).voucher;

      // B2B within the state: ₹1,000 at 18% and ₹400 at 5%
      const b2bLocal = sale(regLocal.id, [[g18.id, 10_000, 1_000_000, 1800], [g5.id, 4_000, 1_000_000, 500]]);
      // B2B to another state, with freight of ₹500 that carries 18% GST
      const b2bOther = sale(regOther.id, [[g18.id, 20_000, 1_000_000, 1800]], {
        customisation: resolveVoucherCustomisation(db, BIZ, "sales", { charges: [freightCharge(db)], lineCustomValues: [{}] }),
      });
      // Small sale to an unregistered local buyer
      sale(walkIn.id, [[g5.id, 6_000, 1_000_000, 500]]);
      // Large sale to an unregistered buyer in another state (above ₹1,00,000): reported bill by bill
      const large = sale(farBuyer.id, [[g18.id, 900_000, 1_000_000, 1800]]);
      expect(large.grandTotalPaise).toBeGreaterThan(B2CL_LIMIT_PAISE);
      // Small sale to that same far buyer
      sale(farBuyer.id, [[g18.id, 5_000, 1_000_000, 1800]]);
      // A bill of supply and an exempt line
      createItemVoucher(db, { businessId: BIZ, voucherType: "bill_of_supply", voucherDate: "2026-11-12", partyId: walkIn.id, lines: [{ itemId: g5.id, qtyMilli: 3_000, rateTenK: 1_000_000, gstRateBps: 500 }] });
      createItemVoucher(db, {
        businessId: BIZ, voucherType: "sales", voucherDate: "2026-11-12", partyId: regLocal.id,
        lines: [{ description: "Exempt service", accountId: getAccountByCode(db, BIZ, "MISC_INCOME").id, qtyMilli: 1_000, rateTenK: 2_500_000, gstRateBps: 0, taxability: "exempt" }],
      });
      // Credit notes: one to a registered buyer, one small one to an unregistered buyer
      createItemVoucher(db, { businessId: BIZ, voucherType: "credit_note", narration: "Goods returned", voucherDate: "2026-11-15", partyId: regLocal.id, lines: [{ itemId: g18.id, qtyMilli: 2_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      createItemVoucher(db, { businessId: BIZ, voucherType: "credit_note", narration: "Goods returned", voucherDate: "2026-11-15", partyId: walkIn.id, lines: [{ itemId: g5.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 500 }] });
      // Purchases: ordinary, reverse charge, and a purchase return
      createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: "2026-11-05", partyId: supplier.id, partyBillNo: "P1", lines: [{ itemId: g18.id, qtyMilli: 100_000, rateTenK: 600_000, gstRateBps: 1800 }] });
      createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: "2026-11-06", partyId: supplier.id, partyBillNo: "P2", isReverseCharge: true, lines: [{ itemId: g5.id, qtyMilli: 10_000, rateTenK: 600_000, gstRateBps: 500 }] });
      createItemVoucher(db, { businessId: BIZ, voucherType: "debit_note", narration: "Goods returned", voucherDate: "2026-11-20", partyId: supplier.id, lines: [{ itemId: g18.id, qtyMilli: 10_000, rateTenK: 600_000, gstRateBps: 1800 }] });
      // Something in another month, and a cancelled bill, must not be counted
      createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-01", partyId: regLocal.id, lines: [{ itemId: g18.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      const dropped = sale(regLocal.id, [[g18.id, 7_000, 1_000_000, 1800]]);
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: dropped.id, reason: "Entered twice" });

      const g1 = buildGstr1(db, BIZ, P);
      // B2B: 1,000 + 400 + 2,000 + 500 freight = 3,900 taxable
      expect(g1.summary.b2b).toMatchObject({ count: 2, taxablePaise: 390_000, cgstPaise: 9_000 + 1_000, sgstPaise: 9_000 + 1_000, igstPaise: 36_000 + 9_000 });
      expect(g1.summary.b2cl).toMatchObject({ count: 1, taxablePaise: 9_000_000, igstPaise: 1_620_000 });
      // Small unregistered sales: 600 (5%) + 500 (18%, IGST) - 100 credit note (5%)
      expect(g1.summary.b2cs).toMatchObject({ taxablePaise: 60_000 + 50_000 - 10_000, cgstPaise: 1_500 - 250, sgstPaise: 1_500 - 250, igstPaise: 9_000 });
      expect(g1.summary.creditNotesRegistered).toMatchObject({ count: 1, taxablePaise: 20_000, cgstPaise: 1_800, sgstPaise: 1_800 });
      expect(g1.summary.nilExemptNonGst).toEqual({ nilPaise: 0, exemptPaise: 30_000 + 25_000, nonGstPaise: 0 });

      const json = g1.json as {
        gstin: string; fp: string;
        b2b: Array<{ ctin: string; inv: Array<{ inum: string; idt: string; val: number; pos: string; itms: Array<{ itm_det: { rt: number; txval: number; iamt: number; camt: number } }> }> }>;
        b2cl: Array<{ pos: string; inv: unknown[] }>;
        b2cs: Array<{ sply_ty: string; pos: string; rt: number; txval: number; iamt: number; camt: number }>;
        cdnr: Array<{ ctin: string; nt: Array<{ ntty: string }> }>;
        hsn: { data: Array<{ txval: number }> };
      };
      expect(json.gstin).toBe("07AAACG1234A1Z5");
      expect(json.fp).toBe("112026");
      const local = json.b2b.find((b) => b.ctin === "07AAACR1111R1Z1")!.inv.find((i) => i.inum === b2bLocal.voucherNumber)!;
      expect(local).toMatchObject({ idt: "10-11-2026", val: 1_600, pos: "07" });
      expect(local.itms.map((i) => i.itm_det)).toEqual([
        { rt: 5, txval: 400, iamt: 0, camt: 10, samt: 10, csamt: 0 },
        { rt: 18, txval: 1_000, iamt: 0, camt: 90, samt: 90, csamt: 0 },
      ]);
      const other = json.b2b.find((b) => b.ctin === "27AAACM2222M1Z2")!.inv[0]!;
      // Freight of ₹500 joins the 18% bucket: 2,000 + 500 = 2,500 taxable, IGST 450
      expect(other.inum).toBe(b2bOther.voucherNumber);
      expect(other.itms[0]!.itm_det).toMatchObject({ rt: 18, txval: 2_500, iamt: 450 });
      expect(json.b2cl).toMatchObject([{ pos: "33" }]);
      expect(json.b2cs).toEqual(
        expect.arrayContaining([
          { sply_ty: "INTRA", pos: "07", typ: "OE", rt: 5, txval: 500, iamt: 0, camt: 12.5, samt: 12.5, csamt: 0 },
          { sply_ty: "INTER", pos: "33", typ: "OE", rt: 18, txval: 500, iamt: 90, camt: 0, samt: 0, csamt: 0 },
        ])
      );
      expect(json.cdnr[0]!.nt[0]!.ntty).toBe("C");

      const g3 = buildGstr3b(db, BIZ, P).summary;
      // Reverse-charge purchase of ₹600 at 5% adds ₹30 to tax payable and to input credit
      expect(g3.inwardReverseCharge).toMatchObject({ taxablePaise: 60_000, cgstPaise: 1_500, sgstPaise: 1_500 });
      // Input credit: 6,000 x 18% + 600 x 5% - 600 x 18% = 1,080 + 30 - 108 = 1,002
      expect(totalTax(g3.inputTaxCredit)).toBe(100_200);
      expect(g3.outwardNilExemptPaise).toBe(55_000);
      expect(g3.interStateUnregistered).toEqual([{ pos: "33", taxablePaise: 9_050_000, igstPaise: 1_629_000 }]);

      const checks = getGstReturnChecks(db, BIZ, P);
      expect(checks.gstr1TaxablePaise).toBe(checks.salesRegister.taxablePaise);
      expect(checks.gstr1TaxPaise).toBe(checks.salesRegister.taxPaise);
      expect(checks.gstr3bOutputTaxPaise).toBe(checks.outputLedgerPaise);
      expect(checks.gstr3bInputTaxPaise).toBe(checks.inputLedgerPaise);
      expect(checks.gstr3bInputTaxPaise).toBe(checks.purchaseRegister.taxPaise);
      expect(checks.allAgree).toBe(true);

      // The same totals as the Sales Register screen shows for the month
      const { fromDate, toDate } = monthRange(P);
      const register = getSalesPurchaseRegister(db, BIZ, "sales", fromDate, toDate);
      const signed = (r: (typeof register)[number], v: number) => (r.voucherType === "credit_note" ? -v : v);
      expect(register.reduce((s, r) => s + signed(r, r.taxablePaise), 0)).toBe(checks.gstr1TaxablePaise);
      expect(register.reduce((s, r) => s + signed(r, r.cgstPaise + r.sgstPaise + r.igstPaise), 0)).toBe(checks.gstr1TaxPaise);
      // Every bill's rate buckets add up to its own header
      for (const d of getGstDocs(db, BIZ, fromDate, toDate)) {
        const header = sqlite.prepare("SELECT taxable_total_paise AS t, cgst_total_paise + sgst_total_paise + igst_total_paise AS x FROM vouchers WHERE id = ?").get(d.voucherId) as { t: number; x: number };
        expect(d.buckets.reduce((s, b) => s + b.taxablePaise, 0), d.voucherNumber).toBe(header.t);
        expect(d.buckets.reduce((s, b) => s + b.cgstPaise + b.sgstPaise + b.igstPaise, 0), d.voucherNumber).toBe(header.x);
      }
      expect(() => buildGstr1(db, BIZ, "2026-13")).toThrow(/Choose the month/);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("e-invoice and e-way bill files carry the bill's own figures, and say plainly what is missing", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const buyer = makeParty(db, "Mumbai Buyer", "customer", { gstin: "27AAACM2222M1Z2", stateCode: "27" });
      const item = makeGoods(db, "Steel Pipe", 1800, 1_000_000);
      sqlite.prepare("UPDATE items SET hsn_sac = '7306' WHERE id = ?").run(item.id);
      const v = createItemVoucher(db, {
        businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: buyer.id,
        customisation: resolveVoucherCustomisation(db, BIZ, "sales", { charges: [freightCharge(db)], lineCustomValues: [{}] }),
        lines: [{ itemId: item.id, hsnSac: "7306", description: "Steel Pipe", qtyMilli: 25_000, rateTenK: 4_000_000, gstRateBps: 1800, discountPaise: 50_000 }],
      }).voucher;

      sqlite.prepare("UPDATE businesses SET gstin = NULL WHERE id = ?").run(BIZ);
      expect(() => buildEInvoiceJson(db, BIZ, v.id)).toThrow("Your GSTIN (Settings > Business Profile) is needed for this file. Fill it in and try again.");
      setBusiness(sqlite);
      expect(() => buildEInvoiceJson(db, BIZ, v.id)).toThrow(/The PIN code of Mumbai Buyer is needed/);
      setPartyAddress(sqlite, buyer.id, "Mumbai", "400001");

      const { fileName, json } = buildEInvoiceJson(db, BIZ, v.id);
      expect(fileName).toBe(`einvoice_${v.voucherNumber.replace("/", "_")}.json`);
      // 25 x 400 = 10,000 less 500 = 9,500; IGST 18% = 1,710; freight 500 + 90
      expect(json).toMatchObject({
        Version: "1.1",
        TranDtls: { TaxSch: "GST", SupTyp: "B2B", RegRev: "N" },
        DocDtls: { Typ: "INV", No: v.voucherNumber, Dt: "10/12/2026" },
        SellerDtls: { Gstin: "07AAACG1234A1Z5", Pin: 110001, Stcd: "07", Loc: "Delhi" },
        BuyerDtls: { Gstin: "27AAACM2222M1Z2", Pos: "27", Pin: 400001, Stcd: "27" },
        ItemList: [
          {
            SlNo: "1", PrdDesc: "Steel Pipe", IsServc: "N", HsnCd: "7306", Qty: 25, UnitPrice: 400, TotAmt: 10_000, Discount: 500, AssAmt: 9_500,
            GstRt: 18, IgstAmt: 1_710, CgstAmt: 0, SgstAmt: 0, TotItemVal: 11_210,
          },
        ],
        ValDtls: { AssVal: 9_500, IgstVal: 1_710, CgstVal: 0, SgstVal: 0, OthChrg: 590, Discount: 0, TotInvVal: 11_800 },
      });
      const val = (json as { ValDtls: { AssVal: number; IgstVal: number; OthChrg: number; RndOffAmt: number; TotInvVal: number } }).ValDtls;
      expect(Math.round((val.AssVal + val.IgstVal + val.OthChrg + val.RndOffAmt) * 100)).toBe(Math.round(val.TotInvVal * 100));
      expect(val.TotInvVal * 100).toBe(v.grandTotalPaise);

      expect(() => buildEwayBillJson(db, BIZ, v.id, { distanceKm: 0, transMode: 1, vehicleNo: "DL01AB1234" })).toThrow(/between 1 and 4,000/);
      expect(() => buildEwayBillJson(db, BIZ, v.id, { distanceKm: 1400, transMode: 1 })).toThrow(/vehicle number, or the transporter's ID/);
      const eway = buildEwayBillJson(db, BIZ, v.id, { distanceKm: 1400, transMode: 1, vehicleNo: "dl 01 ab 1234", transporterName: "Fast Cargo" });
      const bill = (eway.json as { billLists: Array<Record<string, unknown>> }).billLists[0]!;
      expect(bill).toMatchObject({
        userGstin: "07AAACG1234A1Z5", supplyType: "O", docType: "INV", docNo: v.voucherNumber, docDate: "10/12/2026",
        fromStateCode: 7, toStateCode: 27, toGstin: "27AAACM2222M1Z2", toPincode: 400001, totalValue: 9_500, igstValue: 1_800,
        cgstValue: 0, sgstValue: 0, totInvValue: 11_800, transMode: 1, transDistance: 1400, vehicleNo: "DL01AB1234", mainHsnCode: 7306,
        itemList: [{ itemNo: 1, hsnCode: 7306, quantity: 25, taxableAmount: 9_500, igstRate: 18, cgstRate: 0, sgstRate: 0 }],
      });
      // An unregistered buyer has no e-invoice
      const cashBuyer = makeParty(db, "Cash Buyer", "customer");
      const v2 = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: cashBuyer.id, lines: [{ itemId: item.id, hsnSac: "7306", qtyMilli: 1_000, rateTenK: 4_000_000, gstRateBps: 1800 }] }).voucher;
      expect(() => buildEInvoiceJson(db, BIZ, v2.id)).toThrow(/An e-invoice is only for a registered buyer/);
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: v.id, reason: "Test" });
      expect(() => buildEInvoiceJson(db, BIZ, v.id)).toThrow(/cancelled bill cannot be sent/);
    } finally {
      cleanup();
    }
  });

  it("TDS and TCS post to their own ledgers, settle the party's bill, and the reports equal the ledgers", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const contractor = makeParty(db, "Site Contractor", "supplier");
      const client = makeParty(db, "Corporate Client", "customer");
      const item = makeGoods(db, "TDS Item", 1800, 1_000_000);
      const sections = listTdsSections(db, BIZ);
      expect(sections.filter((s) => s.kind === "tds").map((s) => s.code)).toEqual(["194A", "194C", "194H", "194I", "194J", "194Q"]);
      const s194c = sections.find((s) => s.code === "194C")!;
      // Rates are the business's to set
      const edited = saveTdsSection(db, BIZ, { id: s194c.id, kind: "tds", code: "194C", description: s194c.description, rateBps: 200 });
      expect(edited.find((s) => s.code === "194C")!.rateBps).toBe(200);
      expect(() => saveTdsSection(db, BIZ, { kind: "tds", code: "194c", description: "Again", rateBps: 100 })).toThrow(/already in the list/);
      expect(computeTdsPaise(5_000_000, 200)).toBe(100_000);
      expect(computeTdsPaise(123_456, 1000)).toBe(12_300);

      // A contractor's bill of ₹50,000 + 18% = ₹59,000; we hold back 2% of ₹50,000 = ₹1,000
      const bill = createItemVoucher(db, {
        businessId: BIZ, voucherType: "purchase", voucherDate: "2026-12-01", partyId: contractor.id, partyBillNo: "C-1",
        lines: [{ description: "Site work", accountId: getAccountByCode(db, BIZ, "OFFICE_EXP").id, qtyMilli: 1_000, rateTenK: 500_000_000, gstRateBps: 1800 }],
      }).voucher;
      const billRef = (voucherId: string) => sqlite.prepare("SELECT id, original_amount_paise - settled_amount_paise AS pending FROM bill_references WHERE voucher_id = ?").get(voucherId) as { id: string; pending: number };
      const tds = recordTds(db, BIZ, { kind: "deducted_by_us", partyId: contractor.id, entryDate: "2026-12-05", sectionId: s194c.id, basePaise: 5_000_000, billReferenceId: billRef(bill.id).id });
      expect(tds.taxPaise).toBe(100_000);
      expect(billRef(bill.id).pending).toBe(5_900_000 - 100_000);
      const net = (code: string) => {
        const acc = getAccountByCode(db, BIZ, code);
        return (sqlite.prepare("SELECT COALESCE(SUM(credit_paise - debit_paise), 0) AS n FROM journal_lines WHERE account_id = ?").get(acc.id) as { n: number }).n;
      };
      expect(net("TDS_PAYABLE")).toBe(100_000);

      // A customer pays our ₹11,800 invoice after holding back ₹1,000 as TDS
      const inv = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-02", partyId: client.id, lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 10_000_000, gstRateBps: 1800 }] }).voucher;
      recordTds(db, BIZ, { kind: "deducted_by_customer", partyId: client.id, entryDate: "2026-12-06", sectionId: s194c.id, basePaise: 1_000_000, taxPaise: 100_000, billReferenceId: billRef(inv.id).id });
      expect(billRef(inv.id).pending).toBe(11_800_00 - 100_000);
      expect(net("TDS_RECEIVABLE")).toBe(-100_000);
      expect(() => recordTds(db, BIZ, { kind: "deducted_by_us", partyId: contractor.id, entryDate: "2026-12-05", sectionId: s194c.id, basePaise: 100, taxPaise: 500 })).toThrow(/cannot be more than the amount/);

      const report = getTdsReport(db, BIZ, "2026-12-01", "2026-12-31");
      expect(report.rows.map((r) => [r.kind, r.sectionCode, r.partyName, r.basePaise, r.taxPaise])).toEqual([
        ["deducted_by_customer", "194C", "Corporate Client", 1_000_000, 100_000],
        ["deducted_by_us", "194C", "Site Contractor", 5_000_000, 100_000],
      ]);
      expect(report.deductedByUsPaise).toBe(report.payableLedger.creditPaise);
      expect(report.deductedByCustomersPaise).toBe(report.receivableLedger.debitPaise);
      // A cancelled deduction leaves the report and the ledger together
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: tds.voucherId, reason: "Wrong section" });
      const after = getTdsReport(db, BIZ, "2026-12-01", "2026-12-31");
      expect(after.deductedByUsPaise).toBe(0);
      expect(after.payableLedger.creditPaise - after.payableLedger.debitPaise).toBe(0);
      expect(billRef(bill.id).pending).toBe(5_900_000);

      // TCS on a sale: set up once, then a charge on the bill
      expect(getTcsReport(db, BIZ, "2026-12-01", "2026-12-31").isSetUp).toBe(false);
      const { chargeId, ledgerId } = setupTcsCharge(db, BIZ);
      expect(setupTcsCharge(db, BIZ).chargeId).toBe(chargeId);
      const withTcs = createItemVoucher(db, {
        businessId: BIZ, voucherType: "sales", voucherDate: "2026-12-10", partyId: client.id,
        customisation: resolveVoucherCustomisation(db, BIZ, "sales", {
          lineCustomValues: [{}],
          charges: [{ chargeDefId: chargeId, name: "TCS", accountId: ledgerId, calcType: "percentage", rateOrAmount: 100, effect: "add", timing: "after_tax", applyGst: false, gstRateBps: 0 }],
        }),
        lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 10_000_000, gstRateBps: 1800 }],
      }).voucher;
      // 10 x ₹1,000 + 18% = ₹11,800; TCS at 1% of that = ₹118
      expect(withTcs.grandTotalPaise).toBe(1_180_000 + 11_800);
      const tcs = getTcsReport(db, BIZ, "2026-12-01", "2026-12-31");
      expect(tcs.rows).toEqual([{ partyId: client.id, partyName: "Corporate Client", partyPan: null, bills: 1, tcsPaise: 11_800 }]);
      expect(tcs.collectedPaise).toBe(tcs.ledger.creditPaise - tcs.ledger.debitPaise);
      assertAllInvariants(db, sqlite);
    } finally {
      cleanup();
    }
  });

  it("closing a year carries balances and stock forward and locks the year; the edit log cannot be changed or deleted", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const cust = makeParty(db, "Year Customer", "customer");
      const sup = makeParty(db, "Year Supplier", "supplier");
      const item = makeGoods(db, "Year Item", 1800, 0);
      const TODAY = "2026-12-22";
      createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: "2025-06-10", partyId: sup.id, partyBillNo: "Y1", lines: [{ itemId: item.id, qtyMilli: 100_000, rateTenK: 1_000_000, gstRateBps: 1800 }] });
      const oldSale = createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-01-15", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 40_000, rateTenK: 1_500_000, gstRateBps: 1800 }] }).voucher;
      createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-06-01", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 10_000, rateTenK: 1_500_000, gstRateBps: 1800 }] });

      const years = listFinancialYears(db, BIZ, TODAY);
      const y2025 = years.find((y) => y.label === "2025-26")!;
      const y2026 = years.find((y) => y.label === "2026-27")!;
      // 40 sold at ₹150 that cost ₹100: profit ₹2,000; 60 left at ₹100 = ₹6,000 of stock
      expect(y2025.summary).toMatchObject({ netProfitPaise: 200_000, closingStockPaise: 600_000, voucherCount: 2 });
      expect(y2025.summary.totalDebitPaise).toBe(y2025.summary.totalCreditPaise);
      expect(y2025.blockers).toEqual([]);
      expect(y2026.blockers).toEqual(["This year has not ended yet.", "Close the earlier year first."]);
      expect(() => closeFinancialYear(db, BIZ, y2026.startDate, TODAY)).toThrow("This year has not ended yet.");
      expect(stockLedgerAsOf(db, BIZ, "2026-03-31")).toBe(stockValueAsOf(db, BIZ, "2026-03-31"));

      const closed = closeFinancialYear(db, BIZ, y2025.startDate, TODAY);
      expect(closed.isClosed).toBe(true);
      expect(() => closeFinancialYear(db, BIZ, y2025.startDate, TODAY)).toThrow(/already closed/);
      // Nothing dated in the closed year can be added, changed or cancelled
      expect(() =>
        createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-03-31", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_500_000, gstRateBps: 1800 }] })
      ).toThrow("Entries dated 31/03/2026 cannot be added, changed or cancelled: the period 01/04/2025 to 31/03/2026 is locked.");
      expect(() => cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: oldSale.id, reason: "Too late" })).toThrow(/locked/);
      // The next year carries on from the same balances and stock
      createItemVoucher(db, { businessId: BIZ, voucherType: "sales", voucherDate: "2026-04-01", partyId: cust.id, lines: [{ itemId: item.id, qtyMilli: 5_000, rateTenK: 1_500_000, gstRateBps: 1800 }] });
      const afterClose = listFinancialYears(db, BIZ, TODAY);
      // The closed year keeps the figures recorded at closing
      expect(afterClose.find((y) => y.label === "2025-26")!.summary).toEqual(y2025.summary);
      expect(stockValueAsOf(db, BIZ, "2026-03-31")).toBe(600_000);
      expect(stockValueAsOf(db, BIZ, "2026-04-01")).toBe(550_000);
      assertAllInvariants(db, sqlite);

      // Reopen, correct, close again
      reopenFinancialYear(db, BIZ, y2025.startDate);
      expect(listFinancialYears(db, BIZ, TODAY).find((y) => y.label === "2025-26")!.isClosed).toBe(false);
      cancelVoucherWithSettlements(db, { businessId: BIZ, voucherId: oldSale.id, reason: "Entered in error" });
      expect(closeFinancialYear(db, BIZ, y2025.startDate, TODAY).summary).toMatchObject({ netProfitPaise: 0, closingStockPaise: 1_000_000, voucherCount: 1 });
      expect(() => reopenFinancialYear(db, BIZ, "2019-04-01")).toThrow(/not closed/);

      // The edit log records all of it and cannot be tampered with
      const log = listEditLogPaged(db, BIZ, { pageSize: 200 });
      expect(log.totalCount).toBeGreaterThan(10);
      expect(log.rows.some((r) => r.action === "lock" && r.subject.startsWith("Financial year"))).toBe(true);
      expect(log.rows.some((r) => r.action === "cancel" && r.subject === `Voucher ${oldSale.voucherNumber}` && r.reason === "Entered in error")).toBe(true);
      expect(listEditLogPaged(db, BIZ, { search: oldSale.voucherNumber.toLowerCase() }).totalCount).toBeGreaterThanOrEqual(2);
      const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get() as { n: number }).n;
      expect(() => sqlite.prepare("DELETE FROM audit_logs").run()).toThrow("The edit log cannot be deleted.");
      expect(() => sqlite.prepare("UPDATE audit_logs SET reason = 'x'").run()).toThrow("The edit log cannot be changed.");
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get() as { n: number }).n).toBe(before);
      // There is no setting that switches the log off
      const settingKeys = (sqlite.prepare("SELECT key FROM settings").all() as Array<{ key: string }>).map((r) => r.key);
      expect(settingKeys.filter((k) => /audit|edit.?log/i.test(k))).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it("Gate: 500 random operations with reverse charge, taxed charges, bills of supply, TDS, edits and cancels keep all 5 invariants, and every month's returns equal the registers and ledgers", () => {
    let tdsEntries = 0;
    let rcm = 0;
    let charged = 0;
    const run = runMixedOperations({
      seed: 60606,
      extraShare: 0.3,
      setup: (ctx) => {
        ctx.sqlite.prepare("UPDATE parties SET gstin = '07AAACR1111R1Z1' WHERE id = ?").run(ctx.customers[0]!.id);
        ctx.sqlite.prepare("UPDATE parties SET gstin = '07AAACS3333S1Z3' WHERE id = ?").run(ctx.suppliers[0]!.id);
      },
      extraOp: (ctx, i, date) => {
        const { db, rnd, pick } = ctx;
        const g = pick(ctx.goods);
        const r = rnd();
        if (r < 0.25) {
          const v = createItemVoucher(db, {
            businessId: BIZ, voucherType: "purchase", voucherDate: date, partyId: pick(ctx.suppliers).id, partyBillNo: `RCM-${i}`, isReverseCharge: true,
            lines: [{ itemId: g.id, qtyMilli: 1000 * (2 + Math.floor(rnd() * 5)), rateTenK: 600_000, gstRateBps: g.gstRateBps }],
          }).voucher;
          ctx.live.push({ id: v.id, type: "purchase", partyId: v.partyId! });
          rcm++;
          return true;
        }
        if (r < 0.55) {
          const charges = [
            { ...freightCharge(db), rateOrAmount: (10 + Math.floor(rnd() * 90)) * 100 },
            ...(rnd() < 0.5
              ? [{ name: "Bill discount", accountId: getAccountByCode(db, BIZ, "DISCOUNT_ALLOWED").id, calcType: "percentage" as const, rateOrAmount: 150, effect: "deduct" as const, timing: "before_tax" as const, applyGst: true, gstRateBps: g.gstRateBps }]
              : []),
          ];
          const v = createItemVoucher(db, {
            businessId: BIZ, voucherType: "sales", voucherDate: date, partyId: pick(ctx.customers).id,
            customisation: resolveVoucherCustomisation(db, BIZ, "sales", { charges, lineCustomValues: [{}] }),
            lines: [{ itemId: g.id, qtyMilli: 1000 * (1 + Math.floor(rnd() * 3)), rateTenK: 1_200_000, gstRateBps: g.gstRateBps }],
          }).voucher;
          ctx.live.push({ id: v.id, type: "sales", partyId: v.partyId! });
          charged++;
          return true;
        }
        if (r < 0.7) {
          createItemVoucher(db, {
            businessId: BIZ, voucherType: "bill_of_supply", voucherDate: date, partyId: pick(ctx.customers).id,
            lines: [{ itemId: g.id, qtyMilli: 1000, rateTenK: 1_200_000, gstRateBps: g.gstRateBps }],
          });
          return true;
        }
        const byUs = rnd() < 0.6;
        const section = listTdsSections(db, BIZ).find((s) => s.code === "194C")!;
        recordTds(db, BIZ, {
          kind: byUs ? "deducted_by_us" : "deducted_by_customer", partyId: byUs ? pick(ctx.suppliers).id : pick(ctx.customers).id,
          entryDate: date, sectionId: section.id, basePaise: (10 + Math.floor(rnd() * 90)) * 100_00,
        });
        tdsEntries++;
        return true;
      },
    });
    try {
      expect(run.stats.created).toBeGreaterThan(100);
      expect(run.stats.edited).toBeGreaterThan(8);
      expect(run.stats.cancelled).toBeGreaterThan(4);
      expect(run.stats.bankRows).toBeGreaterThan(12);
      expect(rcm).toBeGreaterThan(15);
      expect(charged).toBeGreaterThan(20);
      expect(tdsEntries).toBeGreaterThan(20);
      assertAllInvariants(run.db, run.sqlite);
      let months = 0;
      for (let m = 4; m <= 12; m++) {
        const period = `2026-${String(m).padStart(2, "0")}`;
        const c = getGstReturnChecks(run.db, BIZ, period);
        expect(c.gstr1TaxablePaise, `${period} GSTR-1 value`).toBe(c.salesRegister.taxablePaise);
        expect(c.gstr1TaxPaise, `${period} GSTR-1 tax`).toBe(c.salesRegister.taxPaise);
        expect(c.gstr3bOutputTaxPaise, `${period} tax payable`).toBe(c.outputLedgerPaise);
        expect(c.gstr3bInputTaxPaise, `${period} input credit`).toBe(c.inputLedgerPaise);
        expect(c.gstr3bInputTaxPaise, `${period} purchase register`).toBe(c.purchaseRegister.taxPaise);
        if (c.salesRegister.taxablePaise !== 0) months++;
      }
      expect(months).toBeGreaterThan(5);
      const tds = getTdsReport(run.db, BIZ, "2026-04-01", "2027-03-31");
      expect(tds.deductedByUsPaise).toBe(tds.payableLedger.creditPaise - tds.payableLedger.debitPaise);
      expect(tds.deductedByCustomersPaise).toBe(tds.receivableLedger.debitPaise - tds.receivableLedger.creditPaise);
    } finally {
      run.cleanup();
    }
  }, 240_000);
});

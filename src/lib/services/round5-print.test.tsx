import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InvoiceSheet } from "@/components/print/invoice-sheet";
import { extractPdfText } from "../ai/pdf-text.ts";
import { buildBillPdf } from "../print/bill-pdf.ts";
import { printRolesOf } from "../print/roles.ts";
import { defaultPrintTemplateConfig } from "../print/template.ts";
import { createItemVoucher, getVoucherDetail } from "./vouchers.ts";
import { getOriginalBillOf } from "./original-bill.ts";
import { createPrintTemplate, listPrintTemplates, resolvePrintTemplates } from "./print-templates.ts";
import { BIZ, makeBankBatch, makeGoods, makeParty, setupTempDb } from "./test-kit.ts";

/** The text of one named block of the printed sheet. */
function block(html: string, name: "issuer" | "receiver"): string {
  const m = new RegExp(`data-print-block="${name}"[^>]*>(.*?)</div></div>|data-print-block="${name}"[^>]*>(.*?)</div>\\s*(<div style|$)`, "s").exec(html);
  const start = html.indexOf(`data-print-block="${name}"`);
  expect(start).toBeGreaterThan(-1);
  const other = html.indexOf('data-print-block="', start + 10);
  return (m ? html.slice(start, other > start ? other : start + 900) : html.slice(start, start + 900)).replace(/<[^>]+>/g, " ");
}

describe("Round 5: a supplier's bill prints as the supplier's bill", () => {
  it("screen print and PDF show the right party in the right place for a purchase, debit note, sale and credit note", async () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const ours = (sqlite.prepare("SELECT name FROM businesses WHERE id = ?").get(BIZ) as { name: string }).name;
      const supplier = makeParty(db, "Gupta Wholesale Mart", "supplier");
      const customer = makeParty(db, "Verma Kirana Store", "customer");
      const item = makeGoods(db, "Print Roles Item");
      const line = { itemId: item.id, qtyMilli: 2_000, rateTenK: 1_000_000, gstRateBps: 1800 };
      const make = (voucherType: "purchase" | "debit_note" | "sales" | "credit_note", partyId: string, extra: Record<string, unknown> = {}) =>
        getVoucherDetail(db, BIZ, createItemVoucher(db, { businessId: BIZ, voucherType, voucherDate: "2026-12-10", partyId, lines: [line], ...extra }).voucher.id);

      const purchase = make("purchase", supplier.id, { partyBillNo: "GWM/771", partyBillDate: "2026-12-08" });
      const debit = make("debit_note", supplier.id, { partyBillNo: "GWM/771", referenceVoucherId: purchase.voucher.id });
      const sale = make("sales", customer.id);
      const credit = make("credit_note", customer.id, { referenceVoucherId: sale.voucher.id });

      const sheet = (d: typeof purchase) =>
        renderToStaticMarkup(<InvoiceSheet data={{ voucher: d.voucher, business: d.business, party: d.party, lines: d.lines, pendingPaise: null } as never} config={defaultPrintTemplateConfig()} />);
      const pdf = async (d: typeof purchase) => (await extractPdfText(buildBillPdf({ voucher: d.voucher, business: d.business, party: d.party, lines: d.lines, pendingPaise: null }))).text;

      // ---- A purchase: the supplier issued it, we received it.
      for (const [d, title] of [[purchase, "Purchase record"], [debit, "Purchase return record"]] as const) {
        const html = sheet(d);
        expect(block(html, "issuer")).toContain("Bought from");
        expect(block(html, "issuer")).toContain("Gupta Wholesale Mart");
        expect(block(html, "issuer")).not.toContain(ours);
        expect(block(html, "receiver")).toContain("Billed to");
        expect(block(html, "receiver")).toContain(ours);
        expect(html).toContain(title);
        expect(html).not.toContain("Tax Invoice");
        expect(html).toContain("Supplier&#x27;s bill no.");
        expect(html).toContain("GWM/771");
        expect(html).toContain("Our entry no.");
        expect(html).not.toContain(`For ${ours}`);
        expect(html).not.toMatch(/Authori[sz]ed Signatory/i);
        expect(html).not.toContain("Pay by UPI");

        const text = await pdf(d);
        expect(text).toContain("BOUGHT FROM");
        expect(text).toContain("BILLED TO");
        expect(text.indexOf("Gupta Wholesale Mart")).toBeLessThan(text.indexOf("BILLED TO"));
        expect(text.indexOf(ours, text.indexOf("BILLED TO"))).toBeGreaterThan(-1);
        expect(text).toContain(title.toUpperCase());
        expect(text).toContain("Supplier's bill no.: GWM/771");
        expect(text).not.toContain(`For ${ours}`);
        expect(text).not.toContain("TAX INVOICE");
      }
      expect(sheet(purchase)).toContain("08/12/2026");

      // ---- A sale: we issued it, the customer is billed.
      for (const [d, title] of [[sale, "Tax Invoice"], [credit, "Credit Note"]] as const) {
        const html = sheet(d);
        expect(block(html, "issuer")).toContain(ours);
        expect(block(html, "issuer")).not.toContain("Bought from");
        expect(block(html, "receiver")).toContain("Bill To");
        expect(block(html, "receiver")).toContain("Verma Kirana Store");
        expect(html.toLowerCase()).toContain(title.toLowerCase());
        expect(html).toContain(`For ${ours}`);
        expect(html).not.toContain("Supplier&#x27;s bill no.");

        const text = await pdf(d);
        expect(text).toContain("BILL TO");
        expect(text).not.toContain("BOUGHT FROM");
        expect(text.indexOf(ours)).toBeLessThan(text.indexOf("BILL TO"));
        expect(text.indexOf("Verma Kirana Store")).toBeGreaterThan(text.indexOf("BILL TO"));
        expect(text).toContain(`For ${ours}`);
      }
    } finally {
      cleanup();
    }
  });

  it("a title chosen in Customise is kept, and a purchase with no supplier never shows us as the seller", () => {
    const us = { name: "My Shop" };
    const v = { voucherType: "purchase", voucherNumber: "PUR/0001", voucherDate: "2026-12-10" };
    expect(printRolesOf(v, us, null, "Tax Invoice", "Inward Bill").title).toBe("Inward Bill");
    expect(printRolesOf(v, us, null, "Tax Invoice", "Purchase Invoice").title).toBe("Purchase record");
    const noSupplier = printRolesOf(v, us, null, "Tax Invoice");
    expect(noSupplier.top.name).not.toBe("My Shop");
    expect(noSupplier.second?.name).toBe("My Shop");
    expect(noSupplier.issuedByUs).toBe(false);
    expect(noSupplier.numbers[0]).toEqual({ label: "Supplier's bill no.", value: "Not recorded" });
  });

  it("a purchase made from an uploaded bill knows its original file; a typed-in purchase has none", () => {
    const { db, sqlite, cleanup } = setupTempDb();
    try {
      const supplier = makeParty(db, "Original Bill Supplier", "supplier");
      const item = makeGoods(db, "Original Bill Item");
      const post = (no: string) => createItemVoucher(db, { businessId: BIZ, voucherType: "purchase", voucherDate: "2026-12-10", partyId: supplier.id, partyBillNo: no, lines: [{ itemId: item.id, qtyMilli: 1_000, rateTenK: 1_000_000, gstRateBps: 1800 }] }).voucher;
      const uploaded = post("OB/1");
      const typed = post("OB/2");
      const batch = makeBankBatch(db);
      const attachmentId = (sqlite.prepare("SELECT attachment_id AS a FROM upload_batches WHERE id = ?").get(batch.batchId) as { a: string }).a;
      sqlite.prepare("UPDATE attachments SET original_name = 'gupta-bill.jpg', mime_type = 'image/jpeg' WHERE id = ?").run(attachmentId);
      const cols = sqlite.prepare("PRAGMA table_info(extracted_documents)").all() as Array<{ name: string; notnull: number; dflt_value: string | null }>;
      const values: Record<string, unknown> = { id: "exd_orig", business_id: BIZ, batch_id: batch.batchId, attachment_id: attachmentId, review_status: "posted", posted_voucher_id: uploaded.id };
      const now = new Date().toISOString();
      for (const c of cols) if (!(c.name in values) && c.notnull === 1 && c.dflt_value === null) values[c.name] = /_at$/.test(c.name) ? now : /paise|count|index|bps|is_/.test(c.name) ? 0 : "x";
      sqlite.prepare(`INSERT INTO extracted_documents (${Object.keys(values).join(", ")}) VALUES (${Object.keys(values).map(() => "?").join(", ")})`).run(...Object.values(values));
      expect(getOriginalBillOf(db, BIZ, uploaded.id)).toEqual({ batchId: batch.batchId, fileName: "gupta-bill.jpg", mimeType: "image/jpeg" });
      expect(getOriginalBillOf(db, BIZ, typed.id)).toBeNull();
    } finally {
      cleanup();
    }
  });

  it("a print layout belongs to one kind of document: a sales layout is never offered for a purchase", () => {
    const { db, cleanup } = setupTempDb();
    try {
      const supplier = makeParty(db, "Layout Supplier", "supplier");
      const salesLayout = createPrintTemplate(db, BIZ, { voucherType: "sales", name: "Shop invoice", isDefault: true });
      expect(listPrintTemplates(db, BIZ, "purchase").map((t) => t.id)).not.toContain(salesLayout.id);
      const forPurchase = resolvePrintTemplates(db, BIZ, "purchase", supplier.id);
      expect(forPurchase.templates.map((t) => t.id)).not.toContain(salesLayout.id);
      expect(forPurchase.selectedId).not.toBe(salesLayout.id);
      expect(resolvePrintTemplates(db, BIZ, "sales", null).selectedId).toBe(salesLayout.id);
    } finally {
      cleanup();
    }
  });
});

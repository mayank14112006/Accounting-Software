import { formatDateDDMMYYYY } from "../accounting/money.ts";
import { DEFAULT_VOUCHER_TITLES } from "../customisation/defaults.ts";

/**
 * Who is who on a printed bill.
 *
 * A sales invoice, bill of supply or credit note is a document we issue: we are at the top, the
 * customer is under "Bill To", and it carries our signature, our bank details and our UPI code.
 *
 * A purchase or a debit note is our record of a supplier's bill. The supplier issued it, so the
 * supplier is at the top under "Bought from" and we are under "Billed to". It is never signed
 * "For <our business>" and never asks anyone to pay us.
 */
export interface PrintPerson {
  name: string;
  lines: Array<{ text: string; mono?: boolean }>;
}

export interface PrintRoles {
  /** True for a record of a supplier's bill (purchase, debit note). */
  record: boolean;
  title: string;
  topHeading: string | null;
  top: PrintPerson;
  secondHeading: string;
  second: PrintPerson | null;
  /** The numbers and dates printed beside the title, in order. The first is the main one. */
  numbers: Array<{ label: string; value: string }>;
  /** Our signature block, our bank details and our UPI code print only on what we issue. */
  issuedByUs: boolean;
}

export interface RolesBusiness {
  name: string;
  address?: string | null;
  city?: string | null;
  pincode?: string | null;
  gstin?: string | null;
  phone?: string | null;
}

export interface RolesParty {
  name: string;
  billingAddress?: string | null;
  city?: string | null;
  gstin?: string | null;
  phone?: string | null;
}

export interface RolesVoucher {
  voucherType: string;
  voucherNumber: string;
  voucherDate: string;
  dueDate?: string | null;
  partyBillNo?: string | null;
  partyBillDate?: string | null;
}

const RECORD_TYPES = new Set(["purchase", "debit_note"]);
const RECORD_TITLES: Record<string, string> = { purchase: "Purchase record", debit_note: "Purchase return record" };

export function isPurchaseRecord(voucherType: string): boolean {
  return RECORD_TYPES.has(voucherType);
}

function businessPerson(b: RolesBusiness): PrintPerson {
  const cityLine = [b.city, b.pincode].filter(Boolean).join(" - ");
  return {
    name: b.name,
    lines: [
      ...(b.address ? [{ text: b.address }] : []),
      ...(cityLine ? [{ text: cityLine }] : []),
      ...(b.gstin ? [{ text: `GSTIN: ${b.gstin}`, mono: true }] : []),
      ...(b.phone ? [{ text: `Ph: ${b.phone}` }] : []),
    ],
  };
}

function partyPerson(p: RolesParty): PrintPerson {
  return {
    name: p.name,
    lines: [
      ...(p.billingAddress ? [{ text: p.billingAddress }] : []),
      ...(p.city && !(p.billingAddress ?? "").includes(p.city) ? [{ text: p.city }] : []),
      ...(p.gstin ? [{ text: `GSTIN: ${p.gstin}`, mono: true }] : []),
      ...(p.phone ? [{ text: `Ph: ${p.phone}` }] : []),
    ],
  };
}

/**
 * B11: only a business registered for GST, with its GSTIN entered, may charge GST on what it sells.
 * Anyone else sells at the plain price.
 */
export function chargesNoGstOnSales(business: { gstin?: string | null; gstRegistrationType?: string | null }): boolean {
  return business.gstRegistrationType === "composition" || business.gstRegistrationType === "unregistered" || !business.gstin?.trim();
}

/** What a sales bill is called when no title was chosen in Settings. */
export function usualSalesTitle(business: { gstin?: string | null; gstRegistrationType?: string | null }): string {
  if (!chargesNoGstOnSales(business)) return "Tax Invoice";
  return business.gstRegistrationType === "composition" ? "Bill of Supply" : "Invoice";
}

/**
 * @param usualTitle the heading this print path uses for a document we issue (for example "Tax Invoice")
 * @param chosenTitle the title saved with the voucher from Settings > Customise, if any
 */
export function printRolesOf(
  voucher: RolesVoucher,
  business: RolesBusiness,
  party: RolesParty | null,
  usualTitle: string,
  chosenTitle?: string | null
): PrintRoles {
  const renamed = chosenTitle && chosenTitle !== DEFAULT_VOUCHER_TITLES[voucher.voucherType] ? chosenTitle : null;
  if (!isPurchaseRecord(voucher.voucherType)) {
    return {
      record: false,
      title: renamed ?? usualTitle,
      topHeading: null,
      top: businessPerson(business),
      secondHeading: "Bill To",
      second: party ? partyPerson(party) : null,
      numbers: [
        { label: "", value: voucher.voucherNumber },
        { label: "Date", value: formatDateDDMMYYYY(voucher.voucherDate) },
        ...(voucher.dueDate ? [{ label: "Due", value: formatDateDDMMYYYY(voucher.dueDate) }] : []),
      ],
      issuedByUs: true,
    };
  }
  return {
    record: true,
    title: renamed ?? RECORD_TITLES[voucher.voucherType] ?? "Purchase record",
    topHeading: "Bought from",
    // A purchase with no supplier chosen (a cash purchase) still never shows us as the seller.
    top: party ? partyPerson(party) : { name: "Supplier not recorded", lines: [] },
    secondHeading: "Billed to",
    second: businessPerson(business),
    numbers: [
      { label: "Supplier's bill no.", value: voucher.partyBillNo?.trim() || "Not recorded" },
      ...(voucher.partyBillDate ? [{ label: "Supplier's bill date", value: formatDateDDMMYYYY(voucher.partyBillDate) }] : []),
      { label: "Our entry no.", value: voucher.voucherNumber },
      { label: "Entered on", value: formatDateDDMMYYYY(voucher.voucherDate) },
      ...(voucher.dueDate ? [{ label: "Pay by", value: formatDateDDMMYYYY(voucher.dueDate) }] : []),
    ],
    issuedByUs: false,
  };
}

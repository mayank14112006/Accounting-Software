import { sqliteOf, type AppDb } from "@/db/index.ts";
import { NotFoundError, ValidationError } from "../accounting/errors.ts";
import { parseVoucherMeta } from "../customisation/meta.ts";

/**
 * e-invoice and e-way bill data for one sales bill, laid out as the government portals take it
 * for upload. The app only prepares the file; registering the invoice or generating the e-way
 * bill is done by the user on the portal.
 */

const rupees = (paise: number) => Math.round(paise) / 100;
const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const digits = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "");

interface Loaded {
  v: {
    id: string; type: string; number: string; date: string; pos: string | null; rcm: number; status: string; meta: string | null;
    taxable: number; cgst: number; sgst: number; igst: number; cess: number; roundOff: number; grand: number;
  };
  biz: { name: string; legalName: string | null; gstin: string | null; address: string | null; city: string | null; pincode: string | null; stateCode: string };
  party: { name: string; gstin: string | null; address: string | null; city: string | null; pincode: string | null; stateCode: string } | null;
  lines: Array<{
    lineNo: number; description: string | null; hsn: string | null; qty: number; rate: number; gross: number; discount: number; taxable: number;
    gstRate: number; cessRate: number; cgst: number; sgst: number; igst: number; cess: number; total: number; unit: string | null; isService: number;
  }>;
}

function load(db: AppDb, businessId: string, voucherId: string): Loaded {
  const sqlite = sqliteOf(db);
  const v = sqlite
    .prepare(
      `SELECT id, voucher_type AS type, voucher_number AS number, voucher_date AS date, place_of_supply_state_code AS pos,
              is_reverse_charge AS rcm, status, metadata_json AS meta, taxable_total_paise AS taxable, cgst_total_paise AS cgst,
              sgst_total_paise AS sgst, igst_total_paise AS igst, cess_total_paise AS cess, round_off_paise AS roundOff,
              grand_total_paise AS grand, party_id AS partyId
       FROM vouchers WHERE id = ? AND business_id = ?`
    )
    .get(voucherId, businessId) as (Loaded["v"] & { partyId: string | null }) | undefined;
  if (!v) throw new NotFoundError("That bill no longer exists.");
  if (v.status !== "posted") throw new ValidationError("A cancelled bill cannot be sent to the portal.");
  if (v.type !== "sales" && v.type !== "credit_note" && v.type !== "debit_note") {
    throw new ValidationError("This file is made for sales invoices and credit or debit notes only.");
  }
  const biz = sqlite
    .prepare("SELECT name, legal_name AS legalName, gstin, address, city, pincode, state_code AS stateCode FROM businesses WHERE id = ?")
    .get(businessId) as Loaded["biz"];
  const party = v.partyId
    ? ((sqlite
        .prepare("SELECT name, gstin, billing_address AS address, city, pincode, state_code AS stateCode FROM parties WHERE id = ?")
        .get(v.partyId) as Loaded["party"]) ?? null)
    : null;
  const lines = sqlite
    .prepare(
      `SELECT vl.line_no AS lineNo, vl.description, vl.hsn_sac AS hsn, vl.qty_milli AS qty, vl.rate_ten_k AS rate,
              vl.gross_amount_paise AS gross, vl.discount_paise AS discount, vl.taxable_value_paise AS taxable,
              vl.gst_rate_bps AS gstRate, vl.cess_rate_bps AS cessRate, vl.cgst_paise AS cgst, vl.sgst_paise AS sgst,
              vl.igst_paise AS igst, vl.cess_paise AS cess, vl.line_total_paise AS total, u.code AS unit,
              CASE WHEN i.item_type = 'service' THEN 1 ELSE 0 END AS isService
       FROM voucher_lines vl LEFT JOIN items i ON i.id = vl.item_id LEFT JOIN units u ON u.id = i.base_unit_id
       WHERE vl.voucher_id = ? ORDER BY vl.line_no`
    )
    .all(voucherId) as Loaded["lines"];
  return { v, biz, party, lines };
}

function requireText(value: string | null | undefined, what: string): string {
  const t = (value ?? "").trim();
  if (!t) throw new ValidationError(`${what} is needed for this file. Fill it in and try again.`);
  return t;
}

/** e-invoice data (one invoice) for upload to the invoice registration portal. */
export function buildEInvoiceJson(db: AppDb, businessId: string, voucherId: string): { fileName: string; json: Record<string, unknown> } {
  const { v, biz, party, lines } = load(db, businessId, voucherId);
  const sellerGstin = requireText(biz.gstin, "Your GSTIN (Settings > Business Profile)");
  if (!party) throw new ValidationError("This bill has no party.");
  const buyerGstin = requireText(party.gstin, `The GSTIN of ${party.name}. An e-invoice is only for a registered buyer;`);
  const sellerPin = Number(digits(requireText(biz.pincode, "Your PIN code (Settings > Business Profile)")));
  const buyerPin = Number(digits(requireText(party.pincode, `The PIN code of ${party.name}`)));
  const pos = v.pos || party.stateCode;
  const meta = parseVoucherMeta(v.meta);
  // Charges below the items are shown to the portal as other charges or a discount on the invoice.
  const otherCharges = meta.charges.filter((c) => c.effect === "add").reduce((s, c) => s + c.totalPaise, 0);
  const invoiceDiscount = meta.charges.filter((c) => c.effect === "deduct").reduce((s, c) => s + c.totalPaise, 0);
  const itemsTaxable = lines.reduce((s, l) => s + l.taxable, 0);
  const itemsTax = (k: "cgst" | "sgst" | "igst" | "cess") => lines.reduce((s, l) => s + l[k], 0);

  const json = {
    Version: "1.1",
    TranDtls: { TaxSch: "GST", SupTyp: "B2B", RegRev: v.rcm === 1 ? "Y" : "N", IgstOnIntra: "N" },
    DocDtls: { Typ: v.type === "credit_note" ? "CRN" : v.type === "debit_note" ? "DBN" : "INV", No: v.number, Dt: ddmmyyyy(v.date) },
    SellerDtls: {
      Gstin: sellerGstin,
      LglNm: biz.legalName?.trim() || biz.name,
      TrdNm: biz.name,
      Addr1: requireText(biz.address, "Your address (Settings > Business Profile)").slice(0, 100),
      Loc: requireText(biz.city, "Your city (Settings > Business Profile)").slice(0, 50),
      Pin: sellerPin,
      Stcd: biz.stateCode,
    },
    BuyerDtls: {
      Gstin: buyerGstin,
      LglNm: party.name,
      TrdNm: party.name,
      Pos: pos,
      Addr1: requireText(party.address, `The address of ${party.name}`).slice(0, 100),
      Loc: requireText(party.city, `The city of ${party.name}`).slice(0, 50),
      Pin: buyerPin,
      Stcd: party.stateCode,
    },
    ItemList: lines.map((l, i) => ({
      SlNo: String(i + 1),
      PrdDesc: (l.description ?? "Item").slice(0, 300),
      IsServc: l.isService === 1 ? "Y" : "N",
      HsnCd: requireText(l.hsn, `The HSN/SAC of line ${l.lineNo}`),
      Qty: l.qty / 1000,
      Unit: (l.unit ?? "OTH").toUpperCase().slice(0, 8),
      UnitPrice: l.rate / 10000,
      TotAmt: rupees(l.gross),
      Discount: rupees(l.discount),
      AssAmt: rupees(l.taxable),
      GstRt: l.gstRate / 100,
      IgstAmt: rupees(l.igst),
      CgstAmt: rupees(l.cgst),
      SgstAmt: rupees(l.sgst),
      CesRt: l.cessRate / 100,
      CesAmt: rupees(l.cess),
      TotItemVal: rupees(l.total),
    })),
    ValDtls: {
      AssVal: rupees(itemsTaxable),
      CgstVal: rupees(itemsTax("cgst")),
      SgstVal: rupees(itemsTax("sgst")),
      IgstVal: rupees(itemsTax("igst")),
      CesVal: rupees(itemsTax("cess")),
      Discount: rupees(invoiceDiscount),
      OthChrg: rupees(otherCharges),
      RndOffAmt: rupees(v.roundOff),
      TotInvVal: rupees(v.grand),
    },
  };
  return { fileName: `einvoice_${v.number.replace(/[^A-Za-z0-9_-]/g, "_")}.json`, json };
}

export interface EwayTransport {
  /** Approximate road distance in kilometres. */
  distanceKm: number;
  /** 1 road, 2 rail, 3 air, 4 ship. */
  transMode: 1 | 2 | 3 | 4;
  vehicleNo?: string | null;
  transporterName?: string | null;
  /** The transporter's GSTIN or transporter ID. */
  transporterId?: string | null;
  transDocNo?: string | null;
  transDocDate?: string | null;
}

/** e-way bill data (one bill) for bulk upload to the e-way bill portal. */
export function buildEwayBillJson(
  db: AppDb,
  businessId: string,
  voucherId: string,
  transport: EwayTransport
): { fileName: string; json: Record<string, unknown> } {
  const { v, biz, party, lines } = load(db, businessId, voucherId);
  if (v.type !== "sales") throw new ValidationError("An e-way bill file is made from a sales invoice.");
  if (!party) throw new ValidationError("This bill has no party.");
  const sellerGstin = requireText(biz.gstin, "Your GSTIN (Settings > Business Profile)");
  if (!Number.isFinite(transport.distanceKm) || transport.distanceKm < 1 || transport.distanceKm > 4000) {
    throw new ValidationError("Enter the distance in kilometres, between 1 and 4,000.");
  }
  const vehicle = (transport.vehicleNo ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const transporterId = (transport.transporterId ?? "").trim().toUpperCase();
  if (!vehicle && !transporterId) {
    throw new ValidationError("Enter the vehicle number, or the transporter's ID if the transporter will fill in the vehicle.");
  }
  const goods = lines.filter((l) => l.isService !== 1);
  if (goods.length === 0) throw new ValidationError("This bill has no goods on it, so it needs no e-way bill.");
  const mainHsn = [...goods].sort((a, b) => b.taxable - a.taxable)[0]!;
  const toState = Number(v.pos || party.stateCode);
  const fromState = Number(biz.stateCode);
  const meta = parseVoucherMeta(v.meta);
  const other = meta.charges.reduce((s, c) => s + (c.effect === "deduct" ? -c.totalPaise : c.totalPaise), 0) + v.roundOff;

  const bill = {
    userGstin: sellerGstin,
    supplyType: "O",
    subSupplyType: 1,
    docType: "INV",
    docNo: v.number,
    docDate: ddmmyyyy(v.date),
    transType: 1,
    fromGstin: sellerGstin,
    fromTrdName: biz.name,
    fromAddr1: requireText(biz.address, "Your address (Settings > Business Profile)").slice(0, 120),
    fromPlace: requireText(biz.city, "Your city (Settings > Business Profile)"),
    fromPincode: Number(digits(requireText(biz.pincode, "Your PIN code (Settings > Business Profile)"))),
    fromStateCode: fromState,
    actualFromStateCode: fromState,
    toGstin: party.gstin?.trim() || "URP",
    toTrdName: party.name,
    toAddr1: requireText(party.address, `The address of ${party.name}`).slice(0, 120),
    toPlace: requireText(party.city, `The city of ${party.name}`),
    toPincode: Number(digits(requireText(party.pincode, `The PIN code of ${party.name}`))),
    toStateCode: toState,
    actualToStateCode: toState,
    totalValue: rupees(goods.reduce((s, l) => s + l.taxable, 0)),
    cgstValue: rupees(v.cgst),
    sgstValue: rupees(v.sgst),
    igstValue: rupees(v.igst),
    cessValue: rupees(v.cess),
    TotNonAdvolVal: 0,
    OthValue: rupees(other),
    totInvValue: rupees(v.grand),
    transMode: transport.transMode,
    transDistance: Math.round(transport.distanceKm),
    transporterName: (transport.transporterName ?? "").trim(),
    transporterId,
    transDocNo: (transport.transDocNo ?? "").trim(),
    transDocDate: transport.transDocDate ? ddmmyyyy(transport.transDocDate) : "",
    vehicleNo: vehicle,
    vehicleType: "R",
    mainHsnCode: Number(digits(requireText(mainHsn.hsn, `The HSN of line ${mainHsn.lineNo}`))),
    itemList: goods.map((l, i) => ({
      itemNo: i + 1,
      productName: (l.description ?? "Item").slice(0, 100),
      productDesc: (l.description ?? "Item").slice(0, 100),
      hsnCode: Number(digits(requireText(l.hsn, `The HSN of line ${l.lineNo}`))),
      quantity: l.qty / 1000,
      qtyUnit: (l.unit ?? "OTH").toUpperCase().slice(0, 3),
      taxableAmount: rupees(l.taxable),
      sgstRate: l.igst > 0 ? 0 : l.gstRate / 200,
      cgstRate: l.igst > 0 ? 0 : l.gstRate / 200,
      igstRate: l.igst > 0 ? l.gstRate / 100 : 0,
      cessRate: l.cessRate / 100,
      cessNonAdvol: 0,
    })),
  };
  return { fileName: `ewaybill_${v.number.replace(/[^A-Za-z0-9_-]/g, "_")}.json`, json: { version: "1.0.0621", billLists: [bill] } };
}

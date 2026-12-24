import { sqliteOf, type AppDb } from "@/db/index.ts";
import { ValidationError } from "../accounting/errors.ts";
import { parseVoucherMeta } from "../customisation/meta.ts";

/**
 * Figures for the GST returns, taken from posted bills. Every bill is broken into "rate buckets"
 * (its lines plus any charge that is part of the taxable value), so the returns add up to the
 * bill headers, the sales and purchase registers and the GST ledgers exactly.
 */

export interface RateBucket {
  /** GST rate in hundredths of a percent; lines that are exempt, nil-rated or outside GST have kind other than "taxable". */
  rateBps: number;
  kind: "taxable" | "exempt" | "nil_rated" | "non_gst";
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
}

export interface GstDoc {
  voucherId: string;
  voucherType: "sales" | "bill_of_supply" | "credit_note" | "purchase" | "debit_note";
  voucherNumber: string;
  voucherDate: string;
  partyName: string;
  partyGstin: string;
  /** Two-digit state code of the place of supply. */
  pos: string;
  isInterstate: boolean;
  isReverseCharge: boolean;
  grandTotalPaise: number;
  buckets: RateBucket[];
}

export interface TaxTotals {
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
}

export const zeroTotals = (): TaxTotals => ({ taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0 });

export function addTotals(a: TaxTotals, b: TaxTotals, sign = 1): TaxTotals {
  a.taxablePaise += sign * b.taxablePaise;
  a.cgstPaise += sign * b.cgstPaise;
  a.sgstPaise += sign * b.sgstPaise;
  a.igstPaise += sign * b.igstPaise;
  a.cessPaise += sign * b.cessPaise;
  return a;
}

export const totalTax = (t: TaxTotals) => t.cgstPaise + t.sgstPaise + t.igstPaise + t.cessPaise;

/** "2026-12" to the first and last day of that month. */
export function monthRange(period: string): { fromDate: string; toDate: string; fp: string } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new ValidationError("Choose the month of the return.");
  const [y, m] = period.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { fromDate: `${period}-01`, toDate: `${period}-${String(last).padStart(2, "0")}`, fp: `${String(m).padStart(2, "0")}${y}` };
}

/** All posted item bills in a date range, each broken into its rate buckets. */
/** The last period read, kept until anything in the books changes. One screen asks for the same month three times. */
const gstDocsKept = new WeakMap<object, { key: string; docs: GstDoc[] }>();

export function getGstDocs(db: AppDb, businessId: string, fromDate: string, toDate: string): GstDoc[] {
  const conn = sqliteOf(db);
  const key = `${businessId}|${fromDate}|${toDate}|${(conn.prepare("SELECT total_changes() AS n").get() as { n: number }).n}`;
  const kept = gstDocsKept.get(conn);
  if (kept && kept.key === key) return kept.docs;
  const docs = readGstDocs(db, businessId, fromDate, toDate);
  gstDocsKept.set(conn, { key, docs });
  return docs;
}

function readGstDocs(db: AppDb, businessId: string, fromDate: string, toDate: string): GstDoc[] {
  const sqlite = sqliteOf(db);
  const biz = sqlite.prepare("SELECT state_code AS stateCode FROM businesses WHERE id = ?").get(businessId) as { stateCode: string } | undefined;
  const homeState = biz?.stateCode ?? "";
  const headers = sqlite
    .prepare(
      `SELECT v.id, v.voucher_type AS type, v.voucher_number AS number, v.voucher_date AS date, v.place_of_supply_state_code AS pos,
              v.is_reverse_charge AS rcm, v.grand_total_paise AS grand, v.metadata_json AS meta,
              v.cgst_total_paise AS cgst, v.sgst_total_paise AS sgst, v.igst_total_paise AS igst,
              p.name AS partyName, UPPER(TRIM(COALESCE(p.gstin, ''))) AS gstin, p.state_code AS partyState
       FROM vouchers v LEFT JOIN parties p ON p.id = v.party_id
       WHERE v.business_id = ? AND v.status = 'posted'
         AND v.voucher_type IN ('sales', 'bill_of_supply', 'credit_note', 'purchase', 'debit_note')
         AND v.voucher_date >= ? AND v.voucher_date <= ?
       ORDER BY v.voucher_date, v.voucher_number`
    )
    .all(businessId, fromDate, toDate) as Array<{
    id: string; type: GstDoc["voucherType"]; number: string; date: string; pos: string | null; rcm: number; grand: number; meta: string | null;
    cgst: number; sgst: number; igst: number; partyName: string | null; gstin: string; partyState: string | null;
  }>;
  if (headers.length === 0) return [];

  const lineRows = sqlite
    .prepare(
      `SELECT vl.voucher_id AS voucherId, vl.taxability AS kind, vl.gst_rate_bps AS rate,
              SUM(vl.taxable_value_paise) AS taxable, SUM(vl.cgst_paise) AS cgst, SUM(vl.sgst_paise) AS sgst,
              SUM(vl.igst_paise) AS igst, SUM(vl.cess_paise) AS cess
       FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id
       WHERE v.business_id = ? AND v.status = 'posted'
         AND v.voucher_type IN ('sales', 'bill_of_supply', 'credit_note', 'purchase', 'debit_note')
         AND v.voucher_date >= ? AND v.voucher_date <= ?
       GROUP BY vl.voucher_id, vl.taxability, vl.gst_rate_bps`
    )
    .all(businessId, fromDate, toDate) as Array<{
    voucherId: string; kind: RateBucket["kind"]; rate: number; taxable: number; cgst: number; sgst: number; igst: number; cess: number;
  }>;
  const byVoucher = new Map<string, RateBucket[]>();
  for (const r of lineRows) {
    const list = byVoucher.get(r.voucherId) ?? [];
    const kind = (r.kind ?? "taxable") as RateBucket["kind"];
    list.push({
      rateBps: kind === "taxable" ? Number(r.rate) : 0,
      kind,
      taxablePaise: Number(r.taxable),
      cgstPaise: Number(r.cgst),
      sgstPaise: Number(r.sgst),
      igstPaise: Number(r.igst),
      cessPaise: Number(r.cess),
    });
    byVoucher.set(r.voucherId, list);
  }

  return headers.map((h) => {
    const pos = h.pos || h.partyState || homeState;
    const isBillOfSupply = h.type === "bill_of_supply";
    const buckets = (byVoucher.get(h.id) ?? []).map((b) =>
      // On a bill of supply nothing is charged to tax, whatever the item's own rate.
      isBillOfSupply && b.kind === "taxable" ? { ...b, kind: "exempt" as const, rateBps: 0 } : b
    );
    // Charges applied before tax are part of the taxable value and may carry GST of their own.
    for (const c of parseVoucherMeta(h.meta).charges) {
      if (c.timing !== "before_tax") continue;
      const sign = c.effect === "deduct" ? -1 : 1;
      const rateBps = c.applyGst && !isBillOfSupply ? c.gstRateBps : 0;
      const kind: RateBucket["kind"] = isBillOfSupply ? "exempt" : "taxable";
      const existing = buckets.find((b) => b.kind === kind && b.rateBps === rateBps);
      const target = existing ?? { rateBps, kind, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0 };
      target.taxablePaise += sign * c.amountPaise;
      target.cgstPaise += sign * c.cgstPaise;
      target.sgstPaise += sign * c.sgstPaise;
      target.igstPaise += sign * c.igstPaise;
      if (!existing) buckets.push(target);
    }
    return {
      voucherId: h.id,
      voucherType: h.type,
      voucherNumber: h.number,
      voucherDate: h.date,
      partyName: h.partyName ?? "",
      partyGstin: h.gstin,
      pos,
      isInterstate: Boolean(pos && homeState && pos !== homeState),
      isReverseCharge: h.rcm === 1,
      grandTotalPaise: Number(h.grand),
      buckets: buckets.sort((a, b) => a.rateBps - b.rateBps || a.kind.localeCompare(b.kind)),
    };
  });
}

export function docTotals(d: GstDoc, only?: (b: RateBucket) => boolean): TaxTotals {
  const t = zeroTotals();
  for (const b of d.buckets) if (!only || only(b)) addTotals(t, b);
  return t;
}

const rupees = (paise: number) => Math.round(paise) / 100;
const pct = (bps: number) => bps / 100;
const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(0, 4)}`;
/** An invoice to an unregistered buyer in another state above this value is reported bill by bill. */
export const B2CL_LIMIT_PAISE = 1_00_000_00;

const taxed = (b: RateBucket) => b.kind === "taxable";

function itemsOf(d: GstDoc) {
  return d.buckets.filter(taxed).map((b, i) => ({
    num: i + 1,
    itm_det: { rt: pct(b.rateBps), txval: rupees(b.taxablePaise), iamt: rupees(b.igstPaise), camt: rupees(b.cgstPaise), samt: rupees(b.sgstPaise), csamt: rupees(b.cessPaise) },
  }));
}

export interface Gstr1Result {
  period: string;
  /** The file to upload, in the layout of the GST offline tool. */
  json: Record<string, unknown>;
  summary: {
    b2b: TaxTotals & { count: number };
    b2cl: TaxTotals & { count: number };
    b2cs: TaxTotals;
    creditNotesRegistered: TaxTotals & { count: number };
    creditNotesUnregistered: TaxTotals & { count: number };
    nilExemptNonGst: { nilPaise: number; exemptPaise: number; nonGstPaise: number };
    /** Everything above netted: taxable supplies and tax for the month. */
    netTaxable: TaxTotals;
    hsnTaxablePaise: number;
  };
}

/** GSTR-1 (outward supplies) for one month. */
export function buildGstr1(db: AppDb, businessId: string, period: string): Gstr1Result {
  const { fromDate, toDate, fp } = monthRange(period);
  const sqlite = sqliteOf(db);
  const biz = sqlite.prepare("SELECT gstin, state_code AS stateCode FROM businesses WHERE id = ?").get(businessId) as
    | { gstin: string | null; stateCode: string }
    | undefined;
  const docs = getGstDocs(db, businessId, fromDate, toDate).filter(
    (d) => d.voucherType === "sales" || d.voucherType === "bill_of_supply" || d.voucherType === "credit_note"
  );

  const withCount = () => ({ ...zeroTotals(), count: 0 });
  const summary: Gstr1Result["summary"] = {
    b2b: withCount(),
    b2cl: withCount(),
    b2cs: zeroTotals(),
    creditNotesRegistered: withCount(),
    creditNotesUnregistered: withCount(),
    nilExemptNonGst: { nilPaise: 0, exemptPaise: 0, nonGstPaise: 0 },
    netTaxable: zeroTotals(),
    hsnTaxablePaise: 0,
  };

  const b2b = new Map<string, Array<Record<string, unknown>>>();
  const b2cl = new Map<string, Array<Record<string, unknown>>>();
  const b2cs = new Map<string, TaxTotals & { pos: string; rateBps: number; inter: boolean }>();
  const cdnr = new Map<string, Array<Record<string, unknown>>>();
  const cdnur: Array<Record<string, unknown>> = [];
  const nil = new Map<string, { nil: number; expt: number; ngsup: number }>();

  const originalOf = sqlite.prepare("SELECT o.grand_total_paise AS g FROM vouchers n JOIN vouchers o ON o.id = n.reference_voucher_id WHERE n.id = ?");
  for (const d of docs) {
    const isNote = d.voucherType === "credit_note";
    const sign = isNote ? -1 : 1;
    const registered = Boolean(d.partyGstin);
    const t = docTotals(d, taxed);
    addTotals(summary.netTaxable, t, sign);

    // Exempt, nil-rated and non-GST value goes to its own table, split by who bought and where.
    for (const b of d.buckets.filter((x) => !taxed(x))) {
      const key = `${d.isInterstate ? "INTR" : "INTRA"}${registered ? "B2B" : "B2C"}`;
      const row = nil.get(key) ?? { nil: 0, expt: 0, ngsup: 0 };
      if (b.kind === "nil_rated") {
        row.nil += sign * b.taxablePaise;
        summary.nilExemptNonGst.nilPaise += sign * b.taxablePaise;
      } else if (b.kind === "non_gst") {
        row.ngsup += sign * b.taxablePaise;
        summary.nilExemptNonGst.nonGstPaise += sign * b.taxablePaise;
      } else {
        row.expt += sign * b.taxablePaise;
        summary.nilExemptNonGst.exemptPaise += sign * b.taxablePaise;
      }
      nil.set(key, row);
    }
    if (d.buckets.filter(taxed).length === 0) continue;

    // A credit note is reported where its invoice was: a small return against a large inter-state invoice is still a "large" note.
    const judgedOnPaise = isNote ? Number((originalOf.get(d.voucherId) as { g: number } | undefined)?.g ?? d.grandTotalPaise) : d.grandTotalPaise;
    const large = !registered && d.isInterstate && judgedOnPaise > B2CL_LIMIT_PAISE;
    if (!isNote && registered) {
      addTotals(summary.b2b, t);
      summary.b2b.count++;
      b2b.set(d.partyGstin, [
        ...(b2b.get(d.partyGstin) ?? []),
        { inum: d.voucherNumber, idt: ddmmyyyy(d.voucherDate), val: rupees(d.grandTotalPaise), pos: d.pos, rchrg: d.isReverseCharge ? "Y" : "N", inv_typ: "R", itms: itemsOf(d) },
      ]);
    } else if (!isNote && large) {
      addTotals(summary.b2cl, t);
      summary.b2cl.count++;
      b2cl.set(d.pos, [...(b2cl.get(d.pos) ?? []), { inum: d.voucherNumber, idt: ddmmyyyy(d.voucherDate), val: rupees(d.grandTotalPaise), itms: itemsOf(d) }]);
    } else if (isNote && registered) {
      addTotals(summary.creditNotesRegistered, t);
      summary.creditNotesRegistered.count++;
      cdnr.set(d.partyGstin, [
        ...(cdnr.get(d.partyGstin) ?? []),
        { ntty: "C", nt_num: d.voucherNumber, nt_dt: ddmmyyyy(d.voucherDate), val: rupees(d.grandTotalPaise), pos: d.pos, rchrg: "N", inv_typ: "R", itms: itemsOf(d) },
      ]);
    } else if (isNote && large) {
      addTotals(summary.creditNotesUnregistered, t);
      summary.creditNotesUnregistered.count++;
      cdnur.push({ ntty: "C", nt_num: d.voucherNumber, nt_dt: ddmmyyyy(d.voucherDate), val: rupees(d.grandTotalPaise), typ: "B2CL", pos: d.pos, itms: itemsOf(d) });
    } else {
      // Small sales to unregistered buyers are reported as totals by state and rate; their credit notes are netted off.
      for (const b of d.buckets.filter(taxed)) {
        const key = `${d.pos}|${b.rateBps}`;
        const row = b2cs.get(key) ?? { ...zeroTotals(), pos: d.pos, rateBps: b.rateBps, inter: d.isInterstate };
        addTotals(row, b, sign);
        b2cs.set(key, row);
      }
      addTotals(summary.b2cs, t, sign);
    }
  }

  // HSN summary: quantity, value and tax by HSN and rate, net of credit notes.
  const hsnRows = sqlite
    .prepare(
      `SELECT COALESCE(TRIM(vl.hsn_sac), '') AS hsn, vl.gst_rate_bps AS rate, COALESCE(u.code, 'OTH') AS uqc,
              SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.qty_milli ELSE vl.qty_milli END) AS qty,
              SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.taxable_value_paise ELSE vl.taxable_value_paise END) AS taxable,
              SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.igst_paise ELSE vl.igst_paise END) AS igst,
              SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.cgst_paise ELSE vl.cgst_paise END) AS cgst,
              SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.sgst_paise ELSE vl.sgst_paise END) AS sgst,
              SUM(CASE WHEN v.voucher_type = 'credit_note' THEN -vl.cess_paise ELSE vl.cess_paise END) AS cess
       FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id
       LEFT JOIN items i ON i.id = vl.item_id LEFT JOIN units u ON u.id = i.base_unit_id
       WHERE v.business_id = ? AND v.status = 'posted' AND v.voucher_type IN ('sales', 'credit_note')
         AND vl.taxability = 'taxable' AND v.voucher_date >= ? AND v.voucher_date <= ?
       GROUP BY hsn, vl.gst_rate_bps, uqc ORDER BY hsn, vl.gst_rate_bps`
    )
    .all(businessId, fromDate, toDate) as Array<{ hsn: string; rate: number; uqc: string; qty: number; taxable: number; igst: number; cgst: number; sgst: number; cess: number }>;
  summary.hsnTaxablePaise = hsnRows.reduce((s, r) => s + Number(r.taxable), 0);

  const docName: Record<string, [number, string]> = {
    sales: [1, "Invoices for outward supply"],
    bill_of_supply: [1, "Invoices for outward supply"],
    credit_note: [5, "Credit Note"],
  };
  // Documents issued: one entry per kind of document, one line per numbering series, each from its
  // lowest to its highest number (compared as numbers, so INV/10000 comes after INV/9999).
  const issuedRows = sqlite
    .prepare(
      `SELECT v.voucher_type AS type, v.voucher_number AS number, v.status AS status, s.prefix AS prefix, s.suffix AS suffix
       FROM vouchers v LEFT JOIN voucher_series s ON s.id = v.series_id
       WHERE v.business_id = ? AND v.voucher_type IN ('sales', 'bill_of_supply', 'credit_note') AND v.voucher_date >= ? AND v.voucher_date <= ?`
    )
    .all(businessId, fromDate, toDate) as Array<{ type: string; number: string; status: string; prefix: string | null; suffix: string | null }>;
  const seriesByDoc = new Map<number, Map<string, { first: string; firstN: number; last: string; lastN: number; total: number; cancelled: number }>>();
  for (const r of issuedRows) {
    const docNum = docName[r.type]?.[0] ?? 1;
    // The running number sits between the series' prefix and suffix (T/0001/25-26). A number typed
    // by hand, or one whose series is gone, is read by its last run of digits.
    let prefix: string;
    let n: number;
    const p = r.prefix ?? "";
    const sfx = r.suffix ?? "";
    const inner = r.prefix !== null && r.number.startsWith(p) && r.number.endsWith(sfx) ? r.number.slice(p.length, r.number.length - sfx.length) : null;
    if (inner !== null && /^\d+$/.test(inner)) {
      prefix = `${p}\u0001${sfx}`;
      n = Number(inner);
    } else {
      const digits = /(\d+)$/.exec(r.number);
      prefix = digits ? r.number.slice(0, r.number.length - digits[1]!.length) : r.number;
      n = digits ? Number(digits[1]) : 0;
    }
    const series = seriesByDoc.get(docNum) ?? new Map();
    const s = series.get(prefix) ?? { first: r.number, firstN: n, last: r.number, lastN: n, total: 0, cancelled: 0 };
    if (n < s.firstN) {
      s.first = r.number;
      s.firstN = n;
    }
    if (n > s.lastN) {
      s.last = r.number;
      s.lastN = n;
    }
    s.total += 1;
    if (r.status === "cancelled") s.cancelled += 1;
    series.set(prefix, s);
    seriesByDoc.set(docNum, series);
  }
  const issued = [...seriesByDoc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([docNum, series]) => ({
      docNum,
      docType: docNum === 5 ? "Credit Note" : "Invoices for outward supply",
      series: [...series.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, s]) => s),
    }));

  const json: Record<string, unknown> = {
    gstin: biz?.gstin ?? "",
    fp,
    b2b: [...b2b.entries()].map(([ctin, inv]) => ({ ctin, inv })),
    b2cl: [...b2cl.entries()].map(([pos, inv]) => ({ pos, inv })),
    b2cs: [...b2cs.values()].map((r) => ({
      sply_ty: r.inter ? "INTER" : "INTRA", pos: r.pos, typ: "OE", rt: pct(r.rateBps), txval: rupees(r.taxablePaise),
      iamt: rupees(r.igstPaise), camt: rupees(r.cgstPaise), samt: rupees(r.sgstPaise), csamt: rupees(r.cessPaise),
    })),
    cdnr: [...cdnr.entries()].map(([ctin, nt]) => ({ ctin, nt })),
    cdnur,
    nil: {
      inv: [...nil.entries()].map(([sply_ty, r]) => ({ sply_ty, nil_amt: rupees(r.nil), expt_amt: rupees(r.expt), ngsup_amt: rupees(r.ngsup) })),
    },
    hsn: {
      data: hsnRows.map((r, i) => ({
        num: i + 1, hsn_sc: r.hsn, uqc: r.uqc.toUpperCase().slice(0, 3) || "OTH", qty: Number(r.qty) / 1000, rt: pct(Number(r.rate)), txval: rupees(Number(r.taxable)),
        iamt: rupees(Number(r.igst)), camt: rupees(Number(r.cgst)), samt: rupees(Number(r.sgst)), csamt: rupees(Number(r.cess)),
      })),
    },
    doc_issue: {
      doc_det: issued.map((d) => ({
        doc_num: d.docNum,
        doc_typ: d.docType,
        docs: d.series.map((s, i) => ({ num: i + 1, from: s.first, to: s.last, totnum: s.total, cancel: s.cancelled, net_issue: s.total - s.cancelled })),
      })),
    },
  };
  return { period, json, summary };
}

export interface Gstr3bResult {
  period: string;
  json: Record<string, unknown>;
  summary: {
    /** 3.1(a) Outward taxable supplies, net of credit notes. */
    outwardTaxable: TaxTotals;
    /** 3.1(c) Nil-rated and exempt, and 3.1(e) non-GST outward supplies. */
    outwardNilExemptPaise: number;
    outwardNonGstPaise: number;
    /** 3.1(d) Inward supplies on which tax is paid by this business (reverse charge). */
    inwardReverseCharge: TaxTotals;
    /** 4(A) Input tax credit on purchases, net of purchase returns. */
    inputTaxCredit: TaxTotals;
    /** Tax payable before credit: outward tax plus reverse-charge tax. */
    outputTax: TaxTotals;
    /** 3.2 Supplies to unregistered buyers in other states, by state. */
    interStateUnregistered: Array<{ pos: string; taxablePaise: number; igstPaise: number }>;
  };
}

/** GSTR-3B (monthly summary return) for one month. */
export function buildGstr3b(db: AppDb, businessId: string, period: string): Gstr3bResult {
  const { fromDate, toDate, fp } = monthRange(period);
  const biz = sqliteOf(db).prepare("SELECT gstin FROM businesses WHERE id = ?").get(businessId) as { gstin: string | null } | undefined;
  const docs = getGstDocs(db, businessId, fromDate, toDate);
  const s: Gstr3bResult["summary"] = {
    outwardTaxable: zeroTotals(),
    outwardNilExemptPaise: 0,
    outwardNonGstPaise: 0,
    inwardReverseCharge: zeroTotals(),
    inputTaxCredit: zeroTotals(),
    outputTax: zeroTotals(),
    interStateUnregistered: [],
  };
  const unreg = new Map<string, { taxablePaise: number; igstPaise: number }>();

  for (const d of docs) {
    if (d.voucherType === "purchase" || d.voucherType === "debit_note") {
      const sign = d.voucherType === "debit_note" ? -1 : 1;
      const t = docTotals(d, taxed);
      addTotals(s.inputTaxCredit, t, sign);
      if (d.isReverseCharge) addTotals(s.inwardReverseCharge, t, sign);
      continue;
    }
    const sign = d.voucherType === "credit_note" ? -1 : 1;
    const t = docTotals(d, taxed);
    addTotals(s.outwardTaxable, t, sign);
    for (const b of d.buckets.filter((x) => !taxed(x))) {
      if (b.kind === "non_gst") s.outwardNonGstPaise += sign * b.taxablePaise;
      else s.outwardNilExemptPaise += sign * b.taxablePaise;
    }
    if (!d.partyGstin && d.isInterstate) {
      const row = unreg.get(d.pos) ?? { taxablePaise: 0, igstPaise: 0 };
      row.taxablePaise += sign * t.taxablePaise;
      row.igstPaise += sign * t.igstPaise;
      unreg.set(d.pos, row);
    }
  }
  addTotals(s.outputTax, s.outwardTaxable);
  addTotals(s.outputTax, s.inwardReverseCharge);
  s.outputTax.taxablePaise = s.outwardTaxable.taxablePaise;
  s.interStateUnregistered = [...unreg.entries()].map(([pos, r]) => ({ pos, ...r })).sort((a, b) => a.pos.localeCompare(b.pos));

  const tax = (t: TaxTotals) => ({ txval: rupees(t.taxablePaise), iamt: rupees(t.igstPaise), camt: rupees(t.cgstPaise), samt: rupees(t.sgstPaise), csamt: rupees(t.cessPaise) });
  const credit = (t: TaxTotals) => ({ iamt: rupees(t.igstPaise), camt: rupees(t.cgstPaise), samt: rupees(t.sgstPaise), csamt: rupees(t.cessPaise) });
  const json: Record<string, unknown> = {
    gstin: biz?.gstin ?? "",
    ret_period: fp,
    sup_details: {
      osup_det: tax(s.outwardTaxable),
      osup_zero: tax(zeroTotals()),
      osup_nil_exmp: { txval: rupees(s.outwardNilExemptPaise) },
      isup_rev: tax(s.inwardReverseCharge),
      osup_nongst: { txval: rupees(s.outwardNonGstPaise) },
    },
    inter_sup: {
      unreg_details: s.interStateUnregistered.map((r) => ({ pos: r.pos, txval: rupees(r.taxablePaise), iamt: rupees(r.igstPaise) })),
      comp_details: [],
      uin_details: [],
    },
    itc_elg: {
      itc_avl: [
        { ty: "IMPG", ...credit(zeroTotals()) },
        { ty: "IMPS", ...credit(zeroTotals()) },
        { ty: "ISRC", ...credit(s.inwardReverseCharge) },
        { ty: "ISD", ...credit(zeroTotals()) },
        { ty: "OTH", ...credit(addTotals(addTotals(zeroTotals(), s.inputTaxCredit), s.inwardReverseCharge, -1)) },
      ],
      itc_net: credit(s.inputTaxCredit),
    },
  };
  return { period, json, summary: s };
}

export interface GstReturnChecks {
  /** Sales register for the month: sales and bills of supply less credit notes, from the bill headers. */
  salesRegister: { taxablePaise: number; taxPaise: number };
  purchaseRegister: { taxablePaise: number; taxPaise: number };
  /** Movement in the GST output and input ledgers for the month. */
  outputLedgerPaise: number;
  inputLedgerPaise: number;
  /** The same figures as the returns state them. */
  gstr1TaxablePaise: number;
  gstr1TaxPaise: number;
  gstr3bOutputTaxPaise: number;
  gstr3bInputTaxPaise: number;
  allAgree: boolean;
}

/**
 * Proves the returns against the books: GSTR-1 against the sales register, and GSTR-3B against
 * the GST ledgers, to the paisa.
 */
export function getGstReturnChecks(db: AppDb, businessId: string, period: string): GstReturnChecks {
  const { fromDate, toDate } = monthRange(period);
  const sqlite = sqliteOf(db);
  const reg = (types: string[], negType: string) => {
    const r = sqlite
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN voucher_type = ? THEN -taxable_total_paise ELSE taxable_total_paise END), 0) AS taxable,
                COALESCE(SUM(CASE WHEN voucher_type = ? THEN -(cgst_total_paise + sgst_total_paise + igst_total_paise + cess_total_paise)
                                  ELSE cgst_total_paise + sgst_total_paise + igst_total_paise + cess_total_paise END), 0) AS tax
         FROM vouchers WHERE business_id = ? AND status = 'posted' AND voucher_type IN (${types.map(() => "?").join(", ")})
           AND voucher_date >= ? AND voucher_date <= ?`
      )
      .get(negType, negType, businessId, ...types, fromDate, toDate) as { taxable: number; tax: number };
    return { taxablePaise: Number(r.taxable), taxPaise: Number(r.tax) };
  };
  const ledger = (codes: string[]) => {
    const r = sqlite
      .prepare(
        // B4: only these ledgers' entries of the month are read (an entry carries its voucher's date).
        `SELECT COALESCE(SUM(jl.credit_paise - jl.debit_paise), 0) AS net FROM journal_lines jl
         JOIN vouchers v ON v.id = jl.voucher_id
         WHERE jl.business_id = ? AND jl.account_id IN (SELECT id FROM accounts WHERE business_id = ? AND code IN (${codes.map(() => "?").join(", ")}))
           AND jl.line_date >= ? AND jl.line_date <= ?
           AND v.voucher_type IN ('sales', 'bill_of_supply', 'credit_note', 'purchase', 'debit_note')
           AND v.voucher_date >= ? AND v.voucher_date <= ?`
      )
      .get(businessId, businessId, ...codes, fromDate, toDate, fromDate, toDate) as { net: number };
    return Number(r.net);
  };
  const salesRegister = reg(["sales", "bill_of_supply", "credit_note"], "credit_note");
  const purchaseRegister = reg(["purchase", "debit_note"], "debit_note");
  const outputLedgerPaise = ledger(["GST_OUT_CGST", "GST_OUT_SGST", "GST_OUT_IGST", "GST_OUT_CESS"]);
  const inputLedgerPaise = -ledger(["GST_IN_CGST", "GST_IN_SGST", "GST_IN_IGST", "GST_IN_CESS"]);
  const g1 = buildGstr1(db, businessId, period).summary;
  const g3 = buildGstr3b(db, businessId, period).summary;
  const n = g1.nilExemptNonGst;
  const gstr1TaxablePaise = g1.netTaxable.taxablePaise + n.nilPaise + n.exemptPaise + n.nonGstPaise;
  const gstr1TaxPaise = totalTax(g1.netTaxable);
  const gstr3bOutputTaxPaise = totalTax(g3.outputTax);
  const gstr3bInputTaxPaise = totalTax(g3.inputTaxCredit);
  return {
    salesRegister,
    purchaseRegister,
    outputLedgerPaise,
    inputLedgerPaise,
    gstr1TaxablePaise,
    gstr1TaxPaise,
    gstr3bOutputTaxPaise,
    gstr3bInputTaxPaise,
    allAgree:
      gstr1TaxablePaise === salesRegister.taxablePaise &&
      gstr1TaxPaise === salesRegister.taxPaise &&
      gstr3bOutputTaxPaise === outputLedgerPaise &&
      gstr3bInputTaxPaise === inputLedgerPaise &&
      gstr3bInputTaxPaise === purchaseRegister.taxPaise,
  };
}

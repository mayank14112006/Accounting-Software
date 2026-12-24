import type Database from "better-sqlite3";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { newId } from "../accounting/engine.ts";
import { assertValidIsoDate } from "../accounting/dates.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import { computeLineGst } from "../accounting/gst.ts";
import { assertAmountInRange, assertQtyInRange } from "../accounting/limits.ts";

/**
 * Quotations, orders, delivery challans and goods receipts. These are promises and paperwork:
 * they never post to the accounts and never move stock. Stock and accounts move when the invoice
 * (or the supplier's bill) is posted as a voucher.
 */
export const TRADE_DOC_TYPES = [
  "quotation",
  "sales_order",
  "delivery_challan",
  "purchase_order",
  "goods_receipt",
] as const;
export type TradeDocType = (typeof TRADE_DOC_TYPES)[number];

export const TRADE_DOC_META: Record<
  TradeDocType,
  { label: string; plural: string; prefix: string; side: "sales" | "purchase"; next: TradeDocType | null; voucherType: "sales" | "purchase" }
> = {
  quotation: { label: "Quotation", plural: "Quotations", prefix: "QTN/", side: "sales", next: "sales_order", voucherType: "sales" },
  sales_order: { label: "Sales Order", plural: "Sales Orders", prefix: "SO/", side: "sales", next: "delivery_challan", voucherType: "sales" },
  delivery_challan: { label: "Delivery Challan", plural: "Delivery Challans", prefix: "DC/", side: "sales", next: null, voucherType: "sales" },
  purchase_order: { label: "Purchase Order", plural: "Purchase Orders", prefix: "PO/", side: "purchase", next: "goods_receipt", voucherType: "purchase" },
  goods_receipt: { label: "Goods Receipt", plural: "Goods Receipts", prefix: "GRN/", side: "purchase", next: null, voucherType: "purchase" },
};

/** What a document may be made from: the step before it, or a step further back when one is skipped. */
const ALLOWED_SOURCES: Record<TradeDocType, readonly TradeDocType[]> = {
  quotation: [],
  sales_order: ["quotation"],
  delivery_challan: ["sales_order", "quotation"],
  purchase_order: [],
  goods_receipt: ["purchase_order"],
};

export interface TradeDocLineInput {
  itemId?: string | null;
  description?: string | null;
  qtyMilli: number;
  rateTenK: number;
  discountPaise?: number;
  gstRateBps: number;
}

export type TradeDocStatus = "open" | "partial" | "closed" | "cancelled";

export interface TradeDocLineDTO {
  id: string;
  lineNo: number;
  itemId: string | null;
  itemName: string | null;
  unitCode: string | null;
  description: string | null;
  qtyMilli: number;
  rateTenK: number;
  discountPaise: number;
  gstRateBps: number;
  /** Quantity already carried into the next step (a later document or a posted bill). */
  fulfilledQtyMilli: number;
  pendingQtyMilli: number;
}

export interface TradeDocDTO {
  id: string;
  docType: TradeDocType;
  docNumber: string;
  docDate: string;
  partyId: string;
  partyName: string;
  sourceDocId: string | null;
  sourceDocNumber: string | null;
  validUntil: string | null;
  narration: string | null;
  taxableTotalPaise: number;
  taxTotalPaise: number;
  grandTotalPaise: number;
  status: TradeDocStatus;
  lines: TradeDocLineDTO[];
  /** Documents and bills made from this one. */
  children: Array<{ kind: "doc" | "voucher"; id: string; number: string; label: string; date: string; cancelled: boolean }>;
}

const client = sqliteOf;

function fyStartYear(isoDate: string): number {
  const [y, m] = isoDate.split("-").map(Number) as [number, number];
  return m >= 4 ? y : y - 1;
}

function computeTotals(lines: readonly TradeDocLineInput[]) {
  let taxable = 0;
  let tax = 0;
  for (const [i, l] of lines.entries()) {
    if (!Number.isInteger(l.qtyMilli) || l.qtyMilli <= 0) {
      throw new ValidationError(`Line ${i + 1}: enter a quantity greater than zero.`);
    }
    assertQtyInRange(l.qtyMilli, `Line ${i + 1} quantity`);
    if (!Number.isInteger(l.rateTenK) || l.rateTenK < 0) throw new ValidationError(`Line ${i + 1}: the rate cannot be negative.`);
    if (!l.itemId && !(l.description ?? "").trim()) {
      throw new ValidationError(`Line ${i + 1}: choose an item or type a description.`);
    }
    let res;
    try {
      res = computeLineGst({
        qtyMilli: l.qtyMilli,
        rateTenK: l.rateTenK,
        discountPaise: l.discountPaise ?? 0,
        gstRateBps: l.gstRateBps,
        isInterstate: false,
      });
    } catch {
      throw new ValidationError(`Line ${i + 1}: the discount is more than the line amount.`);
    }
    taxable += res.taxableValuePaise;
    tax += res.totalTaxPaise;
  }
  assertAmountInRange(taxable + tax, "Total");
  return { taxable, tax, grand: taxable + tax };
}

function nextDocNumber(sqlite: Database.Database, businessId: string, docType: TradeDocType, fy: number): string {
  const prefix = TRADE_DOC_META[docType].prefix;
  const row = sqlite
    .prepare(
      `SELECT COALESCE(MAX(CAST(SUBSTR(doc_number, ?) AS INTEGER)), 0) AS n FROM trade_documents
       WHERE business_id = ? AND doc_type = ? AND fy_start_year = ? AND doc_number LIKE ?`
    )
    .get(prefix.length + 1, businessId, docType, fy, `${prefix}%`) as { n: number };
  return `${prefix}${String(Number(row.n) + 1).padStart(4, "0")}`;
}

/**
 * How much of each line of a document has been carried into later steps. Worked out from the live
 * documents and posted bills made from it, item by item, so cancelling or editing a later step
 * puts the quantity back as pending without any bookkeeping here.
 */
function fulfilledByLine(sqlite: Database.Database, docId: string): Map<string, number> {
  const lines = sqlite
    .prepare("SELECT id, item_id AS itemId, description, qty_milli AS qty FROM trade_document_lines WHERE doc_id = ? ORDER BY line_no")
    .all(docId) as Array<{ id: string; itemId: string | null; description: string | null; qty: number }>;
  const keyOf = (itemId: string | null, description: string | null) =>
    itemId ? `i:${itemId}` : `d:${(description ?? "").trim().toLowerCase()}`;

  const used = new Map<string, number>();
  const add = (itemId: string | null, description: string | null, qty: number) => {
    const k = keyOf(itemId, description);
    used.set(k, (used.get(k) ?? 0) + qty);
  };
  for (const r of sqlite
    .prepare(
      `SELECT l.item_id AS itemId, l.description, l.qty_milli AS qty FROM trade_document_lines l
       JOIN trade_documents d ON d.id = l.doc_id WHERE d.source_doc_id = ? AND d.is_cancelled = 0`
    )
    .all(docId) as Array<{ itemId: string | null; description: string | null; qty: number }>) {
    add(r.itemId, r.description, r.qty);
  }
  for (const r of sqlite
    .prepare(
      `SELECT vl.item_id AS itemId, vl.description, vl.qty_milli AS qty FROM voucher_lines vl
       JOIN trade_doc_voucher_links k ON k.voucher_id = vl.voucher_id
       JOIN vouchers v ON v.id = vl.voucher_id
       WHERE k.doc_id = ? AND v.status = 'posted'`
    )
    .all(docId) as Array<{ itemId: string | null; description: string | null; qty: number }>) {
    add(r.itemId, r.description, r.qty);
  }

  const out = new Map<string, number>();
  for (const l of lines) {
    const k = keyOf(l.itemId, l.description);
    const take = Math.min(l.qty, used.get(k) ?? 0);
    out.set(l.id, take);
    used.set(k, (used.get(k) ?? 0) - take);
  }
  return out;
}

function statusOf(row: { is_cancelled: number; is_closed: number }, lines: readonly { qtyMilli: number; fulfilledQtyMilli: number }[]): TradeDocStatus {
  if (row.is_cancelled === 1) return "cancelled";
  if (row.is_closed === 1) return "closed";
  const total = lines.reduce((s, l) => s + l.qtyMilli, 0);
  const done = lines.reduce((s, l) => s + l.fulfilledQtyMilli, 0);
  if (done >= total && total > 0) return "closed";
  return done > 0 ? "partial" : "open";
}

export function getTradeDoc(db: AppDb, businessId: string, id: string): TradeDocDTO {
  const sqlite = client(db);
  const row = sqlite
    .prepare(
      `SELECT d.*, p.name AS party_name, s.doc_number AS source_number FROM trade_documents d
       JOIN parties p ON p.id = d.party_id LEFT JOIN trade_documents s ON s.id = d.source_doc_id
       WHERE d.id = ? AND d.business_id = ?`
    )
    .get(id, businessId) as
    | (Record<string, unknown> & { is_cancelled: number; is_closed: number })
    | undefined;
  if (!row) throw new NotFoundError("That document no longer exists.");
  const fulfilled = fulfilledByLine(sqlite, id);
  const lines = (
    sqlite
      .prepare(
        `SELECT l.id, l.line_no AS lineNo, l.item_id AS itemId, i.name AS itemName, u.code AS unitCode, l.description,
                l.qty_milli AS qtyMilli, l.rate_ten_k AS rateTenK, l.discount_paise AS discountPaise, l.gst_rate_bps AS gstRateBps
         FROM trade_document_lines l LEFT JOIN items i ON i.id = l.item_id LEFT JOIN units u ON u.id = i.base_unit_id
         WHERE l.doc_id = ? ORDER BY l.line_no`
      )
      .all(id) as Array<Omit<TradeDocLineDTO, "fulfilledQtyMilli" | "pendingQtyMilli">>
  ).map((l) => {
    const done = fulfilled.get(l.id) ?? 0;
    return { ...l, fulfilledQtyMilli: done, pendingQtyMilli: Math.max(0, l.qtyMilli - done) };
  });

  const children: TradeDocDTO["children"] = [
    ...(sqlite
      .prepare("SELECT id, doc_number AS number, doc_type AS docType, doc_date AS date, is_cancelled AS c FROM trade_documents WHERE source_doc_id = ? ORDER BY doc_date, doc_number")
      .all(id) as Array<{ id: string; number: string; docType: TradeDocType; date: string; c: number }>).map((c) => ({
      kind: "doc" as const,
      id: c.id,
      number: c.number,
      label: TRADE_DOC_META[c.docType].label,
      date: c.date,
      cancelled: c.c === 1,
    })),
    ...(sqlite
      .prepare(
        `SELECT v.id, v.voucher_number AS number, v.voucher_type AS type, v.voucher_date AS date, v.status FROM vouchers v
         JOIN trade_doc_voucher_links k ON k.voucher_id = v.id WHERE k.doc_id = ? ORDER BY v.voucher_date, v.voucher_number`
      )
      .all(id) as Array<{ id: string; number: string; type: string; date: string; status: string }>).map((v) => ({
      kind: "voucher" as const,
      id: v.id,
      number: v.number,
      label: v.type === "purchase" ? "Purchase bill" : "Invoice",
      date: v.date,
      cancelled: v.status !== "posted",
    })),
  ];

  return {
    id: String(row.id),
    docType: row.doc_type as TradeDocType,
    docNumber: String(row.doc_number),
    docDate: String(row.doc_date),
    partyId: String(row.party_id),
    partyName: String(row.party_name),
    sourceDocId: (row.source_doc_id as string | null) ?? null,
    sourceDocNumber: (row.source_number as string | null) ?? null,
    validUntil: (row.valid_until as string | null) ?? null,
    narration: (row.narration as string | null) ?? null,
    taxableTotalPaise: Number(row.taxable_total_paise),
    taxTotalPaise: Number(row.tax_total_paise),
    grandTotalPaise: Number(row.grand_total_paise),
    status: statusOf(row, lines),
    lines,
    children,
  };
}

export function createTradeDoc(
  db: AppDb,
  businessId: string,
  input: {
    docType: TradeDocType;
    docDate: string;
    partyId: string;
    sourceDocId?: string | null;
    validUntil?: string | null;
    narration?: string | null;
    lines: readonly TradeDocLineInput[];
  }
): TradeDocDTO {
  if (!(TRADE_DOC_TYPES as readonly string[]).includes(input.docType)) throw new ValidationError("Unknown kind of document.");
  assertValidIsoDate(input.docDate, "Date");
  if (input.validUntil) assertValidIsoDate(input.validUntil, "Valid until");
  if (input.lines.length === 0) throw new ValidationError("Add at least one line.");
  if (input.lines.length > 200) throw new ValidationError("A document can have at most 200 lines.");
  const sqlite = client(db);
  const meta = TRADE_DOC_META[input.docType];

  const party = sqlite.prepare("SELECT id, type, name FROM parties WHERE id = ? AND business_id = ?").get(input.partyId, businessId) as
    | { id: string; type: string; name: string }
    | undefined;
  if (!party) throw new ValidationError("Choose a party.");
  // B12: an offer cannot run out before it is made, and each document goes to the right kind of party.
  const dmy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
  if (input.validUntil && input.validUntil < input.docDate) {
    throw new ValidationError(`This ${meta.label.toLowerCase()} is valid until ${dmy(input.validUntil)}, which is before its own date (${dmy(input.docDate)}). Choose a later date.`);
  }
  for (const [i, l] of input.lines.entries()) {
    if (l.itemId) {
      const it = sqlite.prepare("SELECT id FROM items WHERE id = ? AND business_id = ?").get(l.itemId, businessId);
      if (!it) throw new ValidationError(`Line ${i + 1}: that item no longer exists.`);
    }
  }
  const totals = computeTotals(input.lines);

  let source: TradeDocDTO | null = null;
  if (input.sourceDocId) {
    source = getTradeDoc(db, businessId, input.sourceDocId);
    if (!ALLOWED_SOURCES[input.docType].includes(source.docType)) {
      throw new ValidationError(`A ${meta.label.toLowerCase()} cannot be made from a ${TRADE_DOC_META[source.docType].label.toLowerCase()}.`);
    }
    if (source.status === "cancelled") throw new ConflictError(`${source.docNumber} is cancelled and cannot be carried forward.`);
    if (source.partyId !== input.partyId) throw new ValidationError(`This must be for the same party as ${source.docNumber}.`);
    assertWithinPending(source, input.lines);
  }
  if (meta.side === "purchase" && party.type === "customer") {
    throw new ValidationError(`${party.name} is a customer. A ${meta.label.toLowerCase()} is made out to a supplier. If you also buy from them, change them to "Both" on the Parties screen.`);
  }
  if (meta.side === "sales" && party.type === "supplier") {
    throw new ValidationError(`${party.name} is a supplier. A ${meta.label.toLowerCase()} is made out to a customer. If you also sell to them, change them to "Both" on the Parties screen.`);
  }


  const id = newId("tdoc");
  const now = new Date().toISOString();
  const fy = fyStartYear(input.docDate);
  sqlite.transaction(() => {
    const number = nextDocNumber(sqlite, businessId, input.docType, fy);
    sqlite
      .prepare(
        `INSERT INTO trade_documents (id, business_id, doc_type, doc_number, doc_date, fy_start_year, party_id, source_doc_id, valid_until,
           narration, taxable_total_paise, tax_total_paise, grand_total_paise, is_cancelled, is_closed, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
      )
      .run(
        id, businessId, input.docType, number, input.docDate, fy, input.partyId, input.sourceDocId ?? null, input.validUntil ?? null,
        (input.narration ?? "").trim().slice(0, 500) || null, totals.taxable, totals.tax, totals.grand, now, now
      );
    const ins = sqlite.prepare(
      "INSERT INTO trade_document_lines (id, doc_id, line_no, item_id, description, qty_milli, rate_ten_k, discount_paise, gst_rate_bps) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    input.lines.forEach((l, i) =>
      ins.run(newId("tdl"), id, i + 1, l.itemId ?? null, (l.description ?? "").trim().slice(0, 300) || null, l.qtyMilli, l.rateTenK, l.discountPaise ?? 0, l.gstRateBps)
    );
  })();
  return getTradeDoc(db, businessId, id);
}

/** Refuses to carry forward more of an item than is still pending on the document it comes from. */
function assertWithinPending(source: TradeDocDTO, lines: readonly TradeDocLineInput[]) {
  const pending = new Map<string, number>();
  const keyOf = (itemId: string | null | undefined, description: string | null | undefined) =>
    itemId ? `i:${itemId}` : `d:${(description ?? "").trim().toLowerCase()}`;
  for (const l of source.lines) {
    const k = keyOf(l.itemId, l.description);
    pending.set(k, (pending.get(k) ?? 0) + l.pendingQtyMilli);
  }
  const wanted = new Map<string, number>();
  for (const l of lines) {
    const k = keyOf(l.itemId, l.description);
    wanted.set(k, (wanted.get(k) ?? 0) + l.qtyMilli);
  }
  for (const [k, qty] of wanted) {
    // Items that were not on the source document are extra lines and are always allowed.
    if (!pending.has(k)) continue;
    if (qty > (pending.get(k) ?? 0)) {
      const name = source.lines.find((l) => keyOf(l.itemId, l.description) === k);
      throw new ValidationError(
        `${name?.itemName ?? name?.description ?? "An item"}: only ${(pending.get(k)! / 1000).toLocaleString("en-IN")} is still pending on ${source.docNumber}.`
      );
    }
  }
}

export function cancelTradeDoc(db: AppDb, businessId: string, id: string): TradeDocDTO {
  const doc = getTradeDoc(db, businessId, id);
  if (doc.status === "cancelled") return doc;
  const live = doc.children.filter((c) => !c.cancelled);
  if (live.length > 0) {
    throw new ConflictError(
      `${doc.docNumber} cannot be cancelled because ${live.map((c) => c.number).join(", ")} was made from it. Cancel that first.`
    );
  }
  client(db).prepare("UPDATE trade_documents SET is_cancelled = 1, updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  return getTradeDoc(db, businessId, id);
}

/** Marks a document as finished even though some quantity is pending (or reopens it). */
export function setTradeDocClosed(db: AppDb, businessId: string, id: string, closed: boolean): TradeDocDTO {
  const doc = getTradeDoc(db, businessId, id);
  if (doc.status === "cancelled") throw new ConflictError(`${doc.docNumber} is cancelled.`);
  client(db).prepare("UPDATE trade_documents SET is_closed = ?, updated_at = ? WHERE id = ?").run(closed ? 1 : 0, new Date().toISOString(), id);
  return getTradeDoc(db, businessId, id);
}

/** Records that a posted invoice or purchase bill was made from a document, after checking it fits. */
export function linkVoucherToTradeDoc(db: AppDb, businessId: string, voucherId: string, docId: string): void {
  const sqlite = client(db);
  const doc = getTradeDoc(db, businessId, docId);
  if (doc.status === "cancelled") throw new ConflictError(`${doc.docNumber} is cancelled and cannot be billed.`);
  const v = sqlite.prepare("SELECT voucher_type AS type, party_id AS partyId FROM vouchers WHERE id = ? AND business_id = ?").get(voucherId, businessId) as
    | { type: string; partyId: string | null }
    | undefined;
  if (!v) throw new NotFoundError("That bill no longer exists.");
  const meta = TRADE_DOC_META[doc.docType];
  const okType = meta.side === "sales" ? v.type === "sales" || v.type === "bill_of_supply" : v.type === "purchase";
  if (!okType) throw new ValidationError(`${doc.docNumber} can only be billed as a ${meta.side === "sales" ? "sales invoice" : "purchase bill"}.`);
  if (v.partyId !== doc.partyId) throw new ValidationError(`The bill must be for the same party as ${doc.docNumber}.`);
  sqlite
    .prepare("INSERT INTO trade_doc_voucher_links (voucher_id, doc_id) VALUES (?, ?) ON CONFLICT(voucher_id) DO UPDATE SET doc_id = excluded.doc_id")
    .run(voucherId, docId);
}

/** Checks, before a bill is posted from a document, that it does not bill more than is pending. */
export function assertVoucherFitsTradeDoc(
  db: AppDb,
  businessId: string,
  docId: string,
  input: { partyId: string; voucherType: string; lines: ReadonlyArray<{ itemId?: string | null; description?: string | null; qtyMilli: number }> }
): void {
  const doc = getTradeDoc(db, businessId, docId);
  if (doc.status === "cancelled") throw new ConflictError(`${doc.docNumber} is cancelled and cannot be billed.`);
  const meta = TRADE_DOC_META[doc.docType];
  const okType = meta.side === "sales" ? input.voucherType === "sales" || input.voucherType === "bill_of_supply" : input.voucherType === "purchase";
  if (!okType) throw new ValidationError(`${doc.docNumber} can only be billed as a ${meta.side === "sales" ? "sales invoice" : "purchase bill"}.`);
  if (input.partyId !== doc.partyId) throw new ValidationError(`The bill must be for the same party as ${doc.docNumber}.`);
  assertWithinPending(
    doc,
    input.lines.map((l) => ({ itemId: l.itemId, description: l.description, qtyMilli: l.qtyMilli, rateTenK: 0, gstRateBps: 0 }))
  );
}

export function listTradeDocsPaged(
  db: AppDb,
  businessId: string,
  opts: { docType: TradeDocType; page?: number; pageSize?: number; search?: string; status?: "all" | "pending" }
) {
  const sqlite = client(db);
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.max(1, Math.min(200, opts.pageSize ?? 50));
  const where = ["d.business_id = ?", "d.doc_type = ?"];
  const params: unknown[] = [businessId, opts.docType];
  const q = opts.search?.trim().toLowerCase();
  if (q) {
    where.push("(LOWER(d.doc_number) LIKE ? OR LOWER(p.name) LIKE ?)");
    params.push(`%${q}%`, `%${q}%`);
  }
  if (opts.status === "pending") where.push("d.is_cancelled = 0 AND d.is_closed = 0");
  const whereSql = where.join(" AND ");
  const total = (sqlite.prepare(`SELECT COUNT(*) AS n FROM trade_documents d JOIN parties p ON p.id = d.party_id WHERE ${whereSql}`).get(...params) as { n: number }).n;
  const ids = sqlite
    .prepare(
      `SELECT d.id FROM trade_documents d JOIN parties p ON p.id = d.party_id WHERE ${whereSql}
       ORDER BY d.doc_date DESC, d.doc_number DESC LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize) as Array<{ id: string }>;
  const rows = ids.map(({ id }) => {
    const d = getTradeDoc(db, businessId, id);
    return {
      id: d.id,
      docNumber: d.docNumber,
      docDate: d.docDate,
      partyName: d.partyName,
      grandTotalPaise: d.grandTotalPaise,
      status: d.status,
      sourceDocNumber: d.sourceDocNumber,
      pendingQtyMilli: d.status === "cancelled" || d.status === "closed" ? 0 : d.lines.reduce((s, l) => s + l.pendingQtyMilli, 0),
    };
  });
  return { rows, totalCount: Number(total), page, pageSize, totalPages: Math.max(1, Math.ceil(Number(total) / pageSize)) };
}

export interface PendingRow {
  key: string;
  name: string;
  docCount: number;
  orderedQtyMilli: number;
  pendingQtyMilli: number;
  pendingValuePaise: number;
}

/**
 * What is still to be delivered (sales orders) or received (purchase orders), by party or by item.
 * Cancelled and closed orders are left out.
 */
export function getPendingOrders(
  db: AppDb,
  businessId: string,
  side: "sales" | "purchase",
  groupBy: "party" | "item"
): { rows: PendingRow[]; totalPendingValuePaise: number } {
  const sqlite = client(db);
  const docType: TradeDocType = side === "sales" ? "sales_order" : "purchase_order";
  const docs = sqlite
    .prepare("SELECT id FROM trade_documents WHERE business_id = ? AND doc_type = ? AND is_cancelled = 0 AND is_closed = 0")
    .all(businessId, docType) as Array<{ id: string }>;
  const map = new Map<string, PendingRow & { docs: Set<string> }>();
  for (const { id } of docs) {
    const d = getTradeDoc(db, businessId, id);
    for (const l of d.lines) {
      if (l.pendingQtyMilli <= 0) continue;
      const key = groupBy === "party" ? d.partyId : l.itemId ?? `d:${l.description ?? ""}`;
      const name = groupBy === "party" ? d.partyName : l.itemName ?? l.description ?? "Other";
      const row = map.get(key) ?? { key, name, docCount: 0, orderedQtyMilli: 0, pendingQtyMilli: 0, pendingValuePaise: 0, docs: new Set<string>() };
      row.docs.add(d.id);
      row.orderedQtyMilli += l.qtyMilli;
      row.pendingQtyMilli += l.pendingQtyMilli;
      // Value of the pending part at the order's own rate, before tax.
      row.pendingValuePaise += Math.round((l.pendingQtyMilli * l.rateTenK) / 100_000);
      map.set(key, row);
    }
  }
  const rows = [...map.values()]
    .map(({ docs: set, ...r }) => ({ ...r, docCount: set.size }))
    .sort((a, b) => b.pendingValuePaise - a.pendingValuePaise || a.name.localeCompare(b.name));
  return { rows, totalPendingValuePaise: rows.reduce((s, r) => s + r.pendingValuePaise, 0) };
}

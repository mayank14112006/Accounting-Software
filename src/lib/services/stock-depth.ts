import { keyText, loadTrackedFields, moveTracked, removeTrackedTransfer } from "../accounting/tracked.ts";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { assertPeriodOpen, newId, writeAuditLog } from "../accounting/engine.ts";
import { assertValidIsoDate } from "../accounting/dates.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import { assertQtyInRange } from "../accounting/limits.ts";
import { formatDateDDMMYYYY } from "../accounting/money.ts";
import { recordStockAdjustment } from "./items.ts";
import { getPendingOrders } from "./trade-docs.ts";

/**
 * Stock in more detail: by batch and by godown, expiry, serial numbers, transfers, reorder and
 * physical counts. Quantities by batch and godown are worked out from the same stock movements
 * that make up the stock summary, so they always add up to it.
 */

export const MAIN_GODOWN = "Main";
export const NO_BATCH = "";

const client = sqliteOf;

const cleanName = (s: string | null | undefined) => (s ?? "").trim();
const godownKey = (s: string | null | undefined) => cleanName(s) || MAIN_GODOWN;

/* ---------------------------------- Godowns --------------------------------- */

export function listGodowns(db: AppDb, businessId: string, includeInactive = false): Array<{ id: string | null; name: string; isActive: boolean }> {
  const rows = client(db)
    .prepare(`SELECT id, name, is_active AS isActive FROM godowns WHERE business_id = ? ${includeInactive ? "" : "AND is_active = 1"} ORDER BY name COLLATE NOCASE`)
    .all(businessId) as Array<{ id: string; name: string; isActive: number }>;
  // The main godown always exists; stock with no godown named belongs to it.
  return [
    { id: null, name: MAIN_GODOWN, isActive: true },
    ...rows.filter((r) => r.name.toLowerCase() !== MAIN_GODOWN.toLowerCase()).map((r) => ({ id: r.id, name: r.name, isActive: r.isActive === 1 })),
  ];
}

export function createGodown(db: AppDb, businessId: string, name: string): string {
  const n = cleanName(name);
  if (!n) throw new ValidationError("Give the godown a name.");
  if (n.length > 60) throw new ValidationError("The name can be up to 60 characters.");
  const sqlite = client(db);
  if (n.toLowerCase() === MAIN_GODOWN.toLowerCase() || sqlite.prepare("SELECT id FROM godowns WHERE business_id = ? AND LOWER(name) = LOWER(?)").get(businessId, n)) {
    throw new ConflictError(`A godown named "${n}" already exists.`);
  }
  const id = newId("gdn");
  sqlite.prepare("INSERT INTO godowns (id, business_id, name, is_active, created_at) VALUES (?, ?, ?, 1, ?)").run(id, businessId, n, new Date().toISOString());
  return id;
}

export function setGodownActive(db: AppDb, businessId: string, id: string, isActive: boolean) {
  const res = client(db).prepare("UPDATE godowns SET is_active = ? WHERE id = ? AND business_id = ?").run(isActive ? 1 : 0, id, businessId);
  if (res.changes === 0) throw new NotFoundError("That godown no longer exists.");
}

/* --------------------------- Stock by batch and godown ------------------------- */

export interface StockBucket {
  itemId: string;
  itemName: string;
  unitCode: string;
  batchNo: string;
  godown: string;
  mfgDate: string | null;
  expiryDate: string | null;
  qtyMilli: number;
  /** The item's stock value shared out by quantity; the shares of an item add up to its value exactly. */
  valuePaise: number;
}

/**
 * Every item's stock split by batch and godown. Built from the live stock movements (each one
 * takes the batch and godown typed on its bill line; anything else is "no batch" in the main
 * godown) and the transfers between godowns.
 */
export function getStockBuckets(db: AppDb, businessId: string, opts: { itemId?: string } = {}): StockBucket[] {
  const sqlite = client(db);
  const itemFilter = opts.itemId ? "AND sm.item_id = ?" : "";
  const args: unknown[] = opts.itemId ? [businessId, opts.itemId] : [businessId];

  const moved = sqlite
    .prepare(
      `SELECT sm.item_id AS itemId,
              COALESCE(TRIM(json_extract(vl.custom_values_json, '$.extras.batchNo')), '') AS batchNo,
              COALESCE(TRIM(json_extract(vl.custom_values_json, '$.extras.godown')), '') AS godown,
              SUM(sm.qty_milli) AS qty
       FROM stock_movements sm LEFT JOIN voucher_lines vl ON vl.id = sm.voucher_line_id
       WHERE sm.business_id = ? AND sm.is_reversed = 0 ${itemFilter}
       GROUP BY sm.item_id, batchNo, godown`
    )
    .all(...args) as Array<{ itemId: string; batchNo: string; godown: string; qty: number }>;

  // A batch's dates are the ones on the purchase that brought it in. Dates typed on a sale or a
  // return line never change them; they are only used when no purchase recorded any.
  const dated = sqlite
    .prepare(
      `SELECT sm.item_id AS itemId, TRIM(json_extract(vl.custom_values_json, '$.extras.batchNo')) AS batchNo,
              MAX(CASE WHEN sm.movement_type = 'purchase' THEN json_extract(vl.custom_values_json, '$.extras.expiryDate') END) AS buyExpiry,
              MAX(CASE WHEN sm.movement_type = 'purchase' THEN json_extract(vl.custom_values_json, '$.extras.mfgDate') END) AS buyMfg,
              MAX(json_extract(vl.custom_values_json, '$.extras.expiryDate')) AS anyExpiry,
              MAX(json_extract(vl.custom_values_json, '$.extras.mfgDate')) AS anyMfg
       FROM stock_movements sm JOIN voucher_lines vl ON vl.id = sm.voucher_line_id
       WHERE sm.business_id = ? AND sm.is_reversed = 0 ${itemFilter}
         AND json_extract(vl.custom_values_json, '$.extras.batchNo') IS NOT NULL
       GROUP BY sm.item_id, batchNo`
    )
    .all(...args) as Array<{ itemId: string; batchNo: string; buyExpiry: string | null; buyMfg: string | null; anyExpiry: string | null; anyMfg: string | null }>;

  const totals = sqlite
    .prepare(
      `SELECT sm.item_id AS itemId, i.name AS itemName, u.code AS unitCode, SUM(sm.qty_milli) AS qty,
              SUM(CASE WHEN sm.qty_milli >= 0 THEN sm.value_paise ELSE -sm.value_paise END) AS value
       FROM stock_movements sm JOIN items i ON i.id = sm.item_id LEFT JOIN units u ON u.id = i.base_unit_id
       WHERE sm.business_id = ? AND sm.is_reversed = 0 AND i.item_type = 'goods' ${itemFilter}
       GROUP BY sm.item_id`
    )
    .all(...args) as Array<{ itemId: string; itemName: string; unitCode: string | null; qty: number; value: number }>;

  const transfers = sqlite
    .prepare(
      `SELECT item_id AS itemId, batch_no AS batchNo, from_godown AS fromGodown, to_godown AS toGodown, qty_milli AS qty
       FROM godown_transfers WHERE business_id = ? ${opts.itemId ? "AND item_id = ?" : ""}`
    )
    .all(...args) as Array<{ itemId: string; batchNo: string; fromGodown: string; toGodown: string; qty: number }>;

  // Dates belong to the batch, wherever its stock sits.
  const batchDates = new Map<string, { mfg: string | null; exp: string | null }>();
  const qty = new Map<string, number>();
  const add = (itemId: string, batchNo: string, godown: string, q: number) => {
    const k = `${itemId}\u0001${batchNo}\u0001${godownKey(godown)}`;
    qty.set(k, (qty.get(k) ?? 0) + q);
  };
  for (const m of moved) add(m.itemId, m.batchNo, m.godown, Number(m.qty));
  for (const d of dated) {
    if (!d.batchNo) continue;
    batchDates.set(`${d.itemId}\u0001${d.batchNo}`, { mfg: d.buyMfg ?? d.anyMfg, exp: d.buyExpiry ?? d.anyExpiry });
  }
  for (const t of transfers) {
    add(t.itemId, t.batchNo, t.fromGodown, -t.qty);
    add(t.itemId, t.batchNo, t.toGodown, t.qty);
  }

  const out: StockBucket[] = [];
  for (const item of totals) {
    const mine = [...qty.entries()]
      .filter(([k, q]) => k.startsWith(`${item.itemId}\u0001`) && q !== 0)
      .map(([k, q]) => {
        const [, batchNo = "", godown = MAIN_GODOWN] = k.split("\u0001");
        return { batchNo, godown, qty: q };
      })
      .sort((a, b) => a.batchNo.localeCompare(b.batchNo) || a.godown.localeCompare(b.godown));
    const itemQty = Number(item.qty);
    const itemValue = Number(item.value);
    if (mine.length === 0) {
      if (itemValue !== 0) mine.push({ batchNo: NO_BATCH, godown: MAIN_GODOWN, qty: 0 });
      else continue;
    }
    let shared = 0;
    mine.forEach((b, idx) => {
      const isLast = idx === mine.length - 1;
      const value = isLast ? itemValue - shared : itemQty !== 0 ? Math.round((itemValue * b.qty) / itemQty) : 0;
      shared += value;
      const dates = batchDates.get(`${item.itemId}\u0001${b.batchNo}`);
      out.push({
        itemId: item.itemId,
        itemName: item.itemName,
        unitCode: item.unitCode ?? "",
        batchNo: b.batchNo,
        godown: b.godown,
        mfgDate: dates?.mfg ?? null,
        expiryDate: dates?.exp ?? null,
        qtyMilli: b.qty,
        valuePaise: value,
      });
    });
  }
  return out.sort((a, b) => a.itemName.localeCompare(b.itemName) || a.batchNo.localeCompare(b.batchNo) || a.godown.localeCompare(b.godown));
}

export interface StockGroupRow {
  key: string;
  label: string;
  itemName: string;
  unitCode: string;
  mfgDate: string | null;
  expiryDate: string | null;
  qtyMilli: number;
  valuePaise: number;
}

/** Stock by batch (one row per item and batch) or by godown (one row per item and godown). */
export function getStockGrouped(db: AppDb, businessId: string, by: "batch" | "godown"): { rows: StockGroupRow[]; totalValuePaise: number } {
  const map = new Map<string, StockGroupRow>();
  for (const b of getStockBuckets(db, businessId)) {
    const label = by === "batch" ? b.batchNo || "No batch" : b.godown;
    const key = `${b.itemId}|${label}`;
    const row = map.get(key) ?? {
      key, label, itemName: b.itemName, unitCode: b.unitCode,
      mfgDate: by === "batch" ? b.mfgDate : null, expiryDate: by === "batch" ? b.expiryDate : null, qtyMilli: 0, valuePaise: 0,
    };
    row.qtyMilli += b.qtyMilli;
    row.valuePaise += b.valuePaise;
    map.set(key, row);
  }
  const rows = [...map.values()].filter((r) => r.qtyMilli !== 0 || r.valuePaise !== 0);
  return { rows, totalValuePaise: rows.reduce((s, r) => s + r.valuePaise, 0) };
}

/* -------------------------- First expiry, first out --------------------------- */

export interface BatchChoice {
  batchNo: string;
  godown: string;
  expiryDate: string | null;
  mfgDate: string | null;
  qtyMilli: number;
  isExpired: boolean;
}

/** An item's batches that have stock, the one expiring first at the top; expired ones come last. */
export function listBatchesForSale(db: AppDb, businessId: string, itemId: string, onDate: string): BatchChoice[] {
  const byBatch = new Map<string, BatchChoice>();
  for (const b of getStockBuckets(db, businessId, { itemId })) {
    if (!b.batchNo) continue;
    const cur = byBatch.get(b.batchNo) ?? {
      batchNo: b.batchNo, godown: b.godown, expiryDate: b.expiryDate, mfgDate: b.mfgDate, qtyMilli: 0,
      isExpired: Boolean(b.expiryDate && b.expiryDate < onDate),
    };
    cur.qtyMilli += b.qtyMilli;
    byBatch.set(b.batchNo, cur);
  }
  return [...byBatch.values()]
    .filter((b) => b.qtyMilli > 0)
    .sort(
      (a, b) =>
        Number(a.isExpired) - Number(b.isExpired) ||
        (a.expiryDate ?? "9999-12-31").localeCompare(b.expiryDate ?? "9999-12-31") ||
        a.batchNo.localeCompare(b.batchNo)
    );
}

export { ExpiredBatchError } from "./batch-guard.ts";

/* ---------------------------------- Transfers --------------------------------- */

export interface GodownTransferDTO {
  id: string;
  transferDate: string;
  itemId: string;
  itemName: string;
  batchNo: string;
  fromGodown: string;
  toGodown: string;
  qtyMilli: number;
  note: string | null;
}

export function createGodownTransfer(
  db: AppDb,
  businessId: string,
  input: { transferDate: string; itemId: string; batchNo?: string | null; fromGodown: string; toGodown: string; qtyMilli: number; note?: string | null }
): string {
  assertValidIsoDate(input.transferDate, "Date");
  assertPeriodOpen(db, businessId, input.transferDate);
  // The godown's own spelling is used, so "shop" and "Shop" are always the same godown.
  const names = listGodowns(db, businessId).map((g) => g.name);
  const own = (typed: string) => names.find((n) => n.toLowerCase() === typed.toLowerCase()) ?? typed;
  const from = own(godownKey(input.fromGodown));
  const to = own(godownKey(input.toGodown));
  if (from.toLowerCase() === to.toLowerCase()) throw new ValidationError("Choose two different godowns.");
  if (!Number.isInteger(input.qtyMilli) || input.qtyMilli <= 0) throw new ValidationError("Enter a quantity greater than zero.");
  assertQtyInRange(input.qtyMilli, "Quantity");
  const known = new Set(listGodowns(db, businessId).map((g) => g.name.toLowerCase()));
  for (const g of [from, to]) if (!known.has(g.toLowerCase())) throw new ValidationError(`There is no godown named "${g}". Add it first.`);
  const sqlite = client(db);
  const item = sqlite.prepare("SELECT name FROM items WHERE id = ? AND business_id = ? AND item_type = 'goods'").get(input.itemId, businessId) as
    | { name: string }
    | undefined;
  if (!item) throw new ValidationError("Choose an item that is kept in stock.");
  const batchNo = cleanName(input.batchNo);
  const available = getStockBuckets(db, businessId, { itemId: input.itemId })
    .filter((b) => b.batchNo === batchNo && b.godown.toLowerCase() === from.toLowerCase())
    .reduce((s, b) => s + b.qtyMilli, 0);
  if (input.qtyMilli > available) {
    throw new ValidationError(
      `${from} has only ${(Math.max(0, available) / 1000).toLocaleString("en-IN")} of ${item.name}${batchNo ? ` (batch ${batchNo})` : ""} to move.`
    );
  }
  const id = newId("gtr");
  sqlite
    .prepare(
      `INSERT INTO godown_transfers (id, business_id, transfer_date, item_id, batch_no, from_godown, to_godown, qty_milli, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, businessId, input.transferDate, input.itemId, batchNo, from, to, input.qtyMilli, cleanName(input.note).slice(0, 300) || null, new Date().toISOString());
  // The same move in the tracked stock (godown is a field with the job "place").
  if (loadTrackedFields(sqlite, businessId).some((f) => f.builtin === "godown")) {
    const lot: Record<string, string> = batchNo && loadTrackedFields(sqlite, businessId).some((f) => f.builtin === "batchNo") ? { batch_no: batchNo.toUpperCase() } : {};
    moveTracked(sqlite, businessId, { itemId: input.itemId, transferId: id, date: input.transferDate, fromKey: keyText({ ...lot, godown: from }), toKey: keyText({ ...lot, godown: to }), qtyMilli: input.qtyMilli });
  }
  writeAuditLog(db, {
    businessId,
    entityType: "stock_setup",
    entityId: id,
    action: "create",
    reason: `Moved ${(input.qtyMilli / 1000).toLocaleString("en-IN")} of ${item.name}${batchNo ? ` (batch ${batchNo})` : ""} from ${from} to ${to}`,
  });
  return id;
}

export function listGodownTransfers(db: AppDb, businessId: string, opts: { page?: number; pageSize?: number } = {}) {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.max(1, Math.min(200, opts.pageSize ?? 50));
  const sqlite = client(db);
  const total = Number((sqlite.prepare("SELECT COUNT(*) AS n FROM godown_transfers WHERE business_id = ?").get(businessId) as { n: number }).n);
  const rows = sqlite
    .prepare(
      `SELECT t.id, t.transfer_date AS transferDate, t.item_id AS itemId, i.name AS itemName, t.batch_no AS batchNo,
              t.from_godown AS fromGodown, t.to_godown AS toGodown, t.qty_milli AS qtyMilli, t.note
       FROM godown_transfers t JOIN items i ON i.id = t.item_id WHERE t.business_id = ?
       ORDER BY t.transfer_date DESC, t.created_at DESC LIMIT ? OFFSET ?`
    )
    .all(businessId, pageSize, (page - 1) * pageSize) as GodownTransferDTO[];
  return { rows, totalCount: total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

/** Takes a transfer back, unless the goods have since left the godown they were moved to. */
export function deleteGodownTransfer(db: AppDb, businessId: string, id: string): void {
  const sqlite = client(db);
  const t = sqlite.prepare("SELECT * FROM godown_transfers WHERE id = ? AND business_id = ?").get(id, businessId) as
    | { item_id: string; batch_no: string; to_godown: string; qty_milli: number; transfer_date: string }
    | undefined;
  if (!t) throw new NotFoundError("That transfer no longer exists.");
  assertPeriodOpen(db, businessId, t.transfer_date);
  const there = getStockBuckets(db, businessId, { itemId: t.item_id })
    .filter((b) => b.batchNo === t.batch_no && b.godown.toLowerCase() === t.to_godown.toLowerCase())
    .reduce((s, b) => s + b.qtyMilli, 0);
  if (there < t.qty_milli) {
    throw new ConflictError(`This transfer cannot be taken back because ${t.to_godown} no longer holds that quantity.`);
  }
  sqlite.prepare("DELETE FROM godown_transfers WHERE id = ?").run(id);
  removeTrackedTransfer(sqlite, id);
}

/* ------------------------- Reorder and suggested purchase ----------------------- */

export interface ReorderRow {
  itemId: string;
  itemName: string;
  unitCode: string;
  onHandMilli: number;
  onPurchaseOrderMilli: number;
  onSalesOrderMilli: number;
  availableMilli: number;
  reorderLevelMilli: number;
  suggestedQtyMilli: number;
  lastSupplierId: string | null;
  lastSupplierName: string | null;
  lastPurchaseRateTenK: number;
  gstRateBps: number;
}

/**
 * Items at or below their reorder level, counting what is already on purchase order and what is
 * promised on sales orders. The suggestion brings stock up to twice the reorder level.
 */
export function getReorderSuggestions(db: AppDb, businessId: string): ReorderRow[] {
  const sqlite = client(db);
  const items = sqlite
    .prepare(
      `SELECT i.id AS itemId, i.name AS itemName, u.code AS unitCode, i.current_qty_milli AS onHand, i.low_stock_milli AS level,
              i.purchase_rate_ten_k AS itemRate, i.gst_rate_bps AS gstRateBps
       FROM items i LEFT JOIN units u ON u.id = i.base_unit_id
       WHERE i.business_id = ? AND i.is_active = 1 AND i.item_type = 'goods' AND i.low_stock_milli > 0
       ORDER BY i.name COLLATE NOCASE`
    )
    .all(businessId) as Array<{ itemId: string; itemName: string; unitCode: string | null; onHand: number; level: number; itemRate: number; gstRateBps: number }>;
  if (items.length === 0) return [];
  const pendingIn = new Map(getPendingOrders(db, businessId, "purchase", "item").rows.map((r) => [r.key, r.pendingQtyMilli]));
  const pendingOut = new Map(getPendingOrders(db, businessId, "sales", "item").rows.map((r) => [r.key, r.pendingQtyMilli]));
  const lastBuy = sqlite.prepare(
    `SELECT p.id AS supplierId, p.name AS supplierName, vl.rate_ten_k AS rate FROM voucher_lines vl
     JOIN vouchers v ON v.id = vl.voucher_id LEFT JOIN parties p ON p.id = v.party_id
     WHERE vl.item_id = ? AND v.voucher_type = 'purchase' AND v.status = 'posted'
     ORDER BY v.voucher_date DESC, v.created_at DESC LIMIT 1`
  );
  const out: ReorderRow[] = [];
  for (const i of items) {
    const onPo = pendingIn.get(i.itemId) ?? 0;
    const onSo = pendingOut.get(i.itemId) ?? 0;
    const available = i.onHand + onPo - onSo;
    if (available > i.level) continue;
    const last = lastBuy.get(i.itemId) as { supplierId: string | null; supplierName: string | null; rate: number } | undefined;
    out.push({
      itemId: i.itemId,
      itemName: i.itemName,
      unitCode: i.unitCode ?? "",
      onHandMilli: i.onHand,
      onPurchaseOrderMilli: onPo,
      onSalesOrderMilli: onSo,
      availableMilli: available,
      reorderLevelMilli: i.level,
      suggestedQtyMilli: Math.max(0, i.level * 2 - available),
      lastSupplierId: last?.supplierId ?? null,
      lastSupplierName: last?.supplierName ?? null,
      lastPurchaseRateTenK: last?.rate ?? i.itemRate,
      gstRateBps: i.gstRateBps,
    });
  }
  return out;
}

/* ------------------------------ Physical stock count --------------------------- */

export interface StockCountResult {
  id: string;
  adjusted: Array<{ itemId: string; itemName: string; systemQtyMilli: number; countedQtyMilli: number; differenceMilli: number }>;
  unchanged: number;
}

/**
 * Records a physical count. Every item whose counted quantity differs from the books gets a stock
 * adjustment for the difference, at the item's average cost, so the books match the shelf.
 */
export function postStockCount(
  db: AppDb,
  businessId: string,
  input: { countDate: string; note?: string | null; counts: ReadonlyArray<{ itemId: string; countedQtyMilli: number }> }
): StockCountResult {
  assertValidIsoDate(input.countDate, "Date");
  if (input.counts.length === 0) throw new ValidationError("Enter the counted quantity for at least one item.");
  if (input.counts.length > 2000) throw new ValidationError("Count at most 2,000 items at a time.");
  const seen = new Set<string>();
  for (const c of input.counts) {
    if (seen.has(c.itemId)) throw new ValidationError("An item appears twice in this count.");
    seen.add(c.itemId);
    if (!Number.isInteger(c.countedQtyMilli) || c.countedQtyMilli < 0) throw new ValidationError("A counted quantity cannot be negative.");
    if (c.countedQtyMilli > 0) assertQtyInRange(c.countedQtyMilli, "Counted quantity");
  }
  const id = newId("cnt");
  const sqlite = client(db);
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const adjusted: StockCountResult["adjusted"] = [];
    let unchanged = 0;
    for (const c of input.counts) {
      const item = sqlite
        .prepare("SELECT name, current_qty_milli AS qty, avg_cost_ten_k AS cost, item_type AS type FROM items WHERE id = ? AND business_id = ?")
        .get(c.itemId, businessId) as { name: string; qty: number; cost: number; type: string } | undefined;
      if (!item) throw new ValidationError("An item in this count no longer exists.");
      if (item.type !== "goods") throw new ValidationError(`${item.name} is a service and is not counted.`);
      const diff = c.countedQtyMilli - item.qty;
      if (diff === 0) {
        unchanged++;
        continue;
      }
      recordStockAdjustment(
        tdb,
        businessId,
        c.itemId,
        {
          adjustmentDate: input.countDate,
          adjustmentType: diff > 0 ? "increase" : "decrease",
          qtyMilli: Math.abs(diff),
          rateTenK: item.cost,
          reason: `Physical stock count${input.note?.trim() ? `: ${input.note.trim().slice(0, 200)}` : ""}`,
        },
        // A count states what is really there, so it may take the books below what they showed.
        { confirmNegativeStock: true, valueAtUsualCost: true }
      );
      adjusted.push({ itemId: c.itemId, itemName: item.name, systemQtyMilli: item.qty, countedQtyMilli: c.countedQtyMilli, differenceMilli: diff });
    }
    sqlite
      .prepare("INSERT INTO stock_counts (id, business_id, count_date, note, lines_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, businessId, input.countDate, cleanName(input.note).slice(0, 300) || null, JSON.stringify(adjusted), new Date().toISOString());
    return { id, adjusted, unchanged };
  });
}

export function listStockCounts(db: AppDb, businessId: string, limit = 20) {
  return (
    client(db)
      .prepare("SELECT id, count_date AS countDate, note, lines_json AS linesJson FROM stock_counts WHERE business_id = ? ORDER BY count_date DESC, created_at DESC LIMIT ?")
      .all(businessId, limit) as Array<{ id: string; countDate: string; note: string | null; linesJson: string }>
  ).map((r) => {
    let lines: StockCountResult["adjusted"] = [];
    try {
      lines = JSON.parse(r.linesJson);
    } catch {
      lines = [];
    }
    return { id: r.id, countDate: r.countDate, note: r.note, adjustedCount: lines.length, lines };
  });
}

/* --------------------------- Near expiry and slow moving ------------------------ */

export interface ExpiryRow extends StockGroupRow {
  daysLeft: number;
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

/** Batches in stock that have expired or will expire within the given number of days. */
export function getNearExpiry(db: AppDb, businessId: string, asOfDate: string, withinDays: number): ExpiryRow[] {
  assertValidIsoDate(asOfDate, "Date");
  return getStockGrouped(db, businessId, "batch")
    .rows.filter((r) => r.expiryDate && r.qtyMilli > 0)
    .map((r) => ({ ...r, daysLeft: daysBetween(asOfDate, r.expiryDate!) }))
    .filter((r) => r.daysLeft <= withinDays)
    .sort((a, b) => a.daysLeft - b.daysLeft || a.itemName.localeCompare(b.itemName));
}

export interface SlowMovingRow {
  itemId: string;
  itemName: string;
  unitCode: string;
  qtyMilli: number;
  valuePaise: number;
  lastSaleDate: string | null;
  daysSinceSale: number | null;
}

/** Items in stock that have not been sold for the given number of days (or never). */
export function getSlowMoving(db: AppDb, businessId: string, asOfDate: string, notSoldForDays: number): SlowMovingRow[] {
  assertValidIsoDate(asOfDate, "Date");
  const rows = client(db)
    .prepare(
      `SELECT i.id AS itemId, i.name AS itemName, u.code AS unitCode,
              SUM(sm.qty_milli) AS qty,
              SUM(CASE WHEN sm.qty_milli >= 0 THEN sm.value_paise ELSE -sm.value_paise END) AS value,
              MAX(CASE WHEN sm.movement_type = 'sale' AND sm.movement_date <= ? THEN sm.movement_date END) AS lastSale
       FROM stock_movements sm JOIN items i ON i.id = sm.item_id LEFT JOIN units u ON u.id = i.base_unit_id
       WHERE sm.business_id = ? AND sm.is_reversed = 0 AND i.item_type = 'goods' AND i.is_active = 1
       GROUP BY i.id HAVING SUM(sm.qty_milli) > 0`
    )
    .all(asOfDate, businessId) as Array<{ itemId: string; itemName: string; unitCode: string | null; qty: number; value: number; lastSale: string | null }>;
  return rows
    .map((r) => ({
      itemId: r.itemId,
      itemName: r.itemName,
      unitCode: r.unitCode ?? "",
      qtyMilli: Number(r.qty),
      valuePaise: Number(r.value),
      lastSaleDate: r.lastSale,
      daysSinceSale: r.lastSale ? daysBetween(r.lastSale, asOfDate) : null,
    }))
    .filter((r) => r.daysSinceSale === null || r.daysSinceSale >= notSoldForDays)
    .sort((a, b) => b.valuePaise - a.valuePaise || a.itemName.localeCompare(b.itemName));
}

/* -------------------------------- Serial numbers ------------------------------- */

export interface SerialRow {
  serialNo: string;
  itemId: string;
  itemName: string;
  status: "in_stock" | "sold";
  /** The bill that brought it in, and the bill that sold it (when sold). */
  inVoucherId: string | null;
  inVoucherNumber: string | null;
  inDate: string | null;
  outVoucherId: string | null;
  outVoucherNumber: string | null;
  outDate: string | null;
  partyName: string | null;
  warrantyUntil: string | null;
}

/** Splits what was typed in a serial number box: one per comma, semicolon or line. */
export function splitSerials(text: string | null | undefined): string[] {
  return [...new Set((text ?? "").split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean))];
}

/** Every serial number seen on a bill, with where it is now and its warranty date. */
export function listSerials(db: AppDb, businessId: string, opts: { search?: string; page?: number; pageSize?: number } = {}) {
  const lines = client(db)
    .prepare(
      `SELECT vl.item_id AS itemId, i.name AS itemName, v.id AS voucherId, v.voucher_number AS voucherNumber, v.voucher_type AS type,
              v.voucher_date AS date, p.name AS partyName,
              json_extract(vl.custom_values_json, '$.extras.serialNo') AS serialNo,
              json_extract(vl.custom_values_json, '$.extras.warrantyUntil') AS warrantyUntil
       FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id JOIN items i ON i.id = vl.item_id LEFT JOIN parties p ON p.id = v.party_id
       WHERE v.business_id = ? AND v.status = 'posted' AND json_extract(vl.custom_values_json, '$.extras.serialNo') IS NOT NULL
       ORDER BY v.voucher_date, v.created_at`
    )
    .all(businessId) as Array<{
    itemId: string; itemName: string; voucherId: string; voucherNumber: string; type: string; date: string; partyName: string | null;
    serialNo: string; warrantyUntil: string | null;
  }>;
  const map = new Map<string, SerialRow>();
  for (const l of lines) {
    const inward = l.type === "purchase" || l.type === "credit_note";
    for (const serialNo of splitSerials(l.serialNo)) {
      const key = `${l.itemId}|${serialNo.toLowerCase()}`;
      const row = map.get(key) ?? {
        serialNo, itemId: l.itemId, itemName: l.itemName, status: "in_stock" as const, inVoucherId: null, inVoucherNumber: null, inDate: null,
        outVoucherId: null, outVoucherNumber: null, outDate: null, partyName: null, warrantyUntil: null,
      };
      if (inward) {
        row.status = "in_stock";
        if (l.type === "purchase" || !row.inVoucherId) {
          row.inVoucherId = l.voucherId;
          row.inVoucherNumber = l.voucherNumber;
          row.inDate = l.date;
        }
        if (l.type === "credit_note") {
          row.outVoucherId = null;
          row.outVoucherNumber = null;
          row.outDate = null;
          row.partyName = null;
        }
      } else {
        row.status = "sold";
        row.outVoucherId = l.voucherId;
        row.outVoucherNumber = l.voucherNumber;
        row.outDate = l.date;
        row.partyName = l.partyName;
        row.warrantyUntil = l.warrantyUntil ?? row.warrantyUntil;
      }
      map.set(key, row);
    }
  }
  const q = opts.search?.trim().toLowerCase();
  const all = [...map.values()]
    .filter((r) => !q || r.serialNo.toLowerCase().includes(q) || r.itemName.toLowerCase().includes(q) || (r.partyName ?? "").toLowerCase().includes(q))
    .sort((a, b) => a.itemName.localeCompare(b.itemName) || a.serialNo.localeCompare(b.serialNo));
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.max(1, Math.min(200, opts.pageSize ?? 50));
  return {
    rows: all.slice((page - 1) * pageSize, page * pageSize),
    totalCount: all.length,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(all.length / pageSize)),
  };
}

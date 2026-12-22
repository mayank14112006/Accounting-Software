import type Database from "better-sqlite3";
import type { AppDb } from "@/db/index.ts";
import { newId } from "../accounting/engine.ts";
import { assertValidIsoDate } from "../accounting/dates.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import { assertQtyInRange, assertRateInRange } from "../accounting/limits.ts";

/**
 * Party-wise price lists with quantity slabs, and dated schemes (free quantity, percentage off,
 * bill discount). These only suggest the rate, discount and free quantity while a bill is being
 * entered; the bill that is saved carries the figures the user accepted.
 */

function client(db: AppDb): Database.Database {
  return (db as unknown as { $client: Database.Database }).$client;
}

export interface PriceListDTO {
  id: string;
  name: string;
  isActive: boolean;
  items: Array<{ id: string; itemId: string; itemName: string; minQtyMilli: number; rateTenK: number }>;
  parties: Array<{ id: string; name: string }>;
}

export function listPriceLists(db: AppDb, businessId: string): PriceListDTO[] {
  const sqlite = client(db);
  const lists = sqlite
    .prepare("SELECT id, name, is_active AS isActive FROM price_lists WHERE business_id = ? ORDER BY name COLLATE NOCASE")
    .all(businessId) as Array<{ id: string; name: string; isActive: number }>;
  return lists.map((l) => ({
    id: l.id,
    name: l.name,
    isActive: l.isActive === 1,
    items: sqlite
      .prepare(
        `SELECT pli.id, pli.item_id AS itemId, i.name AS itemName, pli.min_qty_milli AS minQtyMilli, pli.rate_ten_k AS rateTenK
         FROM price_list_items pli JOIN items i ON i.id = pli.item_id WHERE pli.price_list_id = ?
         ORDER BY i.name COLLATE NOCASE, pli.min_qty_milli`
      )
      .all(l.id) as PriceListDTO["items"],
    parties: sqlite
      .prepare(
        "SELECT p.id, p.name FROM party_price_lists ppl JOIN parties p ON p.id = ppl.party_id WHERE ppl.price_list_id = ? ORDER BY p.name COLLATE NOCASE"
      )
      .all(l.id) as PriceListDTO["parties"],
  }));
}

function getList(db: AppDb, businessId: string, id: string) {
  const row = client(db).prepare("SELECT id FROM price_lists WHERE id = ? AND business_id = ?").get(id, businessId);
  if (!row) throw new NotFoundError("That price list no longer exists.");
}

export function createPriceList(db: AppDb, businessId: string, name: string): string {
  const n = (name ?? "").trim();
  if (!n) throw new ValidationError("Give the price list a name.");
  if (n.length > 60) throw new ValidationError("The name can be up to 60 characters.");
  const sqlite = client(db);
  if (sqlite.prepare("SELECT id FROM price_lists WHERE business_id = ? AND LOWER(name) = LOWER(?)").get(businessId, n)) {
    throw new ConflictError(`A price list named "${n}" already exists.`);
  }
  const id = newId("plist");
  sqlite.prepare("INSERT INTO price_lists (id, business_id, name, is_active, created_at) VALUES (?, ?, ?, 1, ?)").run(id, businessId, n, new Date().toISOString());
  return id;
}

export function setPriceListActive(db: AppDb, businessId: string, id: string, isActive: boolean) {
  getList(db, businessId, id);
  client(db).prepare("UPDATE price_lists SET is_active = ? WHERE id = ?").run(isActive ? 1 : 0, id);
}

export function deletePriceList(db: AppDb, businessId: string, id: string) {
  getList(db, businessId, id);
  client(db).prepare("DELETE FROM price_lists WHERE id = ?").run(id);
}

/** Sets the rate of an item from a given quantity upwards (0 = any quantity). Same slab again replaces the rate. */
export function setPriceListRate(
  db: AppDb,
  businessId: string,
  input: { priceListId: string; itemId: string; minQtyMilli: number; rateTenK: number }
) {
  getList(db, businessId, input.priceListId);
  const sqlite = client(db);
  if (!sqlite.prepare("SELECT id FROM items WHERE id = ? AND business_id = ?").get(input.itemId, businessId)) {
    throw new ValidationError("Choose an item.");
  }
  if (!Number.isInteger(input.minQtyMilli) || input.minQtyMilli < 0) throw new ValidationError("The quantity cannot be negative.");
  if (input.minQtyMilli > 0) assertQtyInRange(input.minQtyMilli, "Quantity");
  if (!Number.isInteger(input.rateTenK) || input.rateTenK <= 0) throw new ValidationError("Enter a rate greater than zero.");
  assertRateInRange(input.rateTenK, "Rate");
  sqlite
    .prepare(
      `INSERT INTO price_list_items (id, price_list_id, item_id, min_qty_milli, rate_ten_k) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(price_list_id, item_id, min_qty_milli) DO UPDATE SET rate_ten_k = excluded.rate_ten_k`
    )
    .run(newId("pli"), input.priceListId, input.itemId, input.minQtyMilli, input.rateTenK);
}

export function deletePriceListRate(db: AppDb, businessId: string, rateId: string) {
  client(db)
    .prepare("DELETE FROM price_list_items WHERE id = ? AND price_list_id IN (SELECT id FROM price_lists WHERE business_id = ?)")
    .run(rateId, businessId);
}

/** Gives a party a price list, or with `priceListId = null` takes it away. */
export function setPartyPriceList(db: AppDb, businessId: string, partyId: string, priceListId: string | null) {
  const sqlite = client(db);
  if (!sqlite.prepare("SELECT id FROM parties WHERE id = ? AND business_id = ?").get(partyId, businessId)) {
    throw new NotFoundError("That party no longer exists.");
  }
  if (priceListId === null) {
    sqlite.prepare("DELETE FROM party_price_lists WHERE party_id = ?").run(partyId);
    return;
  }
  getList(db, businessId, priceListId);
  sqlite
    .prepare("INSERT INTO party_price_lists (party_id, price_list_id) VALUES (?, ?) ON CONFLICT(party_id) DO UPDATE SET price_list_id = excluded.price_list_id")
    .run(partyId, priceListId);
}

export type SchemeKind = "free_qty" | "percent_off" | "bill_discount";

export interface SchemeDTO {
  id: string;
  name: string;
  kind: SchemeKind;
  itemId: string | null;
  itemName: string | null;
  buyQtyMilli: number;
  freeQtyMilli: number;
  percentBps: number;
  minBillPaise: number;
  startDate: string;
  endDate: string;
  isActive: boolean;
}

export function listSchemes(db: AppDb, businessId: string): SchemeDTO[] {
  return (
    client(db)
      .prepare(
        `SELECT s.id, s.name, s.kind, s.item_id AS itemId, i.name AS itemName, s.buy_qty_milli AS buyQtyMilli,
                s.free_qty_milli AS freeQtyMilli, s.percent_bps AS percentBps, s.min_bill_paise AS minBillPaise,
                s.start_date AS startDate, s.end_date AS endDate, s.is_active AS isActive
         FROM schemes s LEFT JOIN items i ON i.id = s.item_id WHERE s.business_id = ? ORDER BY s.start_date DESC, s.name COLLATE NOCASE`
      )
      .all(businessId) as Array<Omit<SchemeDTO, "isActive"> & { isActive: number }>
  ).map((s) => ({ ...s, isActive: s.isActive === 1 }));
}

export function createScheme(
  db: AppDb,
  businessId: string,
  input: {
    name: string;
    kind: SchemeKind;
    itemId?: string | null;
    buyQtyMilli?: number;
    freeQtyMilli?: number;
    percentBps?: number;
    minBillPaise?: number;
    startDate: string;
    endDate: string;
  }
): string {
  const name = (input.name ?? "").trim();
  if (!name) throw new ValidationError("Give the scheme a name.");
  if (name.length > 60) throw new ValidationError("The name can be up to 60 characters.");
  assertValidIsoDate(input.startDate, "Start date");
  assertValidIsoDate(input.endDate, "End date");
  if (input.endDate < input.startDate) throw new ValidationError("The end date cannot be before the start date.");
  const sqlite = client(db);
  const needsItem = input.kind === "free_qty" || input.kind === "percent_off";
  if (needsItem) {
    if (!input.itemId || !sqlite.prepare("SELECT id FROM items WHERE id = ? AND business_id = ?").get(input.itemId, businessId)) {
      throw new ValidationError("Choose the item the scheme is for.");
    }
  }
  const buy = input.buyQtyMilli ?? 0;
  const free = input.freeQtyMilli ?? 0;
  const pct = input.percentBps ?? 0;
  const minBill = input.minBillPaise ?? 0;
  if (input.kind === "free_qty") {
    if (!Number.isInteger(buy) || buy <= 0) throw new ValidationError("Enter the quantity to be bought.");
    if (!Number.isInteger(free) || free <= 0) throw new ValidationError("Enter the free quantity.");
    assertQtyInRange(buy, "Quantity to buy");
    assertQtyInRange(free, "Free quantity");
  } else {
    if (!Number.isInteger(pct) || pct <= 0 || pct > 10000) throw new ValidationError("Enter a percentage between 0.01 and 100.");
    if (input.kind === "percent_off" && (!Number.isInteger(buy) || buy < 0)) throw new ValidationError("The quantity cannot be negative.");
    if (input.kind === "bill_discount" && (!Number.isInteger(minBill) || minBill < 0)) throw new ValidationError("The bill amount cannot be negative.");
  }
  const id = newId("sch");
  sqlite
    .prepare(
      `INSERT INTO schemes (id, business_id, name, kind, item_id, buy_qty_milli, free_qty_milli, percent_bps, min_bill_paise, start_date, end_date, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
    )
    .run(
      id, businessId, name, input.kind, needsItem ? input.itemId : null, input.kind === "bill_discount" ? 0 : buy,
      input.kind === "free_qty" ? free : 0, input.kind === "free_qty" ? 0 : pct, input.kind === "bill_discount" ? minBill : 0,
      input.startDate, input.endDate, new Date().toISOString()
    );
  return id;
}

export function setSchemeActive(db: AppDb, businessId: string, id: string, isActive: boolean) {
  const res = client(db).prepare("UPDATE schemes SET is_active = ? WHERE id = ? AND business_id = ?").run(isActive ? 1 : 0, id, businessId);
  if (res.changes === 0) throw new NotFoundError("That scheme no longer exists.");
}

export function deleteScheme(db: AppDb, businessId: string, id: string) {
  client(db).prepare("DELETE FROM schemes WHERE id = ? AND business_id = ?").run(id, businessId);
}

export interface LinePricing {
  /** Rate from the party's price list for this quantity; null when the list has none. */
  rateTenK: number | null;
  priceListName: string | null;
  /** Percentage off from a scheme, in hundredths of a percent. */
  discountBps: number;
  freeQtyMilli: number;
  schemeNames: string[];
}

/** What a sale line should be offered: price-list rate for the quantity, scheme discount and free quantity. */
export function resolveLinePricing(
  db: AppDb,
  businessId: string,
  input: { partyId?: string | null; itemId: string; qtyMilli: number; date: string }
): LinePricing {
  const sqlite = client(db);
  const out: LinePricing = { rateTenK: null, priceListName: null, discountBps: 0, freeQtyMilli: 0, schemeNames: [] };

  if (input.partyId) {
    const slab = sqlite
      .prepare(
        `SELECT pli.rate_ten_k AS rateTenK, pl.name FROM party_price_lists ppl
         JOIN price_lists pl ON pl.id = ppl.price_list_id AND pl.is_active = 1 AND pl.business_id = ?
         JOIN price_list_items pli ON pli.price_list_id = pl.id
         WHERE ppl.party_id = ? AND pli.item_id = ? AND pli.min_qty_milli <= ?
         ORDER BY pli.min_qty_milli DESC LIMIT 1`
      )
      .get(businessId, input.partyId, input.itemId, input.qtyMilli) as { rateTenK: number; name: string } | undefined;
    if (slab) {
      out.rateTenK = slab.rateTenK;
      out.priceListName = slab.name;
    }
  }

  const schemes = sqlite
    .prepare(
      `SELECT name, kind, buy_qty_milli AS buy, free_qty_milli AS free, percent_bps AS pct FROM schemes
       WHERE business_id = ? AND is_active = 1 AND item_id = ? AND start_date <= ? AND end_date >= ? AND kind IN ('free_qty', 'percent_off')
       ORDER BY created_at`
    )
    .all(businessId, input.itemId, input.date, input.date) as Array<{ name: string; kind: SchemeKind; buy: number; free: number; pct: number }>;
  for (const s of schemes) {
    if (s.kind === "free_qty") {
      // "Buy 10 get 1 free": every full 10 bought earns 1; a part-lot earns nothing.
      const free = Math.floor(input.qtyMilli / s.buy) * s.free;
      if (free > out.freeQtyMilli) {
        out.freeQtyMilli = free;
        out.schemeNames = [...out.schemeNames.filter((n) => n !== s.name), s.name];
      }
    } else if (input.qtyMilli >= s.buy && s.pct > out.discountBps) {
      out.discountBps = s.pct;
      out.schemeNames = [...out.schemeNames.filter((n) => n !== s.name), s.name];
    }
  }
  return out;
}

/** The best bill-discount scheme running on the date for a bill of this value before tax, if any. */
export function resolveBillDiscount(
  db: AppDb,
  businessId: string,
  input: { date: string; taxablePaise: number }
): { name: string; percentBps: number } | null {
  const row = client(db)
    .prepare(
      `SELECT name, percent_bps AS percentBps FROM schemes
       WHERE business_id = ? AND is_active = 1 AND kind = 'bill_discount' AND start_date <= ? AND end_date >= ? AND min_bill_paise <= ?
       ORDER BY percent_bps DESC LIMIT 1`
    )
    .get(businessId, input.date, input.date, input.taxablePaise) as { name: string; percentBps: number } | undefined;
  return row ?? null;
}

/** True when the business has set up any price list or scheme, so entry screens know to ask. */
export function hasPricingRules(db: AppDb, businessId: string): boolean {
  const sqlite = client(db);
  return Boolean(
    sqlite.prepare("SELECT 1 FROM schemes WHERE business_id = ? AND is_active = 1 LIMIT 1").get(businessId) ||
      sqlite.prepare("SELECT 1 FROM price_lists WHERE business_id = ? AND is_active = 1 LIMIT 1").get(businessId)
  );
}

/* ------------------------------ Alternate units ------------------------------ */

export interface AltUnitDTO {
  id: string;
  unitId: string;
  unitCode: string;
  /** How many base units make one of this unit, in thousandths (12 pieces to a box = 12000). */
  baseQtyMilli: number;
}

export function listAltUnits(db: AppDb, businessId: string, itemId: string): AltUnitDTO[] {
  return client(db)
    .prepare(
      `SELECT a.id, a.unit_id AS unitId, u.code AS unitCode, a.base_qty_milli AS baseQtyMilli
       FROM item_alt_units a JOIN units u ON u.id = a.unit_id JOIN items i ON i.id = a.item_id
       WHERE a.item_id = ? AND i.business_id = ? ORDER BY u.code`
    )
    .all(itemId, businessId) as AltUnitDTO[];
}

export function setAltUnit(db: AppDb, businessId: string, input: { itemId: string; unitId: string; baseQtyMilli: number }) {
  const sqlite = client(db);
  const item = sqlite.prepare("SELECT base_unit_id AS baseUnitId FROM items WHERE id = ? AND business_id = ?").get(input.itemId, businessId) as
    | { baseUnitId: string }
    | undefined;
  if (!item) throw new NotFoundError("That item no longer exists.");
  if (!sqlite.prepare("SELECT id FROM units WHERE id = ? AND business_id = ?").get(input.unitId, businessId)) {
    throw new ValidationError("Choose a unit.");
  }
  if (input.unitId === item.baseUnitId) throw new ValidationError("This is already the item's own unit. Choose a different unit.");
  if (!Number.isInteger(input.baseQtyMilli) || input.baseQtyMilli <= 0) {
    throw new ValidationError("Enter how many of the item's own unit make one of this unit.");
  }
  assertQtyInRange(input.baseQtyMilli, "Units in one pack");
  sqlite
    .prepare(
      `INSERT INTO item_alt_units (id, item_id, unit_id, base_qty_milli) VALUES (?, ?, ?, ?)
       ON CONFLICT(item_id, unit_id) DO UPDATE SET base_qty_milli = excluded.base_qty_milli`
    )
    .run(newId("alt"), input.itemId, input.unitId, input.baseQtyMilli);
}

export function deleteAltUnit(db: AppDb, businessId: string, id: string) {
  client(db)
    .prepare("DELETE FROM item_alt_units WHERE id = ? AND item_id IN (SELECT id FROM items WHERE business_id = ?)")
    .run(id, businessId);
}

/** A quantity in an alternate unit, in the item's own unit (2 boxes of 12 = 24 pieces). Whole thousandths only. */
export function altQtyToBaseMilli(altQtyMilli: number, baseQtyMilli: number): number {
  return Math.round((altQtyMilli * baseQtyMilli) / 1000);
}

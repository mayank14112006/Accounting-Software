import { loadTrackedFields, settleItem, sourceFromValues } from "../accounting/tracked.ts";
import { and, asc, eq, sql, ne } from "drizzle-orm";
import { sqliteOf, type AppDb } from "@/db/index.ts";
import { businesses, financialYears } from "@/db/schema/core.ts";
import { voucherLines } from "@/db/schema/accounting.ts";
import { items, stockAdjustments, stockMovements, units } from "@/db/schema/inventory.ts";
import { getIndianFinancialYearDates } from "@/db/seed/chart-of-accounts.ts";
import {
  assertPeriodOpen,
  assertVoucherDateAllowed,
  getAccountByCode,
  newId,
  postJournalVoucher,
  recalculateAndPersistItemStock,
  syncStockJournalLinesForItem,
  writeAuditLog,
} from "../accounting/engine.ts";
import { qtyTimesRateToPaise, roundHalfUpDiv } from "../accounting/money.ts";
import { computeOutwardValuePaise } from "../accounting/stock.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import type { ItemInput, StockAdjustmentInput } from "../accounting/validators.ts";
import { parseCustomValues, prepareMasterCustomValues } from "./customisation.ts";

export interface ItemWithUnit {
  id: string;
  businessId: string;
  sku: string | null;
  name: string;
  description: string | null;
  hsnSac: string | null;
  itemType: "goods" | "service";
  taxability: "taxable" | "exempt" | "nil_rated" | "non_gst";
  gstRateBps: number;
  cessRateBps: number;
  baseUnitId: string;
  unitCode: string;
  unitName: string;
  saleRateTenK: number;
  purchaseRateTenK: number;
  isTaxInclusiveSale: boolean;
  isTaxInclusivePurchase: boolean;
  openingQtyMilli: number;
  openingRateTenK: number;
  openingValuePaise: number;
  currentQtyMilli: number;
  avgCostTenK: number;
  stockValuePaise: number;
  lowStockMilli: number;
  isLowStock: boolean;
  customValues: Record<string, unknown>;
  isActive: boolean;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
}

function getExactStockValuesByItem(db: AppDb, businessId: string): Map<string, number> {
  const rows = db
    .select({
      itemId: stockMovements.itemId,
      val: sql<number>`COALESCE(SUM(CASE WHEN ${stockMovements.qtyMilli} >= 0 THEN ${stockMovements.valuePaise} ELSE -${stockMovements.valuePaise} END), 0)`,
    })
    .from(stockMovements)
    .where(and(eq(stockMovements.businessId, businessId), eq(stockMovements.isReversed, 0)))
    .groupBy(stockMovements.itemId)
    .all();

  const totals = new Map<string, number>();
  for (const r of rows) {
    totals.set(r.itemId, Number(r.val));
  }
  return totals;
}

export function listUnits(db: AppDb, businessId: string) {
  return db
    .select()
    .from(units)
    .where(eq(units.businessId, businessId))
    .orderBy(asc(units.code))
    .all();
}

export function listItems(
  db: AppDb,
  businessId: string,
  filters?: {
    search?: string;
    lowStockOnly?: boolean;
    itemType?: "goods" | "service";
    includeInactive?: boolean;
    limit?: number;
  }
): ItemWithUnit[] {
  return listItemsPaged(db, businessId, {
    search: filters?.search,
    lowStockOnly: filters?.lowStockOnly,
    itemType: filters?.itemType,
    includeInactive: filters?.includeInactive,
    page: 1,
    pageSize: filters?.limit ?? 10_000,
  }).rows;
}

export function listItemsPaged(
  db: AppDb,
  businessId: string,
  filters?: {
    search?: string;
    lowStockOnly?: boolean;
    itemType?: "goods" | "service";
    includeInactive?: boolean;
    page?: number;
    pageSize?: number;
    sort?: "name_asc" | "name_desc" | "qty_asc" | "qty_desc" | "value_desc";
  }
): {
  rows: ItemWithUnit[];
  totalCount: number;
  totalStockValuePaise: number;
  page: number;
  pageSize: number;
  totalPages: number;
} {
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const page = Math.max(1, filters?.page ?? 1);
  const pageSize = Math.max(1, Math.min(10_000, filters?.pageSize ?? 50));
  const offset = (page - 1) * pageSize;

  const whereParts: string[] = ["i.business_id = ?"];
  const params: unknown[] = [businessId];

  if (!filters?.includeInactive) whereParts.push("i.is_active = 1");
  if (filters?.itemType) {
    whereParts.push("i.item_type = ?");
    params.push(filters.itemType);
  }
  if (filters?.lowStockOnly) {
    whereParts.push("i.item_type = 'goods' AND i.low_stock_milli > 0 AND i.current_qty_milli <= i.low_stock_milli");
  }
  const query = filters?.search?.trim().toLowerCase() ?? "";
  if (query) {
    const like = `%${query}%`;
    whereParts.push(
      "(LOWER(i.name) LIKE ? OR LOWER(COALESCE(i.sku, '')) LIKE ? OR LOWER(COALESCE(i.hsn_sac, '')) LIKE ? OR COALESCE(i.custom_search_text, '') LIKE ?)"
    );
    params.push(like, like, like, like);
  }

  const whereSql = whereParts.join(" AND ");
  const aggRow = sqlite
    .prepare(
      `
      SELECT
        COUNT(*) AS cnt,
        COALESCE(SUM(CASE WHEN i.item_type = 'goods' THEN COALESCE(sv.stock_val, 0) ELSE 0 END), 0) AS total_val
      FROM items i
      LEFT JOIN (
        SELECT item_id, SUM(CASE WHEN qty_milli >= 0 THEN value_paise ELSE -value_paise END) AS stock_val
        FROM stock_movements
        WHERE business_id = ? AND is_reversed = 0
        GROUP BY item_id
      ) sv ON sv.item_id = i.id
      WHERE ${whereSql}
      `
    )
    .get(businessId, ...params) as { cnt: number; total_val: number };

  const totalCount = Number(aggRow?.cnt ?? 0);
  const totalStockValuePaise = Number(aggRow?.total_val ?? 0);

  let orderSql = "i.name COLLATE NOCASE ASC";
  if (filters?.sort === "name_desc") orderSql = "i.name COLLATE NOCASE DESC";
  else if (filters?.sort === "qty_asc") orderSql = "i.current_qty_milli ASC, i.name COLLATE NOCASE ASC";
  else if (filters?.sort === "qty_desc") orderSql = "i.current_qty_milli DESC, i.name COLLATE NOCASE ASC";
  else if (filters?.sort === "value_desc") orderSql = "COALESCE(sv.stock_val, 0) DESC, i.name COLLATE NOCASE ASC";

  const rows = sqlite
    .prepare(
      `
      SELECT
        i.*,
        u.code AS unit_code,
        u.name AS unit_name,
        COALESCE(sv.stock_val, 0) AS stock_val
      FROM items i
      INNER JOIN units u ON u.id = i.base_unit_id
      LEFT JOIN (
        SELECT item_id, SUM(CASE WHEN qty_milli >= 0 THEN value_paise ELSE -value_paise END) AS stock_val
        FROM stock_movements
        WHERE business_id = ? AND is_reversed = 0
        GROUP BY item_id
      ) sv ON sv.item_id = i.id
      WHERE ${whereSql}
      ORDER BY ${orderSql}
      LIMIT ? OFFSET ?
      `
    )
    .all(businessId, ...params, pageSize, offset) as Array<Record<string, unknown>>;

  void getExactStockValuesByItem;

  const mapped: ItemWithUnit[] = rows.map((r) => {
    const itemType = r.item_type as "goods" | "service";
    const lowStockMilli = Number(r.low_stock_milli ?? 0);
    const currentQtyMilli = Number(r.current_qty_milli ?? 0);
    return {
      id: String(r.id),
      businessId: String(r.business_id),
      sku: (r.sku as string | null) ?? null,
      name: String(r.name),
      description: (r.description as string | null) ?? null,
      hsnSac: (r.hsn_sac as string | null) ?? null,
      itemType,
      taxability: r.taxability as "taxable" | "exempt" | "nil_rated" | "non_gst",
      gstRateBps: Number(r.gst_rate_bps ?? 0),
      cessRateBps: Number(r.cess_rate_bps ?? 0),
      baseUnitId: String(r.base_unit_id),
      unitCode: String(r.unit_code),
      unitName: String(r.unit_name),
      saleRateTenK: Number(r.sale_rate_ten_k ?? 0),
      purchaseRateTenK: Number(r.purchase_rate_ten_k ?? 0),
      isTaxInclusiveSale: Number(r.is_tax_inclusive_sale) === 1,
      isTaxInclusivePurchase: Number(r.is_tax_inclusive_purchase) === 1,
      openingQtyMilli: Number(r.opening_qty_milli ?? 0),
      openingRateTenK: Number(r.opening_rate_ten_k ?? 0),
      openingValuePaise: Number(r.opening_value_paise ?? 0),
      currentQtyMilli,
      avgCostTenK: Number(r.avg_cost_ten_k ?? 0),
      stockValuePaise: itemType === "goods" ? Number(r.stock_val ?? 0) : 0,
      lowStockMilli,
      isLowStock: itemType === "goods" && lowStockMilli > 0 && currentQtyMilli <= lowStockMilli,
      customValues: parseCustomValues(r.custom_values_json as string | null),
      isActive: Number(r.is_active) === 1,
      isDemo: Number(r.is_demo) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  });

  return {
    rows: mapped,
    totalCount,
    totalStockValuePaise,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
  };
}

export function getItemById(db: AppDb, businessId: string, itemId: string): ItemWithUnit {
  const row = db
    .select({
      item: items,
      unitCode: units.code,
      unitName: units.name,
    })
    .from(items)
    .innerJoin(units, eq(items.baseUnitId, units.id))
    .where(and(eq(items.id, itemId), eq(items.businessId, businessId)))
    .get();

  if (!row) {
    throw new NotFoundError("Item not found");
  }
  const { item, unitCode, unitName } = row;
  let stockValuePaise = 0;
  if (item.itemType === "goods") {
    const movs = db
      .select({
        qtyMilli: stockMovements.qtyMilli,
        valuePaise: stockMovements.valuePaise,
      })
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.businessId, businessId),
          eq(stockMovements.itemId, itemId),
          eq(stockMovements.isReversed, 0)
        )
      )
      .all();
    for (const m of movs) {
      stockValuePaise += m.qtyMilli >= 0 ? m.valuePaise : -m.valuePaise;
    }
  }

  return {
    id: item.id,
    businessId: item.businessId,
    sku: item.sku,
    name: item.name,
    description: item.description,
    hsnSac: item.hsnSac,
    itemType: item.itemType as "goods" | "service",
    taxability: item.taxability as "taxable" | "exempt" | "nil_rated" | "non_gst",
    gstRateBps: item.gstRateBps,
    cessRateBps: item.cessRateBps,
    baseUnitId: item.baseUnitId,
    unitCode,
    unitName,
    saleRateTenK: item.saleRateTenK,
    purchaseRateTenK: item.purchaseRateTenK,
    isTaxInclusiveSale: item.isTaxInclusiveSale === 1,
    isTaxInclusivePurchase: item.isTaxInclusivePurchase === 1,
    openingQtyMilli: item.openingQtyMilli,
    openingRateTenK: item.openingRateTenK,
    openingValuePaise: item.openingValuePaise,
    currentQtyMilli: item.currentQtyMilli,
    avgCostTenK: item.avgCostTenK,
    stockValuePaise,
    lowStockMilli: item.lowStockMilli,
    isLowStock:
      item.itemType === "goods" &&
      item.lowStockMilli > 0 &&
      item.currentQtyMilli <= item.lowStockMilli,
    customValues: parseCustomValues(item.customValuesJson),
    isActive: item.isActive === 1,
    isDemo: item.isDemo === 1,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/** B9: two items cannot have the same name (ignoring capitals and spacing). */
function assertItemNameFree(db: AppDb, businessId: string, name: string, exceptItemId: string | null): void {
  const norm = name.trim().toLowerCase().replace(/\s+/g, " ");
  const same = db
    .select({ id: items.id, name: items.name })
    .from(items)
    .where(eq(items.businessId, businessId))
    .all()
    .find((i) => i.id !== exceptItemId && i.name.trim().toLowerCase().replace(/\s+/g, " ") === norm);
  if (same) throw new ConflictError(`An item named "${same.name}" already exists. Give this one a different name, or use the existing item.`);
}

export function createItem(
  db: AppDb,
  businessId: string,
  input: ItemInput,
  options?: { actorName?: string; isDemo?: boolean }
): ItemWithUnit {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const unit = tdb
      .select()
      .from(units)
      .where(and(eq(units.id, input.baseUnitId), eq(units.businessId, businessId)))
      .get();
    if (!unit) {
      throw new ValidationError("Selected unit does not exist.");
    }
    assertItemNameFree(tdb, businessId, input.name, null);

    const now = new Date().toISOString();
    const itemId = newId("itm");
    const isGoods = input.itemType === "goods";
    const openingQtyMilli = isGoods ? input.openingQtyMilli : 0;
    const openingRateTenK = isGoods ? input.openingRateTenK : 0;
    const openingValuePaise =
      isGoods && openingQtyMilli > 0
        ? qtyTimesRateToPaise(openingQtyMilli, openingRateTenK)
        : 0;

    tdb
      .insert(items)
      .values({
        id: itemId,
        businessId,
        sku: input.sku ?? null,
        name: input.name,
        description: input.description ?? null,
        hsnSac: input.hsnSac ?? null,
        itemType: input.itemType,
        taxability: input.taxability,
        gstRateBps: input.taxability === "taxable" ? input.gstRateBps : 0,
        cessRateBps: input.taxability === "taxable" ? input.cessRateBps : 0,
        baseUnitId: input.baseUnitId,
        saleRateTenK: input.saleRateTenK,
        purchaseRateTenK: input.purchaseRateTenK,
        isTaxInclusiveSale: input.isTaxInclusiveSale ? 1 : 0,
        isTaxInclusivePurchase: input.isTaxInclusivePurchase ? 1 : 0,
        openingQtyMilli,
        openingRateTenK,
        openingValuePaise,
        currentQtyMilli: openingQtyMilli,
        avgCostTenK: openingRateTenK,
        lowStockMilli: isGoods ? input.lowStockMilli : 0,
        ...(input.customValues !== undefined
          ? (() => {
              const c = prepareMasterCustomValues(tdb, businessId, "item", input.customValues);
              return { customValuesJson: c.json, customSearchText: c.searchText };
            })()
          : {}),
        isActive: input.isActive ? 1 : 0,
        isDemo: options?.isDemo ? 1 : 0,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    // Seed opening stock movement (and balanced journal entry) when opening qty > 0
    if (isGoods && openingQtyMilli > 0) {
      let openingDate = input.openingDate ?? null;
      if (!openingDate) {
        const currentFy = tdb
          .select({ startDate: financialYears.startDate })
          .from(financialYears)
          .where(and(eq(financialYears.businessId, businessId), eq(financialYears.isCurrent, 1)))
          .get();
        openingDate = currentFy?.startDate ?? getIndianFinancialYearDates(new Date()).startDate;
      }

      let openingVoucherId: string | null = null;
      if (openingValuePaise > 0) {
        const stockAcc = getAccountByCode(tdb, businessId, "STOCK");
        const openingEqAcc = getAccountByCode(tdb, businessId, "OPENING_BALANCE_EQUITY");
        const openingVoucher = postJournalVoucher(tdb, {
          businessId,
          voucherType: "journal",
          voucherDate: openingDate,
          sourceType: "opening",
          narration: `Opening stock: ${input.name}`,
          actorName: options?.actorName ?? "Owner",
          isDemo: options?.isDemo,
          lines: [
            { accountId: stockAcc.id, debitPaise: openingValuePaise, creditPaise: 0 },
            { accountId: openingEqAcc.id, debitPaise: 0, creditPaise: openingValuePaise },
          ],
        });
        openingVoucherId = openingVoucher.id;
      }

      tdb
        .insert(stockMovements)
        .values({
          id: newId("smv"),
          businessId,
          itemId,
          voucherId: openingVoucherId,
          movementType: "opening",
          movementDate: openingDate,
          movementSeq: 0,
          qtyMilli: openingQtyMilli,
          unitRateTenK: openingRateTenK,
          valuePaise: openingValuePaise,
          runningQtyMilli: openingQtyMilli,
          runningValuePaise: openingValuePaise,
          runningAvgCostTenK: openingRateTenK,
          cogsPaise: 0,
          isReversed: 0,
          isDemo: options?.isDemo ? 1 : 0,
          createdAt: now,
        })
        .run();
      // Opening stock is stock like any other: it is entered in the item's tracked stock too.
      settleItem(sqliteOf(tdb), businessId, itemId);
    }

    writeAuditLog(tdb, {
      businessId,
      entityType: "item",
      entityId: itemId,
      action: "create",
      actorName: options?.actorName ?? "Owner",
      newValue: { ...input, openingValuePaise },
    });

    return getItemById(tdb, businessId, itemId);
  });
}

export function updateItem(
  db: AppDb,
  businessId: string,
  itemId: string,
  input: Partial<ItemInput>,
  options?: { actorName?: string; unitConversionFactor?: number }
): ItemWithUnit {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const existing = tdb
      .select()
      .from(items)
      .where(and(eq(items.id, itemId), eq(items.businessId, businessId)))
      .get();
    if (!existing) {
      throw new NotFoundError("Item not found");
    }

    // B9: goods that are in stock cannot become a service (the stock would vanish from the stock list while its value stays in the books).
    if (input.itemType === "service" && existing.itemType === "goods" && existing.currentQtyMilli !== 0) {
      throw new ValidationError(`${existing.name} has stock (${Math.round(existing.currentQtyMilli) / 1000}). Bring its stock to zero with a stock adjustment before changing it to a service.`);
    }
    if (input.name !== undefined) assertItemNameFree(tdb, businessId, input.name, itemId);
    // B9: opening stock is part of the stock history; once anything else has moved, it is corrected with a stock adjustment.
    if (
      (input.openingQtyMilli !== undefined && input.openingQtyMilli !== existing.openingQtyMilli) ||
      (input.openingRateTenK !== undefined && input.openingRateTenK !== existing.openingRateTenK)
    ) {
      const moved = tdb.select({ id: stockMovements.id }).from(stockMovements).where(and(eq(stockMovements.itemId, itemId), ne(stockMovements.movementType, "opening"))).limit(1).get();
      if (moved) throw new ValidationError(`${existing.name} already has purchases, sales or adjustments, so its opening stock cannot be changed here. Use a stock adjustment to correct the quantity.`);
    }

    // P7: Refuse changing base unit once stock movements exist unless a positive conversion factor is supplied
    const changingUnit = Boolean(input.baseUnitId && input.baseUnitId !== existing.baseUnitId);
    let convertedOpeningQty = existing.openingQtyMilli;
    let convertedOpeningRate = existing.openingRateTenK;
    let convertedCurrentQty = existing.currentQtyMilli;
    let convertedAvgCost = existing.avgCostTenK;
    let convertedSaleRate = input.saleRateTenK ?? existing.saleRateTenK;
    let convertedPurchaseRate = input.purchaseRateTenK ?? existing.purchaseRateTenK;
    let convertedLowStock = input.lowStockMilli ?? existing.lowStockMilli;

    if (changingUnit) {
      const targetUnit = tdb
        .select()
        .from(units)
        .where(and(eq(units.id, input.baseUnitId!), eq(units.businessId, businessId)))
        .get();
      if (!targetUnit) {
        throw new ValidationError("Selected unit does not exist.");
      }
      const movs = tdb
        .select()
        .from(stockMovements)
        .where(and(eq(stockMovements.businessId, businessId), eq(stockMovements.itemId, itemId)))
        .all();
      if (movs.length > 0) {
        const factor = options?.unitConversionFactor;
        if (!factor || !Number.isFinite(factor) || factor <= 0) {
          throw new ValidationError(
            "Cannot change the base unit after stock movements exist. Enter a positive conversion factor (new units per 1 old unit) to convert history."
          );
        }
        // Express factor as exact rational factorMilli = round(factor * 1_000_000) / 1_000_000
        const scale = 1_000_000n;
        const factorNum = BigInt(Math.round(factor * 1_000_000));
        if (factorNum <= 0n) {
          throw new ValidationError("Conversion factor must be greater than zero.");
        }
        const scaleQty = (q: number) => roundHalfUpDiv(BigInt(q) * factorNum, scale);
        const scaleRate = (r: number) => (r === 0 ? 0 : roundHalfUpDiv(BigInt(r) * scale, factorNum));

        for (const m of movs) {
          tdb
            .update(stockMovements)
            .set({
              qtyMilli: scaleQty(m.qtyMilli),
              unitRateTenK: scaleRate(m.unitRateTenK),
              runningQtyMilli: scaleQty(m.runningQtyMilli),
              runningAvgCostTenK: scaleRate(m.runningAvgCostTenK),
            })
            .where(eq(stockMovements.id, m.id))
            .run();
        }

        const vLines = tdb
          .select({ id: voucherLines.id, qtyMilli: voucherLines.qtyMilli, rateTenK: voucherLines.rateTenK })
          .from(voucherLines)
          .where(eq(voucherLines.itemId, itemId))
          .all();
        for (const vl of vLines) {
          tdb
            .update(voucherLines)
            .set({
              qtyMilli: scaleQty(vl.qtyMilli),
              rateTenK: scaleRate(vl.rateTenK),
              unitId: input.baseUnitId!,
            })
            .where(eq(voucherLines.id, vl.id))
            .run();
        }

        convertedOpeningQty = scaleQty(existing.openingQtyMilli);
        convertedOpeningRate = scaleRate(existing.openingRateTenK);
        convertedCurrentQty = scaleQty(existing.currentQtyMilli);
        convertedAvgCost = scaleRate(existing.avgCostTenK);
        if (input.saleRateTenK === undefined) convertedSaleRate = scaleRate(existing.saleRateTenK);
        if (input.purchaseRateTenK === undefined) convertedPurchaseRate = scaleRate(existing.purchaseRateTenK);
        if (input.lowStockMilli === undefined) convertedLowStock = scaleQty(existing.lowStockMilli);
      }
    }

    const nextTaxability = input.taxability ?? (existing.taxability as "taxable" | "exempt" | "nil_rated" | "non_gst");
    const nextValues = {
      sku: input.sku !== undefined ? input.sku : existing.sku,
      name: input.name ?? existing.name,
      description: input.description !== undefined ? input.description : existing.description,
      hsnSac: input.hsnSac !== undefined ? input.hsnSac : existing.hsnSac,
      itemType: input.itemType ?? existing.itemType,
      taxability: nextTaxability,
      gstRateBps:
        nextTaxability === "taxable" ? (input.gstRateBps ?? existing.gstRateBps) : 0,
      cessRateBps:
        nextTaxability === "taxable" ? (input.cessRateBps ?? existing.cessRateBps) : 0,
      baseUnitId: input.baseUnitId ?? existing.baseUnitId,
      saleRateTenK: convertedSaleRate,
      purchaseRateTenK: convertedPurchaseRate,
      openingQtyMilli: convertedOpeningQty,
      openingRateTenK: convertedOpeningRate,
      currentQtyMilli: convertedCurrentQty,
      avgCostTenK: convertedAvgCost,
      isTaxInclusiveSale:
        input.isTaxInclusiveSale !== undefined
          ? input.isTaxInclusiveSale
            ? 1
            : 0
          : existing.isTaxInclusiveSale,
      isTaxInclusivePurchase:
        input.isTaxInclusivePurchase !== undefined
          ? input.isTaxInclusivePurchase
            ? 1
            : 0
          : existing.isTaxInclusivePurchase,
      lowStockMilli: convertedLowStock,
      ...(input.customValues !== undefined
        ? (() => {
            const c = prepareMasterCustomValues(tdb, businessId, "item", input.customValues);
            return { customValuesJson: c.json, customSearchText: c.searchText };
          })()
        : {}),
      isActive: input.isActive !== undefined ? (input.isActive ? 1 : 0) : existing.isActive,
      updatedAt: new Date().toISOString(),
    };

    tdb.update(items).set(nextValues).where(eq(items.id, itemId)).run();

    writeAuditLog(tdb, {
      businessId,
      entityType: "item",
      entityId: itemId,
      action: "alter",
      actorName: options?.actorName ?? "Owner",
      oldValue: existing,
      newValue: {
        ...nextValues,
        ...(changingUnit && options?.unitConversionFactor
          ? { unitConversionFactor: options.unitConversionFactor }
          : {}),
      },
    });

    return getItemById(tdb, businessId, itemId);
  });
}

/**
 * Manual stock adjustment with reason.
 * Creates an adjustment record, a stock movement (triggering deterministic WAC recalculation
 * for any later movements), and posts a balanced journal entry:
 * - Increase: Dr Stock-in-Hand / Cr Inventory Adjustment
 * - Decrease: Dr Inventory Adjustment / Cr Stock-in-Hand
 */
export function recordStockAdjustment(
  db: AppDb,
  businessId: string,
  itemId: string,
  input: StockAdjustmentInput,
  options?: {
    actorName?: string;
    confirmNegativeStock?: boolean;
    confirmUnusualDate?: boolean;
    valueAtUsualCost?: boolean;
    /** The item's tracked values for this stock (lot, numbers, kind, place...), by field key. */
    tracked?: Record<string, unknown> | null;
    allowExpired?: boolean;
  }
) {
  return db.transaction((tx) => {
    const tdb = tx as unknown as AppDb;
    const item = tdb
      .select()
      .from(items)
      .where(and(eq(items.id, itemId), eq(items.businessId, businessId)))
      .get();
    if (!item) {
      throw new NotFoundError("Item not found");
    }
    if (item.itemType !== "goods") {
      throw new ValidationError("Stock adjustments apply only to goods, not services.");
    }
    if (typeof input.qtyMilli !== "number" || !Number.isInteger(input.qtyMilli) || input.qtyMilli <= 0) throw new ValidationError("Enter the quantity to add or remove as a number greater than zero.");
    if (typeof input.rateTenK !== "number" || !Number.isInteger(input.rateTenK) || input.rateTenK < 0) throw new ValidationError("Enter the cost of each unit as a number, zero or more.");

    assertPeriodOpen(tdb, businessId, input.adjustmentDate);
    // B9: an adjustment dated far from today asks first, as a bill does.
    assertVoucherDateAllowed(tdb, businessId, input.adjustmentDate, { enforceUnusualDate: true, confirmUnusualDate: options?.confirmUnusualDate });
    // B9: stock added must say what it cost; it is never valued silently.
    if (input.adjustmentType === "increase" && !(input.rateTenK > 0) && !options?.valueAtUsualCost) {
      const usual = item.avgCostTenK > 0 ? item.avgCostTenK : item.purchaseRateTenK;
      const err = new ConflictError(
        usual > 0
          ? `Enter what each unit of ${item.name} cost. If left empty it will be valued at its usual cost of Rs ${(usual / 10000).toFixed(2)} each, which adds Rs ${((input.qtyMilli / 1000) * (usual / 10000)).toFixed(2)} to the value of your stock. Confirm to use that.`
          : `Enter what each unit of ${item.name} cost, so the added stock has a value.`
      );
      (err as unknown as { code: string }).code = "ADJUSTMENT_RATE_CONFIRM";
      throw err;
    }

    // P6: Stock adjustments follow the business's negative-stock policy (warn/block/allow)
    if (input.adjustmentType === "decrease") {
      const projectedQty = item.currentQtyMilli - input.qtyMilli;
      if (projectedQty < 0) {
        const biz = tdb
          .select({ negativeStockPolicy: businesses.negativeStockPolicy })
          .from(businesses)
          .where(eq(businesses.id, businessId))
          .get();
        const policy = biz?.negativeStockPolicy ?? "warn";
        if (policy === "block") {
          throw new ValidationError(
            `Not enough stock for ${item.name}. Negative stock is blocked in Settings.`
          );
        }
        if (policy === "warn" && !options?.confirmNegativeStock) {
          const err = new ConflictError(
            `This adjustment will take ${item.name} into negative stock. Confirm to continue.`
          );
          (err as unknown as { code: string }).code = "NEGATIVE_STOCK_WARN";
          throw err;
        }
      }
    }

    const rateTenK =
      input.adjustmentType === "increase"
        ? input.rateTenK > 0
          ? input.rateTenK
          : item.avgCostTenK > 0
            ? item.avgCostTenK
            : item.purchaseRateTenK
        : item.avgCostTenK > 0
          ? item.avgCostTenK
          : input.rateTenK;

    const signedQtyMilli = input.adjustmentType === "increase" ? input.qtyMilli : -input.qtyMilli;
    const valuePaise =
      input.adjustmentType === "increase"
        ? qtyTimesRateToPaise(input.qtyMilli, rateTenK)
        : computeOutwardValuePaise(input.qtyMilli, rateTenK);

    // Optional balanced journal entry when adjustment has monetary value
    let voucherId: string | null = null;
    if (valuePaise > 0) {
      const stockAcc = getAccountByCode(tdb, businessId, "STOCK");
      const adjAcc = getAccountByCode(tdb, businessId, "STOCK_ADJ");

      const voucher = postJournalVoucher(tdb, {
        businessId,
        voucherType: "journal",
        voucherDate: input.adjustmentDate,
        narration: `Stock ${input.adjustmentType} (${item.name}): ${input.reason}`,
        actorName: options?.actorName ?? "Owner",
        lines:
          input.adjustmentType === "increase"
            ? [
                { accountId: stockAcc.id, debitPaise: valuePaise, creditPaise: 0 },
                { accountId: adjAcc.id, debitPaise: 0, creditPaise: valuePaise },
              ]
            : [
                { accountId: adjAcc.id, debitPaise: valuePaise, creditPaise: 0 },
                { accountId: stockAcc.id, debitPaise: 0, creditPaise: valuePaise },
              ],
      });
      voucherId = voucher.id;
    }

    const now = new Date().toISOString();
    const adjustmentId = newId("sadj");

    tdb
      .insert(stockAdjustments)
      .values({
        id: adjustmentId,
        businessId,
        itemId,
        adjustmentDate: input.adjustmentDate,
        adjustmentType: input.adjustmentType,
        qtyMilli: input.qtyMilli,
        rateTenK,
        valuePaise,
        reason: input.reason,
        voucherId,
        createdBy: options?.actorName ?? "Owner",
        isDemo: 0,
        createdAt: now,
      })
      .run();

    if (options?.tracked && Object.keys(options.tracked).length > 0) {
      const sq = sqliteOf(tdb);
      sq.prepare("UPDATE stock_adjustments SET tracked_json = ? WHERE id = ?").run(JSON.stringify(sourceFromValues(loadTrackedFields(sq, businessId), options.tracked)), adjustmentId);
    }

    // Determine next sequence for same date
    const existingSameDate = tdb
      .select({ seq: stockMovements.movementSeq })
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.businessId, businessId),
          eq(stockMovements.itemId, itemId),
          eq(stockMovements.movementDate, input.adjustmentDate)
        )
      )
      .all();
    const nextSeq = existingSameDate.reduce((max, r) => Math.max(max, r.seq), 0) + 1;

    tdb
      .insert(stockMovements)
      .values({
        id: newId("smv"),
        businessId,
        itemId,
        voucherId,
        adjustmentId,
        movementType: input.adjustmentType === "increase" ? "adjustment_in" : "adjustment_out",
        movementDate: input.adjustmentDate,
        movementSeq: nextSeq,
        qtyMilli: signedQtyMilli,
        unitRateTenK: rateTenK,
        valuePaise,
        runningQtyMilli: 0,
        runningValuePaise: 0,
        runningAvgCostTenK: 0,
        cogsPaise: 0,
        isReversed: 0,
        isDemo: 0,
        createdAt: now,
      })
      .run();

    const recalc = recalculateAndPersistItemStock(tdb, businessId, itemId, {
      confirmNegativeStock: options?.confirmNegativeStock,
      allowExpired: options?.allowExpired,
      fromDate: input.adjustmentDate,
    });
    syncStockJournalLinesForItem(tdb, businessId, itemId, recalc.changedVoucherIds);

    writeAuditLog(tdb, {
      businessId,
      entityType: "stock_adjustment",
      entityId: adjustmentId,
      action: "create",
      actorName: options?.actorName ?? "Owner",
      newValue: { itemId, ...input, rateTenK, valuePaise, voucherId },
      reason: input.reason,
    });

    return {
      item: getItemById(tdb, businessId, itemId),
      adjustmentId,
      voucherId,
      hasNegativeStock: recalc.hasNegativeStock,
    };
  });
}

export function getItemStockLedger(
  db: AppDb,
  businessId: string,
  itemId: string
) {
  const item = getItemById(db, businessId, itemId);
  const movements = db
    .select()
    .from(stockMovements)
    .where(and(eq(stockMovements.businessId, businessId), eq(stockMovements.itemId, itemId)))
    .orderBy(
      asc(stockMovements.movementDate),
      asc(stockMovements.movementSeq),
      asc(stockMovements.id)
    )
    .all();

  const adjustments = db
    .select()
    .from(stockAdjustments)
    .where(and(eq(stockAdjustments.businessId, businessId), eq(stockAdjustments.itemId, itemId)))
    .all();
  const reasonByAdjId = new Map(adjustments.map((a) => [a.id, a.reason]));

  return {
    item,
    movements: movements.map((m) => ({
      id: m.id,
      date: m.movementDate,
      movementType: m.movementType,
      qtyMilli: m.qtyMilli,
      unitRateTenK: m.unitRateTenK,
      valuePaise: m.valuePaise,
      runningQtyMilli: m.runningQtyMilli,
      runningValuePaise: m.runningValuePaise,
      runningAvgCostTenK: m.runningAvgCostTenK,
      cogsPaise: m.cogsPaise,
      isReversed: m.isReversed === 1,
      voucherId: m.voucherId,
      reason: m.adjustmentId ? (reasonByAdjId.get(m.adjustmentId) ?? null) : null,
    })),
  };
}

/**
 * One-off repair script for Fix 1 (perpetual inventory accounting).
 *
 * Pure relative imports so it runs directly under:
 *   node --experimental-strip-types scripts/repair-perpetual-inventory.ts [path-to-db]
 *
 * Reposts existing pre-Fix-1 journals under perpetual inventory rules:
 * 1. Opening stock movements without a voucher -> Dr Stock-in-Hand / Cr Opening Balance Equity
 * 2. Live purchase vouchers with goods lines -> Dr Stock-in-Hand (goods) instead of Purchases
 * 3. Live debit note (purchase return) vouchers with goods lines -> Cr Stock-in-Hand (goods) instead of Purchase Returns
 * 4. Live credit note (sales return) movements -> reset rate to original sale cost (if referenced) or 0 (avg cost), never selling price
 * 5. Recalculates weighted-average stock timelines for every goods item and re-syncs all COGS / return / adjustment journals
 * 6. Prints before/after verification of Invariants 1, 2 and 4.
 */
import crypto from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { createDatabase, type AppDb } from "../src/db/index.ts";
import { auditLogs, businesses, financialYears } from "../src/db/schema/core.ts";
import {
  accountGroups,
  accounts,
  journalLines,
  voucherLines,
  voucherSeries,
  vouchers,
} from "../src/db/schema/accounting.ts";
import { items, stockMovements } from "../src/db/schema/inventory.ts";
import { roundHalfUpDiv } from "../src/lib/accounting/money.ts";
import { recalculateStockTimeline, type StockMovementType } from "../src/lib/accounting/stock.ts";

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function getOrCreateAccount(db: AppDb, businessId: string, code: string) {
  const existing = db
    .select()
    .from(accounts)
    .where(and(eq(accounts.businessId, businessId), eq(accounts.code, code)))
    .get();
  if (existing) return existing;

  if (code === "OPENING_BALANCE_EQUITY") {
    const capGroup = db
      .select()
      .from(accountGroups)
      .where(and(eq(accountGroups.businessId, businessId), eq(accountGroups.code, "CAPITAL")))
      .get();
    if (!capGroup) throw new Error(`CAPITAL group missing for business ${businessId}`);
    const now = new Date().toISOString();
    const id = newId("acc");
    db.insert(accounts)
      .values({
        id,
        businessId,
        groupId: capGroup.id,
        code: "OPENING_BALANCE_EQUITY",
        name: "Opening Balance Equity",
        openingBalancePaise: 0,
        openingBalanceSide: "cr",
        isSystem: 1,
        isPartyLedger: 0,
        isBankAccount: 0,
        isActive: 1,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return db.select().from(accounts).where(eq(accounts.id, id)).get()!;
  }
  throw new Error(`Required account "${code}" missing for business ${businessId}`);
}

function ensureFy(db: AppDb, businessId: string, isoDate: string) {
  const all = db
    .select()
    .from(financialYears)
    .where(eq(financialYears.businessId, businessId))
    .all();
  const match = all.find((f) => isoDate >= f.startDate && isoDate <= f.endDate);
  if (match) return match;
  const current = all.find((f) => f.isCurrent === 1) ?? all[0];
  if (current) return current;
  throw new Error(`No financial year found for business ${businessId}`);
}

function nextJournalNumber(db: AppDb, businessId: string, fyId: string): { seriesId: string | null; number: string } {
  const series = db
    .select()
    .from(voucherSeries)
    .where(
      and(
        eq(voucherSeries.businessId, businessId),
        eq(voucherSeries.voucherType, "journal"),
        eq(voucherSeries.isDefault, 1)
      )
    )
    .get();
  if (!series) {
    return { seriesId: null, number: `JRN/REP-${crypto.randomBytes(3).toString("hex").toUpperCase()}` };
  }
  let candidate = series.nextNumber;
  let formatted = "";
  for (let i = 0; i < 500; i++) {
    formatted = `${series.prefix}${String(candidate).padStart(series.padding, "0")}${series.suffix}`;
    const clash = db
      .select({ id: vouchers.id })
      .from(vouchers)
      .where(
        and(
          eq(vouchers.businessId, businessId),
          eq(vouchers.voucherType, "journal"),
          eq(vouchers.financialYearId, fyId),
          eq(vouchers.voucherNumber, formatted)
        )
      )
      .get();
    if (!clash) break;
    candidate += 1;
  }
  db.update(voucherSeries).set({ nextNumber: candidate + 1 }).where(eq(voucherSeries.id, series.id)).run();
  return { seriesId: series.id, number: formatted };
}

interface InvariantSnapshot {
  tbDebitPaise: number;
  tbCreditPaise: number;
  stockLedgerDrPaise: number;
  stockSummaryPaise: number;
  grossProfitPaise: number;
  expectedGrossProfitPaise: number;
}

function measureInvariants(db: AppDb, businessId: string): InvariantSnapshot {
  const allAccs = db.select().from(accounts).where(eq(accounts.businessId, businessId)).all();
  const allGroups = db.select().from(accountGroups).where(eq(accountGroups.businessId, businessId)).all();
  const groupById = new Map(allGroups.map((g) => [g.id, g]));
  const accByCode = new Map(allAccs.map((a) => [a.code, a]));

  const jlRows = db.select().from(journalLines).where(eq(journalLines.businessId, businessId)).all();
  const netByAcc = new Map<string, number>();
  for (const a of allAccs) {
    const open = a.openingBalanceSide === "dr" ? a.openingBalancePaise : -a.openingBalancePaise;
    netByAcc.set(a.id, open);
  }
  for (const jl of jlRows) {
    netByAcc.set(jl.accountId, (netByAcc.get(jl.accountId) ?? 0) + jl.debitPaise - jl.creditPaise);
  }

  let tbDebitPaise = 0;
  let tbCreditPaise = 0;
  let grossProfitPaise = 0;
  for (const a of allAccs) {
    const net = netByAcc.get(a.id) ?? 0;
    if (net > 0) tbDebitPaise += net;
    else if (net < 0) tbCreditPaise += -net;

    const grp = groupById.get(a.groupId);
    if (grp && grp.affectsGrossProfit === 1) {
      if (grp.nature === "income") grossProfitPaise += -net;
      else if (grp.nature === "expense") grossProfitPaise -= net;
    }
  }

  const stockAcc = accByCode.get("STOCK");
  const stockLedgerDrPaise = stockAcc ? (netByAcc.get(stockAcc.id) ?? 0) : 0;

  const activeMovs = db
    .select({
      itemId: stockMovements.itemId,
      qtyMilli: stockMovements.qtyMilli,
      valuePaise: stockMovements.valuePaise,
    })
    .from(stockMovements)
    .where(and(eq(stockMovements.businessId, businessId), eq(stockMovements.isReversed, 0)))
    .all();
  const goodsIds = new Set(
    db
      .select({ id: items.id, itemType: items.itemType })
      .from(items)
      .where(eq(items.businessId, businessId))
      .all()
      .filter((i) => i.itemType === "goods")
      .map((i) => i.id)
  );
  let stockSummaryPaise = 0;
  for (const m of activeMovs) {
    if (!goodsIds.has(m.itemId)) continue;
    stockSummaryPaise += m.qtyMilli >= 0 ? m.valuePaise : -m.valuePaise;
  }

  const netCr = (code: string) => {
    const a = accByCode.get(code);
    return a ? -(netByAcc.get(a.id) ?? 0) : 0;
  };
  const netDr = (code: string) => {
    const a = accByCode.get(code);
    return a ? (netByAcc.get(a.id) ?? 0) : 0;
  };
  const expectedGrossProfitPaise =
    netCr("SALES_TAXABLE") + netCr("SALES_EXEMPT") - netDr("SALES_RETURN") - netDr("COGS");

  return {
    tbDebitPaise,
    tbCreditPaise,
    stockLedgerDrPaise,
    stockSummaryPaise,
    grossProfitPaise,
    expectedGrossProfitPaise,
  };
}

function fmtRs(paise: number): string {
  return `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function repairDatabaseForPerpetualInventory(db: AppDb) {
  const bizList = db.select().from(businesses).all();
  const report = [];

  for (const biz of bizList) {
    const before = measureInvariants(db, biz.id);
    let openingVouchersCreated = 0;
    let purchasesReposted = 0;
    let debitNotesReposted = 0;
    let salesReturnsNormalized = 0;
    let itemsRecalculated = 0;

    db.transaction((tx) => {
      const tdb = tx as unknown as AppDb;
      const stockAcc = getOrCreateAccount(tdb, biz.id, "STOCK");
      const openingEqAcc = getOrCreateAccount(tdb, biz.id, "OPENING_BALANCE_EQUITY");
      const cogsAcc = getOrCreateAccount(tdb, biz.id, "COGS");
      const adjAcc = getOrCreateAccount(tdb, biz.id, "STOCK_ADJ");
      const purchTaxableAcc = getOrCreateAccount(tdb, biz.id, "PURCHASE_TAXABLE");
      const purchExemptAcc = getOrCreateAccount(tdb, biz.id, "PURCHASE_EXEMPT");
      const purchReturnAcc = getOrCreateAccount(tdb, biz.id, "PURCHASE_RETURN");

      const allItems = tdb.select().from(items).where(eq(items.businessId, biz.id)).all();
      const itemMap = new Map(allItems.map((i) => [i.id, i]));
      const now = new Date().toISOString();

      // 1. Opening stock movements without a journal voucher
      const openingMovs = tdb
        .select()
        .from(stockMovements)
        .where(
          and(
            eq(stockMovements.businessId, biz.id),
            eq(stockMovements.movementType, "opening"),
            eq(stockMovements.isReversed, 0)
          )
        )
        .all();

      for (const m of openingMovs) {
        if (m.voucherId || m.valuePaise <= 0) continue;
        const item = itemMap.get(m.itemId);
        const fy = ensureFy(tdb, biz.id, m.movementDate);
        const num = nextJournalNumber(tdb, biz.id, fy.id);
        const voucherId = newId("vch");
        const narration = `Opening stock: ${item?.name ?? m.itemId}`;

        tdb
          .insert(vouchers)
          .values({
            id: voucherId,
            businessId: biz.id,
            financialYearId: fy.id,
            seriesId: num.seriesId,
            voucherType: "journal",
            voucherNumber: num.number,
            voucherDate: m.movementDate,
            subtotalPaise: m.valuePaise,
            taxableTotalPaise: m.valuePaise,
            grandTotalPaise: m.valuePaise,
            status: "posted",
            narration,
            sourceType: "opening",
            isDemo: m.isDemo,
            createdBy: "Repair Script",
            createdAt: now,
            updatedAt: now,
          })
          .run();

        tdb
          .insert(journalLines)
          .values([
            {
              id: newId("jnl"),
              businessId: biz.id,
              voucherId,
              accountId: stockAcc.id,
              partyId: null,
              lineDate: m.movementDate,
              debitPaise: m.valuePaise,
              creditPaise: 0,
              narration,
              isReversal: 0,
              createdAt: now,
            },
            {
              id: newId("jnl"),
              businessId: biz.id,
              voucherId,
              accountId: openingEqAcc.id,
              partyId: null,
              lineDate: m.movementDate,
              debitPaise: 0,
              creditPaise: m.valuePaise,
              narration,
              isReversal: 0,
              createdAt: now,
            },
          ])
          .run();

        tdb.update(stockMovements).set({ voucherId }).where(eq(stockMovements.id, m.id)).run();
        tdb
          .insert(auditLogs)
          .values({
            id: newId("aud"),
            businessId: biz.id,
            entityType: "voucher",
            entityId: voucherId,
            action: "create",
            actorName: "Repair Script",
            reason: "Fix 1 opening stock journal backfill",
            newValueJson: JSON.stringify({ itemId: m.itemId, valuePaise: m.valuePaise }),
            createdAt: now,
          })
          .run();
        openingVouchersCreated += 1;
      }

      // 2. Repost live purchases (goods lines -> Dr Stock-in-Hand)
      const livePurchases = tdb
        .select()
        .from(vouchers)
        .where(
          and(
            eq(vouchers.businessId, biz.id),
            eq(vouchers.voucherType, "purchase"),
            eq(vouchers.status, "posted")
          )
        )
        .all();

      for (const v of livePurchases) {
        const vLines = tdb.select().from(voucherLines).where(eq(voucherLines.voucherId, v.id)).all();
        let goodsTaxable = 0;
        const nonGoodsByAcc = new Map<string, number>();
        for (const l of vLines) {
          if (l.taxableValuePaise <= 0) continue;
          const item = l.itemId ? itemMap.get(l.itemId) : undefined;
          if (item?.itemType === "goods") goodsTaxable += l.taxableValuePaise;
          else {
            const accId = l.accountId ?? purchTaxableAcc.id;
            nonGoodsByAcc.set(accId, (nonGoodsByAcc.get(accId) ?? 0) + l.taxableValuePaise);
          }
        }
        if (goodsTaxable <= 0) continue;

        const existingJl = tdb
          .select()
          .from(journalLines)
          .where(and(eq(journalLines.voucherId, v.id), eq(journalLines.isReversal, 0)))
          .all();
        const oldPurchDr = existingJl.filter(
          (jl) =>
            jl.debitPaise > 0 &&
            (jl.accountId === purchTaxableAcc.id || jl.accountId === purchExemptAcc.id)
        );
        if (oldPurchDr.length === 0) continue;

        const oldPurchDrSum = oldPurchDr.reduce((s, jl) => s + jl.debitPaise, 0);
        const oldStockDr = existingJl
          .filter((jl) => jl.debitPaise > 0 && jl.accountId === stockAcc.id)
          .reduce((s, jl) => s + jl.debitPaise, 0);
        const nonGoodsSum = [...nonGoodsByAcc.values()].reduce((s, n) => s + n, 0);
        if (oldPurchDrSum + oldStockDr !== goodsTaxable + nonGoodsSum) continue;

        for (const jl of oldPurchDr) {
          tdb.delete(journalLines).where(eq(journalLines.id, jl.id)).run();
        }
        const extraStockDr = goodsTaxable - oldStockDr;
        if (extraStockDr > 0) {
          tdb
            .insert(journalLines)
            .values({
              id: newId("jnl"),
              businessId: biz.id,
              voucherId: v.id,
              accountId: stockAcc.id,
              partyId: null,
              lineDate: v.voucherDate,
              debitPaise: extraStockDr,
              creditPaise: 0,
              narration: v.narration ?? `purchase ${v.voucherNumber}`,
              isReversal: 0,
              createdAt: now,
            })
            .run();
        }
        for (const [accId, amt] of nonGoodsByAcc) {
          if (amt <= 0) continue;
          tdb
            .insert(journalLines)
            .values({
              id: newId("jnl"),
              businessId: biz.id,
              voucherId: v.id,
              accountId: accId,
              partyId: null,
              lineDate: v.voucherDate,
              debitPaise: amt,
              creditPaise: 0,
              narration: v.narration ?? `purchase ${v.voucherNumber}`,
              isReversal: 0,
              createdAt: now,
            })
            .run();
        }
        tdb
          .insert(auditLogs)
          .values({
            id: newId("aud"),
            businessId: biz.id,
            entityType: "voucher",
            entityId: v.id,
            action: "alter",
            actorName: "Repair Script",
            reason: "Fix 1 perpetual inventory repost (goods debited to Stock-in-Hand)",
            oldValueJson: JSON.stringify({ purchaseLedgerDebitsPaise: oldPurchDrSum }),
            newValueJson: JSON.stringify({ stockInHandDebitPaise: goodsTaxable, nonGoodsDebitPaise: nonGoodsSum }),
            createdAt: now,
          })
          .run();
        purchasesReposted += 1;
      }

      // 3. Repost live debit notes (goods lines -> Cr Stock-in-Hand)
      const liveDebitNotes = tdb
        .select()
        .from(vouchers)
        .where(
          and(
            eq(vouchers.businessId, biz.id),
            eq(vouchers.voucherType, "debit_note"),
            eq(vouchers.status, "posted")
          )
        )
        .all();

      for (const v of liveDebitNotes) {
        const vLines = tdb.select().from(voucherLines).where(eq(voucherLines.voucherId, v.id)).all();
        let goodsTaxable = 0;
        const nonGoodsByAcc = new Map<string, number>();
        for (const l of vLines) {
          if (l.taxableValuePaise <= 0) continue;
          const item = l.itemId ? itemMap.get(l.itemId) : undefined;
          if (item?.itemType === "goods") goodsTaxable += l.taxableValuePaise;
          else {
            const accId = l.accountId ?? purchReturnAcc.id;
            nonGoodsByAcc.set(accId, (nonGoodsByAcc.get(accId) ?? 0) + l.taxableValuePaise);
          }
        }
        if (goodsTaxable <= 0) continue;

        const existingJl = tdb
          .select()
          .from(journalLines)
          .where(and(eq(journalLines.voucherId, v.id), eq(journalLines.isReversal, 0)))
          .all();
        const oldRetCr = existingJl.filter(
          (jl) => jl.creditPaise > 0 && jl.accountId === purchReturnAcc.id
        );
        if (oldRetCr.length === 0) continue;

        const oldRetCrSum = oldRetCr.reduce((s, jl) => s + jl.creditPaise, 0);
        const oldStockCr = existingJl
          .filter((jl) => jl.creditPaise > 0 && jl.accountId === stockAcc.id)
          .reduce((s, jl) => s + jl.creditPaise, 0);
        const nonGoodsSum = [...nonGoodsByAcc.values()].reduce((s, n) => s + n, 0);
        if (oldRetCrSum + oldStockCr !== goodsTaxable + nonGoodsSum) continue;

        for (const jl of oldRetCr) {
          tdb.delete(journalLines).where(eq(journalLines.id, jl.id)).run();
        }
        const extraStockCr = goodsTaxable - oldStockCr;
        if (extraStockCr > 0) {
          tdb
            .insert(journalLines)
            .values({
              id: newId("jnl"),
              businessId: biz.id,
              voucherId: v.id,
              accountId: stockAcc.id,
              partyId: null,
              lineDate: v.voucherDate,
              debitPaise: 0,
              creditPaise: extraStockCr,
              narration: v.narration ?? `debit note ${v.voucherNumber}`,
              isReversal: 0,
              createdAt: now,
            })
            .run();
        }
        for (const [accId, amt] of nonGoodsByAcc) {
          if (amt <= 0) continue;
          tdb
            .insert(journalLines)
            .values({
              id: newId("jnl"),
              businessId: biz.id,
              voucherId: v.id,
              accountId: accId,
              partyId: null,
              lineDate: v.voucherDate,
              debitPaise: 0,
              creditPaise: amt,
              narration: v.narration ?? `debit note ${v.voucherNumber}`,
              isReversal: 0,
              createdAt: now,
            })
            .run();
        }
        tdb
          .insert(auditLogs)
          .values({
            id: newId("aud"),
            businessId: biz.id,
            entityType: "voucher",
            entityId: v.id,
            action: "alter",
            actorName: "Repair Script",
            reason: "Fix 1 perpetual inventory repost (purchase returns credited to Stock-in-Hand)",
            oldValueJson: JSON.stringify({ purchaseReturnCreditsPaise: oldRetCrSum }),
            newValueJson: JSON.stringify({ stockInHandCreditPaise: goodsTaxable, nonGoodsCreditPaise: nonGoodsSum }),
            createdAt: now,
          })
          .run();
        debitNotesReposted += 1;
      }

      // 4. Normalize sales_return movements (never keep selling price)
      const salesReturnMovs = tdb
        .select()
        .from(stockMovements)
        .where(
          and(
            eq(stockMovements.businessId, biz.id),
            eq(stockMovements.movementType, "sales_return"),
            eq(stockMovements.isReversed, 0)
          )
        )
        .all();

      for (const m of salesReturnMovs) {
        if (!m.voucherId) continue;
        const cn = tdb.select().from(vouchers).where(eq(vouchers.id, m.voucherId)).get();
        if (!cn || cn.status !== "posted") continue;

        let targetRateTenK = 0;
        if (cn.referenceVoucherId) {
          const origSale = tdb
            .select()
            .from(stockMovements)
            .where(
              and(
                eq(stockMovements.businessId, biz.id),
                eq(stockMovements.voucherId, cn.referenceVoucherId),
                eq(stockMovements.itemId, m.itemId),
                eq(stockMovements.movementType, "sale"),
                eq(stockMovements.isReversed, 0)
              )
            )
            .get();
          if (origSale) {
            if (origSale.unitRateTenK > 0) targetRateTenK = origSale.unitRateTenK;
            else if (Math.abs(origSale.qtyMilli) > 0 && origSale.cogsPaise > 0) {
              targetRateTenK = roundHalfUpDiv(
                BigInt(origSale.cogsPaise) * 100000n,
                BigInt(Math.abs(origSale.qtyMilli))
              );
            }
          }
        }
        if (cn.referenceVoucherId && m.unitRateTenK !== targetRateTenK) {
          tdb.update(stockMovements).set({ unitRateTenK: targetRateTenK }).where(eq(stockMovements.id, m.id)).run();
          salesReturnsNormalized += 1;
        }
      }

      // 5. Recalculate every goods item and sync COGS / return / adjustment journals
      const touchedVoucherIds = new Set<string>();
      for (const item of allItems) {
        if (item.itemType !== "goods") continue;
        const rows = tdb
          .select()
          .from(stockMovements)
          .where(and(eq(stockMovements.businessId, biz.id), eq(stockMovements.itemId, item.id)))
          .orderBy(asc(stockMovements.movementDate), asc(stockMovements.movementSeq), asc(stockMovements.id))
          .all();

        const refVoucherById = new Map<string, string | null>();
        const origById = new Map(rows.map((r) => [r.id, r]));
        for (const r of rows) {
          if (r.voucherId) touchedVoucherIds.add(r.voucherId);
          if (r.movementType === "sales_return" && r.voucherId && !refVoucherById.has(r.voucherId)) {
            const cn = tdb
              .select({ ref: vouchers.referenceVoucherId })
              .from(vouchers)
              .where(eq(vouchers.id, r.voucherId))
              .get();
            refVoucherById.set(r.voucherId, cn?.ref ?? null);
          }
        }

        const recalc = recalculateStockTimeline(
          rows.map((r) => {
            const isSalesReturn = r.movementType === "sales_return";
            const hasRefCost = isSalesReturn && Boolean(r.voucherId && refVoucherById.get(r.voucherId));
            return {
              id: r.id,
              movementType: r.movementType as StockMovementType,
              movementDate: r.movementDate,
              movementSeq: r.movementSeq,
              qtyMilli: r.qtyMilli,
              unitRateTenK: isSalesReturn && !hasRefCost ? 0 : r.unitRateTenK,
              valuePaise: r.valuePaise,
              hasRefCost,
              isReversed: r.isReversed === 1,
            };
          })
        );

        for (const snap of recalc.timeline) {
          const orig = origById.get(snap.id);
          if (
            orig &&
            orig.movementType === "sales_return" &&
            !(orig.voucherId && refVoucherById.get(orig.voucherId)) &&
            (orig.unitRateTenK !== snap.unitRateTenK || orig.valuePaise !== snap.valuePaise)
          ) {
            salesReturnsNormalized += 1;
          }
          tdb
            .update(stockMovements)
            .set({
              unitRateTenK: snap.unitRateTenK,
              valuePaise: snap.valuePaise,
              runningQtyMilli: snap.runningQtyMilli,
              runningValuePaise: snap.runningValuePaise,
              runningAvgCostTenK: snap.runningAvgCostTenK,
              cogsPaise: snap.cogsPaise,
            })
            .where(eq(stockMovements.id, snap.id))
            .run();
        }
        tdb
          .update(items)
          .set({ currentQtyMilli: recalc.finalQtyMilli, avgCostTenK: recalc.finalAvgCostTenK, updatedAt: now })
          .where(eq(items.id, item.id))
          .run();
        itemsRecalculated += 1;
      }

      for (const vId of touchedVoucherIds) {
        const v = tdb.select().from(vouchers).where(eq(vouchers.id, vId)).get();
        if (!v || v.status !== "posted") continue;
        const vMovs = tdb
          .select()
          .from(stockMovements)
          .where(and(eq(stockMovements.voucherId, vId), eq(stockMovements.isReversed, 0)))
          .all();
        const existingJl = tdb
          .select()
          .from(journalLines)
          .where(and(eq(journalLines.voucherId, vId), eq(journalLines.isReversal, 0)))
          .all();

        if (v.voucherType === "sales" || v.voucherType === "bill_of_supply") {
          const saleMovs = vMovs.filter((m) => m.movementType === "sale");
          const newCogs = saleMovs.reduce((s, m) => s + m.cogsPaise, 0);
          for (const m of saleMovs) {
            if (m.voucherLineId) {
              tdb.update(voucherLines).set({ cogsPaise: m.cogsPaise }).where(eq(voucherLines.id, m.voucherLineId)).run();
            }
          }
          const cogsDr = existingJl.find((l) => l.accountId === cogsAcc.id && l.debitPaise > 0);
          const stockCr = existingJl.find((l) => l.accountId === stockAcc.id && l.creditPaise > 0);
          if (cogsDr && stockCr && cogsDr.debitPaise !== newCogs) {
            tdb.update(journalLines).set({ debitPaise: newCogs }).where(eq(journalLines.id, cogsDr.id)).run();
            tdb.update(journalLines).set({ creditPaise: newCogs }).where(eq(journalLines.id, stockCr.id)).run();
          } else if (!cogsDr && !stockCr && newCogs > 0) {
            tdb.insert(journalLines).values([
              { id: newId("jnl"), businessId: biz.id, voucherId: vId, accountId: cogsAcc.id, partyId: null, lineDate: v.voucherDate, debitPaise: newCogs, creditPaise: 0, narration: `COGS ${v.voucherNumber}`, isReversal: 0, createdAt: now },
              { id: newId("jnl"), businessId: biz.id, voucherId: vId, accountId: stockAcc.id, partyId: null, lineDate: v.voucherDate, debitPaise: 0, creditPaise: newCogs, narration: `Stock out ${v.voucherNumber}`, isReversal: 0, createdAt: now },
            ]).run();
          }
        } else if (v.voucherType === "credit_note") {
          const retVal = vMovs.filter((m) => m.movementType === "sales_return").reduce((s, m) => s + m.valuePaise, 0);
          const stockDr = existingJl.find((l) => l.accountId === stockAcc.id && l.debitPaise > 0);
          const cogsCr = existingJl.find((l) => l.accountId === cogsAcc.id && l.creditPaise > 0);
          if (stockDr && cogsCr && stockDr.debitPaise !== retVal) {
            tdb.update(journalLines).set({ debitPaise: retVal }).where(eq(journalLines.id, stockDr.id)).run();
            tdb.update(journalLines).set({ creditPaise: retVal }).where(eq(journalLines.id, cogsCr.id)).run();
          } else if (!stockDr && !cogsCr && retVal > 0) {
            tdb.insert(journalLines).values([
              { id: newId("jnl"), businessId: biz.id, voucherId: vId, accountId: stockAcc.id, partyId: null, lineDate: v.voucherDate, debitPaise: retVal, creditPaise: 0, narration: `Sales return stock in ${v.voucherNumber}`, isReversal: 0, createdAt: now },
              { id: newId("jnl"), businessId: biz.id, voucherId: vId, accountId: cogsAcc.id, partyId: null, lineDate: v.voucherDate, debitPaise: 0, creditPaise: retVal, narration: `COGS reversal ${v.voucherNumber}`, isReversal: 0, createdAt: now },
            ]).run();
          }
        } else if (v.voucherType === "journal") {
          const adjOut = vMovs.filter((m) => m.movementType === "adjustment_out");
          if (adjOut.length > 0) {
            const val = adjOut.reduce((s, m) => s + m.valuePaise, 0);
            const adjDr = existingJl.find((l) => l.accountId === adjAcc.id && l.debitPaise > 0);
            const stockCr = existingJl.find((l) => l.accountId === stockAcc.id && l.creditPaise > 0);
            if (adjDr && stockCr && adjDr.debitPaise !== val) {
              tdb.update(journalLines).set({ debitPaise: val }).where(eq(journalLines.id, adjDr.id)).run();
              tdb.update(journalLines).set({ creditPaise: val }).where(eq(journalLines.id, stockCr.id)).run();
            }
          }
        }
      }
    });

    const after = measureInvariants(db, biz.id);
    report.push({
      businessId: biz.id,
      businessName: biz.name,
      openingVouchersCreated,
      purchasesReposted,
      debitNotesReposted,
      salesReturnsNormalized,
      itemsRecalculated,
      before,
      after,
    });
  }

  return report;
}

if (process.argv[1]?.endsWith("repair-perpetual-inventory.ts")) {
  const dbPath = process.argv[2] ?? "./data/app.db";
  const { db, sqlite } = createDatabase(dbPath);
  try {
    const results = repairDatabaseForPerpetualInventory(db);
    for (const r of results) {
      console.log(`Business: ${r.businessName} (${r.businessId})`);
      console.log(`  Opening vouchers created: ${r.openingVouchersCreated}`);
      console.log(`  Purchases reposted:       ${r.purchasesReposted}`);
      console.log(`  Debit notes reposted:     ${r.debitNotesReposted}`);
      console.log(`  Sales returns normalized: ${r.salesReturnsNormalized}`);
      console.log(`  Items recalculated:       ${r.itemsRecalculated}`);
      console.log(
        `  BEFORE: TB Dr=${fmtRs(r.before.tbDebitPaise)} Cr=${fmtRs(r.before.tbCreditPaise)} | Stock Ledger=${fmtRs(r.before.stockLedgerDrPaise)} Summary=${fmtRs(r.before.stockSummaryPaise)} | GP=${fmtRs(r.before.grossProfitPaise)} Expected=${fmtRs(r.before.expectedGrossProfitPaise)}`
      );
      console.log(
        `  AFTER:  TB Dr=${fmtRs(r.after.tbDebitPaise)} Cr=${fmtRs(r.after.tbCreditPaise)} | Stock Ledger=${fmtRs(r.after.stockLedgerDrPaise)} Summary=${fmtRs(r.after.stockSummaryPaise)} | GP=${fmtRs(r.after.grossProfitPaise)} Expected=${fmtRs(r.after.expectedGrossProfitPaise)}`
      );
    }
  } finally {
    sqlite.close();
  }
}

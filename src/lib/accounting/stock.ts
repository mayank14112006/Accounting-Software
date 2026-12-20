import { assertSafeInt, qtyTimesRateToPaise, roundHalfUpDiv } from "./money.ts";

export type StockMovementType =
  | "opening"
  | "purchase"
  | "sale"
  | "sales_return"
  | "purchase_return"
  | "adjustment_in"
  | "adjustment_out"
  | "cancel_reversal";

export interface StockTimelineInput {
  id: string;
  movementType: StockMovementType;
  movementDate: string; // YYYY-MM-DD
  movementSeq: number;
  /** Signed quantity in thousandths (+inward, -outward) */
  qtyMilli: number;
  /**
   * Inward purchase/opening/adjustment-in rate in ten-thousandths of ₹.
   * For `sales_return`: pass the original sale's cost rate when referencing an invoice,
   * or `0` to return at current weighted-average cost.
   */
  unitRateTenK: number;
  /** Explicit unsigned transaction value for inward / purchase_return movements */
  valuePaise?: number;
  /** For `sales_return`: true if unitRateTenK comes from a referenced sale invoice cost */
  hasRefCost?: boolean;
  isReversed?: boolean;
}

export interface StockTimelineOutput extends StockTimelineInput {
  valuePaise: number;
  runningQtyMilli: number;
  runningValuePaise: number;
  runningAvgCostTenK: number;
  cogsPaise: number;
}

/**
 * Compute weighted average cost in ten-thousandths of ₹ from total value (paise)
 * and total quantity (thousandths).
 * Scaling: (valuePaise / 100) / (qtyMilli / 1000) * 10000 = valuePaise * 100000 / qtyMilli
 */
export function computeAvgCostTenK(valuePaise: number, qtyMilli: number): number {
  assertSafeInt(valuePaise, "valuePaise");
  assertSafeInt(qtyMilli, "qtyMilli");
  if (qtyMilli <= 0 || valuePaise <= 0) return 0;
  return roundHalfUpDiv(BigInt(valuePaise) * 100000n, BigInt(qtyMilli));
}

/**
 * Compute outward inventory value / COGS in paise at the given average cost.
 */
export function computeOutwardValuePaise(absQtyMilli: number, avgCostTenK: number): number {
  if (absQtyMilli <= 0 || avgCostTenK <= 0) return 0;
  return qtyTimesRateToPaise(absQtyMilli, avgCostTenK);
}

/**
 * Deterministic comparator matching DB index (movement_date, movement_seq, id).
 */
export function compareStockMovements(a: StockTimelineInput, b: StockTimelineInput): number {
  if (a.movementDate !== b.movementDate) {
    return a.movementDate < b.movementDate ? -1 : 1;
  }
  if (a.movementSeq !== b.movementSeq) {
    return a.movementSeq - b.movementSeq;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Deterministically replays an item's entire stock movement timeline under
 * Perpetual Weighted Average Cost valuation.
 *
 * Strict conservation invariant:
 *   runningValuePaise ALWAYS equals SUM(inward valuePaise) - SUM(outward valuePaise)
 *   so that Stock Summary total value matches the Stock-in-Hand ledger balance
 *   to the exact paisa (Invariant 2).
 *
 * - Inward movements (+qty) add quantity and value, updating weighted-average cost
 *   whenever both running quantity and running value are positive.
 * - Outward movements (-qty) reduce quantity at the CURRENT weighted-average cost
 *   (or explicit supplier rate for `purchase_return`) and emit COGS for `sale`.
 * - Sales returns (+qty) ALWAYS re-enter stock at the original sale's cost (when
 *   `hasRefCost` is true) or the current weighted-average cost — never selling price.
 * - Reversed movements (cancelled vouchers) are skipped so cancellations undo exactly.
 */
export function recalculateStockTimeline(
  movements: readonly StockTimelineInput[],
  initialState?: {
    runningQtyMilli: number;
    runningValuePaise: number;
    runningAvgCostTenK: number;
    hasNegativeStock?: boolean;
  }
): {
  timeline: StockTimelineOutput[];
  finalQtyMilli: number;
  finalValuePaise: number;
  finalAvgCostTenK: number;
  hasNegativeStock: boolean;
} {
  const sorted = [...movements].sort(compareStockMovements);

  let runningQtyMilli = initialState?.runningQtyMilli ?? 0;
  let runningValuePaise = initialState?.runningValuePaise ?? 0;
  let runningAvgCostTenK = initialState?.runningAvgCostTenK ?? 0;
  let hasNegativeStock = initialState?.hasNegativeStock ?? false;

  const timeline: StockTimelineOutput[] = [];

  for (const m of sorted) {
    if (m.isReversed || m.qtyMilli === 0) {
      timeline.push({
        ...m,
        valuePaise: 0,
        runningQtyMilli,
        runningValuePaise,
        runningAvgCostTenK,
        cogsPaise: 0,
      });
      continue;
    }

    if (m.qtyMilli > 0) {
      let inwardValuePaise: number;
      let effectiveUnitRateTenK = m.unitRateTenK;

      if (m.movementType === "sales_return") {
        // Never use selling price! Use referenced sale's cost if provided, else current avg cost.
        effectiveUnitRateTenK =
          m.hasRefCost && m.unitRateTenK > 0 ? m.unitRateTenK : runningAvgCostTenK;
        inwardValuePaise = computeOutwardValuePaise(m.qtyMilli, effectiveUnitRateTenK);
      } else {
        inwardValuePaise =
          m.valuePaise !== undefined
            ? assertSafeInt(m.valuePaise, "valuePaise")
            : qtyTimesRateToPaise(m.qtyMilli, m.unitRateTenK);
      }

      runningQtyMilli += m.qtyMilli;
      runningValuePaise += inwardValuePaise;

      if (runningQtyMilli > 0 && runningValuePaise > 0) {
        runningAvgCostTenK = computeAvgCostTenK(runningValuePaise, runningQtyMilli);
      } else if (runningQtyMilli < 0) {
        hasNegativeStock = true;
        if (effectiveUnitRateTenK > 0) {
          runningAvgCostTenK = effectiveUnitRateTenK;
        }
      }

      timeline.push({
        ...m,
        unitRateTenK: effectiveUnitRateTenK,
        valuePaise: inwardValuePaise,
        runningQtyMilli,
        runningValuePaise,
        runningAvgCostTenK,
        cogsPaise: 0,
      });
    } else {
      // Outward movement (sale, purchase_return, adjustment_out)
      const absQty = -m.qtyMilli;
      const effectiveCostTenK =
        m.movementType === "purchase_return" && m.unitRateTenK > 0
          ? m.unitRateTenK
          : runningAvgCostTenK;

      const outwardValuePaise =
        m.movementType === "purchase_return" && m.valuePaise !== undefined
          ? assertSafeInt(m.valuePaise, "valuePaise")
          : computeOutwardValuePaise(absQty, effectiveCostTenK);

      runningQtyMilli -= absQty;
      runningValuePaise -= outwardValuePaise;

      if (runningQtyMilli < 0) {
        hasNegativeStock = true;
        // Hold last known non-negative avg cost while negative
      } else if (runningQtyMilli > 0 && m.movementType === "purchase_return" && runningValuePaise > 0) {
        runningAvgCostTenK = computeAvgCostTenK(runningValuePaise, runningQtyMilli);
      }

      const cogsPaise = m.movementType === "sale" ? outwardValuePaise : 0;

      timeline.push({
        ...m,
        unitRateTenK: effectiveCostTenK,
        valuePaise: outwardValuePaise,
        runningQtyMilli,
        runningValuePaise,
        runningAvgCostTenK,
        cogsPaise,
      });
    }
  }

  return {
    timeline,
    finalQtyMilli: runningQtyMilli,
    finalValuePaise: runningValuePaise,
    finalAvgCostTenK: runningAvgCostTenK,
    hasNegativeStock,
  };
}

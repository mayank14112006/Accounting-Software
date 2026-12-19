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
  /** Inward purchase/opening/adjustment-in rate in ten-thousandths of ₹ */
  unitRateTenK: number;
  /** Explicit unsigned transaction value for inward movements (optional override) */
  valuePaise?: number;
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
 * Weighted Average Cost valuation.
 *
 * Rules:
 * - Inward movements (+qty) add quantity and value, updating weighted-average cost.
 * - Outward movements (-qty) reduce quantity at the CURRENT weighted-average cost
 *   and emit COGS = outward value (for sales; or net reversal on purchase_return).
 * - If quantity dips to or below zero (negative stock), the last known non-negative
 *   average cost is held so subsequent sales still carry a sensible COGS until
 *   positive inward stock resumes.
 * - Reversed movements (cancelled vouchers) are skipped when computing running balances
 *   and emit zero COGS so cancellations exactly undo their impact.
 */
export function recalculateStockTimeline(
  movements: readonly StockTimelineInput[]
): {
  timeline: StockTimelineOutput[];
  finalQtyMilli: number;
  finalValuePaise: number;
  finalAvgCostTenK: number;
  hasNegativeStock: boolean;
} {
  const sorted = [...movements].sort(compareStockMovements);

  let runningQtyMilli = 0;
  let runningValuePaise = 0;
  let runningAvgCostTenK = 0;
  let hasNegativeStock = false;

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
      // Inward movement (opening, purchase, sales_return, adjustment_in)
      const inwardValuePaise =
        m.movementType === "sales_return"
          ? computeOutwardValuePaise(m.qtyMilli, m.unitRateTenK > 0 ? m.unitRateTenK : runningAvgCostTenK)
          : m.valuePaise !== undefined
            ? assertSafeInt(m.valuePaise, "valuePaise")
            : qtyTimesRateToPaise(m.qtyMilli, m.unitRateTenK);

      if (runningQtyMilli < 0) {
        // Recovering from negative stock: value resets relative to recovered positive balance
        const newQty = runningQtyMilli + m.qtyMilli;
        const unitCost = m.unitRateTenK > 0 ? m.unitRateTenK : computeAvgCostTenK(inwardValuePaise, m.qtyMilli);
        runningQtyMilli = newQty;
        if (newQty > 0) {
          runningAvgCostTenK = unitCost;
          runningValuePaise = qtyTimesRateToPaise(newQty, unitCost);
        } else {
          runningAvgCostTenK = unitCost;
          runningValuePaise = -qtyTimesRateToPaise(-newQty, unitCost);
          if (newQty < 0) hasNegativeStock = true;
        }
      } else {
        runningQtyMilli += m.qtyMilli;
        runningValuePaise += inwardValuePaise;
        runningAvgCostTenK = computeAvgCostTenK(runningValuePaise, runningQtyMilli);
      }

      timeline.push({
        ...m,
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
      if (runningQtyMilli === 0) {
        runningValuePaise = 0;
        // Hold last known avgCostTenK for reference on zero stock
      } else if (runningQtyMilli < 0) {
        hasNegativeStock = true;
        runningValuePaise -= outwardValuePaise;
      } else {
        runningValuePaise = Math.max(0, runningValuePaise - outwardValuePaise);
        // Re-derive average cost only if purchase return altered cost basis
        if (m.movementType === "purchase_return") {
          runningAvgCostTenK = computeAvgCostTenK(runningValuePaise, runningQtyMilli);
        }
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

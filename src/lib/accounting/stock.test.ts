import { describe, expect, it } from "vitest";
import { recalculateStockTimeline } from "./stock.ts";

describe("weighted average stock cost & back-dated recalculation", () => {
  it("computes weighted average cost and COGS on forward movements", () => {
    const res = recalculateStockTimeline([
      {
        id: "m1",
        movementType: "purchase",
        movementDate: "2026-04-01",
        movementSeq: 1,
        qtyMilli: 10000, // 10 units
        unitRateTenK: 1000000, // ₹100
      },
      {
        id: "m2",
        movementType: "purchase",
        movementDate: "2026-04-05",
        movementSeq: 1,
        qtyMilli: 10000, // 10 units
        unitRateTenK: 2000000, // ₹200 -> avg ₹150
      },
      {
        id: "m3",
        movementType: "sale",
        movementDate: "2026-04-10",
        movementSeq: 1,
        qtyMilli: -5000, // sell 5 @ ₹150 = ₹750 COGS
        unitRateTenK: 0,
      },
    ]);

    expect(res.finalQtyMilli).toBe(15000);
    expect(res.finalAvgCostTenK).toBe(1500000); // ₹150
    expect(res.finalValuePaise).toBe(225000); // ₹2,250
    expect(res.timeline[2]?.cogsPaise).toBe(75000); // ₹750
    expect(res.hasNegativeStock).toBe(false);
  });

  it("recalculates later average cost & COGS correctly when a back-dated purchase is inserted", () => {
    // Initially: Purchase 10 @ ₹100 (Apr 10), Sale 5 (Apr 15) -> COGS ₹500
    // Back-dated purchase inserted: Purchase 10 @ ₹300 (Apr 5)
    // Deterministic replay order: Apr 5 (avg ₹300), Apr 10 (avg ₹200), Apr 15 sale 5 @ ₹200 = COGS ₹1,000
    const res = recalculateStockTimeline([
      {
        id: "m_later_purchase",
        movementType: "purchase",
        movementDate: "2026-04-10",
        movementSeq: 1,
        qtyMilli: 10000,
        unitRateTenK: 1000000,
      },
      {
        id: "m_sale",
        movementType: "sale",
        movementDate: "2026-04-15",
        movementSeq: 1,
        qtyMilli: -5000,
        unitRateTenK: 0,
      },
      {
        id: "m_backdated_purchase",
        movementType: "purchase",
        movementDate: "2026-04-05",
        movementSeq: 1,
        qtyMilli: 10000,
        unitRateTenK: 3000000,
      },
    ]);

    expect(res.timeline[0]?.id).toBe("m_backdated_purchase");
    expect(res.timeline[1]?.runningAvgCostTenK).toBe(2000000); // ₹200
    expect(res.timeline[2]?.cogsPaise).toBe(100000); // ₹1,000 (5 × ₹200)
    expect(res.finalQtyMilli).toBe(15000);
    expect(res.finalValuePaise).toBe(300000); // ₹3,000
  });

  it("handles negative stock by flagging warning and holding last known cost", () => {
    const res = recalculateStockTimeline([
      {
        id: "m1",
        movementType: "opening",
        movementDate: "2026-04-01",
        movementSeq: 0,
        qtyMilli: 2000,
        unitRateTenK: 500000, // ₹50
      },
      {
        id: "m2",
        movementType: "sale",
        movementDate: "2026-04-02",
        movementSeq: 1,
        qtyMilli: -5000, // sells 5 when only 2 exist -> -3
        unitRateTenK: 0,
      },
    ]);

    expect(res.hasNegativeStock).toBe(true);
    expect(res.finalQtyMilli).toBe(-3000);
    expect(res.finalAvgCostTenK).toBe(500000);
    expect(res.timeline[1]?.cogsPaise).toBe(25000); // 5 × ₹50
  });
});

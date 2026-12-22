import { roundHalfUpDiv, roundToNearestRupee } from "../accounting/money.ts";

/** A charge as chosen on a bill (freight, packing, bill discount, TCS and so on). */
export interface AppliedChargeInput {
  chargeDefId?: string | null;
  name: string;
  accountId: string;
  calcType: "percentage" | "fixed";
  /** Basis points when percentage (250 = 2.5%), paise when fixed. */
  rateOrAmount: number;
  effect: "add" | "deduct";
  timing: "before_tax" | "after_tax";
  applyGst: boolean;
  gstRateBps: number;
}

export interface ComputedChargeLine {
  chargeDefId: string | null;
  name: string;
  accountId: string;
  calcType: "percentage" | "fixed";
  rateOrAmount: number;
  effect: "add" | "deduct";
  timing: "before_tax" | "after_tax";
  applyGst: boolean;
  gstRateBps: number;
  amountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
}

export interface ChargeComputation {
  lines: ComputedChargeLine[];
  /** Signed sum of charges applied before tax (these are part of the taxable value of the bill). */
  beforeTaxNetPaise: number;
  /** Signed sum of charges applied after tax. */
  afterTaxNetPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  /** Signed total effect on the bill, GST on charges included. */
  totalNetPaise: number;
}

/**
 * Works out bill-level charges in whole paise.
 * - A "before tax" charge is worked out on the items' taxable value and may carry GST.
 * - An "after tax" charge is worked out on the bill value including tax and never carries GST.
 */
export function computeAppliedCharges(
  charges: readonly AppliedChargeInput[],
  base: { taxablePaise: number; taxPaise: number },
  isInterstate: boolean,
  isTaxExemptDoc: boolean
): ChargeComputation {
  const lines: ComputedChargeLine[] = [];
  let beforeTaxNetPaise = 0;
  let afterTaxNetPaise = 0;
  let cgstTotal = 0;
  let sgstTotal = 0;
  let igstTotal = 0;

  const amountFor = (ch: AppliedChargeInput, basePaise: number): number =>
    ch.calcType === "percentage"
      ? roundHalfUpDiv(
          BigInt(Math.max(0, basePaise)) * BigInt(Math.max(0, Math.round(ch.rateOrAmount))),
          10000n
        )
      : Math.max(0, Math.round(ch.rateOrAmount));

  const ordered = [
    ...charges.filter((c) => c.timing === "before_tax"),
    ...charges.filter((c) => c.timing !== "before_tax"),
  ];

  for (const ch of ordered) {
    const isBefore = ch.timing === "before_tax";
    const basePaise = isBefore
      ? base.taxablePaise
      : base.taxablePaise + base.taxPaise + beforeTaxNetPaise + cgstTotal + sgstTotal + igstTotal;
    const amountPaise = amountFor(ch, basePaise);
    if (amountPaise <= 0) continue;

    let cgst = 0;
    let sgst = 0;
    let igst = 0;
    if (isBefore && ch.applyGst && !isTaxExemptDoc && ch.gstRateBps > 0) {
      const tax = roundHalfUpDiv(BigInt(amountPaise) * BigInt(ch.gstRateBps), 10000n);
      if (isInterstate) {
        igst = tax;
      } else {
        cgst = roundHalfUpDiv(BigInt(tax), 2n);
        sgst = tax - cgst;
      }
    }

    const sign = ch.effect === "deduct" ? -1 : 1;
    if (isBefore) beforeTaxNetPaise += sign * amountPaise;
    else afterTaxNetPaise += sign * amountPaise;
    cgstTotal += sign * cgst;
    sgstTotal += sign * sgst;
    igstTotal += sign * igst;

    lines.push({
      chargeDefId: ch.chargeDefId ?? null,
      name: ch.name,
      accountId: ch.accountId,
      calcType: ch.calcType,
      rateOrAmount: Math.round(ch.rateOrAmount),
      effect: ch.effect,
      timing: isBefore ? "before_tax" : "after_tax",
      applyGst: isBefore && ch.applyGst,
      gstRateBps: isBefore && ch.applyGst ? ch.gstRateBps : 0,
      amountPaise,
      cgstPaise: cgst,
      sgstPaise: sgst,
      igstPaise: igst,
      totalPaise: amountPaise + cgst + sgst + igst,
    });
  }

  return {
    lines,
    beforeTaxNetPaise,
    afterTaxNetPaise,
    cgstPaise: cgstTotal,
    sgstPaise: sgstTotal,
    igstPaise: igstTotal,
    totalNetPaise: beforeTaxNetPaise + afterTaxNetPaise + cgstTotal + sgstTotal + igstTotal,
  };
}

export interface BillTotalsLike {
  subtotalPaise: number;
  discountTotalPaise: number;
  taxableTotalPaise: number;
  cgstTotalPaise: number;
  sgstTotalPaise: number;
  igstTotalPaise: number;
  cessTotalPaise: number;
  totalBeforeRoundOffPaise: number;
  roundOffPaise: number;
  grandTotalPaise: number;
}

/**
 * Folds computed charges into the bill totals. `taxableTotalPaise` is left as the items' own
 * taxable value; `headerTaxablePaise` is the bill's taxable value including before-tax charges.
 */
export function applyChargesToTotals<T extends BillTotalsLike>(
  totals: T,
  charges: ChargeComputation,
  applyRoundOff: boolean
): { totals: T; headerTaxablePaise: number } {
  if (charges.lines.length === 0) {
    return { totals, headerTaxablePaise: totals.taxableTotalPaise };
  }
  const totalBeforeRoundOffPaise = totals.totalBeforeRoundOffPaise + charges.totalNetPaise;
  let roundOffPaise = 0;
  let grandTotalPaise = totalBeforeRoundOffPaise;
  if (applyRoundOff && totalBeforeRoundOffPaise >= 0) {
    const r = roundToNearestRupee(totalBeforeRoundOffPaise);
    roundOffPaise = r.roundOffPaise;
    grandTotalPaise = r.roundedPaise;
  }
  return {
    totals: {
      ...totals,
      cgstTotalPaise: totals.cgstTotalPaise + charges.cgstPaise,
      sgstTotalPaise: totals.sgstTotalPaise + charges.sgstPaise,
      igstTotalPaise: totals.igstTotalPaise + charges.igstPaise,
      totalBeforeRoundOffPaise,
      roundOffPaise,
      grandTotalPaise,
    },
    headerTaxablePaise: totals.taxableTotalPaise + charges.beforeTaxNetPaise,
  };
}

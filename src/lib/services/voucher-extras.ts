import type { JournalLineInput } from "../accounting/engine.ts";
import { ValidationError } from "../accounting/errors.ts";
import {
  applyChargesToTotals,
  computeAppliedCharges,
  type AppliedChargeInput,
  type BillTotalsLike,
  type ChargeComputation,
  type ComputedChargeLine,
} from "../customisation/charges.ts";
import { evaluateQtyFormulaMilli, extractFormulaVariables } from "../customisation/formula.ts";
import {
  cleanCustomValues,
  cleanLineExtras,
  customValuesSearchText,
  parseVoucherMeta,
  type LineExtras,
  type ColumnSnapshot,
  type FieldSnapshot,
  type VoucherMeta,
} from "../customisation/meta.ts";

/** Everything a bill carries beyond its accounting lines. Resolved from saved settings by the caller. */
export interface VoucherCustomisationInput {
  customValues?: Record<string, unknown> | null;
  charges?: readonly AppliedChargeInput[];
  qtyFormula?: string | null;
  columns?: ColumnSnapshot[] | null;
  headerFields?: FieldSnapshot[];
  lineFields?: FieldSnapshot[];
  title?: string | null;
}

type ItemVoucherType = "sales" | "bill_of_supply" | "purchase" | "credit_note" | "debit_note";

/**
 * Replaces the typed quantity with the calculated one (for example pieces x length x width)
 * on every line that has a value for at least one field used by the formula.
 */
export function applyQtyFormula<
  T extends { qtyMilli: number; customValues?: Record<string, unknown> | null },
>(lines: readonly T[], formula: string | null | undefined): T[] {
  const clean = formula?.trim();
  if (!clean) return [...lines];
  const vars = extractFormulaVariables(clean);
  if (vars.length === 0) return [...lines];
  return lines.map((line, idx) => {
    const values: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(line.customValues ?? {})) values[k.toLowerCase()] = v;
    const hasAny = vars.some((v) => {
      const raw = values[v];
      return raw !== undefined && raw !== null && String(raw).trim() !== "";
    });
    if (!hasAny) return line;
    const numeric: Record<string, number> = {};
    for (const v of vars) {
      const n = Number(values[v]);
      numeric[v] = Number.isFinite(n) ? n : 0;
    }
    const qtyMilli = evaluateQtyFormulaMilli(clean, numeric);
    if (qtyMilli <= 0) {
      throw new ValidationError(
        `Line ${idx + 1}: the calculated quantity must be greater than zero. Check the values used to work it out.`
      );
    }
    return { ...line, qtyMilli };
  });
}

/** Computes charges and folds them into the bill totals, refusing charges that push a total below zero. */
export function computeChargesForVoucher<T extends BillTotalsLike>(
  baseTotals: T,
  charges: readonly AppliedChargeInput[] | undefined,
  isInterstate: boolean,
  isTaxExemptDoc: boolean,
  applyRoundOff: boolean
): { totals: T; headerTaxablePaise: number; chargeCalc: ChargeComputation } {
  const chargeCalc = computeAppliedCharges(
    charges ?? [],
    {
      taxablePaise: baseTotals.taxableTotalPaise,
      taxPaise:
        baseTotals.cgstTotalPaise +
        baseTotals.sgstTotalPaise +
        baseTotals.igstTotalPaise +
        baseTotals.cessTotalPaise,
    },
    isInterstate,
    isTaxExemptDoc
  );
  const { totals, headerTaxablePaise } = applyChargesToTotals(baseTotals, chargeCalc, applyRoundOff);
  if (
    totals.grandTotalPaise < 0 ||
    headerTaxablePaise < 0 ||
    totals.cgstTotalPaise < 0 ||
    totals.sgstTotalPaise < 0 ||
    totals.igstTotalPaise < 0
  ) {
    throw new ValidationError(
      "The deductions on this bill are more than the bill itself. Reduce the discount or other deductions."
    );
  }
  return { totals, headerTaxablePaise, chargeCalc };
}

/** Journal lines for the charge ledgers. GST on charges is already inside the bill's tax totals. */
export function buildChargeJournalLines(
  voucherType: ItemVoucherType,
  charges: readonly ComputedChargeLine[]
): JournalLineInput[] {
  // An added charge is income on a sale (credit) and a cost on a purchase (debit); returns reverse it.
  const addIsCredit = voucherType === "sales" || voucherType === "bill_of_supply" || voucherType === "debit_note";
  const netCreditByAccount = new Map<string, number>();
  for (const ch of charges) {
    const isCredit = ch.effect === "add" ? addIsCredit : !addIsCredit;
    netCreditByAccount.set(
      ch.accountId,
      (netCreditByAccount.get(ch.accountId) ?? 0) + (isCredit ? ch.amountPaise : -ch.amountPaise)
    );
  }
  const out: JournalLineInput[] = [];
  for (const [accountId, net] of netCreditByAccount) {
    if (net > 0) out.push({ accountId, debitPaise: 0, creditPaise: net });
    else if (net < 0) out.push({ accountId, debitPaise: -net, creditPaise: 0 });
  }
  return out;
}

/** Builds what the voucher remembers about how it was entered. Returns null when there is nothing to remember. */
export function buildVoucherMetaJson(
  input: VoucherCustomisationInput | null | undefined,
  computedCharges: readonly ComputedChargeLine[]
): string | null {
  const customValues = cleanCustomValues(input?.customValues);
  const meta: VoucherMeta = {
    customValues,
    headerFields: input?.headerFields ?? [],
    lineFields: input?.lineFields ?? [],
    columns: input?.columns && input.columns.length > 0 ? input.columns : null,
    qtyFormula: input?.qtyFormula?.trim() || null,
    charges: [...computedCharges],
    title: input?.title?.trim() || null,
  };
  const isEmpty =
    Object.keys(meta.customValues).length === 0 &&
    meta.headerFields.length === 0 &&
    meta.lineFields.length === 0 &&
    !meta.columns &&
    !meta.qtyFormula &&
    meta.charges.length === 0 &&
    !meta.title;
  return isEmpty ? null : JSON.stringify(meta);
}

/** When a bill is edited without new customisation, it keeps exactly what it was entered with. */
export function customisationFromStoredMeta(raw: string | null | undefined): VoucherCustomisationInput {
  const meta = parseVoucherMeta(raw);
  return {
    customValues: meta.customValues,
    charges: meta.charges.map((c) => ({
      chargeDefId: c.chargeDefId,
      name: c.name,
      accountId: c.accountId,
      calcType: c.calcType,
      rateOrAmount: c.rateOrAmount,
      effect: c.effect,
      timing: c.timing,
      applyGst: c.applyGst,
      gstRateBps: c.gstRateBps,
    })),
    qtyFormula: meta.qtyFormula,
    columns: meta.columns,
    headerFields: meta.headerFields,
    lineFields: meta.lineFields,
    title: meta.title,
  };
}

/** Lower-cased text of every custom value on the bill and its lines, so search can find it. */
export function buildVoucherSearchText(
  input: VoucherCustomisationInput | null | undefined,
  lines: ReadonlyArray<{ customValues?: Record<string, unknown> | null; extras?: LineExtras | null }>
): string | null {
  const parts: string[] = [customValuesSearchText(cleanCustomValues(input?.customValues))];
  for (const line of lines) {
    parts.push(customValuesSearchText(cleanCustomValues(line.customValues)));
    const x = cleanLineExtras(line.extras);
    parts.push([x.batchNo, x.serialNo, x.godown].filter(Boolean).join(" ").toLowerCase());
  }
  const text = parts.filter((p) => p.trim()).join(" ").trim();
  return text ? text.slice(0, 4000) : null;
}

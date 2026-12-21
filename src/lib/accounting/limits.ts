import { ValidationError } from "./errors.ts";

/** Maximum monetary amount: ₹99,99,99,999.00 (stored in paise). */
export const MAX_AMOUNT_PAISE = 99_999_999_900;
/** Maximum unit rate: ₹99,99,99,999.00 per unit (stored in ten-thousandths of a rupee). */
export const MAX_RATE_TEN_K = 9_999_999_990_000;
/** Maximum quantity: 1,00,00,000 units (stored in thousandths). */
export const MAX_QTY_MILLI = 10_000_000_000;

export const MAX_AMOUNT_MESSAGE = "Amount is too large. The maximum is ₹99,99,99,999.";
export const MAX_RATE_MESSAGE = "Rate is too large. The maximum is ₹99,99,99,999.";
export const MAX_QTY_MESSAGE = "Quantity is too large. The maximum is 1,00,00,000.";

export function assertAmountInRange(paise: number, label = "Amount"): number {
  if (!Number.isFinite(paise) || !Number.isInteger(paise)) {
    throw new ValidationError(`${label} must be a valid rupee amount.`);
  }
  if (Math.abs(paise) > MAX_AMOUNT_PAISE) {
    throw new ValidationError(MAX_AMOUNT_MESSAGE);
  }
  return paise === 0 ? 0 : paise;
}

export function assertRateInRange(rateTenK: number, label = "Rate"): number {
  if (!Number.isFinite(rateTenK) || !Number.isInteger(rateTenK)) {
    throw new ValidationError(`${label} must be a valid rate.`);
  }
  if (rateTenK < 0) {
    throw new ValidationError(`${label} cannot be negative.`);
  }
  if (rateTenK > MAX_RATE_TEN_K) {
    throw new ValidationError(MAX_RATE_MESSAGE);
  }
  return rateTenK === 0 ? 0 : rateTenK;
}

export function assertQtyInRange(qtyMilli: number, label = "Quantity"): number {
  if (!Number.isFinite(qtyMilli) || !Number.isInteger(qtyMilli)) {
    throw new ValidationError(`${label} must be a valid number.`);
  }
  if (Math.abs(qtyMilli) > MAX_QTY_MILLI) {
    throw new ValidationError(MAX_QTY_MESSAGE);
  }
  return qtyMilli === 0 ? 0 : qtyMilli;
}

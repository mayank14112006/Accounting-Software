/**
 * Single source of truth for exact integer arithmetic, rounding,
 * Indian currency formatting, date formatting, and Indian amount-in-words.
 *
 * Units stored across the entire database:
 * - Money: INTEGER paise (1 INR = 100 paise)
 * - Quantity: INTEGER thousandths (1.000 = 1000)
 * - Unit rate: INTEGER ten-thousandths of INR (₹1.0000 = 10000)
 * - Tax rate (GST/Cess): INTEGER basis points (18.00% = 1800)
 */

export const PAISE_PER_RUPEE = 100;
export const QTY_SCALE = 1000;
export const RATE_SCALE = 10000;
export const BPS_SCALE = 10000;

/**
 * Single rounding helper used everywhere in the app.
 * Computes exact rational division `numerator / denominator` using BigInt
 * with HALF-UP rounding away from zero, eliminating IEEE-754 float drift.
 */
export function roundHalfUpDiv(numerator: bigint | number, denominator: bigint | number): number {
  const num = BigInt(numerator);
  const den = BigInt(denominator);
  if (den === 0n) {
    throw new Error("Division by zero in roundHalfUpDiv");
  }
  const negative = (num < 0n) !== (den < 0n);
  const absNum = num < 0n ? -num : num;
  const absDen = den < 0n ? -den : den;

  const quotient = absNum / absDen;
  const remainder = absNum % absDen;
  // Round half up: 2 * remainder >= denominator
  const rounded = remainder * 2n >= absDen ? quotient + 1n : quotient;
  const signed = negative ? -rounded : rounded;

  const result = Number(signed);
  if (!Number.isSafeInteger(result)) {
    throw new Error("Amount is too large. The maximum is ₹99,99,99,999.");
  }
  return result === 0 ? 0 : result;
}

/**
 * Assert a value is a safe whole integer in internal units (used at accounting engine boundaries).
 */
export function assertSafeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${label} is outside the allowed range. The maximum amount is ₹99,99,99,999.`);
  }
  return value === 0 ? 0 : value;
}

/**
 * Round paise to the nearest whole rupee (multiple of 100 paise) using half-up.
 * Returns { roundedPaise, roundOffPaise } where roundedPaise = paise + roundOffPaise.
 */
export function roundToNearestRupee(paise: number): {
  roundedPaise: number;
  roundOffPaise: number;
} {
  assertSafeInt(paise, "paise");
  const rupees = roundHalfUpDiv(paise, PAISE_PER_RUPEE);
  const roundedPaise = rupees * PAISE_PER_RUPEE;
  const roundOffPaise = roundedPaise - paise;
  return {
    roundedPaise: roundedPaise === 0 ? 0 : roundedPaise,
    roundOffPaise: roundOffPaise === 0 ? 0 : roundOffPaise,
  };
}

/**
 * Compute gross amount in paise from qty (thousandths) and rate (ten-thousandths of ₹).
 * (qtyMilli / 1000) * (rateTenK / 10000) * 100 = (qtyMilli * rateTenK) / 100000
 */
export function qtyTimesRateToPaise(qtyMilli: number, rateTenK: number): number {
  assertSafeInt(qtyMilli, "qtyMilli");
  assertSafeInt(rateTenK, "rateTenK");
  return roundHalfUpDiv(BigInt(qtyMilli) * BigInt(rateTenK), 100000n);
}

/**
 * Parse a decimal string (e.g. "123.45", "1,234.5") into a scaled integer
 * without floating-point arithmetic. Rejects invalid formats or excess decimals.
 */
/** The first digit ("zero") of each script whose digits people in India type. */
const DIGIT_ZEROS = [0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66, 0x0660, 0x06f0, 0xff10];

/** Devanagari, Bengali, Gurmukhi, Gujarati, Odia, Tamil, Telugu, Kannada, Malayalam and Urdu digits as 0-9. */
export function toAsciiDigits(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    const zero = code > 0x7f ? DIGIT_ZEROS.find((z) => code >= z && code <= z + 9) : undefined;
    out += zero === undefined ? ch : String(code - zero);
  }
  return out;
}

/**
 * Why a typed number cannot be used, in plain words, or null when it can. For the note shown
 * under a box on the screen; the save itself checks again on the server.
 */
export function numberProblem(text: string): string | null {
  const raw = toAsciiDigits(String(text ?? "")).replace(/,/g, "").trim();
  if (raw === "") return null;
  if (/^-\d+(\.\d+)?$/.test(raw)) return "This cannot be less than zero.";
  if (!/^\+?\d+(\.\d+)?$/.test(raw)) return "Type a number, for example 2 or 2.5.";
  return null;
}

export function parseScaledDecimal(
  input: string | number,
  decimals: number,
  label = "value"
): number {
  const raw = toAsciiDigits(String(input)).replace(/,/g, "").trim();
  if (raw === "") return 0;

  const match = raw.match(/^([+-])?(\d+)(?:\.(\d+))?$/);
  if (!match) {
    throw new Error(`Invalid ${label}: "${input}"`);
  }
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2] ?? "0";
  const fracRaw = match[3] ?? "";

  const scale = 10n ** BigInt(decimals);
  let scaled: bigint;
  if (fracRaw.length <= decimals) {
    const fracPadded = fracRaw.padEnd(decimals, "0");
    scaled = BigInt(intPart) * scale + BigInt(fracPadded || "0");
  } else {
    // Round half up using extra digits
    const kept = fracRaw.slice(0, decimals);
    const extraDigit = fracRaw[decimals] ?? "0";
    scaled = BigInt(intPart) * scale + BigInt(kept || "0");
    if (extraDigit >= "5") {
      scaled += 1n;
    }
  }

  const result = Number(sign * scaled);
  if (!Number.isSafeInteger(result)) {
    if (decimals === 3) {
      throw new Error("Quantity is too large. The maximum is 1,00,00,000.");
    }
    throw new Error("Amount is too large. The maximum is ₹99,99,99,999.");
  }
  return result === 0 ? 0 : result;
}

export function parseRupeesToPaise(input: string | number): number {
  return parseScaledDecimal(input, 2, "amount");
}

export function parseQtyToMilli(input: string | number): number {
  return parseScaledDecimal(input, 3, "quantity");
}

export function parseRateToTenK(input: string | number): number {
  return parseScaledDecimal(input, 4, "rate");
}

export function parsePercentToBps(input: string | number): number {
  return parseScaledDecimal(input, 2, "percentage");
}

/**
 * Format integer part with Indian digit grouping (e.g. 1234567 -> "12,34,567").
 */
export function groupIndianDigits(digits: string): string {
  const clean = digits.replace(/^0+(?=\d)/, "");
  if (clean.length <= 3) return clean;
  const lastThree = clean.slice(-3);
  const rest = clean.slice(0, -3);
  const groupedRest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${groupedRest},${lastThree}`;
}

/**
 * Format integer paise into Indian INR string (e.g. "₹1,23,456.00").
 */
export function formatINR(
  paise: number,
  options?: { showSymbol?: boolean; side?: "dr" | "cr" }
): string {
  assertSafeInt(paise, "paise");
  const showSymbol = options?.showSymbol ?? true;
  const isNeg = paise < 0;
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const remPaise = String(abs % 100).padStart(2, "0");
  const formatted = `${groupIndianDigits(String(rupees))}.${remPaise}`;
  const prefix = `${isNeg ? "-" : ""}${showSymbol ? "₹" : ""}`;
  const suffix = options?.side ? ` ${options.side === "dr" ? "Dr" : "Cr"}` : "";
  return `${prefix}${formatted}${suffix}`;
}

/**
 * Format paise as plain decimal string for form inputs (e.g. "1234.56").
 */
export function paiseToInputString(paise: number): string {
  assertSafeInt(paise, "paise");
  const isNeg = paise < 0;
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  return `${isNeg ? "-" : ""}${rupees}.${rem}`;
}

export function formatScaled(value: number, scaleDecimals: number, displayDecimals: number): string {
  assertSafeInt(value, "scaledValue");
  const isNeg = value < 0;
  const abs = Math.abs(value);
  const factor = 10 ** scaleDecimals;
  const intPart = Math.floor(abs / factor);
  const fracPart = String(abs % factor).padStart(scaleDecimals, "0");
  if (displayDecimals <= 0) {
    return `${isNeg ? "-" : ""}${groupIndianDigits(String(intPart))}`;
  }
  const trimmed = fracPart.slice(0, displayDecimals).padEnd(displayDecimals, "0");
  return `${isNeg ? "-" : ""}${groupIndianDigits(String(intPart))}.${trimmed}`;
}

export function formatQty(qtyMilli: number, decimals = 3): string {
  const raw = formatScaled(qtyMilli, 3, decimals);
  if (decimals > 0 && raw.includes(".")) {
    return raw.replace(/0+$/, "").replace(/\.$/, "");
  }
  return raw;
}

export function formatRate(rateTenK: number, minDecimals = 2): string {
  assertSafeInt(rateTenK, "rateTenK");
  const isNeg = rateTenK < 0;
  const abs = Math.abs(rateTenK);
  const intPart = Math.floor(abs / 10000);
  let frac = String(abs % 10000).padStart(4, "0");
  while (frac.length > minDecimals && frac.endsWith("0")) {
    frac = frac.slice(0, -1);
  }
  return `${isNeg ? "-" : ""}₹${groupIndianDigits(String(intPart))}.${frac}`;
}

export function formatBps(bps: number): string {
  assertSafeInt(bps, "bps");
  const intPart = Math.floor(Math.abs(bps) / 100);
  const rem = Math.abs(bps) % 100;
  if (rem === 0) return `${intPart}%`;
  const frac = String(rem).padStart(2, "0").replace(/0+$/, "");
  return `${intPart}.${frac}%`;
}

/**
 * Format ISO date "YYYY-MM-DD" to Indian display format "DD/MM/YYYY".
 */
export function formatDateDDMMYYYY(isoDate: string | null | undefined): string {
  if (!isoDate) return "";
  const match = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return isoDate;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

/**
 * Convert a signed balance in paise (positive = Dr, negative = Cr)
 * to magnitude + explicit Dr/Cr indicator.
 */
export function splitDrCr(netDrMinusCrPaise: number): {
  amountPaise: number;
  side: "dr" | "cr";
} {
  assertSafeInt(netDrMinusCrPaise, "netDrMinusCrPaise");
  if (netDrMinusCrPaise >= 0) {
    return { amountPaise: netDrMinusCrPaise, side: "dr" };
  }
  return { amountPaise: -netDrMinusCrPaise, side: "cr" };
}

/**
 * Convert magnitude + Dr/Cr side into signed net (Dr - Cr).
 */
export function toSignedDrMinusCr(amountPaise: number, side: "dr" | "cr"): number {
  assertSafeInt(amountPaise, "amountPaise");
  return side === "dr" ? amountPaise : -amountPaise;
}

const ONES = [
  "",
  "One",
  "Two",
  "Three",
  "Four",
  "Five",
  "Six",
  "Seven",
  "Eight",
  "Nine",
  "Ten",
  "Eleven",
  "Twelve",
  "Thirteen",
  "Fourteen",
  "Fifteen",
  "Sixteen",
  "Seventeen",
  "Eighteen",
  "Nineteen",
] as const;

const TENS = [
  "",
  "",
  "Twenty",
  "Thirty",
  "Forty",
  "Fifty",
  "Sixty",
  "Seventy",
  "Eighty",
  "Ninety",
] as const;

function twoDigitsToWords(n: number): string {
  if (n < 20) return ONES[n] ?? "";
  const ten = Math.floor(n / 10);
  const one = n % 10;
  return one === 0 ? (TENS[ten] ?? "") : `${TENS[ten] ?? ""} ${ONES[one] ?? ""}`;
}

function threeDigitsToWords(n: number): string {
  const hundred = Math.floor(n / 100);
  const rest = n % 100;
  const parts: string[] = [];
  if (hundred > 0) parts.push(`${ONES[hundred] ?? ""} Hundred`);
  if (rest > 0) parts.push(twoDigitsToWords(rest));
  return parts.join(" ");
}

function integerToIndianWords(num: number): string {
  if (num === 0) return "Zero";
  const parts: string[] = [];

  const crores = Math.floor(num / 10000000);
  let rem = num % 10000000;
  if (crores > 0) {
    parts.push(`${integerToIndianWords(crores)} Crore`);
  }

  const lakhs = Math.floor(rem / 100000);
  rem %= 100000;
  if (lakhs > 0) {
    parts.push(`${twoDigitsToWords(lakhs)} Lakh`);
  }

  const thousands = Math.floor(rem / 1000);
  rem %= 1000;
  if (thousands > 0) {
    parts.push(`${twoDigitsToWords(thousands)} Thousand`);
  }

  if (rem > 0) {
    parts.push(threeDigitsToWords(rem));
  }

  return parts.join(" ");
}

/**
 * Format integer paise as Indian English words (Lakh, Crore).
 * Example: 12345650 -> "Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six and Fifty Paise Only"
 */
export function amountInWordsINR(paise: number): string {
  assertSafeInt(paise, "paise");
  const prefix = paise < 0 ? "Minus " : "";
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const remPaise = abs % 100;

  if (rupees === 0 && remPaise === 0) {
    return "Rupees Zero Only";
  }
  const rupeePart = `Rupees ${integerToIndianWords(rupees)}`;
  if (remPaise === 0) {
    return `${prefix}${rupeePart} Only`;
  }
  return `${prefix}${rupeePart} and ${twoDigitsToWords(remPaise)} Paise Only`;
}

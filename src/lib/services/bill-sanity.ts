import { sqliteOf, type AppDb } from "@/db/index.ts";
import { ValidationError } from "../accounting/errors.ts";
import { INDIAN_STATES } from "../constants/gst.ts";

/**
 * Round 6 B3, B5, B10, B11, B12: a bill that makes no sense is refused on the server with a plain
 * message, whichever screen, upload or import sends it.
 */
export const MAX_BILL_LINES = 500;
const STATE_CODES = new Set(INDIAN_STATES.map((s) => s.code));
const fmt = (milli: number) => String(Math.round(milli) / 1000);

/** A bill or reference number typed by a person: up to 30 letters, digits, "/" and "-". */
export function assertPlainNumber(value: string | null | undefined, what: string): void {
  const v = (value ?? "").trim();
  if (!v) return;
  if (v.length > 30 || !/^[A-Za-z0-9][A-Za-z0-9/\-]*$/.test(v)) {
    throw new ValidationError(`${what} can have up to 30 letters, digits, "/" and "-", and must start with a letter or a digit.`);
  }
}

export function assertBillHeader(
  db: AppDb,
  businessId: string,
  input: { voucherType: string; voucherDate: string; dueDate?: string | null; voucherNumber?: string | null; placeOfSupplyStateCode?: string | null; lineCount: number },
  party: { name: string; isActive: number }
): void {
  if (input.lineCount > MAX_BILL_LINES) {
    throw new ValidationError(`A bill can have at most ${MAX_BILL_LINES} lines; this one has ${input.lineCount}. Split it into more than one bill.`);
  }
  assertPlainNumber(input.voucherNumber, "The bill number");
  if (party.isActive !== 1) throw new ValidationError(`${party.name} is switched off. Switch the party on again under Parties before making a bill for it.`);
  if (input.dueDate && input.dueDate < input.voucherDate) throw new ValidationError("The due date cannot be before the bill date.");
  const pos = input.placeOfSupplyStateCode;
  if (pos && !STATE_CODES.has(pos)) throw new ValidationError("Choose the place of supply from the list of states.");
  void db;
  void businessId;
}

/** One line: the item exists and is switched on, the quantity suits its unit, and the discount is not more than the line. */
export function assertBillLine(
  db: AppDb,
  line: { itemId?: string | null; qtyMilli: number; rateTenK: number; discountPaise?: number | null },
  itemRow: { name: string; isActive: number; baseUnitId: string } | undefined,
  lineNo: number,
  options: { alreadyOnBill?: boolean } = {}
): void {
  // Numbers that are not numbers (or not whole, or below zero) are refused here, in plain words, before any arithmetic.
  const whole = (v: unknown) => typeof v === "number" && Number.isFinite(v) && Number.isInteger(v);
  if (!whole(line.qtyMilli) || line.qtyMilli <= 0) throw new ValidationError(`Line ${lineNo}: enter a quantity greater than zero.`);
  if (!whole(line.rateTenK) || line.rateTenK < 0) throw new ValidationError(`Line ${lineNo}: enter the rate as a number, zero or more.`);
  const disc = (line as { discountPaise?: unknown }).discountPaise ?? 0;
  if (!whole(disc) || (disc as number) < 0) throw new ValidationError(`Line ${lineNo}: enter the discount as a number, zero or more.`);
  const gst = (line as { gstRateBps?: unknown }).gstRateBps ?? 0;
  if (!whole(gst) || (gst as number) < 0 || (gst as number) > 10_000) throw new ValidationError(`Line ${lineNo}: GST % must be between 0 and 100.`);
  const cess = (line as { cessRateBps?: unknown }).cessRateBps ?? 0;
  if (!whole(cess) || (cess as number) < 0 || (cess as number) > 10_000) throw new ValidationError(`Line ${lineNo}: cess % must be between 0 and 100.`);
  if (line.itemId && !itemRow) throw new ValidationError(`Line ${lineNo}: choose an item from the list.`);
  if (itemRow) {
    // An item already on the bill being edited may stay even if it has since been switched off.
    if (itemRow.isActive !== 1 && !options.alreadyOnBill) throw new ValidationError(`Line ${lineNo}: ${itemRow.name} is switched off. Switch it on again under Items before billing it.`);
    const unit = sqliteOf(db).prepare("SELECT code, decimal_places AS dp FROM units WHERE id = ?").get(itemRow.baseUnitId) as { code: string; dp: number } | undefined;
    const step = unit ? 10 ** Math.max(0, 3 - Math.min(3, unit.dp)) : 1;
    if (line.qtyMilli % step !== 0) {
      throw new ValidationError(
        unit!.dp === 0
          ? `Line ${lineNo}: ${itemRow.name} is counted in whole ${unit!.code}, so ${fmt(line.qtyMilli)} cannot be entered. Use a whole number.`
          : `Line ${lineNo}: ${itemRow.name} is measured to ${unit!.dp} decimal place${unit!.dp === 1 ? "" : "s"} (${unit!.code}), so ${fmt(line.qtyMilli)} cannot be entered.`
      );
    }
  }
  const gross = Math.round((line.qtyMilli * line.rateTenK) / 100_000);
  if ((line.discountPaise ?? 0) > gross) {
    throw new ValidationError(`Line ${lineNo}: the discount (Rs ${((line.discountPaise ?? 0) / 100).toFixed(2)}) is more than the line itself (Rs ${(gross / 100).toFixed(2)}).`);
  }
}

/** A bill whose total is zero is saved only when the user has said it is free of charge. */
export function assertBillTotal(grandTotalPaise: number, confirmFreeOfCharge: boolean | undefined): void {
  if (grandTotalPaise === 0 && !confirmFreeOfCharge) {
    const err = new ValidationError("This bill comes to Rs 0.00. Confirm that it is free of charge, or correct the rates.");
    (err as unknown as { code: string }).code = "FREE_OF_CHARGE_CONFIRM";
    (err as unknown as { statusCode: number }).statusCode = 409;
    throw err;
  }
}

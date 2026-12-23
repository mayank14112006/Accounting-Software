import { sqliteOf, type AppDb } from "@/db/index.ts";
import { ValidationError } from "../accounting/errors.ts";

/**
 * Round 6 A3: a return is tied to what was actually sold or bought.
 *
 * - A return that names a bill: the bill must be a live bill of the same party and of the right
 *   kind, and each item can be returned only up to its quantity on that bill, less what earlier
 *   returns against the same bill already took.
 * - A return that names no bill is allowed, but only up to what that party has bought or sold of
 *   the item (less earlier returns), and the user must say why.
 */
const fmt = (milli: number) => String(Math.round(milli) / 1000);

export function assertReturnAllowed(
  db: AppDb,
  businessId: string,
  input: {
    voucherType: string;
    partyId: string | null | undefined;
    referenceVoucherId: string | null | undefined;
    reason: string | null | undefined;
    lines: ReadonlyArray<{ itemId?: string | null; qtyMilli: number }>;
    /** The return being edited, so its own earlier quantities are not counted against it. */
    exceptVoucherId?: string | null;
  }
): void {
  const isSalesReturn = input.voucherType === "credit_note";
  if (!isSalesReturn && input.voucherType !== "debit_note") return;
  const sqlite = sqliteOf(db);
  const billKinds = isSalesReturn ? ["sales", "bill_of_supply"] : ["purchase"];
  const what = isSalesReturn ? "sold to" : "bought from";
  const except = input.exceptVoucherId ?? "";

  // What this return asks for, per item.
  const wanted = new Map<string, number>();
  for (const l of input.lines) if (l.itemId) wanted.set(l.itemId, (wanted.get(l.itemId) ?? 0) + l.qtyMilli);
  const itemName = (id: string) => (sqlite.prepare("SELECT name FROM items WHERE id = ?").get(id) as { name: string } | undefined)?.name ?? "this item";

  if (input.referenceVoucherId) {
    const bill = sqlite
      .prepare("SELECT id, voucher_type AS type, voucher_number AS number, party_id AS partyId, status FROM vouchers WHERE id = ? AND business_id = ?")
      .get(input.referenceVoucherId, businessId) as { id: string; type: string; number: string; partyId: string | null; status: string } | undefined;
    if (!bill || !billKinds.includes(bill.type)) {
      throw new ValidationError(isSalesReturn ? "A sales return can only be made against a sales bill. Choose the bill the goods were sold on." : "A purchase return can only be made against a purchase bill. Choose the bill the goods were bought on.");
    }
    if (bill.status !== "posted") throw new ValidationError(`Bill ${bill.number} is cancelled, so nothing can be returned against it.`);
    if (!input.partyId || bill.partyId !== input.partyId) {
      throw new ValidationError(`Bill ${bill.number} belongs to a different party. A return can only be made against that party's own bill.`);
    }
    const onBill = sqlite.prepare("SELECT COALESCE(SUM(qty_milli), 0) AS q FROM voucher_lines WHERE voucher_id = ? AND item_id = ?");
    const returned = sqlite.prepare(
      `SELECT COALESCE(SUM(l.qty_milli), 0) AS q FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
       WHERE v.business_id = ? AND v.reference_voucher_id = ? AND v.voucher_type = ? AND v.status = 'posted' AND v.id <> ? AND l.item_id = ?`
    );
    for (const [itemId, qty] of wanted) {
      const billed = Number((onBill.get(bill.id, itemId) as { q: number }).q);
      const already = Number((returned.get(businessId, bill.id, input.voucherType, except, itemId) as { q: number }).q);
      const left = billed - already;
      if (billed === 0) throw new ValidationError(`${itemName(itemId)} is not on bill ${bill.number}, so it cannot be returned against it.`);
      if (qty > left) {
        throw new ValidationError(
          already > 0
            ? `Only ${fmt(left)} of ${itemName(itemId)} can still be returned against bill ${bill.number}: it had ${fmt(billed)} and ${fmt(already)} ${already === 1000 ? "was" : "were"} returned earlier.`
            : `Bill ${bill.number} has ${fmt(billed)} of ${itemName(itemId)}, so ${fmt(qty)} cannot be returned against it.`
        );
      }
    }
    return;
  }

  // No bill named.
  if (wanted.size === 0) return;
  if (!input.partyId) throw new ValidationError("Choose the party the goods are being returned to or by.");
  if (!(input.reason ?? "").trim()) {
    throw new ValidationError("This return does not name a bill. Choose the bill it is against, or write the reason for the return in the note.");
  }
  const moved = sqlite.prepare(
    `SELECT COALESCE(SUM(CASE WHEN v.voucher_type IN (${billKinds.map(() => "?").join(",")}) THEN l.qty_milli ELSE -l.qty_milli END), 0) AS q
     FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
     WHERE v.business_id = ? AND v.party_id = ? AND v.status = 'posted' AND v.id <> ? AND l.item_id = ?
       AND v.voucher_type IN (${[...billKinds, input.voucherType].map(() => "?").join(",")})`
  );
  for (const [itemId, qty] of wanted) {
    const net = Number((moved.get(...billKinds, businessId, input.partyId, except, itemId, ...billKinds, input.voucherType) as { q: number }).q);
    if (qty > net) {
      throw new ValidationError(
        net <= 0
          ? `${itemName(itemId)} was never ${what} this party (or has all been returned), so it cannot be returned.`
          : `Only ${fmt(net)} of ${itemName(itemId)} ${net === 1000 ? "has" : "have"} been ${what} this party and not yet returned, so ${fmt(qty)} cannot be returned.`
      );
    }
  }
}

import { sqliteOf, type AppDb } from "@/db/index.ts";
import { AccountingError } from "../accounting/errors.ts";
import { formatDateDDMMYYYY } from "../accounting/money.ts";

const client = sqliteOf;
const cleanName = (s: string | null | undefined) => (s ?? "").trim();

/** Raised when a bill sells a batch past its expiry date and the user has not confirmed it. */
export class ExpiredBatchError extends AccountingError {
  constructor(message: string) {
    super("EXPIRED_BATCH_CONFIRM", message, 409);
  }
}

/**
 * Refuses a sale of an expired batch unless the user has said to go ahead. The expiry date is the
 * one recorded for the batch when it came in, or the one typed on the line.
 */
export function assertNoExpiredBatchSold(
  db: AppDb,
  businessId: string,
  input: {
    voucherType: string;
    voucherDate: string;
    lines: ReadonlyArray<{ itemId?: string | null; description?: string | null; extras?: { batchNo?: string; expiryDate?: string } | null }>;
  },
  allowExpired: boolean
): void {
  if (allowExpired) return;
  if (input.voucherType !== "sales" && input.voucherType !== "bill_of_supply") return;
  const sqlite = client(db);
  for (const l of input.lines) {
    const batchNo = cleanName(l.extras?.batchNo);
    if (!l.itemId || !batchNo) continue;
    const known = sqlite
      .prepare(
        `SELECT (SELECT name FROM items WHERE id = ? AND business_id = ?) AS name,
                -- The expiry is the one entered when the batch was bought; a date typed on a sales return never extends it.
                (SELECT MAX(json_extract(vl.custom_values_json, '$.extras.expiryDate')) FROM voucher_lines vl
                 JOIN vouchers v ON v.id = vl.voucher_id
                 WHERE v.business_id = ? AND v.status = 'posted' AND v.voucher_type = 'purchase' AND vl.item_id = ?
                   AND UPPER(TRIM(json_extract(vl.custom_values_json, '$.extras.batchNo'))) = UPPER(?)) AS exp,
                (SELECT MIN(json_extract(vl.custom_values_json, '$.extras.expiryDate')) FROM voucher_lines vl
                 JOIN vouchers v ON v.id = vl.voucher_id
                 WHERE v.business_id = ? AND v.status = 'posted' AND v.voucher_type = 'credit_note' AND vl.item_id = ?
                   AND UPPER(TRIM(json_extract(vl.custom_values_json, '$.extras.batchNo'))) = UPPER(?)) AS returnedExp`
      )
      .get(l.itemId, businessId, businessId, l.itemId, batchNo, businessId, l.itemId, batchNo) as { exp: string | null; returnedExp: string | null; name: string | null } | undefined;
    const expiry = known?.exp || known?.returnedExp || cleanName(l.extras?.expiryDate) || null;
    if (expiry && expiry < input.voucherDate) {
      throw new ExpiredBatchError(
        `Batch ${batchNo} of ${known?.name ?? l.description ?? "this item"} expired on ${formatDateDDMMYYYY(expiry)}. Confirm to sell it anyway.`
      );
    }
  }
}


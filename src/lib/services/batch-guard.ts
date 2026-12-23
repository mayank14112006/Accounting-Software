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


/* ---------------------------------------------------------------------------------------------
 * Round 6 A5: batches, expiry, godowns and serial numbers are real, not just text on a line.
 * Checked on the server, in the save, for every bill, return and edit.
 * ------------------------------------------------------------------------------------------- */

interface DepthLine {
  itemId?: string | null;
  description?: string | null;
  qtyMilli: number;
  extras?: { batchNo?: string; expiryDate?: string; mfgDate?: string; godown?: string; serialNo?: string; freeQtyMilli?: number } | null;
}

const fmtQty = (milli: number) => String(Math.round(milli) / 1000);
const isRealDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
const serialsOf = (text: string | null | undefined) => [...new Set((text ?? "").split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean))];

/** Where a serial number of an item is now: never seen, in stock, or gone out. */
export function serialState(db: AppDb, businessId: string, itemId: string, serialNo: string, exceptVoucherId?: string | null): "never" | "in" | "out" {
  const lines = client(db)
    .prepare(
      `SELECT v.voucher_type AS type, json_extract(vl.custom_values_json, '$.extras.serialNo') AS serials
       FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id
       WHERE v.business_id = ? AND v.status = 'posted' AND vl.item_id = ? AND v.id <> ?
         AND UPPER(json_extract(vl.custom_values_json, '$.extras.serialNo')) LIKE '%' || UPPER(?) || '%'
       ORDER BY v.voucher_date, v.created_at`
    )
    .all(businessId, itemId, exceptVoucherId ?? "", serialNo) as Array<{ type: string; serials: string | null }>;
  let state: "never" | "in" | "out" = "never";
  for (const l of lines) {
    if (!serialsOf(l.serials).some((s) => s.toUpperCase() === serialNo.toUpperCase())) continue;
    state = l.type === "purchase" || l.type === "credit_note" ? "in" : "out";
  }
  return state;
}

export function assertStockDepth(
  db: AppDb,
  businessId: string,
  input: { voucherType: string; voucherDate: string; lines: readonly DepthLine[]; exceptVoucherId?: string | null },
  options: { batchesOn: boolean; godownsOn: boolean; allowExpired?: boolean; confirmNegativeStock?: boolean }
): void {
  const type = input.voucherType;
  const outward = type === "sales" || type === "bill_of_supply" || type === "debit_note";
  const inward = type === "purchase" || type === "credit_note";
  if (!outward && !inward) return;
  const sqlite = client(db);
  const nameOf = (l: DepthLine) => (l.itemId ? ((sqlite.prepare("SELECT name FROM items WHERE id = ?").get(l.itemId) as { name: string } | undefined)?.name ?? "this item") : (l.description ?? "this line"));
  const policy = (sqlite.prepare("SELECT negative_stock_policy AS p FROM businesses WHERE id = ?").get(businessId) as { p: string } | undefined)?.p ?? "warn";
  /** The same rule as for stock as a whole: Block refuses, Warn needs the user's yes, Allow saves. */
  const short = (message: string) => {
    if (policy === "allow" || (policy === "warn" && options.confirmNegativeStock)) return;
    if (policy === "block") throw new AccountingError("VALIDATION_ERROR", `${message} Selling or returning more than you have is blocked in Settings.`, 400);
    throw new AccountingError("NEGATIVE_STOCK_CONFIRM", `${message} Confirm to save anyway.`, 409);
  };
  const godowns = options.godownsOn
    ? new Set(["main", ...(sqlite.prepare("SELECT name FROM godowns WHERE business_id = ? AND is_active = 1").all(businessId) as Array<{ name: string }>).map((g) => g.name.trim().toLowerCase())])
    : null;

  // Quantities asked of one batch or godown by this bill, added up across its lines.
  const asked = new Map<string, { line: DepthLine; batch: string; godown: string; qty: number }>();
  const serialSeen = new Set<string>();

  for (const [i, l] of input.lines.entries()) {
    if (!l.itemId) continue;
    const x = l.extras ?? {};
    const batchNo = cleanName(x.batchNo);
    const godown = cleanName(x.godown);
    const qty = l.qtyMilli + (x.freeQtyMilli ?? 0);
    const n = `Line ${i + 1}`;

    if (options.batchesOn) {
      const exp = cleanName(x.expiryDate);
      const mfg = cleanName(x.mfgDate);
      if (exp && !isRealDate(exp)) throw new AccountingError("VALIDATION_ERROR", `${n}: the expiry date "${exp}" is not a date. Enter it as day, month and year, for example 31/12/2028.`, 400);
      if (mfg && !isRealDate(mfg)) throw new AccountingError("VALIDATION_ERROR", `${n}: the manufacturing date "${mfg}" is not a date. Enter it as day, month and year, for example 31/12/2026.`, 400);
      if (exp && mfg && exp <= mfg) throw new AccountingError("VALIDATION_ERROR", `${n}: the expiry date (${formatDateDDMMYYYY(exp)}) must be after the manufacturing date (${formatDateDDMMYYYY(mfg)}).`, 400);
      if (type === "purchase" && exp && exp < input.voucherDate && !options.allowExpired) {
        throw new ExpiredBatchError(`${n}: batch ${batchNo || "(no number)"} of ${nameOf(l)} had already expired on ${formatDateDDMMYYYY(exp)} when it was bought. Confirm to enter it anyway.`);
      }
      if (outward && batchNo) {
        const bought = sqlite
          .prepare(
            `SELECT 1 FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id
             WHERE v.business_id = ? AND v.status = 'posted' AND v.voucher_type IN ('purchase', 'credit_note') AND vl.item_id = ? AND v.id <> ?
               AND UPPER(TRIM(json_extract(vl.custom_values_json, '$.extras.batchNo'))) = UPPER(?) LIMIT 1`
          )
          .get(businessId, l.itemId, input.exceptVoucherId ?? "", batchNo);
        if (!bought) throw new AccountingError("VALIDATION_ERROR", `${n}: batch ${batchNo} of ${nameOf(l)} was never bought. Choose a batch that is in stock.`, 400);
      }
    }
    if (godowns && godown && !godowns.has(godown.toLowerCase())) {
      throw new AccountingError("VALIDATION_ERROR", `${n}: there is no godown named "${godown}". Choose one from the list, or add it under Items > Godowns.`, 400);
    }
    if (outward && ((options.batchesOn && batchNo) || (options.godownsOn && godown))) {
      const key = `${l.itemId}\u0001${options.batchesOn ? batchNo.toUpperCase() : ""}\u0001${options.godownsOn ? (godown || "Main").toLowerCase() : ""}`;
      const cur = asked.get(key) ?? { line: l, batch: options.batchesOn ? batchNo : "", godown: options.godownsOn ? godown || "Main" : "", qty: 0 };
      cur.qty += qty;
      asked.set(key, cur);
    }

    // Serial numbers: one piece each, in stock once, out once.
    const serials = serialsOf(x.serialNo);
    if (serials.length > 0) {
      if (qty !== serials.length * 1000) {
        throw new AccountingError(
          "VALIDATION_ERROR",
          `${n}: ${nameOf(l)} has ${serials.length} serial number${serials.length === 1 ? "" : "s"} but a quantity of ${fmtQty(qty)}. Each serial number is one piece, so the quantity must be ${serials.length}.`,
          400
        );
      }
      for (const s of serials) {
        const key = `${l.itemId}|${s.toUpperCase()}`;
        if (serialSeen.has(key)) throw new AccountingError("VALIDATION_ERROR", `${n}: serial number ${s} is on this bill twice.`, 400);
        serialSeen.add(key);
        const state = serialState(db, businessId, l.itemId, s, input.exceptVoucherId);
        if (type === "purchase" && state !== "never") {
          throw new AccountingError("VALIDATION_ERROR", `${n}: serial number ${s} of ${nameOf(l)} ${state === "in" ? "is already in stock" : "was bought and sold before"}. The same serial number cannot be bought twice.`, 400);
        }
        if (outward && state !== "in") {
          throw new AccountingError("VALIDATION_ERROR", `${n}: serial number ${s} of ${nameOf(l)} ${state === "never" ? "was never bought" : "has already gone out"}, so it cannot be ${type === "debit_note" ? "returned" : "sold"}.`, 400);
        }
        if (type === "credit_note" && state !== "out") {
          throw new AccountingError("VALIDATION_ERROR", `${n}: serial number ${s} of ${nameOf(l)} ${state === "never" ? "was never sold" : "is in stock, not with a customer"}, so it cannot be taken back.`, 400);
        }
      }
    }
  }

  // A batch or a godown can only give what it holds.
  for (const a of asked.values()) {
    const itemId = a.line.itemId!;
    const moved = Number(
      (
        sqlite
          .prepare(
            `SELECT COALESCE(SUM(sm.qty_milli), 0) AS q
             FROM stock_movements sm LEFT JOIN voucher_lines vl ON vl.id = sm.voucher_line_id
             WHERE sm.business_id = ? AND sm.is_reversed = 0 AND sm.item_id = ? AND COALESCE(sm.voucher_id, '') <> ?
               AND (? = '' OR UPPER(COALESCE(TRIM(json_extract(vl.custom_values_json, '$.extras.batchNo')), '')) = UPPER(?))
               AND (? = '' OR LOWER(COALESCE(NULLIF(TRIM(json_extract(vl.custom_values_json, '$.extras.godown')), ''), 'Main')) = LOWER(?))`
          )
          .get(businessId, itemId, input.exceptVoucherId ?? "", a.batch, a.batch, a.godown, a.godown) as { q: number }
      ).q
    );
    let transferred = 0;
    if (a.godown) {
      const t = sqlite
        .prepare(
          `SELECT COALESCE(SUM(CASE WHEN LOWER(to_godown) = LOWER(?) THEN qty_milli ELSE 0 END), 0) - COALESCE(SUM(CASE WHEN LOWER(from_godown) = LOWER(?) THEN qty_milli ELSE 0 END), 0) AS q
           FROM godown_transfers WHERE business_id = ? AND item_id = ? AND (? = '' OR UPPER(batch_no) = UPPER(?))`
        )
        .get(a.godown, a.godown, businessId, itemId, a.batch, a.batch) as { q: number };
      transferred = Number(t.q);
    }
    const have = moved + transferred;
    if (a.qty > have) {
      const where = [a.batch ? `batch ${a.batch}` : "", a.godown ? `the ${a.godown} godown` : ""].filter(Boolean).join(" in ");
      short(`Not enough of ${nameOf(a.line)} in ${where}: ${fmtQty(Math.max(0, have))} there, ${fmtQty(a.qty)} on this bill.`);
    }
  }
}

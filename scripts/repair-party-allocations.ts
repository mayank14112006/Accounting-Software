/**
 * One-off idempotent repair script for P1:
 * Finds every live receipt/payment voucher linked to a party where total bill allocations
 * are less than `grand_total_paise` (e.g. bank-imported party receipts posted before P1),
 * and inserts an `on_account` allocation row for the missing remainder.
 *
 * Run with: node --experimental-strip-types scripts/repair-party-allocations.ts
 */
import crypto from "node:crypto";
import path from "node:path";
import Database from "better-sqlite3";

const dbPath = process.env.DATABASE_PATH ?? path.join(process.cwd(), "data", "app.db");
const sqlite = new Database(dbPath);
sqlite.pragma("foreign_keys = ON");

const missing = sqlite
  .prepare(
    `
    SELECT
      v.id,
      v.business_id AS businessId,
      v.party_id AS partyId,
      v.voucher_type AS voucherType,
      v.grand_total_paise AS grandTotalPaise,
      COALESCE(SUM(ba.amount_paise), 0) AS allocatedPaise
    FROM vouchers v
    LEFT JOIN bill_allocations ba ON ba.voucher_id = v.id
    WHERE v.status = 'posted'
      AND v.party_id IS NOT NULL
      AND v.voucher_type IN ('receipt', 'payment')
    GROUP BY v.id
    HAVING allocatedPaise < v.grand_total_paise
    `
  )
  .all() as Array<{
  id: string;
  businessId: string;
  partyId: string;
  voucherType: "receipt" | "payment";
  grandTotalPaise: number;
  allocatedPaise: number;
}>;

const insert = sqlite.prepare(
  `
  INSERT INTO bill_allocations (
    id, business_id, voucher_id, party_id, bill_reference_id, allocation_type, amount_paise, direction, created_at
  ) VALUES (?, ?, ?, ?, NULL, 'on_account', ?, ?, ?)
  `
);

const now = new Date().toISOString();
let repaired = 0;

const tx = sqlite.transaction(() => {
  for (const row of missing) {
    const remainder = row.grandTotalPaise - row.allocatedPaise;
    if (remainder <= 0) continue;
    const id = `bal_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const dir = row.voucherType === "receipt" ? "cr" : "dr";
    insert.run(id, row.businessId, row.id, row.partyId, remainder, dir, now);
    repaired += 1;
  }
});

tx();
console.log(`Repaired ${repaired} party receipt/payment voucher(s) in ${dbPath}`);
sqlite.close();

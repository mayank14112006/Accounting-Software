import { sqliteOf, type AppDb } from "@/db/index.ts";

export interface OriginalBill {
  /** The upload the file belongs to; the file is served from this upload. */
  batchId: string;
  fileName: string;
  mimeType: string;
}

/**
 * The supplier's (or customer's) own bill behind a voucher that was made from an uploaded file,
 * or null for a voucher that was typed in. Used to show the original on the voucher screen.
 */
export function getOriginalBillOf(db: AppDb, businessId: string, voucherId: string): OriginalBill | null {
  const row = sqliteOf(db)
    .prepare(
      `SELECT d.batch_id AS batchId, a.original_name AS fileName, a.mime_type AS mimeType
       FROM extracted_documents d
       JOIN attachments a ON a.id = d.attachment_id
       WHERE d.business_id = ? AND d.posted_voucher_id = ?
       ORDER BY d.updated_at DESC LIMIT 1`
    )
    .get(businessId, voucherId) as OriginalBill | undefined;
  return row ?? null;
}

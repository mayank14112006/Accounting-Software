import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getUploadBatchDetail } from "@/lib/services/bank-import.ts";
import { listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { BankReviewClient } from "@/components/uploads/bank-review-client";

export const dynamic = "force-dynamic";

export default async function UploadBatchReviewPage({
  params,
}: {
  params: Promise<{ batchId: string }>;
}) {
  const { batchId } = await params;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);

  let detail;
  try {
    detail = await getUploadBatchDetail(db, businessId, batchId);
  } catch {
    notFound();
  }
  const accounts = listAccountsForPicker(db, businessId);

  return (
    <BankReviewClient
      initialBatch={detail.batch}
      bankAccount={detail.bankAccount}
      initialRows={detail.rows}
      accounts={accounts}
      mappingPreview={detail.mappingPreview}
    />
  );
}

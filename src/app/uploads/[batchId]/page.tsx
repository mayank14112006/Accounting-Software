import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getUploadBatchDetail } from "@/lib/services/bank-import.ts";
import { listAccountsForPicker, listOpenBillsForParty } from "@/lib/services/vouchers.ts";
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
  const openBillsByParty: Record<string, Array<{ id: string; refNumber: string; pendingAmountPaise: number }>> = {};
  const partyIds = [...new Set(detail.rows.map((r) => r.suggestedPartyId).filter((x): x is string => Boolean(x)))];
  for (const pid of partyIds) {
    openBillsByParty[pid] = listOpenBillsForParty(db, businessId, pid).map((b) => ({
      id: b.id,
      refNumber: b.refNumber,
      pendingAmountPaise: b.pendingAmountPaise,
    }));
  }

  return (
    <BankReviewClient
      initialBatch={detail.batch}
      bankAccount={detail.bankAccount}
      initialRows={detail.rows}
      initialUnreadableRows={detail.unreadableRows}
      accounts={accounts}
      mappingPreview={detail.mappingPreview}
      openBillsByParty={openBillsByParty}
    />
  );
}

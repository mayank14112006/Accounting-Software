import { pageActor } from "@/lib/request-context.ts";
import { postingRefusal } from "@/lib/services/approvals.ts";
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
  const openBillsByParty: Record<
    string,
    Array<{ id: string; refNumber: string; direction: "receivable" | "payable"; pendingAmountPaise: number }>
  > = {};
  const creditsByParty: Record<
    string,
    Array<{ id: string; refNumber: string; pendingAmountPaise: number }>
  > = {};
  const partyIds = [...new Set(detail.rows.map((r) => r.suggestedPartyId).filter((x): x is string => Boolean(x)))];
  for (const pid of partyIds) {
    const allRows = listOpenBillsForParty(db, businessId, pid);
    openBillsByParty[pid] = allRows
      .filter((b) => !b.id.startsWith("unalloc_") && b.pendingAmountPaise > 0)
      .map((b) => ({
        id: b.id,
        refNumber: b.refNumber,
        direction: b.direction,
        pendingAmountPaise: b.pendingAmountPaise,
      }));
    creditsByParty[pid] = allRows
      .filter((b) => b.id.startsWith("unalloc_") || b.pendingAmountPaise < 0)
      .map((b) => ({
        id: b.id,
        refNumber: b.refNumber,
        pendingAmountPaise: Math.abs(b.pendingAmountPaise),
      }));
  }

  return (
    <BankReviewClient
      postNote={(() => {
        // What a statement posts depends on the lines confirmed, so the button is hidden only when
        // this person could post neither a receipt nor a payment; the address checks the exact mix.
        const actor = pageActor();
        const receipt = postingRefusal(db, businessId, actor, ["receipt"]);
        const payment = postingRefusal(db, businessId, actor, ["payment"]);
        return receipt && payment ? receipt : null;
      })()}
      initialBatch={detail.batch}
      bankAccount={detail.bankAccount}
      initialRows={detail.rows}
      initialUnreadableRows={detail.unreadableRows}
      accounts={accounts}
      mappingPreview={detail.mappingPreview}
      openBillsByParty={openBillsByParty}
      creditsByParty={creditsByParty}
    />
  );
}

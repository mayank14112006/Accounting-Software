import { getAboutBusiness } from "@/lib/services/about-business.ts";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listBankAccounts, listUploadBatchesPaged } from "@/lib/services/bank-import.ts";
import { getBillQueue } from "@/lib/services/bill-import.ts";
import { getGeminiConfig } from "@/lib/ai/gemini.ts";
import { getAiUsageSummary } from "@/lib/jobs/worker.ts";
import { UploadsClient } from "@/components/uploads/uploads-client";

export const dynamic = "force-dynamic";

export default async function UploadsPage({ searchParams }: { searchParams: Promise<{ page?: string; queue?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const banks = listBankAccounts(db, businessId);
  // The list is paged on the server; a "bills to review" filter narrows it before paging.
  const billQueue = getBillQueue(db, businessId);
  const queue = sp.queue === "ready" || sp.queue === "attention" || sp.queue === "failed" ? sp.queue : "all";
  const ids = queue === "all" ? undefined : Object.keys(billQueue.states).filter((id) => billQueue.states[id] === queue);
  const paged = listUploadBatchesPaged(db, businessId, { page: Number.parseInt(sp.page ?? "1", 10) || 1, pageSize: 50, ids });
  const nextToReviewId =
    Object.keys(billQueue.states).find((id) => billQueue.states[id] === "ready") ?? Object.keys(billQueue.states).find((id) => billQueue.states[id] === "attention") ?? null;
  const usage = getAiUsageSummary(db, businessId);
  const cfg = getGeminiConfig();

  return (
    <UploadsClient
      aboutAnswered={Boolean(getAboutBusiness(db, businessId).answeredAt)}
      initialBanks={banks}
      initialBatches={paged.rows}
      billQueue={{ counts: billQueue.counts, states: Object.fromEntries(paged.rows.filter((r) => billQueue.states[r.id]).map((r) => [r.id, billQueue.states[r.id]!])) }}
      queueFilter={queue}
      nextToReviewId={nextToReviewId}
      paging={{ page: paged.page, pageSize: paged.pageSize, totalCount: paged.totalCount, totalPages: paged.totalPages }}
      initialAiUsage={{
        ...usage,
        configured: Boolean(cfg.apiKey),
        model: cfg.model,
      }}
    />
  );
}

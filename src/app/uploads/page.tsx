import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listBankAccounts, listUploadBatches } from "@/lib/services/bank-import.ts";
import { getBillQueue } from "@/lib/services/bill-import.ts";
import { getGeminiConfig } from "@/lib/ai/gemini.ts";
import { getAiUsageSummary } from "@/lib/jobs/worker.ts";
import { UploadsClient } from "@/components/uploads/uploads-client";

export const dynamic = "force-dynamic";

export default function UploadsPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const banks = listBankAccounts(db, businessId);
  const batches = listUploadBatches(db, businessId);
  const usage = getAiUsageSummary(db, businessId);
  const cfg = getGeminiConfig();

  return (
    <UploadsClient
      initialBanks={banks}
      initialBatches={batches}
      billQueue={getBillQueue(db, businessId)}
      initialAiUsage={{
        ...usage,
        configured: Boolean(cfg.apiKey),
        model: cfg.model,
      }}
    />
  );
}

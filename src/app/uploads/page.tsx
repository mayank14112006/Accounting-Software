import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listBankAccounts, listUploadBatches } from "@/lib/services/bank-import.ts";
import { UploadsClient } from "@/components/uploads/uploads-client";

export const dynamic = "force-dynamic";

export default function UploadsPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const banks = listBankAccounts(db, businessId);
  const batches = listUploadBatches(db, businessId);

  return <UploadsClient initialBanks={banks} initialBatches={batches} />;
}

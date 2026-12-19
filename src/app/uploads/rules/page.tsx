import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listBankAccounts, listBankRules } from "@/lib/services/bank-import.ts";
import { listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { BankRulesClient } from "@/components/uploads/bank-rules-client";

export const dynamic = "force-dynamic";

export default function BankRulesPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const banks = listBankAccounts(db, businessId);
  const rules = listBankRules(db, businessId);
  const accounts = listAccountsForPicker(db, businessId);

  return <BankRulesClient initialBanks={banks} initialRules={rules} accounts={accounts} />;
}

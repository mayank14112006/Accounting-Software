import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, type VoucherType } from "@/lib/accounting/engine.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import { listParties } from "@/lib/services/parties.ts";
import { listItems } from "@/lib/services/items.ts";
import { listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { getGstRateSettings } from "@/lib/services/settings.ts";
import { getCustomisationBundle } from "@/lib/services/customisation.ts";
import { VoucherEntryClient } from "@/components/vouchers/voucher-entry-client";

export const dynamic = "force-dynamic";

export default async function NewVoucherPage({
  searchParams,
}: {
  searchParams: Promise<{ type?: string }>;
}) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId, stateCode } = ensureDefaultWorkspace(db);
  // Send a small initial slice only; SearchCombobox queries the server for the rest
  const parties = listParties(db, businessId, { limit: 25 });
  const items = listItems(db, businessId, { limit: 25 });
  const allAccounts = listAccountsForPicker(db, businessId);
  const cashBank = allAccounts.filter(
    (a) => a.groupCode === "CASH_IN_HAND" || a.groupCode === "BANK_ACCOUNTS"
  );
  const rest = allAccounts.filter(
    (a) => a.groupCode !== "CASH_IN_HAND" && a.groupCode !== "BANK_ACCOUNTS"
  ).slice(0, 25);
  const accounts = [...cashBank, ...rest];
  const gstRateConfig = getGstRateSettings(db, businessId);

  const initialType: VoucherType =
    sp.type && (VOUCHER_TYPES as readonly string[]).includes(sp.type)
      ? (sp.type as VoucherType)
      : "sales";

  return (
    <VoucherEntryClient
      initialType={initialType}
      businessStateCode={stateCode}
      parties={parties}
      items={items}
      accounts={accounts}
      gstRateConfig={gstRateConfig}
      customisation={getCustomisationBundle(db, businessId)}
    />
  );
}

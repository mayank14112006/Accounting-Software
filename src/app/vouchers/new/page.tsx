import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, type VoucherType } from "@/lib/accounting/engine.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import { listParties } from "@/lib/services/parties.ts";
import { listItems } from "@/lib/services/items.ts";
import { listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { getGstRateSettings } from "@/lib/services/settings.ts";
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
  const parties = listParties(db, businessId);
  const items = listItems(db, businessId);
  const accounts = listAccountsForPicker(db, businessId);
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
    />
  );
}

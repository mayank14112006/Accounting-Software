import { chargesNoGstOnSales } from "@/lib/print/roles";
import { getBusinessProfile } from "@/lib/services/settings";
import { getDb } from "@/db/index.ts";
import { pageActor } from "@/lib/request-context.ts";
import { can, maySeeCosts, permissionForTradeSide, permissionForVoucherType } from "@/lib/permissions.ts";
import { getApprovalSettings } from "@/lib/services/approvals.ts";
import { listCostCentres } from "@/lib/services/cost-centres.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { ensureDefaultWorkspace, type VoucherType } from "@/lib/accounting/engine.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import { listParties } from "@/lib/services/parties.ts";
import { listItems } from "@/lib/services/items.ts";
import { listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { getGstRateSettings } from "@/lib/services/settings.ts";
import { getCustomisationBundle } from "@/lib/services/customisation.ts";
import { hasPricingRules } from "@/lib/services/pricing.ts";
import { listGodowns } from "@/lib/services/stock-depth.ts";
import { TRADE_DOC_META, getTradeDoc } from "@/lib/services/trade-docs.ts";
import { getPartyById } from "@/lib/services/parties.ts";
import { getItemById } from "@/lib/services/items.ts";
import { VoucherEntryClient } from "@/components/vouchers/voucher-entry-client";

export const dynamic = "force-dynamic";

export default async function NewVoucherPage({
  searchParams,
}: {
  searchParams: Promise<{ type?: string; fromDoc?: string }>;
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

  // Stage 4: billing a quotation, order, challan or goods receipt carries its pending lines over.
  let prefill: React.ComponentProps<typeof VoucherEntryClient>["prefill"];
  let typeFromDoc: VoucherType | null = null;
  if (sp.fromDoc) {
    try {
      const doc = getTradeDoc(db, businessId, sp.fromDoc);
      if (!can(pageActor(), permissionForTradeSide(TRADE_DOC_META[doc.docType].side))) throw new Error("no access to this document");
      const party = getPartyById(db, businessId, doc.partyId);
      typeFromDoc = TRADE_DOC_META[doc.docType].voucherType;
      const pending = doc.status === "cancelled" ? [] : doc.lines.filter((l) => l.pendingQtyMilli > 0);
      for (const l of pending) {
        if (l.itemId && !items.some((i) => i.id === l.itemId)) {
          try {
            items.push(getItemById(db, businessId, l.itemId));
          } catch {
            // an item deleted since the order was made is carried as a description only
          }
        }
      }
      prefill = {
        sourceDocId: doc.id,
        sourceLabel: `${TRADE_DOC_META[doc.docType].label} ${doc.docNumber}`,
        party,
        lines: pending.map((l) => {
          const it = l.itemId ? items.find((i) => i.id === l.itemId) : undefined;
          return {
            itemId: l.itemId,
            accountId: null,
            description: l.itemName ?? l.description,
            hsnSac: it?.hsnSac ?? null,
            qtyMilli: l.pendingQtyMilli,
            rateTenK: l.rateTenK,
            discountPaise: Math.round((l.discountPaise * l.pendingQtyMilli) / l.qtyMilli),
            taxability: "taxable",
            gstRateBps: l.gstRateBps,
            cessRateBps: 0,
            isTaxInclusive: false,
            customValuesJson: null,
          };
        }),
      };
    } catch {
      prefill = undefined;
    }
  }
  const sqlite = (db as unknown as { $client: import("better-sqlite3").Database }).$client;
  const hasPackUnits = Boolean(sqlite.prepare("SELECT 1 FROM item_alt_units LIMIT 1").get());

  // Stage 8: only this person's kinds of voucher, no buying prices for those who may not see costs,
  // and the save button says so when the entry will wait for approval.
  const actor = pageActor();
  const myTypes = VOUCHER_TYPES.filter((t) => can(actor, permissionForVoucherType(t))) as VoucherType[];
  const approvalTypes = can(actor, "approve") ? [] : getApprovalSettings(db, businessId).voucherTypes.filter((t) => myTypes.includes(t));
  const shownItems = maySeeCosts(actor) ? items : items.map((i) => ({ ...i, purchaseRateTenK: 0, avgCostTenK: 0, stockValuePaise: 0 }));

  return (
    <VoucherEntryClient
      allowedTypes={myTypes.length === VOUCHER_TYPES.length ? undefined : myTypes}
      approvalTypes={approvalTypes}
      costCentres={getFeatureSwitches(db, businessId).costCentres ? listCostCentres(db, businessId) : []}
      initialType={prefill && typeFromDoc ? typeFromDoc : initialType}
      prefill={prefill}
      pricingEnabled={hasPricingRules(db, businessId) || hasPackUnits}
      godowns={listGodowns(db, businessId).map((g) => g.name)}
      businessStateCode={stateCode}
      noGstOnSales={chargesNoGstOnSales(getBusinessProfile(db, businessId))}
      mayApprove={can(actor, "approve")}
      parties={parties}
      items={shownItems}
      accounts={accounts}
      gstRateConfig={gstRateConfig}
      customisation={getCustomisationBundle(db, businessId)}
    />
  );
}

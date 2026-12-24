import { chargesNoGstOnSales } from "@/lib/print/roles";
import { getBusinessProfile } from "@/lib/services/settings";
import { notFound, redirect } from "next/navigation";
import { pageActor } from "@/lib/request-context.ts";
import { maySeeCosts, voucherChangeRefusal } from "@/lib/permissions.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { voucherNeedsApproval } from "@/lib/services/approvals.ts";
import { getVoucherCostCentre, listCostCentres } from "@/lib/services/cost-centres.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, type VoucherType } from "@/lib/accounting/engine.ts";
import { getPartyById, listParties } from "@/lib/services/parties.ts";
import { getItemById, listItems } from "@/lib/services/items.ts";
import { getVoucherDetail, listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { getGstRateSettings } from "@/lib/services/settings.ts";
import { getCustomisationBundle } from "@/lib/services/customisation.ts";
import { listGodowns } from "@/lib/services/stock-depth.ts";
import { VoucherEntryClient } from "@/components/vouchers/voucher-entry-client";

export const dynamic = "force-dynamic";

export default async function EditVoucherPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const db = getDb();
  const { businessId, stateCode } = ensureDefaultWorkspace(db);

  let detail;
  try {
    detail = getVoucherDetail(db, businessId, id);
  } catch {
    notFound();
  }
  if (detail.voucher.status === "cancelled") {
    notFound();
  }
  // Stage 8: the edit screen opens only for someone who may change this voucher.
  if (voucherChangeRefusal(pageActor(), detail.voucher, getTodayIST(), voucherNeedsApproval(db, businessId, detail.voucher.voucherType))) {
    redirect("/no-access");
  }

  const seeCosts = maySeeCosts(pageActor());
  const gstRates = getGstRateSettings(db, businessId);
  // Stage 9: the cost centres on offer, plus the one already on this voucher even if it is no longer offered.
  const costCentresOn = getFeatureSwitches(db, businessId).costCentres;
  const currentCentre = costCentresOn ? getVoucherCostCentre(db, detail.voucher.id) : null;
  const centreChoices = costCentresOn ? listCostCentres(db, businessId) : [];
  if (currentCentre && !centreChoices.some((c) => c.id === currentCentre.id)) centreChoices.push(currentCentre);

  // Include initial slice plus any entities referenced by this voucher so labels show immediately
  const partiesBase = listParties(db, businessId, { limit: 25 });
  const partyIds = new Set(partiesBase.map((p) => p.id));
  const extraPartyIds = new Set<string>();
  if (detail.voucher.partyId && !partyIds.has(detail.voucher.partyId)) {
    extraPartyIds.add(detail.voucher.partyId);
  }
  for (const j of detail.journalLines) {
    if (j.partyId && !partyIds.has(j.partyId)) extraPartyIds.add(j.partyId);
  }
  for (const pid of extraPartyIds) {
    try {
      partiesBase.push(getPartyById(db, businessId, pid));
    } catch {
      // skip missing
    }
  }

  const itemsBase = listItems(db, businessId, { limit: 25 });
  const itemIds = new Set(itemsBase.map((i) => i.id));
  for (const l of detail.lines) {
    if (l.itemId && !itemIds.has(l.itemId)) {
      itemIds.add(l.itemId);
      try {
        itemsBase.push(getItemById(db, businessId, l.itemId));
      } catch {
        // skip missing
      }
    }
  }

  const allAccounts = listAccountsForPicker(db, businessId);
  const usedAccIds = new Set<string>();
  for (const l of detail.lines) if (l.accountId) usedAccIds.add(l.accountId);
  for (const j of detail.journalLines) usedAccIds.add(j.accountId);
  const mustHaveAccounts = allAccounts.filter(
    (a) =>
      a.groupCode === "CASH_IN_HAND" ||
      a.groupCode === "BANK_ACCOUNTS" ||
      usedAccIds.has(a.id)
  );
  const mustHaveIds = new Set(mustHaveAccounts.map((a) => a.id));
  const accounts = [
    ...mustHaveAccounts,
    ...allAccounts.filter((a) => !mustHaveIds.has(a.id)).slice(0, 25),
  ];

  return (
    <VoucherEntryClient
      costCentres={costCentresOn ? centreChoices : []}
      initialCostCentreId={costCentresOn ? (currentCentre?.id ?? null) : null}
      initialType={detail.voucher.voucherType as VoucherType}
      businessStateCode={stateCode}
      noGstOnSales={chargesNoGstOnSales(getBusinessProfile(db, businessId))}
      parties={partiesBase}
      items={seeCosts ? itemsBase : itemsBase.map((i) => ({ ...i, purchaseRateTenK: 0, avgCostTenK: 0, stockValuePaise: 0 }))}
      accounts={accounts}
      gstRateConfig={gstRates}
      customisation={getCustomisationBundle(db, businessId)}
      godowns={listGodowns(db, businessId).map((g) => g.name)}
      editVoucher={{
        id: detail.voucher.id,
        voucherNumber: detail.voucher.voucherNumber,
        voucherDate: detail.voucher.voucherDate,
        partyId: detail.voucher.partyId,
        placeOfSupplyStateCode: detail.voucher.placeOfSupplyStateCode,
        partyBillNo: detail.voucher.partyBillNo,
        referenceVoucherId: detail.voucher.referenceVoucherId,
        isReverseCharge: detail.voucher.isReverseCharge === 1,
        narration: detail.voucher.narration,
        grandTotalPaise: detail.voucher.grandTotalPaise,
        metadataJson: detail.voucher.metadataJson,
        lines: detail.lines.map((l) => ({
          itemId: l.itemId,
          accountId: l.accountId,
          description: l.description,
          hsnSac: l.hsnSac,
          qtyMilli: l.qtyMilli,
          rateTenK: l.rateTenK,
          discountPaise: l.discountPaise,
          taxability: l.taxability,
          gstRateBps: l.gstRateBps,
          cessRateBps: l.cessRateBps,
          isTaxInclusive: l.isTaxInclusive === 1,
          customValuesJson: l.customValuesJson,
        })),
        // The accounting entries of a bill show what the goods cost; a journal's own lines are what is being edited.
        journalLines: (seeCosts || detail.voucher.voucherType === "journal" || detail.voucher.voucherType === "contra" ? detail.journalLines : [])
          .filter((j) => j.isReversal === 0)
          .map((j) => ({
            accountId: j.accountId,
            partyId: j.partyId,
            debitPaise: j.debitPaise,
            creditPaise: j.creditPaise,
          })),
      }}
    />
  );
}

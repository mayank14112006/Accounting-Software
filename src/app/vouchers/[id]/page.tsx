import { isTdsVoucher } from "@/lib/services/tds.ts";
import { getOriginalBillOf } from "@/lib/services/original-bill.ts";
import { withoutLineCosts } from "@/lib/services/voucher-api.ts";
import { notFound, redirect } from "next/navigation";
import { pageActor } from "@/lib/request-context.ts";
import { can, canAny, maySeeCosts, permissionForVoucherType, voucherChangeRefusal } from "@/lib/permissions.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { voucherNeedsApproval } from "@/lib/services/approvals.ts";
import { getVoucherCostCentre } from "@/lib/services/cost-centres.ts";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getVoucherDetail } from "@/lib/services/vouchers.ts";
import { buildWhatsAppReminderUrl } from "@/lib/services/parties.ts";
import { formatDateDDMMYYYY, formatINR } from "@/lib/accounting/money.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { VoucherDetailClient } from "@/components/vouchers/voucher-detail-client";

export const dynamic = "force-dynamic";

export default async function VoucherDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);

  let detail;
  try {
    detail = getVoucherDetail(db, businessId, id);
  } catch {
    notFound();
  }

  const actor = pageActor();
  if (!can(actor, permissionForVoucherType(detail.voucher.voucherType))) redirect("/no-access");
  const changeRefusal = voucherChangeRefusal(actor, detail.voucher, getTodayIST(), voucherNeedsApproval(db, businessId, detail.voucher.voucherType));

  const msg = `Hello ${detail.party?.name ?? ""}, ${detail.voucher.voucherNumber} dated ${formatDateDDMMYYYY(
    detail.voucher.voucherDate
  )} for ${formatINR(detail.voucher.grandTotalPaise)} from ${detail.business.name}. Thank you.`;
  const waUrl = buildWhatsAppReminderUrl(detail.party?.phone, msg);

  return (
    <VoucherDetailClient
      voucher={detail.voucher}
      party={detail.party}
      lines={maySeeCosts(actor) ? detail.lines : withoutLineCosts(detail.lines)}
      journalLines={maySeeCosts(actor) ? detail.journalLines : []}
      showJournal={maySeeCosts(actor)}
      canChange={changeRefusal === null}
      canEdit={!isTdsVoucher(db, detail.voucher.id)}
      originalBill={getOriginalBillOf(db, businessId, detail.voucher.id)}
      costCentreName={getFeatureSwitches(db, businessId).costCentres ? (getVoucherCostCentre(db, detail.voucher.id)?.name ?? null) : null}
      allocations={detail.allocations}
      waUrl={waUrl}
      showGovernmentFiles={getFeatureSwitches(db, businessId).eInvoice && canAny(actor, ["sales", "compliance"])}
      sharePdf={
        getFeatureSwitches(db, businessId).gettingPaid && can(actor, "collect")
          ? { message: msg, phone: detail.party?.phone ?? null, email: detail.party?.email ?? null }
          : null
      }
    />
  );
}

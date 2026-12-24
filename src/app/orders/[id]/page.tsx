import { SwitchedOff } from "@/components/ui/switched-off";
import { notFound, redirect } from "next/navigation";
import { pageActor } from "@/lib/request-context.ts";
import { can, permissionForTradeSide } from "@/lib/permissions.ts";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { TRADE_DOC_META, getTradeDoc } from "@/lib/services/trade-docs.ts";
import { OrderDetailClient } from "@/components/orders/order-detail-client";

export const dynamic = "force-dynamic";

export default async function OrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = getDb();
  const { businessId, businessName } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).orders) return <SwitchedOff feature="orders" />;
  let doc;
  try {
    doc = getTradeDoc(db, businessId, id);
  } catch {
    notFound();
  }
  if (!can(pageActor(), permissionForTradeSide(TRADE_DOC_META[doc.docType].side))) redirect("/no-access");
  return <OrderDetailClient initialDoc={doc} businessName={businessName} />;
}

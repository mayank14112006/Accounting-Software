import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getTradeDoc } from "@/lib/services/trade-docs.ts";
import { OrderDetailClient } from "@/components/orders/order-detail-client";

export const dynamic = "force-dynamic";

export default async function OrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = getDb();
  const { businessId, businessName } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).orders) notFound();
  let doc;
  try {
    doc = getTradeDoc(db, businessId, id);
  } catch {
    notFound();
  }
  return <OrderDetailClient initialDoc={doc} businessName={businessName} />;
}

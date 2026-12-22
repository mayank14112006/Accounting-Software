import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { pageActor } from "@/lib/request-context.ts";
import { listTradePacks } from "@/lib/services/trade-packs.ts";
import { TradePacksClient } from "@/components/settings/trade-packs-client";

export const dynamic = "force-dynamic";

export default function TradePacksPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  return <TradePacksClient initialPacks={listTradePacks(db, businessId)} canApply={pageActor().role !== "viewer"} />;
}

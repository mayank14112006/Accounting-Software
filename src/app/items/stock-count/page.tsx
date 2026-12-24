import { SwitchedOff } from "@/components/ui/switched-off";
import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { listStockCounts } from "@/lib/services/stock-depth.ts";
import { StockCountClient } from "@/components/items/stock-count-client";

export const dynamic = "force-dynamic";

export default function StockCountPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).stock) return <SwitchedOff feature="stock" />;
  return <StockCountClient today={getTodayIST()} recent={listStockCounts(db, businessId, 10)} />;
}

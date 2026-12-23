import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { pageActor } from "@/lib/request-context.ts";
import { getAboutBusiness } from "@/lib/services/about-business.ts";
import { AboutBusinessClient } from "@/components/settings/about-business-client";

export const dynamic = "force-dynamic";

export default async function AboutBusinessPage({ searchParams }: { searchParams: Promise<{ from?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  return <AboutBusinessClient initial={getAboutBusiness(db, businessId)} canSave={pageActor().role !== "viewer"} backTo={sp.from === "uploads" ? "/uploads" : "/settings"} />;
}

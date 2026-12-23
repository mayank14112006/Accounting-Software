import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { pageActor } from "@/lib/request-context.ts";
import { listCategoryWords } from "@/lib/services/category-words.ts";
import { listKnownPayees, payeeCategoryChoices } from "@/lib/services/payees.ts";
import { KnownPayeesClient } from "@/components/settings/known-payees-client";

export const dynamic = "force-dynamic";

export default async function KnownPayeesPage({ searchParams }: { searchParams: Promise<{ page?: string; search?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  return (
    <KnownPayeesClient
      initial={listKnownPayees(db, businessId, { search: sp.search ?? "", page: Number(sp.page ?? "1") || 1 })}
      initialSearch={sp.search ?? ""}
      choices={payeeCategoryChoices()}
      initialWords={listCategoryWords(db, businessId)}
      canChange={pageActor().role !== "viewer"}
    />
  );
}

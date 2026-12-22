import { guardPage } from "@/lib/request-context.ts";
import { ApprovalsClient } from "@/components/team/approvals-client";

export const dynamic = "force-dynamic";

export default async function ApprovalsPage({ searchParams }: { searchParams: Promise<{ sent?: string }> }) {
  guardPage();
  const { sent } = await searchParams;
  return <ApprovalsClient justSent={Boolean(sent)} />;
}

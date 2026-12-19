import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { OnboardingClient } from "@/components/onboarding/onboarding-client";

export const dynamic = "force-dynamic";

export default function OnboardingPage() {
  const db = getDb();
  const ws = ensureDefaultWorkspace(db);
  return <OnboardingClient initialName={ws.businessName} initialStateCode={ws.stateCode} />;
}
